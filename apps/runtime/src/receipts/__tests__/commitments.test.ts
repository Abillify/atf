// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { createDatabase } from "../../db/database.js";
import { MIGRATIONS } from "../../db/migrations.js";
import { receiptSaltRetentionTarget } from "../../observability/retention-db-targets.js";
import {
  commitReceiptPayload,
  InMemoryReceiptSaltStore,
  newReceiptSalt,
  PostgresReceiptSaltStore,
  receiptCommitment,
} from "../commitments.js";
import { cborEncodeReceiptPayload } from "../receipt-builder.js";
import type { DecisionReceiptPayload } from "../types.js";

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");
const payload = {
  receipt_id: "r", typ: "atf.decision-receipt", version: 1, kind: "chat_completion",
  parent_receipt_id: null, execution_id: "e", tenant_id: "t", flow_id: "f",
  flow_version: null, status: "completed",
  policy_hashes: { prompt_template: null, tool_authz: "x", compliance: "y" },
  models: [], pii: null, retrieval_sources: [],
  approvals: [{ id: "a", approved: true, tool: "t/x", approver: "Jane Doe", evidence_hash: sha("ev") }],
  tool_calls: [{ id: "c", name: "t/x", node_id: "n", argument_hash: sha("yes"), result_hash: "", is_error: false, called_at: "" }],
  cost: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, usd: 0 },
  started_at: "", finished_at: "", response_hash: sha("ok"),
  grounding: {
    verifier: { kind: "nli", model: "m" }, supported_ratio: 1,
    claims: [{ claim_hash: sha("c"), verdict: "supported", score: 1, evidence_hash: sha("p"),
      evidence_ref: { source: "Dismissal John Smith.pdf", document_id: "d", chunk_id: "k", char_start: 0, char_end: 1 } }],
  },
  information_flow: [{ tool_ref: "t/x", node_id: "n", args: [{ arg: "to", origin: "untrusted", sources_hashes: [sha("s")], decision: "denied", rule: "r1" }] }],
} as unknown as DecisionReceiptPayload;

describe("receipt commitments", () => {
  test("no name and no guessable hash is left in the signed bytes", () => {
    const salt = newReceiptSalt();
    const { payload: sealed, names } = commitReceiptPayload(payload, salt);
    const text = Buffer.from(cborEncodeReceiptPayload(sealed)).toString("latin1");
    for (const secret of ["Jane Doe", "John Smith", ...["yes", "ok", "ev", "c", "p", "s"].map(sha)]) {
      expect(text).not.toContain(secret);
    }
    expect(text).not.toContain(salt);
    expect(sealed.tool_calls[0]?.result_hash).toBe("");
    // With the salt, the content can still be checked.
    expect(sealed.response_hash).toBe(receiptCommitment(salt, sha("ok")));
    expect(names[sealed.approvals[0]?.approver ?? ""]).toBe("Jane Doe");
  });

  test("the in-memory store is bounded", async () => {
    const store = new InMemoryReceiptSaltStore(1);
    for (const id of ["a", "b"])
      await store.put({ executionId: id, tenantId: null, subjects: [], disclosure: { salt: id, names: {} } });
    expect(await store.get("a")).toBeUndefined();
    expect((await store.get("b"))?.salt).toBe("b");
  });
});

const PG_URL = process.env["TEST_POSTGRES_URL"];
describe.skipIf(PG_URL === undefined || PG_URL === "")("receipt_salts (real Postgres)", () => {
  let cleanup: (() => Promise<void>) | undefined;
  afterAll(async () => cleanup?.());

  test("erasing a person removes what makes their receipts readable", async () => {
    const db = await createDatabase(PG_URL ?? "");
    if (db === undefined) throw new Error("no database");
    cleanup = async () => {
      await db.query(`DROP TABLE IF EXISTS receipt_salts`);
      await db.close();
    };
    await db.query(`DROP TABLE IF EXISTS receipt_salts`);
    for (const sql of MIGRATIONS.find((m) => m.version === 60)?.statements ?? []) await db.query(sql);
    const store = new PostgresReceiptSaltStore(db);
    const disclosure = { salt: "00", names: { x: "jane" } };
    await store.put({ executionId: "e1", tenantId: "t1", subjects: ["jane"], disclosure });
    await store.put({ executionId: "e2", tenantId: "t1", subjects: ["bob", "jane"], disclosure });
    await store.put({ executionId: "e3", tenantId: "t2", subjects: ["jane"], disclosure });
    await store.put({ executionId: "e4", tenantId: "t1", subjects: ["bob"], disclosure });
    expect(await store.get("e1")).toEqual(disclosure);
    const target = receiptSaltRetentionTarget(db);
    expect(await target.eraseSubject?.({ tenantId: "t1", userId: "x", userAliases: ["jane"] })).toBe(2);
    expect(await store.get("e1")).toBeUndefined();
    expect(await store.get("e3")).toEqual(disclosure);
    expect(await target.eraseSubject?.({ tenantId: "t1" })).toBe(1);
    expect(await target.purgeOlderThan?.(new Date(Date.now() + 60_000).toISOString())).toBe(1);
  });
});
