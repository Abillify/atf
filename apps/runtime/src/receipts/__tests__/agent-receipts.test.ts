// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import {
  type Json,
  keyringFromJwks,
  verifyActaSequence,
  verifyChain,
  verifyReceipt,
} from "@atf/agent-receipts";
import { isRefusedToolOutput } from "../../graph/message-mapping.js";
import type { DebugTrace } from "../../types/debug-trace.js";
import { exportAgentReceipts } from "../agent-receipts.js";
import { commitReceiptPayload, newReceiptSalt } from "../commitments.js";
import { buildReceiptPayloads } from "../receipt-builder.js";
import { parseReceiptSigningKey } from "../signing-key.js";

const key = await parseReceiptSigningKey(Buffer.alloc(32, 7).toString("base64"));
const keys = await keyringFromJwks({ keys: [{ ...key.jwk, kid: key.kid }] });

const call = (id: string, name: string, rest: object) => ({
  id,
  name,
  arguments: { secret: "do not leak" },
  result: { ok: true },
  is_error: false,
  called_at: "2026-01-01T00:00:00.500Z",
  ...rest,
});
const trace = {
  execution_id: "exec-1",
  flow_id: "flows/M\u0075\u0308ller",
  status: "completed",
  started_at: "2026-01-01T00:00:00.000Z",
  finished_at: "2026-01-01T00:00:01.000Z",
  context: {},
  input_messages: [],
  nodes: [
    {
      node_id: "n",
      node_type: "llm",
      status: "completed",
      started_at: "2026-01-01T00:00:00.000Z",
      tool_calls: [
        call("1", "retrieval/docs", { result: { chunks: [] } }),
        call("2", "mail/send", {}),
        call("3", "mail/send", { is_error: true }),
        call("4", "bank/transfer", { is_error: true, refused: true }),
        call("5", "crm/read", { result: null }),
      ],
    },
  ],
  usage: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 },
  errors: [],
  final_response: "",
} as unknown as DebugTrace;

const [parent] = buildReceiptPayloads(trace, {
  receiptId: "11111111-1111-1111-1111-111111111111",
  tenantId: "t1",
  promptTemplateHash: null,
  toolAuthzHash: "ab",
  complianceHash: "atf:compliance:none",
  piiSummary: undefined,
  approvals: [],
});
if (parent === undefined) throw new Error("no receipt");
const { payload } = commitReceiptPayload(parent, newReceiptSalt());

describe("agent receipts of an execution", () => {
  it("noa: a chain with a checkpoint, and as signed statements", async () => {
    const result = await exportAgentReceipts(payload, "noa", key);
    if (result.format !== "noa") throw new Error("wrong format");
    const receipts = result.receipts as unknown as Json[];
    const report = await verifyChain(receipts, { keys, checkpoint: result.checkpoint as unknown as Json });
    expect(report).toMatchObject({ outcome: "valid", conditions: [], tail: { result: "consistent" } });
    expect(result.receipts.map((r) => r.governance.verdict)).toEqual([
      "EXECUTED",
      "EXECUTED",
      "FAILED",
      "BLOCKED",
      "ALLOWED",
    ]);
    expect(result.receipts[0]?.action).toMatchObject({ riskClass: "LOW", canonical: "atf.retrieval" });
    expect(result.receipts[1]?.action.paramsHash).toStartWith("hmac-sha256:");
    for (const statement of result.statements_base64) {
      const { outcome, envelope } = await verifyReceipt(Uint8Array.fromBase64(statement), { keys });
      expect([outcome, envelope?.statement.wellFormed]).toEqual(["valid", true]);
    }
    expect(JSON.stringify(result)).not.toContain("do not leak");
    // Asked again, the export is the same.
    expect(await exportAgentReceipts(payload, "noa", key)).toEqual(result);
  });

  it("acta: linked decisions", async () => {
    const { receipts } = await exportAgentReceipts(payload, "acta", key);
    const report = await verifyActaSequence(receipts as unknown as Json[], { keys });
    expect(report).toMatchObject({ outcome: "valid", breaks: [] });
    expect(report.chains.length).toBe(1);
    expect(report.receipts.map((r) => r.payload?.decision)).toEqual(["allow", "allow", "allow", "deny", "allow"]);
    expect(report.receipts.flatMap((r) => r.conformance)).toEqual([]);
  });
});

describe("refused tool calls", () => {
  it("only the platform can say that a call was refused", () => {
    expect(isRefusedToolOutput({ isError: true, error: "policy_denied" })).toBe(true);
    expect(isRefusedToolOutput({ isError: true, error: "external_guardrail_blocked", notExecuted: true })).toBe(true);
    // A tool server's result carries content; this one ran.
    expect(isRefusedToolOutput({ isError: true, error: "policy_denied", content: [] })).toBe(false);
    expect(isRefusedToolOutput({ isError: true, error: "external_guardrail_blocked" })).toBe(false);
    expect(isRefusedToolOutput("policy_denied")).toBe(false);
  });
});
