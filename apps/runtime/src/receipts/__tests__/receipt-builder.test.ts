// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision_Receipt builder tests (Req 15.1, 15.2, 15.6).
 *
 * Builds receipts from a synthetic sealed Debug_Trace and asserts every
 * required field is present, the payload stays PII-free, child ids are
 * deterministic, and the COSE_Sign1 round-trip verifies (with bit-flip
 * rejection) against the raw public key.
 */

import { describe, expect, test } from "bun:test";

import {
  cborDecode,
  cborDecodeSign1,
  cborEncode,
  type CborValue,
  coseSign1Verify,
  exportEd25519RawPublicKey,
} from "@atf/security-kit";

import type { DebugTrace } from "../../types/debug-trace.js";
import type { ResolvedApproval } from "../../graph/approval-gate.js";
import {
  buildReceiptPayloads,
  cborEncodeReceiptPayload,
  childReceiptId,
  COMPLIANCE_NONE_MARKER,
  decodeReceiptPayload,
  sha256Canonical,
  sha256Hex,
  signReceiptPayload,
  type ReceiptBuildContext,
} from "../receipt-builder.js";
import {
  DECISION_RECEIPT_TYPE,
  DECISION_RECEIPT_VERSION,
  type ReceiptGrounding,
  type ReceiptInformationFlowEntry,
} from "../types.js";

const EXECUTION_ID = "11111111-2222-3333-4444-555555555555";
const PARENT_RECEIPT_ID = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

function makeTrace(): DebugTrace {
  return {
    execution_id: EXECUTION_ID,
    flow_id: "support-flow",
    flow_version: "3.1.0",
    status: "completed",
    started_at: "2026-01-01T10:00:00.000Z",
    finished_at: "2026-01-01T10:00:05.000Z",
    context: {},
    input_messages: [{ role: "user", content: "Meine E-Mail ist [PII:EMAIL_1]" }],
    nodes: [
      {
        node_id: "answer",
        node_type: "llm",
        status: "completed",
        started_at: "2026-01-01T10:00:00.100Z",
        finished_at: "2026-01-01T10:00:04.900Z",
        latency_ms: 4800,
        model: "openai/gpt-4o",
        input_tokens: 120,
        output_tokens: 60,
        cost: 0.0042,
        tool_calls: [
          {
            id: "call_rag_1",
            name: "retrieval/policy-docs",
            arguments: { query: "Kündigung Frist" },
            result: {
              collection: "policy-docs",
              retrieved: 2,
              chunks: [
                {
                  id: "chunk-1",
                  text: "geheimer Chunk-Text",
                  score: 0.9,
                  metadata: { revision_id: "rev-7" },
                },
                { id: "chunk-2", text: "noch mehr Text", score: 0.8 },
              ],
            },
            is_error: false,
            called_at: "2026-01-01T10:00:01.000Z",
          },
          {
            id: "call_tool_2",
            name: "crm/get_customer",
            arguments: { customer_id: "c-9" },
            result: { name: "[PII:NAME_1]" },
            is_error: false,
            called_at: "2026-01-01T10:00:02.000Z",
          },
        ],
      },
    ],
    usage: { prompt_tokens: 120, completion_tokens: 60, total_tokens: 180 },
    errors: [],
    final_response: "Die Kündigungsfrist beträgt 3 Monate.",
  };
}

function makeCtx(overrides: Partial<ReceiptBuildContext> = {}): ReceiptBuildContext {
  return {
    receiptId: PARENT_RECEIPT_ID,
    tenantId: "tenant-a",
    promptTemplateHash: sha256Canonical({ id: "support-flow" }),
    toolAuthzHash: "a".repeat(64),
    complianceHash: "b".repeat(64),
    piiSummary: {
      executionId: EXECUTION_ID,
      totalTokenized: 3,
      byType: { EMAIL: 2, IBAN: 1 },
      byDetector: { regex: 3 },
    },
    approvals: [
      {
        id: "appr-1",
        approved: true,
        tool: "crm/get_customer",
        nodeId: "answer",
        executionId: EXECUTION_ID,
        by: "reviewer@example.com",
        decidedAt: "2026-01-01T10:00:03.000Z",
      },
    ],
    ...overrides,
  };
}

describe("buildReceiptPayloads (Req 15.1, 15.2)", () => {
  test("one parent + one child per tool call", () => {
    const payloads = buildReceiptPayloads(makeTrace(), makeCtx());
    expect(payloads).toHaveLength(3);
    const parent = payloads[0];
    const children = payloads.slice(1);
    expect(parent?.kind).toBe("chat_completion");
    expect(parent?.parent_receipt_id).toBeNull();
    for (const child of children) {
      expect(child?.kind).toBe("tool_call");
      expect(child?.parent_receipt_id).toBe(PARENT_RECEIPT_ID);
      expect(child?.tool_calls).toHaveLength(1);
    }
  });

  test("parent carries every Req 15.2 field", () => {
    const [parent] = buildReceiptPayloads(makeTrace(), makeCtx());
    if (parent === undefined) throw new Error("missing parent payload");
    expect(parent.receipt_id).toBe(PARENT_RECEIPT_ID);
    expect(parent.typ).toBe(DECISION_RECEIPT_TYPE);
    expect(parent.version).toBe(DECISION_RECEIPT_VERSION);
    expect(parent.execution_id).toBe(EXECUTION_ID);
    expect(parent.tenant_id).toBe("tenant-a");
    expect(parent.flow_id).toBe("support-flow");
    expect(parent.flow_version).toBe("3.1.0");
    expect(parent.status).toBe("completed");
    // Policy hashes: prompt template, tool-authz, compliance.
    expect(parent.policy_hashes.prompt_template).toHaveLength(64);
    expect(parent.policy_hashes.tool_authz).toBe("a".repeat(64));
    expect(parent.policy_hashes.compliance).toBe("b".repeat(64));
    // Model + provider.
    expect(parent.models).toEqual([
      { model: "openai/gpt-4o", provider: "openai" },
    ]);
    // PII proof: types + counts, no values.
    expect(parent.pii).toEqual({
      total_tokenized: 3,
      by_type: { EMAIL: 2, IBAN: 1 },
      by_detector: { regex: 3 },
    });
    // Retrieval sources with revision ids.
    expect(parent.retrieval_sources).toHaveLength(1);
    const src = parent.retrieval_sources[0];
    if (src === undefined) throw new Error("missing retrieval source");
    expect(src.collection).toBe("policy-docs");
    expect(src.retrieved).toBe(2);
    expect(src.chunk_ids).toEqual(["chunk-1", "chunk-2"]);
    expect(src.revision_ids).toEqual(["rev-7"]);
    // Approval chain with approver + evidence hash.
    expect(parent.approvals).toHaveLength(1);
    const appr = parent.approvals[0];
    if (appr === undefined) throw new Error("missing approval");
    expect(appr.id).toBe("appr-1");
    expect(appr.approved).toBe(true);
    expect(appr.approver).toBe("reviewer@example.com");
    expect(appr.evidence_hash).toHaveLength(64);
    // Cost ledger.
    expect(parent.cost).toEqual({
      prompt_tokens: 120,
      completion_tokens: 60,
      total_tokens: 180,
      usd: 0.0042,
    });
    // Timestamps + response hash.
    expect(parent.started_at).toBe("2026-01-01T10:00:00.000Z");
    expect(parent.finished_at).toBe("2026-01-01T10:00:05.000Z");
    expect(parent.response_hash).toBe(
      sha256Hex("Die Kündigungsfrist beträgt 3 Monate."),
    );
    // Tool-call refs (hashes only).
    expect(parent.tool_calls).toHaveLength(2);
    for (const ref of parent.tool_calls) {
      expect(ref.argument_hash).toHaveLength(64);
      expect(ref.result_hash).toHaveLength(64);
    }
  });

  test("error trace yields status=error", () => {
    const trace = makeTrace();
    trace.status = "error";
    trace.final_response = undefined;
    const [parent] = buildReceiptPayloads(trace, makeCtx());
    expect(parent?.status).toBe("error");
    expect(parent?.response_hash).toBe("");
  });

  test("missing flow_version / tenant / pii degrade to null, never crash", () => {
    const trace = makeTrace();
    trace.flow_version = undefined;
    const payloads = buildReceiptPayloads(
      trace,
      makeCtx({ tenantId: null, piiSummary: undefined }),
    );
    const parent = payloads[0];
    expect(parent?.flow_version).toBeNull();
    expect(parent?.tenant_id).toBeNull();
    expect(parent?.pii).toBeNull();
  });

  test("no approvals / no tool calls yield empty collections", () => {
    const trace = makeTrace();
    trace.nodes = [{ ...trace.nodes[0] as (typeof trace.nodes)[number], tool_calls: [] }];
    const payloads = buildReceiptPayloads(trace, makeCtx({ approvals: [] }));
    expect(payloads).toHaveLength(1);
    expect(payloads[0]?.approvals).toEqual([]);
    expect(payloads[0]?.tool_calls).toEqual([]);
    expect(payloads[0]?.retrieval_sources).toEqual([]);
  });
});

describe("sealed quorum evidence (ADR 0060 point 7, WS05-T17)", () => {
  const quorumApproval = (): ResolvedApproval => ({
    id: "appr-q",
    approved: true,
    tool: "erp/pay",
    nodeId: "answer",
    executionId: EXECUTION_ID,
    by: "Bob",
    decidedAt: "2026-01-01T10:00:03.000Z",
    rule: { approvers: { min: 2 }, scopes: ["finance:write"] },
    requester: {
      subject: "sub-requester",
      ids: ["requester@example.org"],
      tenant: "tenant-a",
    },
    decisions: [
      {
        subject: "sub-ann",
        ids: ["ann@example.org"],
        tenant: "tenant-a",
        scopes: ["finance:write"],
        decision: "approved",
        at: "2026-01-01T10:00:02.000Z",
        by: "ann",
      },
      {
        subject: "sub-bob",
        ids: ["bob@example.org"],
        tenant: "tenant-a",
        scopes: ["finance:write"],
        decision: "approved",
        at: "2026-01-01T10:00:03.000Z",
        by: "bob",
      },
    ],
  });

  test("the rule is readable, identities are hashed, no raw id leaks", () => {
    const [parent] = buildReceiptPayloads(makeTrace(), makeCtx({ approvals: [quorumApproval()] }));
    const appr = parent?.approvals[0];
    if (appr === undefined) throw new Error("missing approval");
    // The rule is sealed in readable form so a verifier can re-check the quorum.
    expect(appr.rule).toEqual({ approvers: { min: 2 }, scopes: ["finance:write"] });
    // The requester subject is the recorded digest; raw ids become SHA-256, sorted.
    expect(appr.requester?.subject).toBe("sub-requester");
    expect(appr.requester?.ids).toEqual([sha256Hex("requester@example.org")]);
    expect(appr.requester?.tenant).toBe("tenant-a");
    // Every decider, hashed, with its own decision and time.
    expect(appr.decisions).toHaveLength(2);
    expect(appr.decisions?.[0]?.subject).toBe("sub-ann");
    expect(appr.decisions?.[0]?.ids).toEqual([sha256Hex("ann@example.org")]);
    expect(appr.decisions?.[0]?.decision).toBe("approved");
    expect(appr.decisions?.[0]?.at).toBe("2026-01-01T10:00:02.000Z");
    expect(appr.decisions?.[1]?.subject).toBe("sub-bob");
    // No raw email survives anywhere in the sealed payload.
    const json = JSON.stringify(parent);
    for (const raw of [
      "requester@example.org",
      "ann@example.org",
      "bob@example.org",
    ]) {
      expect(json).not.toContain(raw);
    }
    expect(appr.evidence_hash).toHaveLength(64);
  });

  test("tampering with a vote time changes the signed evidence hash", () => {
    const base = buildReceiptPayloads(makeTrace(), makeCtx({ approvals: [quorumApproval()] }));
    const tampered = quorumApproval();
    if (tampered.decisions?.[0] !== undefined) {
      tampered.decisions[0] = { ...tampered.decisions[0], at: "2026-01-01T11:00:00.000Z" };
    }
    const other = buildReceiptPayloads(makeTrace(), makeCtx({ approvals: [tampered] }));
    expect(base[0]?.approvals[0]?.evidence_hash).not.toBe(
      other[0]?.approvals[0]?.evidence_hash,
    );
  });

  test("a pre-quorum approval seals no rule, requester or decisions", () => {
    const [parent] = buildReceiptPayloads(makeTrace(), makeCtx());
    const appr = parent?.approvals[0];
    if (appr === undefined) throw new Error("missing approval");
    expect(appr.rule).toBeUndefined();
    expect(appr.requester).toBeUndefined();
    expect(appr.decisions).toBeUndefined();
  });
});

describe("grounding attestation (T3.5)", () => {
  const grounding: ReceiptGrounding = {
    verifier: { kind: "llm", model: "judge-model-1" },
    claims: [
      {
        claim_hash: "c".repeat(64),
        verdict: "supported",
        score: 0.95,
        evidence_ref: {
          source: "dok-a",
          document_id: "doc-1",
          chunk_id: "chunk-1",
          char_start: 10,
          char_end: 61,
        },
        evidence_hash: "d".repeat(64),
      },
      {
        claim_hash: "e".repeat(64),
        verdict: "unverifiable",
        score: 0,
        evidence_ref: null,
        evidence_hash: null,
      },
    ],
    supported_ratio: 0.5,
  };

  test("null without a groundedness report on any node", () => {
    const payloads = buildReceiptPayloads(makeTrace(), makeCtx());
    for (const payload of payloads) {
      expect(payload.grounding).toBeNull();
    }
  });

  test("parent takes the trace node's grounding, children stay null", () => {
    const trace = makeTrace();
    const node = trace.nodes[0];
    if (node === undefined) throw new Error("missing node");
    node.groundedness = {
      score: 0.5,
      passed: false,
      checked_sentences: 2,
      unsupported: [],
      grounding,
    };
    const payloads = buildReceiptPayloads(trace, makeCtx());
    const parent = payloads[0];
    expect(parent?.grounding).toEqual(grounding);
    for (const child of payloads.slice(1)) {
      expect(child?.grounding).toBeNull();
    }
  });

  test("the LAST grounded node wins (answer node is last)", () => {
    const trace = makeTrace();
    const other: ReceiptGrounding = {
      verifier: { kind: "lexical", model: "none" },
      claims: [],
      supported_ratio: 1,
    };
    trace.nodes = [
      {
        ...trace.nodes[0],
        groundedness: {
          score: 1,
          passed: true,
          checked_sentences: 1,
          unsupported: [],
          grounding: other,
        },
      },
      {
        ...trace.nodes[0],
        node_id: "final-answer",
        groundedness: {
          score: 0.5,
          passed: false,
          checked_sentences: 2,
          unsupported: [],
          grounding,
        },
      },
    ];
    const [parent] = buildReceiptPayloads(trace, makeCtx());
    expect(parent?.grounding).toEqual(grounding);
  });

  test("grounding survives the CBOR round-trip and stays hash-only", () => {
    const trace = makeTrace();
    const node = trace.nodes[0];
    if (node === undefined) throw new Error("missing node");
    node.groundedness = {
      score: 0.5,
      passed: false,
      checked_sentences: 2,
      unsupported: [],
      grounding,
    };
    const [parent] = buildReceiptPayloads(trace, makeCtx());
    if (parent === undefined) throw new Error("missing parent payload");
    const decoded = cborDecode(cborEncodeReceiptPayload(parent)) as {
      grounding: CborValue;
    };
    expect(decoded.grounding).toEqual(grounding as unknown as CborValue);
    // PII rule: no claim or passage text — only hashes and references.
    const json = JSON.stringify(parent.grounding);
    expect(json).not.toContain("Mahnbescheid");
    expect(json).toContain("c".repeat(64));
  });
});

describe("information-flow attestation (T4.6)", () => {
  const argFlow: ReceiptInformationFlowEntry["args"] = [
    {
      arg: "customer_id",
      origin: "untrusted",
      sources_hashes: ["f".repeat(64)],
      decision: "approved",
      rule: "id-trusted",
    },
  ];

  function traceWithFlow(): DebugTrace {
    const trace = makeTrace();
    const node = trace.nodes[0];
    if (node === undefined) throw new Error("missing node");
    const calls = node.tool_calls ?? [];
    const first = calls[0];
    const second = calls[1];
    if (first === undefined || second === undefined)
      throw new Error("missing tool calls");
    first.argument_policy = argFlow;
    second.argument_policy = [
      {
        arg: "customer_id",
        origin: "trusted",
        sources_hashes: [],
        decision: "allowed",
        rule: "id-trusted",
      },
    ];
    return trace;
  }

  test("null when no tool call carries an argument policy", () => {
    const payloads = buildReceiptPayloads(makeTrace(), makeCtx());
    for (const payload of payloads) {
      expect(payload.information_flow).toBeNull();
    }
  });

  test("parent carries every evaluated call in order", () => {
    const payloads = buildReceiptPayloads(traceWithFlow(), makeCtx());
    const parent = payloads[0];
    const flow = parent?.information_flow;
    if (flow === null || flow === undefined)
      throw new Error("missing parent information_flow");
    expect(flow).toHaveLength(2);
    expect(flow[0]?.tool_ref).toBe("retrieval/policy-docs");
    expect(flow[0]?.node_id).toBe("answer");
    expect(flow[0]?.args).toEqual(argFlow);
    expect(flow[1]?.tool_ref).toBe("crm/get_customer");
    expect(flow[1]?.args[0]?.decision).toBe("allowed");
  });

  test("each child carries only its own entry", () => {
    const payloads = buildReceiptPayloads(traceWithFlow(), makeCtx());
    const children = payloads.slice(1);
    expect(children).toHaveLength(2);
    const first = children[0]?.information_flow;
    if (first === null || first === undefined)
      throw new Error("missing child information_flow");
    expect(first).toHaveLength(1);
    expect(first[0]?.tool_ref).toBe("retrieval/policy-docs");
    expect(first[0]?.args).toEqual(argFlow);
    const second = children[1]?.information_flow;
    if (second === null || second === undefined)
      throw new Error("missing child information_flow");
    expect(second[0]?.tool_ref).toBe("crm/get_customer");
  });

  test("a child without an evaluated call stays null", () => {
    const trace = makeTrace();
    const node = trace.nodes[0];
    if (node === undefined) throw new Error("missing node");
    const first = node.tool_calls?.[0];
    if (first === undefined) throw new Error("missing tool call");
    first.argument_policy = argFlow;
    const payloads = buildReceiptPayloads(trace, makeCtx());
    expect(payloads[1]?.information_flow).not.toBeNull();
    expect(payloads[2]?.information_flow).toBeNull();
  });

  test("the attestation survives the CBOR round-trip and stays hash-only", () => {
    const [parent] = buildReceiptPayloads(traceWithFlow(), makeCtx());
    if (parent === undefined) throw new Error("missing parent payload");
    const decoded = cborDecode(cborEncodeReceiptPayload(parent)) as {
      information_flow: CborValue;
    };
    expect(decoded.information_flow).toEqual(
      parent.information_flow as unknown as CborValue,
    );
    // PII rule (Req 15.6): argument values never appear — only names, origins,
    // source hashes and decisions.
    const json = JSON.stringify(parent.information_flow);
    expect(json).not.toContain("Kündigung");
    expect(json).not.toContain("c-9");
    expect(json).toContain("f".repeat(64));
  });

  test("encoding is deterministic across builds", () => {
    const a = buildReceiptPayloads(traceWithFlow(), makeCtx())[0];
    const b = buildReceiptPayloads(traceWithFlow(), makeCtx())[0];
    if (a === undefined || b === undefined)
      throw new Error("missing parent payload");
    expect(cborEncodeReceiptPayload(a)).toEqual(cborEncodeReceiptPayload(b));
  });
});

describe("childReceiptId (deterministic)", () => {
  test("same inputs → same id, UUID-shaped", () => {
    const a = childReceiptId(PARENT_RECEIPT_ID, "call_1");
    const b = childReceiptId(PARENT_RECEIPT_ID, "call_1");
    expect(a).toBe(b);
    expect(a).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );
    expect(childReceiptId(PARENT_RECEIPT_ID, "call_2")).not.toBe(a);
  });
});

describe("payload PII-frei (Req 15.6)", () => {
  test("no raw content strings appear anywhere in the payload", () => {
    const payloads = buildReceiptPayloads(makeTrace(), makeCtx());
    const json = JSON.stringify(payloads);
    for (const secret of [
      "geheimer Chunk-Text",
      "noch mehr Text",
      "Kündigung Frist",
      "Die Kündigungsfrist beträgt 3 Monate.",
    ]) {
      expect(json).not.toContain(secret);
    }
  });

  test("rebuilding from the same trace is stable", () => {
    const trace = makeTrace();
    const a = JSON.stringify(buildReceiptPayloads(trace, makeCtx()));
    const b = JSON.stringify(buildReceiptPayloads(trace, makeCtx()));
    expect(a).toBe(b);
  });
});

describe("signReceiptPayload (COSE_Sign1 round-trip, Req 15.3)", () => {
  test("signature verifies against the raw public key", async () => {
    const pair = await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ]);
    const publicKeyRaw = await exportEd25519RawPublicKey(pair.privateKey);
    const [payload] = buildReceiptPayloads(makeTrace(), makeCtx());
    if (payload === undefined) throw new Error("missing payload");
    const signed = await signReceiptPayload(payload, pair.privateKey, "kid-1");
    expect(signed.coseBytes.length).toBeGreaterThan(0);

    const decoded = cborDecodeSign1(signed.coseBytes);
    expect(await coseSign1Verify(decoded, publicKeyRaw)).toBe(true);
    // kid travels in the protected header.
    const header = decoded.protectedBytes;
    expect(header.length).toBeGreaterThan(0);
  });

  test("bit flip in the COSE bytes breaks verification", async () => {
    const pair = await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ]);
    const publicKeyRaw = await exportEd25519RawPublicKey(pair.privateKey);
    const [payload] = buildReceiptPayloads(makeTrace(), makeCtx());
    if (payload === undefined) throw new Error("missing payload");
    const signed = await signReceiptPayload(payload, pair.privateKey, "kid-1");
    const tampered = signed.coseBytes.slice();
    // Flip a byte inside the trailing signature byte string — the COSE
    // structure stays decodable, only the signature becomes invalid.
    const at = tampered.length - 5;
    tampered[at] = (tampered[at] ?? 0) ^ 0x01;
    const decoded = cborDecodeSign1(tampered);
    expect(await coseSign1Verify(decoded, publicKeyRaw)).toBe(false);
  });

  test("payload CBOR encoding is deterministic", () => {
    const [a] = buildReceiptPayloads(makeTrace(), makeCtx());
    const [b] = buildReceiptPayloads(makeTrace(), makeCtx());
    if (a === undefined || b === undefined) throw new Error("missing payload");
    const ha = sha256Hex(Buffer.from(cborEncodeReceiptPayload(a)).toString("hex"));
    const hb = sha256Hex(Buffer.from(cborEncodeReceiptPayload(b)).toString("hex"));
    expect(ha).toBe(hb);
  });
});

describe("AI-BOM binding (ADR-0069 D6, WS14-T10)", () => {
  const DIGEST = `sha256:${"c".repeat(64)}`;

  test("aibomDigest in the context lands on parent and children", () => {
    const payloads = buildReceiptPayloads(makeTrace(), makeCtx({ aibomDigest: DIGEST }));
    expect(payloads.length).toBeGreaterThan(1);
    for (const p of payloads) {
      expect(p.aibom_digest).toBe(DIGEST);
    }
  });

  test("without aibomDigest the decoded payload carries no key", () => {
    const plain = buildReceiptPayloads(makeTrace(), makeCtx())[0];
    if (plain === undefined) throw new Error("missing parent payload");
    expect("aibom_digest" in plain).toBe(false);
    // The additive field cannot alter receipts issued without a binding: the
    // encoding of an unbound payload decodes back without the key. Wrapped
    // into a minimal COSE_Sign1 (empty headers, empty signature) so the
    // production decoder is exercised.
    const mapBytes = cborEncodeReceiptPayload(plain);
    const sign1 = cborEncode([
      new Uint8Array(0),
      {},
      mapBytes,
      new Uint8Array(0),
    ] as CborValue[]);
    const decoded = decodeReceiptPayload(sign1);
    expect(decoded).toBeDefined();
    expect("aibom_digest" in (decoded ?? {})).toBe(false);
    expect(decoded?.receipt_id).toBe(plain.receipt_id);
  });

  test("the CBOR encoding carries the key only when bound", () => {
    const withDigest = buildReceiptPayloads(makeTrace(), makeCtx({ aibomDigest: DIGEST }))[0];
    const withoutDigest = buildReceiptPayloads(makeTrace(), makeCtx())[0];
    if (withDigest === undefined || withoutDigest === undefined)
      throw new Error("missing parent payload");
    const encodeKeys = (payload: typeof withDigest): string[] => {
      const decoded = cborDecode(cborEncodeReceiptPayload(payload));
      if (decoded === null || typeof decoded !== "object" || !(decoded instanceof Object))
        throw new Error("not a map");
      return Object.keys(decoded as Record<string, unknown>);
    };
    expect(encodeKeys(withDigest)).toContain("aibom_digest");
    expect(encodeKeys(withoutDigest)).not.toContain("aibom_digest");
  });

  test("signed round-trip: decodeReceiptPayload returns the bound digest", async () => {
    const pair = await crypto.subtle.generateKey("Ed25519", true, [
      "sign",
      "verify",
    ]);
    const [payload] = buildReceiptPayloads(makeTrace(), makeCtx({ aibomDigest: DIGEST }));
    if (payload === undefined) throw new Error("missing payload");
    const signed = await signReceiptPayload(payload, pair.privateKey, "kid-1");
    const decoded = decodeReceiptPayload(signed.coseBytes);
    expect(decoded?.aibom_digest).toBe(DIGEST);
    expect(decoded?.receipt_id).toBe(PARENT_RECEIPT_ID);
  });
});

describe("marker constants", () => {
  test("COMPLIANCE_NONE_MARKER is stable", () => {
    expect(COMPLIANCE_NONE_MARKER).toBe("atf:compliance:none");
  });
});
