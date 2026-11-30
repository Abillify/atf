// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, test, expect } from "bun:test";
import {
  clientToolResultFailed,
  journalClientToolDispatch,
  settleClientToolResults,
  trailingToolResults,
  type ClientToolJournalBinding,
} from "../handlers/client-tool-journal.js";

type Row = { tool: string; status: string; result?: unknown; error?: unknown };

function fakeBinding(): { binding: ClientToolJournalBinding; rows: Map<string, Row> } {
  const rows = new Map<string, Row>();
  const journal = {
    beforeTool: async (p: { toolCallId: string; tool: string }) => {
      rows.set(p.toolCallId, { tool: p.tool, status: "pending" });
      return { operationId: "op" };
    },
    completeTool: async (p: { toolCallId: string; succeeded: boolean; result?: unknown; error?: unknown }) => {
      const row = rows.get(p.toolCallId);
      if (row === undefined || row.status !== "pending") throw new Error("conflict");
      row.status = p.succeeded ? "completed" : "failed";
      row.result = p.result;
      row.error = p.error;
    },
  };
  return {
    rows,
    binding: {
      journal: journal as unknown as ClientToolJournalBinding["journal"],
      scope: { tenantId: "t", userId: "u", assistantId: "a" } as ClientToolJournalBinding["scope"],
      conversationId: "c",
      executionId: "00000000-0000-4000-8000-000000000001",
    },
  };
}

const msg = (type: string, extra: Record<string, unknown> = {}) => ({
  _getType: () => type,
  content: "",
  ...extra,
});

describe("client tool journal (N-30)", () => {
  test("dispatch records a pending client row; the next request settles it", async () => {
    const { binding, rows } = fakeBinding();
    await journalClientToolDispatch(binding, "call_1", "navigate_to_page", { page: "case" });
    await journalClientToolDispatch(binding, "call_2", "filter_list", { page: "case", term: "x" });
    expect(rows.get("client:call_1")).toMatchObject({ tool: "client/navigate_to_page", status: "pending" });

    const n = await settleClientToolResults(binding, [
      { toolCallId: "call_1", content: '{"ok":true,"page":"case"}' },
      { toolCallId: "call_2", content: '{"ok":false,"code":"no_matches"}' },
      { toolCallId: "server-call", content: "{}" },
    ]);
    expect(n).toBe(2);
    expect(rows.get("client:call_1")?.status).toBe("completed");
    expect(rows.get("client:call_2")?.status).toBe("failed");
    // Settling twice is a silent no-op.
    expect(await settleClientToolResults(binding, [{ toolCallId: "call_1", content: "{}" }])).toBe(0);
  });

  test("failure detection", () => {
    expect(clientToolResultFailed('{"ok":false,"error":"x"}')).toBe(true);
    expect(clientToolResultFailed({ isError: true })).toBe(true);
    expect(clientToolResultFailed('{"ok":true}')).toBe(false);
    expect(clientToolResultFailed("plain text")).toBe(false);
  });

  test("trailing results span the last two user messages (free-text clarify answer)", () => {
    const res = trailingToolResults([
      msg("human"),
      msg("tool", { tool_call_id: "old" }),
      msg("human"),
      msg("ai"),
      msg("tool", { tool_call_id: "clarify" }),
      msg("human"),
      msg("tool", { tool_call_id: "nav" }),
    ]);
    expect(res.map((r) => r.toolCallId)).toEqual(["clarify", "nav"]);
  });

  test("no binding → no-op", async () => {
    await journalClientToolDispatch(undefined, "x", "y", {});
    expect(await settleClientToolResults(undefined, [{ toolCallId: "x", content: "" }])).toBe(0);
  });
});
