// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision_Receipt routes (Req 15.4).
 *
 *   GET /v1/receipts?execution_id — all receipts for one execution (Req 15.7)
 *   GET /v1/receipts/:id          — one signed receipt (COSE_Sign1 + payload)
 *   GET /v1/receipts/:id/proof    — Merkle inclusion proof + signed tree head
 *                                   (`?tree_size=` for an earlier sealed head)
 *   GET /v1/receipts/:id/scitt    — the receipt as RFC 9943 Transparent Statement
 *   GET /v1/receipts/:id/agent-receipts — the tool calls of an execution as a
 *                                   chain in an IETF draft's format (ADR 0081)
 *   GET /v1/transparency/head        — latest signed tree head
 *   GET /v1/transparency/consistency — proof that the log only grew (witnesses)
 *
 * The `/v1/*` routes sit behind the runtime auth middleware; access is
 * tenant-scoped: a receipt is only returned when its `tenant_id` matches the
 * verified tenant of the caller (404 otherwise — an unknown id and a foreign
 * receipt are indistinguishable on purpose).
 *
 * The public JWKS lives in `receipt-jwks.ts` (unauthenticated, mirrors
 * `transaction-jwks.ts`).
 */

import { Hono } from "hono";
import { base64UrlEncode, cborDecodeSign1 } from "@atf/security-kit";
import type { AuthContext, AuthPrincipal } from "../middleware/auth.js";
import { AUTH_PRINCIPAL_KEY } from "../middleware/auth.js";
import {
  AGENT_RECEIPT_FORMATS,
  exportAgentReceipts,
} from "../receipts/agent-receipts.js";
import type { ReceiptSigningKey } from "../receipts/signing-key.js";
import { STATEMENT_MEDIA_TYPE, transparentStatement, type LogSigner } from "../receipts/scitt.js";
import { decodeReceiptPayload } from "../receipts/receipt-builder.js";
import type { ReceiptSaltStore } from "../receipts/commitments.js";
import type { ReceiptStore } from "../receipts/receipt-store.js";
import {
  decodeTreeHead,
  isAuditAnchorEntry,
  type InclusionProofResult,
  type SignedTreeHead,
  type TransparencyLog,
} from "../receipts/transparency-log.js";
import type { SignedDecisionReceipt } from "../receipts/types.js";

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function error(message: string, type = "invalid_request_error") {
  return { error: { message, type } };
}

/** Verified tenant of the caller, or undefined when the token carries none. */
function principalTenant(
  principal: AuthPrincipal | undefined,
): string | undefined {
  if (principal?.verified !== true) return undefined;
  const tenant = principal.tenantId?.trim();
  return tenant !== undefined && tenant !== "" ? tenant : undefined;
}

/**
 * The wire form of a sealed head. `timestamps` appears only when the head
 * carries RFC 3161 tokens (ADR 0068) — without `TSA_URLS` the
 * response is byte-identical to an untimestamped deployment (ADR 0068).
 * `anchor_count` appears only once the tree actually contains audit-anchor
 * entries, so a receipts-only tree answers exactly as before.
 */
function jsonTreeHead(head: SignedTreeHead, anchorCount = 0) {
  return {
    tree_size: head.treeSize,
    cose_base64: base64UrlEncode(head.coseBytes),
    ...(anchorCount > 0 ? { anchor_count: anchorCount } : {}),
    ...(head.timestamps !== undefined
      ? {
          timestamps: head.timestamps.map((t) => ({
            token_base64: t.token,
            tsa_url: t.tsaUrl,
            stamped_at: t.stampedAt,
          })),
        }
      : {}),
  };
}

/** A sealed tree head that covers the receipt, and its proof against it. */
async function proven(
  log: TransparencyLog,
  receiptId: string,
  wanted: string | undefined,
): Promise<{ head: SignedTreeHead; proof: InclusionProofResult } | { missing: string }> {
  const entry = log.entryByReceiptId(receiptId);
  // The receipt is live in this replica's store but was never appended to
  // the log (append failed at issuance) — no honest proof exists.
  if (entry === undefined) return { missing: "This receipt is not part of the transparency log." };
  let head = log.latestTreeHead();
  if (wanted !== undefined) {
    // The head a witness has signed, rather than the latest one.
    head = log.treeHeads().find((h) => String(h.treeSize) === wanted);
    if (head === undefined || head.treeSize <= entry.seq)
      return { missing: "No sealed tree head of this size covers the receipt." };
  } else if (head === undefined || head.treeSize <= entry.seq) {
    head = await log.sealTreeHead();
  }
  const proof = await log.proofForReceipt(receiptId, head.treeSize);
  return proof === undefined ? { missing: "No inclusion proof available yet." } : { head, proof };
}

export interface ReceiptsRouterDeps {
  receiptStore: ReceiptStore;
  /** Absent when the transparency log is unavailable — proofs return 503. */
  transparencyLog?: TransparencyLog;
  /** Salts of the receipts' commitments; erased independently of them. */
  saltStore?: ReceiptSaltStore;
  /** What the log signs its root with, for `/scitt`. */
  logSigners?: readonly LogSigner[];
  /** Signs `/agent-receipts`. */
  signingKey?: ReceiptSigningKey;
}

/**
 * Tenant-scoped receipt retrieval. The COSE bytes are the authoritative
 * artifact (the payload JSON is a convenience view — verifiers must check the
 * signature over `cose_base64`, not trust this JSON echo).
 */
export function createReceiptsRouter(deps: ReceiptsRouterDeps): Hono<AuthContext> {
  const router = new Hono<AuthContext>();
  const { receiptStore, transparencyLog, saltStore, logSigners = [], signingKey } = deps;

  /** Present until retention or an erasure request removed it. */
  async function disclosureOf(executionId: string) {
    const disclosure = await saltStore?.get(executionId).catch(() => undefined);
    return disclosure === undefined ? {} : { disclosure };
  }

  /**
   * Resolve one receipt: the bounded in-memory store first, then the
   * transparency log (rebuilt from the durable `receipt_log` at startup), so
   * a receipt stays retrievable after it was evicted from the store or the
   * replica restarted (Req 15.4). The caller applies the same tenant check
   * to both sources.
   */
  async function resolveReceipt(
    receiptId: string,
  ): Promise<SignedDecisionReceipt | undefined> {
    // Audit-chain anchor entries (ADR 0068 (b)) live in the same log under a
    // reserved id namespace; the receipt API resolves only plain ids.
    if (isAuditAnchorEntry(receiptId)) return undefined;
    const live = receiptStore.get(receiptId);
    if (live !== undefined) return live;
    if (transparencyLog?.entryByReceiptId(receiptId) === undefined) return undefined;
    const coseBytes = await transparencyLog.receiptBytes(receiptId);
    if (coseBytes === undefined) return undefined;
    const payload = decodeReceiptPayload(coseBytes);
    if (payload === undefined || payload.receipt_id !== receiptId) return undefined;
    return { payload, coseBytes };
  }

  /**
   * {@link resolveReceipt}, but when this replica has not seen the receipt it
   * first catches up with the shared log (ADR 0039): a receipt issued on
   * another replica is then readable and provable here too. Refresh errors
   * fall through to "not found" rather than a 500 — the local answer is
   * still correct for every receipt this replica knows.
   */
  async function resolveShared(
    receiptId: string,
  ): Promise<SignedDecisionReceipt | undefined> {
    const local = await resolveReceipt(receiptId);
    if (local !== undefined || transparencyLog?.refresh === undefined) return local;
    try {
      await transparencyLog.refresh();
    } catch {
      return undefined;
    }
    return resolveReceipt(receiptId);
  }

  // Collection view for the trace viewer (Req 15.7): every receipt issued for
  // one execution, parent receipt first. Tenant-scoped like the single-read.
  router.get("/v1/receipts", async (ctx) => {
    const tenant = principalTenant(ctx.get(AUTH_PRINCIPAL_KEY));
    if (tenant === undefined) {
      return ctx.json(
        error(
          "A verified tenant scope is required to read receipts.",
          "authentication_error",
        ),
        401,
      );
    }
    const executionId = ctx.req.query("execution_id")?.trim();
    if (executionId === undefined || executionId === "") {
      return ctx.json(
        error("The query parameter execution_id is required.", "invalid_request_error"),
        400,
      );
    }
    const receipts = receiptStore
      .byExecution(executionId)
      .filter((r) => r.payload.tenant_id === tenant)
      .map((r) => ({
        receipt_id: r.payload.receipt_id,
        kind: r.payload.kind,
        cose_base64: base64UrlEncode(r.coseBytes),
        payload: r.payload,
      }));
    return ctx.json({
      execution_id: executionId,
      receipts,
      ...(receipts.length > 0 ? await disclosureOf(executionId) : {}),
    });
  });

  router.get("/v1/receipts/:id", async (ctx) => {
    const tenant = principalTenant(ctx.get(AUTH_PRINCIPAL_KEY));
    if (tenant === undefined) {
      return ctx.json(
        error(
          "A verified tenant scope is required to read receipts.",
          "authentication_error",
        ),
        401,
      );
    }
    const receipt = await resolveShared(ctx.req.param("id"));
    if (receipt === undefined || receipt.payload.tenant_id !== tenant) {
      return ctx.json(error("Receipt not found.", "not_found_error"), 404);
    }
    return ctx.json({
      receipt_id: receipt.payload.receipt_id,
      cose_base64: base64UrlEncode(receipt.coseBytes),
      payload: receipt.payload,
      ...(await disclosureOf(receipt.payload.execution_id)),
    });
  });

  // RFC-6962 inclusion proof for one receipt, anchored at a signed tree head.
  // When no sealed head covers the entry yet, seal the current tree on demand
  // so the proof is always verifiable offline against the JWKS key.
  router.get("/v1/receipts/:id/:form{proof|scitt}", async (ctx) => {
    const tenant = principalTenant(ctx.get(AUTH_PRINCIPAL_KEY));
    if (tenant === undefined) {
      return ctx.json(
        error(
          "A verified tenant scope is required to read receipts.",
          "authentication_error",
        ),
        401,
      );
    }
    const receipt = await resolveShared(ctx.req.param("id"));
    if (receipt === undefined || receipt.payload.tenant_id !== tenant) {
      return ctx.json(error("Receipt not found.", "not_found_error"), 404);
    }
    const scitt = ctx.req.param("form") === "scitt";
    if (transparencyLog === undefined || (scitt && logSigners.length === 0)) {
      return ctx.json(
        error(
          "The transparency log is not available on this replica.",
          "service_unavailable_error",
        ),
        503,
      );
    }
    const found = await proven(
      transparencyLog,
      receipt.payload.receipt_id,
      ctx.req.query("tree_size"),
    );
    if ("missing" in found) {
      return ctx.json(error(found.missing, "not_found_error"), 404);
    }
    const { head, proof } = found;
    if (scitt) {
      const statement = await transparentStatement(
        receipt.coseBytes,
        receipt.payload.execution_id,
        decodeTreeHead(cborDecodeSign1(head.coseBytes).payload).rootHash,
        proof,
        logSigners,
      );
      return ctx.body(statement.slice(), 200, { "Content-Type": STATEMENT_MEDIA_TYPE });
    }
    return ctx.json({
      receipt_id: receipt.payload.receipt_id,
      proof: {
        leaf_index: proof.leafIndex,
        tree_size: proof.treeSize,
        node_hashes: proof.nodeHashes,
      },
      tree_head: jsonTreeHead(head, transparencyLog.anchorCount()),
    });
  });

  // The chain is derived from the stored receipt and signed on request. The
  // signature is deterministic, so every request returns the same bytes.
  router.get("/v1/receipts/:id/agent-receipts", async (ctx) => {
    const tenant = principalTenant(ctx.get(AUTH_PRINCIPAL_KEY));
    if (tenant === undefined) {
      return ctx.json(
        error("A verified tenant scope is required to read receipts.", "authentication_error"),
        401,
      );
    }
    const format = AGENT_RECEIPT_FORMATS.find((f) => f === (ctx.req.query("format") ?? "noa"));
    if (format === undefined) {
      return ctx.json(error(`format must be one of ${AGENT_RECEIPT_FORMATS.join(", ")}.`), 400);
    }
    const receipt = await resolveShared(ctx.req.param("id"));
    if (receipt === undefined || receipt.payload.tenant_id !== tenant) {
      return ctx.json(error("Receipt not found.", "not_found_error"), 404);
    }
    const { parent_receipt_id: parent, tool_calls: calls } = receipt.payload;
    if (parent !== null) {
      return ctx.json(error(`Tool calls are chained per execution; use receipt ${parent}.`), 400);
    }
    if (calls.length === 0) {
      return ctx.json(error("This execution made no tool call.", "not_found_error"), 404);
    }
    if (signingKey === undefined) {
      return ctx.json(error("No receipt signing key is configured.", "service_unavailable_error"), 503);
    }
    return ctx.json(await exportAgentReceipts(receipt.payload, format, signingKey));
  });

  // What a witness needs. Size and root hash of the log, no receipt content.
  router.get("/v1/transparency/:what{head|consistency}", async (ctx) => {
    if (principalTenant(ctx.get(AUTH_PRINCIPAL_KEY)) === undefined) {
      return ctx.json(
        error("A verified tenant scope is required.", "authentication_error"),
        401,
      );
    }
    if (transparencyLog === undefined) {
      return ctx.json(
        error("The transparency log is not available.", "service_unavailable_error"),
        503,
      );
    }
    await transparencyLog.refresh?.();
    if (ctx.req.param("what") === "head") {
      const head = transparencyLog.latestTreeHead();
      if (head === undefined) {
        return ctx.json(error("No tree head has been sealed yet.", "not_found_error"), 404);
      }
      return ctx.json(jsonTreeHead(head, transparencyLog.anchorCount()));
    }
    const first = Number(ctx.req.query("first"));
    const second = Number(ctx.req.query("second"));
    const nodes = await transparencyLog.consistency(first, second);
    if (nodes === undefined) {
      return ctx.json(
        error("first and second must be tree sizes of this log, first <= second."),
        400,
      );
    }
    return ctx.json({ first, second, node_hashes: nodes });
  });

  return router;
}
