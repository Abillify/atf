// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Verifiable answer ("prüfbare Antwort"): everything here runs in the browser
 * with WebCrypto only and trusts nothing the server says about itself.
 *
 * Three checks, each reported separately:
 *
 * 1. **Signature** — the Decision_Receipt is a COSE_Sign1 (Ed25519). It is
 *    verified against the receipt JWKS (`/.well-known/atf-receipt-jwks.json`),
 *    the key selected by the receipt's own `kid`.
 * 2. **Answer** — the answer text the user sees is hashed (SHA-256) and
 *    compared with the signed `response_hash`. A match proves this exact text
 *    is what the governed run produced.
 * 3. **Content** — everything the seal shows (sources, policies, pseudonymised
 *    values, approvals, models) is read from the SIGNED payload decoded out of
 *    the COSE structure, never from the JSON copy next to it.
 *
 * A JWKS fetched from the same server proves integrity, not independence: an
 * operator could re-sign. Pin the JWKS (pass `jwks` from a trusted copy) or
 * compare its `kid` with a witness when that matters; `atf-verify` does the
 * same checks offline.
 */
import {
  base64UrlDecode,
  cborDecode,
  cborDecodeSign1,
  COSE_ALG_EDDSA,
  coseSign1Verify,
  decodeProtectedHeader,
  jwkToEd25519RawKey,
} from "@atf/security-kit/browser";

export const DECISION_RECEIPT_TYPE = "atf.decision-receipt";

export type JwkEntry = JsonWebKey & { kid?: string };

/** What `GET /v1/receipts/:id` returns (only `cose_base64` is trusted). */
export interface ReceiptDocument {
  receipt_id?: string;
  cose_base64: string;
}

export interface SealSource {
  collection: string;
  retrieved: number;
  /** Chunk ids of the retrieved passages (receipts never carry chunk text). */
  chunkIds: string[];
}

export interface SealApproval {
  tool: string | null;
  approved: boolean;
  approver: string | null;
  timedOut: boolean;
}

export interface SealSummary {
  receiptId: string;
  executionId: string;
  flowId: string;
  flowVersion: string | null;
  status: string;
  finishedAt: string;
  models: string[];
  sources: SealSource[];
  piiTokenized: number;
  piiByType: Record<string, number>;
  approvals: SealApproval[];
  toolCalls: number;
  policyHashes: Record<string, string | null>;
  /** Share of answer claims the grounding verifier found supported, 0–1; null without grounding. */
  groundedRatio: number | null;
}

export type SealVerdict = "verified" | "answer-mismatch" | "invalid" | "unverifiable";

export interface SealResult {
  verdict: SealVerdict;
  signatureValid: boolean;
  /** null when no answer text was given. */
  answerMatches: boolean | null;
  kid: string | null;
  error?: string;
  summary?: SealSummary;
}

const toHex = (bytes: ArrayBuffer): string =>
  Array.from(new Uint8Array(bytes), (b) => b.toString(16).padStart(2, "0")).join("");

/** SHA-256 hex of the UTF-8 answer text (the Runtime's `response_hash`). */
export async function sha256Hex(text: string): Promise<string> {
  return toHex(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
}

function selectKey(keys: readonly JwkEntry[], kid: string | null): JwkEntry | undefined {
  if (kid !== null && kid !== "") return keys.find((k) => k.kid === kid);
  return keys.length === 1 ? keys[0] : undefined;
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const num = (v: unknown): number => (typeof v === "number" && Number.isFinite(v) ? v : 0);
const arr = (v: unknown): unknown[] => (Array.isArray(v) ? v : []);
const obj = (v: unknown): Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v) && !(v instanceof Uint8Array)
    ? (v as Record<string, unknown>)
    : {};

/** Builds the display summary from the decoded, signed payload. */
export function summarize(payload: Record<string, unknown>): SealSummary {
  const pii = obj(payload["pii"]);
  const grounding = payload["grounding"];
  const byType: Record<string, number> = {};
  for (const [k, v] of Object.entries(obj(pii["by_type"]))) byType[k] = num(v);
  const policyHashes: Record<string, string | null> = {};
  for (const [k, v] of Object.entries(obj(payload["policy_hashes"]))) policyHashes[k] = str(v);
  return {
    receiptId: str(payload["receipt_id"]) ?? "",
    executionId: str(payload["execution_id"]) ?? "",
    flowId: str(payload["flow_id"]) ?? "",
    flowVersion: str(payload["flow_version"]),
    status: str(payload["status"]) ?? "",
    finishedAt: str(payload["finished_at"]) ?? "",
    models: arr(payload["models"]).map((m) => str(obj(m)["model"]) ?? "").filter((m) => m !== ""),
    sources: arr(payload["retrieval_sources"]).map((s) => {
      const src = obj(s);
      return {
        collection: str(src["collection"]) ?? "",
        retrieved: num(src["retrieved"]),
        chunkIds: arr(src["chunk_ids"]).map((d) => str(d) ?? "").filter((d) => d !== ""),
      };
    }),
    piiTokenized: num(pii["total_tokenized"]),
    piiByType: byType,
    approvals: arr(payload["approvals"]).map((a) => {
      const ap = obj(a);
      return {
        tool: str(ap["tool"]),
        approved: ap["approved"] === true,
        approver: str(ap["approver"]),
        timedOut: ap["timed_out"] === true,
      };
    }),
    toolCalls: arr(payload["tool_calls"]).length,
    policyHashes,
    groundedRatio:
      grounding === null || grounding === undefined || typeof obj(grounding)["supported_ratio"] !== "number"
        ? null
        : num(obj(grounding)["supported_ratio"]),
  };
}

/**
 * Verifies one receipt. `answerText`, when given, must be exactly the text the
 * user was shown (the final response of the run).
 */
export async function verifyAnswerSeal(input: {
  receipt: ReceiptDocument;
  jwks: { keys: readonly JwkEntry[] };
  answerText?: string;
}): Promise<SealResult> {
  let coseBytes: Uint8Array;
  try {
    coseBytes = base64UrlDecode(input.receipt.cose_base64);
  } catch {
    return { verdict: "invalid", signatureValid: false, answerMatches: null, kid: null, error: "receipt is not valid base64url" };
  }
  let kid: string | null = null;
  try {
    const msg = cborDecodeSign1(coseBytes);
    const header = decodeProtectedHeader(msg.protectedBytes);
    kid = header.kid ?? null;
    if (header.alg !== COSE_ALG_EDDSA) {
      return { verdict: "invalid", signatureValid: false, answerMatches: null, kid, error: `unsupported COSE algorithm ${String(header.alg)}` };
    }
    const key = selectKey(input.jwks.keys, kid);
    if (key === undefined) {
      return { verdict: "unverifiable", signatureValid: false, answerMatches: null, kid, error: kid !== null ? `no JWKS key with kid ${kid}` : "receipt has no kid and the JWKS holds several keys" };
    }
    const signatureValid = await coseSign1Verify(msg, jwkToEd25519RawKey(key));
    if (!signatureValid) {
      return { verdict: "invalid", signatureValid: false, answerMatches: null, kid, error: "signature does not verify" };
    }
    const payload = obj(cborDecode(msg.payload));
    if (payload["typ"] !== DECISION_RECEIPT_TYPE) {
      return { verdict: "invalid", signatureValid: true, answerMatches: null, kid, error: "signed payload is not a decision receipt" };
    }
    const summary = summarize(payload);
    let answerMatches: boolean | null = null;
    if (input.answerText !== undefined) {
      const expected = str(payload["response_hash"]) ?? "";
      answerMatches = expected !== "" && (await sha256Hex(input.answerText)) === expected;
    }
    return {
      verdict: answerMatches === false ? "answer-mismatch" : "verified",
      signatureValid: true,
      answerMatches,
      kid,
      summary,
    };
  } catch (err) {
    return { verdict: "invalid", signatureValid: false, answerMatches: null, kid, error: err instanceof Error ? err.message : "receipt could not be decoded" };
  }
}
