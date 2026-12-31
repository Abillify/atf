// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { describe, expect, test } from "bun:test";
import {
  base64UrlEncode,
  cborEncode,
  cborEncodeSign1,
  coseSign1,
  ed25519RawKeyToJwk,
  type CborValue,
} from "@atf/security-kit/browser";
import { sha256Hex, verifyAnswerSeal } from "../src/index.ts";

const ANSWER = "The handbook allows remote work two days a week [1].";

async function fixture(over: Record<string, CborValue> = {}) {
  const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey));
  const kid = "receipt-key-1";
  const payload: Record<string, CborValue> = {
    receipt_id: "rcpt_1",
    typ: "atf.decision-receipt",
    version: 1,
    execution_id: "exec_1",
    flow_id: "support-assistant",
    flow_version: "1.2.0",
    status: "completed",
    tenant_id: "acme",
    models: [{ model: "gpt-x", provider: "openai" }],
    pii: { total_tokenized: 2, by_type: { email: 1, iban: 1 }, by_detector: { regex: 2 } },
    retrieval_sources: [{ collection: "handbook", retrieved: 3, chunk_ids: ["c1", "c2", "c3"], revision_ids: [] }],
    approvals: [{ id: "a1", approved: false, tool: "crm/send_email", approver: null, evidence_hash: "x", timed_out: true }],
    tool_calls: [],
    policy_hashes: { tool_authz: "abc", compliance: "def", prompt_template: null },
    finished_at: "2026-12-30T10:00:00Z",
    response_hash: await sha256Hex(ANSWER),
    grounding: { supported_ratio: 0.75, claims: [] },
    ...over,
  };
  const msg = await coseSign1(pair.privateKey, cborEncode(payload), { kid, kidAsBytes: true });
  return {
    receipt: { receipt_id: "rcpt_1", cose_base64: base64UrlEncode(cborEncodeSign1(msg)) },
    jwks: { keys: [ed25519RawKeyToJwk(raw, kid)] },
    msg,
    pair,
  };
}

describe("verifyAnswerSeal", () => {
  test("a genuine receipt and the exact answer text verify", async () => {
    const f = await fixture();
    const r = await verifyAnswerSeal({ receipt: f.receipt, jwks: f.jwks, answerText: ANSWER });
    expect(r.verdict).toBe("verified");
    expect(r.answerMatches).toBe(true);
    expect(r.summary?.sources[0]?.chunkIds).toEqual(["c1", "c2", "c3"]);
    expect(r.summary?.piiTokenized).toBe(2);
    expect(r.summary?.approvals[0]).toEqual({ tool: "crm/send_email", approved: false, approver: null, timedOut: true });
    expect(r.summary?.groundedRatio).toBe(0.75);
  });

  test("an edited answer text is reported as a mismatch", async () => {
    const f = await fixture();
    const r = await verifyAnswerSeal({ receipt: f.receipt, jwks: f.jwks, answerText: `${ANSWER} Also on weekends.` });
    expect(r.verdict).toBe("answer-mismatch");
    expect(r.signatureValid).toBe(true);
  });

  test("a tampered payload fails the signature", async () => {
    const f = await fixture();
    const tampered = { ...f.msg, payload: cborEncode({ typ: "atf.decision-receipt", receipt_id: "rcpt_1", flow_id: "other" }) };
    const r = await verifyAnswerSeal({ receipt: { cose_base64: base64UrlEncode(cborEncodeSign1(tampered)) }, jwks: f.jwks });
    expect(r.verdict).toBe("invalid");
  });

  test("a key from another JWKS cannot verify it", async () => {
    const f = await fixture();
    const other = await fixture();
    expect((await verifyAnswerSeal({ receipt: f.receipt, jwks: other.jwks })).verdict).toBe("invalid");
    expect((await verifyAnswerSeal({ receipt: f.receipt, jwks: { keys: [] } })).verdict).toBe("unverifiable");
  });

  test("a signed document that is not a decision receipt is rejected", async () => {
    const f = await fixture({ typ: "atf.something-else" });
    expect((await verifyAnswerSeal({ receipt: f.receipt, jwks: f.jwks })).verdict).toBe("invalid");
  });

  test("garbage input is invalid, not an exception", async () => {
    const f = await fixture();
    expect((await verifyAnswerSeal({ receipt: { cose_base64: "%%%" }, jwks: f.jwks })).verdict).toBe("invalid");
    expect((await verifyAnswerSeal({ receipt: { cose_base64: "AAAA" }, jwks: f.jwks })).verdict).toBe("invalid");
  });

  test("without answer text the text check is skipped, not passed", async () => {
    const f = await fixture();
    const r = await verifyAnswerSeal({ receipt: f.receipt, jwks: f.jwks });
    expect(r.verdict).toBe("verified");
    expect(r.answerMatches).toBeNull();
  });
});
