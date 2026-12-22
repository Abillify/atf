// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision_Receipt builder (Req 15.1, 15.2, 15.6).
 *
 * Assembles the receipt payload for one finished execution from data the
 * runtime already records — the sealed Debug_Trace, the PII-Vault action
 * summary, resolved approvals, the tool-authz / compliance policy hashes and
 * the flow definition — and signs it as COSE_Sign1 (Ed25519, WebCrypto) over
 * the deterministic CBOR encoding of the payload.
 *
 * PII constraint (Req 15.6): nothing personal enters a signed receipt. Content
 * is reduced to SHA-256 digests (salted before signing, see `commitments.ts`), PII to type/count maps, retrieval to chunk ids.
 * The builder runs INSIDE the engine decorator stack below the PII vault, so
 * the trace it reads still carries vault placeholders, not raw PII.
 *
 * One chat completion yields one `chat_completion` receipt plus one
 * `tool_call` receipt per tool call observed in the trace (Req 15.1), each
 * child linked to the parent via `parent_receipt_id`.
 */

import { createHash } from "node:crypto";

import { canonicalJson as canonicalizeJson } from "@atf/canonical-json";
import {
  cborDecode,
  cborDecodeSign1,
  cborEncode,
  coseSign1,
  cborEncodeSign1,
  type CborValue,
} from "@atf/security-kit";

import { statementHeader } from "./scitt.js";
import type { DebugTrace, DebugToolCall } from "../types/debug-trace.js";
import type { PiiVaultActionSummary } from "../graph/pii-vault.js";
import type { ResolvedApproval } from "../graph/approval-gate.js";
import type {
  DecisionReceiptPayload,
  ReceiptApproval,
  ReceiptApprovalRequester,
  ReceiptApprovalVote,
  ReceiptCost,
  ReceiptGrounding,
  ReceiptInformationFlowEntry,
  ReceiptModelUsage,
  ReceiptResearch,
  ReceiptRetrievalSource,
  ReceiptToolCallRef,
  SignedDecisionReceipt,
} from "./types.js";
import {
  DECISION_RECEIPT_TYPE,
  DECISION_RECEIPT_VERSION,
} from "./types.js";

/** Marker recorded as the compliance policy hash when no policy is loaded. */
export const COMPLIANCE_NONE_MARKER = "atf:compliance:none";

/** SHA-256 hex over a UTF-8 string. */
export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

/** SHA-256 hex over the canonical JSON form of a structured value. */
export function sha256Canonical(value: unknown): string {
  return sha256Hex(canonicalizeJson(value));
}

/** Inputs the builder needs beyond the sealed trace. */
export interface ReceiptBuildContext {
  /** Stable receipt id (UUID) for the chat-completion receipt. */
  receiptId: string;
  /** Tenant (client id) scope, when the request was authenticated. */
  tenantId: string | null;
  /** SHA-256 over the canonical flow definition (prompt template), or null. */
  promptTemplateHash: string | null;
  /** `ToolAuthzEngine.policyHash()` at execution time. */
  toolAuthzHash: string;
  /** SHA-256 over the canonical compliance policy, or the none-marker. */
  complianceHash: string;
  /** PII-Vault action summary for this execution, when the vault is active. */
  piiSummary: PiiVaultActionSummary | undefined;
  /** Approvals resolved during this execution. */
  approvals: readonly ResolvedApproval[];
  /**
   * Content digest (`sha256:<hex>`, ADR-0069 D6) of the flow AI-BOM in force
   * at execution time. Optional: absent → the receipt carries no
   * `aibom_digest` and its bytes are identical to before AI-BOM.
   */
  aibomDigest?: string;
}

function toNumber(value: number | undefined): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

/** Split "provider/model" into its parts; provider is null when unqualified. */
function splitModel(model: string): ReceiptModelUsage {
  const slash = model.indexOf("/");
  return slash > 0
    ? { model, provider: model.slice(0, slash) }
    : { model, provider: null };
}

function collectModels(trace: DebugTrace): ReceiptModelUsage[] {
  const seen = new Map<string, ReceiptModelUsage>();
  for (const node of trace.nodes) {
    if (typeof node.model !== "string" || node.model.length === 0) continue;
    if (!seen.has(node.model)) seen.set(node.model, splitModel(node.model));
  }
  return [...seen.values()];
}

function collectCost(trace: DebugTrace): ReceiptCost {
  let usd = 0;
  for (const node of trace.nodes) usd += toNumber(node.cost);
  return {
    prompt_tokens: toNumber(trace.usage?.prompt_tokens),
    completion_tokens: toNumber(trace.usage?.completion_tokens),
    total_tokens: toNumber(trace.usage?.total_tokens),
    usd: Math.round(usd * 1e9) / 1e9,
  };
}

/** Pull chunk ids / revision ids out of a RAG retrieval tool result. */
function parseRetrievalResult(
  name: string,
  result: unknown,
): ReceiptRetrievalSource {
  const collection = name.startsWith("retrieval/")
    ? name.slice("retrieval/".length)
    : name;
  const source: ReceiptRetrievalSource = {
    collection,
    retrieved: 0,
    chunk_ids: [],
    revision_ids: [],
  };
  if (result === null || typeof result !== "object") return source;
  const rec = result as Record<string, unknown>;
  if (typeof rec.retrieved === "number") source.retrieved = rec.retrieved;
  const chunks = rec.chunks;
  if (Array.isArray(chunks)) {
    for (const chunk of chunks) {
      if (chunk === null || typeof chunk !== "object") continue;
      const c = chunk as Record<string, unknown>;
      if (typeof c.id === "string") source.chunk_ids.push(c.id);
      const revision =
        typeof c.revision_id === "string"
          ? c.revision_id
          : c.metadata !== null && typeof c.metadata === "object"
            ? (c.metadata as Record<string, unknown>).revision_id
            : undefined;
      if (typeof revision === "string" && !source.revision_ids.includes(revision))
        source.revision_ids.push(revision);
    }
  }
  return source;
}

function toolCallRef(nodeId: string, call: DebugToolCall): ReceiptToolCallRef {
  return {
    id: call.id,
    name: call.name,
    node_id: nodeId,
    argument_hash: sha256Canonical(call.arguments ?? null),
    result_hash:
      call.result === null || call.result === undefined
        ? ""
        : sha256Canonical(call.result),
    is_error: call.is_error,
    ...(call.refused === true ? { refused: true } : {}),
    called_at: call.called_at,
  };
}

/**
 * The requester side of the sealed quorum evidence. `subject` is the verified
 * digest the runtime recorded; raw `ids` are reduced to SHA-256 (the commit
 * step salts them further). Tenant stays readable — it is an organisational
 * id, not a person, and the receipt's top-level `tenant_id` is readable too.
 */
function receiptRequester(
  r: NonNullable<ResolvedApproval["requester"]>,
): ReceiptApprovalRequester {
  return {
    subject: r.subject ?? null,
    ids: [...(r.ids ?? [])].map(sha256Hex).sort(),
    tenant: r.tenant ?? null,
  };
}

/** One recorded decision, hashed the same way as {@link receiptRequester}. */
function receiptVote(v: NonNullable<ResolvedApproval["decisions"]>[number]): ReceiptApprovalVote {
  return {
    subject: v.subject ?? null,
    ids: [...(v.ids ?? [])].map(sha256Hex).sort(),
    tenant: v.tenant ?? null,
    scopes: [...(v.scopes ?? [])].sort(),
    decision: v.decision,
    at: v.at,
    ...(v.capabilityLink === true ? { capability_link: true as const } : {}),
    ...(v.service === true ? { service: true as const } : {}),
    ...(v.assertion !== undefined
      ? { credential_id: v.assertion.credentialId }
      : {}),
  };
}

function approvalRecord(a: ResolvedApproval): ReceiptApproval {
  // Quorum evidence (ADR 0060 point 7): the rule, the requester and every
  // vote, hashed. Present only when the runtime recorded them, so a receipt
  // from before per-tool rules hashes exactly as it did before.
  const rule =
    a.rule === undefined
      ? undefined
      : { approvers: a.rule.approvers, scopes: [...a.rule.scopes].sort() };
  const requester = a.requester === undefined ? undefined : receiptRequester(a.requester);
  const decisions =
    a.decisions === undefined || a.decisions.length === 0
      ? undefined
      : a.decisions.map(receiptVote);
  return {
    id: a.id,
    approved: a.approved,
    tool: a.tool ?? null,
    approver: a.by ?? null,
    ...(a.timedOut === true ? { timed_out: true as const } : {}),
    ...(rule !== undefined ? { rule } : {}),
    ...(requester !== undefined ? { requester } : {}),
    ...(decisions !== undefined ? { decisions } : {}),
    evidence_hash: sha256Canonical({
      id: a.id,
      approved: a.approved,
      tool: a.tool ?? null,
      node_id: a.nodeId ?? null,
      execution_id: a.executionId ?? null,
      by: a.by ?? null,
      timed_out: a.timedOut ?? false,
      // Only where approvals are signed; other receipts hash as before.
      ...(a.signature !== undefined ? { signature: { ...a.signature } } : {}),
      // Sealed quorum evidence joins the hash when present — tampering with
      // the rule or a vote changes the receipt's signed digest.
      ...(rule !== undefined ? { rule } : {}),
      ...(requester !== undefined ? { requester } : {}),
      ...(decisions !== undefined ? { decisions } : {}),
    }),
  };
}

/** Encode the payload into a deterministic CBOR map (all keys explicit). */
export function cborEncodeReceiptPayload(
  payload: DecisionReceiptPayload,
): Uint8Array {
  const models: CborValue[] = payload.models.map((m) => ({
    model: m.model,
    provider: m.provider,
  }));
  const retrieval: CborValue[] = payload.retrieval_sources.map((s) => ({
    collection: s.collection,
    retrieved: s.retrieved,
    chunk_ids: s.chunk_ids,
    revision_ids: s.revision_ids,
  }));
  const approvals: CborValue[] = payload.approvals.map((a) => ({
    id: a.id,
    approved: a.approved,
    tool: a.tool,
    approver: a.approver,
    evidence_hash: a.evidence_hash,
    // Sealed quorum evidence (ADR 0060 point 7): encoded only when present,
    // so pre-quorum payloads keep their exact byte encoding.
    ...(a.timed_out !== undefined ? { timed_out: true } : {}),
    ...(a.rule !== undefined
      ? {
          rule: {
            approvers:
              typeof a.rule.approvers === "object"
                ? { min: a.rule.approvers.min }
                : a.rule.approvers,
            scopes: a.rule.scopes,
          },
        }
      : {}),
    ...(a.requester !== undefined
      ? {
          requester: {
            subject: a.requester.subject,
            ids: a.requester.ids,
            tenant: a.requester.tenant,
          },
        }
      : {}),
    ...(a.decisions !== undefined
      ? {
          decisions: a.decisions.map((v) => ({
            subject: v.subject,
            ids: v.ids,
            tenant: v.tenant,
            scopes: v.scopes,
            decision: v.decision,
            at: v.at,
            ...(v.capability_link !== undefined
              ? { capability_link: true }
              : {}),
            ...(v.service !== undefined ? { service: true } : {}),
            ...(v.credential_id !== undefined
              ? { credential_id: v.credential_id }
              : {}),
          })),
        }
      : {}),
  }));
  const toolCalls: CborValue[] = payload.tool_calls.map((t) => ({
    id: t.id,
    name: t.name,
    node_id: t.node_id,
    argument_hash: t.argument_hash,
    result_hash: t.result_hash,
    is_error: t.is_error,
    ...(t.refused === true ? { refused: true } : {}),
    called_at: t.called_at,
  }));
  return cborEncode({
    ...(payload.commitment !== undefined
      ? { commitment: payload.commitment }
      : {}),
    ...(payload.research !== undefined
      ? { research: payload.research.map((r) => ({ ...r })) }
      : {}),
    // AI-BOM binding (ADR-0069 D6): encoded only when present, so receipts
    // issued without a binding keep their exact byte encoding.
    ...(payload.aibom_digest !== undefined
      ? { aibom_digest: payload.aibom_digest }
      : {}),
    receipt_id: payload.receipt_id,
    typ: payload.typ,
    version: payload.version,
    kind: payload.kind,
    parent_receipt_id: payload.parent_receipt_id,
    execution_id: payload.execution_id,
    tenant_id: payload.tenant_id,
    flow_id: payload.flow_id,
    flow_version: payload.flow_version,
    status: payload.status,
    policy_hashes: {
      prompt_template: payload.policy_hashes.prompt_template,
      tool_authz: payload.policy_hashes.tool_authz,
      compliance: payload.policy_hashes.compliance,
    },
    models,
    pii:
      payload.pii === null
        ? null
        : {
            total_tokenized: payload.pii.total_tokenized,
            by_type: payload.pii.by_type,
            by_detector: payload.pii.by_detector,
          },
    retrieval_sources: retrieval,
    approvals,
    tool_calls: toolCalls,
    cost: {
      prompt_tokens: payload.cost.prompt_tokens,
      completion_tokens: payload.cost.completion_tokens,
      total_tokens: payload.cost.total_tokens,
      usd: payload.cost.usd,
    },
    started_at: payload.started_at,
    finished_at: payload.finished_at,
    response_hash: payload.response_hash,
    grounding:
      payload.grounding === null
        ? null
        : {
            verifier: {
              kind: payload.grounding.verifier.kind,
              model: payload.grounding.verifier.model,
            },
            claims: payload.grounding.claims.map((c) => ({
              claim_hash: c.claim_hash,
              verdict: c.verdict,
              score: c.score,
              evidence_ref:
                c.evidence_ref === null
                  ? null
                  : {
                      source: c.evidence_ref.source,
                      document_id: c.evidence_ref.document_id,
                      chunk_id: c.evidence_ref.chunk_id,
                      char_start: c.evidence_ref.char_start,
                      char_end: c.evidence_ref.char_end,
                    },
              evidence_hash: c.evidence_hash,
            })),
            supported_ratio: payload.grounding.supported_ratio,
            ...(payload.grounding.bound !== undefined
              ? {
                  bound: {
                    method: payload.grounding.bound.method,
                    claim: payload.grounding.bound.claim,
                    alpha: payload.grounding.bound.alpha,
                    threshold: payload.grounding.bound.threshold,
                    calibration_answers: payload.grounding.bound.calibration_answers,
                    calibration_digest: payload.grounding.bound.calibration_digest,
                    valid_until: payload.grounding.bound.valid_until,
                  },
                }
              : {}),
          },
    information_flow:
      payload.information_flow === null
        ? null
        : payload.information_flow.map((entry) => ({
            tool_ref: entry.tool_ref,
            node_id: entry.node_id,
            args: entry.args.map((a) => ({
              arg: a.arg,
              origin: a.origin,
              sources_hashes: [...a.sources_hashes],
              decision: a.decision,
              rule: a.rule,
            })),
          })),
  });
}

/**
 * Decode the payload of a signed receipt (COSE_Sign1 bytes) back into its
 * JSON view — the inverse of {@link cborEncodeReceiptPayload}, which writes
 * every field explicitly. Used to serve receipts that are no longer in the
 * in-memory store but are still in the durable transparency log. Does NOT
 * verify the signature (the COSE bytes stay the authoritative artifact);
 * returns `undefined` for anything that is not a receipt payload.
 */
export function decodeReceiptPayload(
  coseBytes: Uint8Array,
): DecisionReceiptPayload | undefined {
  let value: CborValue;
  try {
    value = cborDecode(cborDecodeSign1(coseBytes).payload);
  } catch {
    return undefined;
  }
  if (
    value === null ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    value instanceof Uint8Array ||
    "entries" in value ||
    "tag" in value
  ) {
    return undefined;
  }
  const record = value as Record<string, CborValue>;
  if (
    record["typ"] !== DECISION_RECEIPT_TYPE ||
    typeof record["receipt_id"] !== "string"
  ) {
    return undefined;
  }
  return record as unknown as DecisionReceiptPayload;
}

function basePayload(
  trace: DebugTrace,
  ctx: ReceiptBuildContext,
): DecisionReceiptPayload {
  const finishedAt =
    trace.finished_at ?? new Date().toISOString();
  const responseHash =
    typeof trace.final_response === "string"
      ? sha256Hex(trace.final_response)
      : "";
  return {
    receipt_id: ctx.receiptId,
    typ: DECISION_RECEIPT_TYPE,
    version: DECISION_RECEIPT_VERSION,
    kind: "chat_completion",
    parent_receipt_id: null,
    execution_id: trace.execution_id,
    tenant_id: ctx.tenantId,
    flow_id: trace.flow_id ?? "",
    flow_version: trace.flow_version ?? null,
    status: trace.status === "error" ? "error" : "completed",
    policy_hashes: {
      prompt_template: ctx.promptTemplateHash,
      tool_authz: ctx.toolAuthzHash,
      compliance: ctx.complianceHash,
    },
    models: collectModels(trace),
    pii:
      ctx.piiSummary === undefined
        ? null
        : {
            total_tokenized: ctx.piiSummary.totalTokenized,
            by_type: { ...ctx.piiSummary.byType },
            by_detector: { ...ctx.piiSummary.byDetector },
          },
    retrieval_sources: [],
    approvals: ctx.approvals.map(approvalRecord),
    tool_calls: [],
    cost: collectCost(trace),
    started_at: trace.started_at,
    finished_at: finishedAt,
    response_hash: responseHash,
    // Set by buildReceiptPayloads for the chat-completion receipt; tool-call
    // children attest the call, not the answer, and keep `null`.
    grounding: null,
    // Set by buildReceiptPayloads from the trace's per-call argument-policy
    // attestations (T4.6); `null` when no argument policy evaluated a call.
    information_flow: null,
    // AI-BOM binding (ADR-0069 D6): additive — the key is absent (not null)
    // when no digest was supplied, keeping pre-AI-BOM receipts byte-identical.
    ...(ctx.aibomDigest !== undefined ? { aibom_digest: ctx.aibomDigest } : {}),
  };
}

/**
 * The information-flow attestation for this execution (T4.6): the
 * per-call `argument_policy` records the argument-policy guard attached to
 * debug-trace tool calls, projected onto receipt entries in execution order.
 * `null` when no argument policy evaluated any call (no `argumentRules` in
 * force, or no provenance registry) — a deployment without argument policies
 * produces byte-identical receipts to before this field existed.
 */
function collectInformationFlow(
  trace: DebugTrace,
): ReceiptInformationFlowEntry[] | null {
  const entries: ReceiptInformationFlowEntry[] = [];
  for (const node of trace.nodes) {
    for (const call of node.tool_calls ?? []) {
      if (call.argument_policy === undefined) continue;
      entries.push({
        tool_ref: call.name,
        node_id: node.node_id,
        args: call.argument_policy,
      });
    }
  }
  return entries.length > 0 ? entries : null;
}

/**
 * The claim-level grounding attestation for this execution (T3.5): the
 * `grounding` projection the claims answer stage attached to a node's
 * groundedness report in the sealed trace. When several nodes carry one (a
 * flow with multiple gated LLM nodes), the LAST one wins — it belongs to the
 * node that produced the delivered answer, which is what the receipt
 * attests. `null` when the claims stage never ran (every other groundedness
 * type, every deployment without it).
 */
function collectGrounding(trace: DebugTrace): ReceiptGrounding | null {
  let grounding: ReceiptGrounding | null = null;
  for (const node of trace.nodes) {
    if (node.groundedness?.grounding !== undefined) {
      grounding = node.groundedness.grounding;
    }
  }
  return grounding;
}

/** The researches of this execution, as sealed in its receipt. */
function collectResearch(trace: DebugTrace): ReceiptResearch[] {
  return trace.nodes.flatMap(({ node_id, research }) => {
    if (research === undefined) return [];
    const { documents, ...counts } = research;
    return [
      {
        node_id,
        ...counts,
        documents_hash: documents === undefined ? "" : sha256Canonical(documents),
      },
    ];
  });
}

/** Every tool call observed in the trace, in node order. */
function allToolCalls(trace: DebugTrace): { nodeId: string; call: DebugToolCall }[] {
  const out: { nodeId: string; call: DebugToolCall }[] = [];
  for (const node of trace.nodes) {
    for (const call of node.tool_calls ?? []) {
      out.push({ nodeId: node.node_id, call });
    }
  }
  return out;
}

/**
 * Deterministic child receipt id: the first 32 hex digits of
 * `sha256(parent|tool-call id)` formatted as a UUID. Rebuilding a receipt from
 * the same trace yields the same child ids.
 */
export function childReceiptId(
  parentReceiptId: string,
  toolCallId: string,
): string {
  const h = sha256Hex(`${parentReceiptId}|${toolCallId}`);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

/**
 * Build the chat-completion receipt payload plus one `tool_call` payload per
 * tool call in the trace (Req 15.1). Child receipt ids are derived
 * deterministically from the parent id and the tool-call id so a replay of
 * the same inputs yields the same ids.
 */
export function buildReceiptPayloads(
  trace: DebugTrace,
  ctx: ReceiptBuildContext,
): DecisionReceiptPayload[] {
  const parent = basePayload(trace, ctx);
  parent.grounding = collectGrounding(trace);
  parent.information_flow = collectInformationFlow(trace);
  const research = collectResearch(trace);
  if (research.length > 0) parent.research = research;
  const calls = allToolCalls(trace);
  parent.tool_calls = calls.map(({ nodeId, call }) =>
    toolCallRef(nodeId, call),
  );
  parent.retrieval_sources = calls
    .filter(({ call }) => call.name.startsWith("retrieval/"))
    .map(({ call }) => parseRetrievalResult(call.name, call.result));

  const out: DecisionReceiptPayload[] = [parent];
  for (const { nodeId, call } of calls) {
    const child = basePayload(trace, {
      ...ctx,
      receiptId: childReceiptId(parent.receipt_id, call.id),
    });
    child.kind = "tool_call";
    child.parent_receipt_id = parent.receipt_id;
    child.tool_calls = [toolCallRef(nodeId, call)];
    child.retrieval_sources = call.name.startsWith("retrieval/")
      ? [parseRetrievalResult(call.name, call.result)]
      : [];
    child.response_hash =
      call.result === null || call.result === undefined
        ? ""
        : sha256Canonical(call.result);
    // A child attests only ITS call's argument flow (T4.6), never the
    // sibling calls the parent aggregates.
    child.information_flow =
      call.argument_policy === undefined
        ? null
        : [
            {
              tool_ref: call.name,
              node_id: nodeId,
              args: call.argument_policy,
            },
          ];
    out.push(child);
  }
  return out;
}

/**
 * Sign one payload as COSE_Sign1 (Ed25519) over its CBOR encoding. The
 * protected header makes it a Signed Statement of RFC 9943 (see `scitt.ts`).
 */
export async function signReceiptPayload(
  payload: DecisionReceiptPayload,
  privateKey: CryptoKey,
  kid: string,
): Promise<SignedDecisionReceipt> {
  const payloadBytes = cborEncodeReceiptPayload(payload);
  const message = await coseSign1(privateKey, payloadBytes, {
    kid,
    kidAsBytes: true,
    protectedLabels: statementHeader(kid, payload.execution_id),
  });
  return { payload, coseBytes: cborEncodeSign1(message) };
}
