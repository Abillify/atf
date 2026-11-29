// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import type { Database } from "../../db/database.js";
import { AssistantMirrorOutboxSweeper } from "../mirror-outbox.js";
import type { WorkspaceTranscriptStore } from "../transcript-store.js";
import type { TranscriptEntry } from "../transcript-store.js";

const row = (payload: unknown): Record<string, unknown> => ({
  id: "11111111-1111-1111-1111-111111111111",
  tenant_id: "tenant",
  user_id: "user",
  assistant_id: "assistant",
  payload,
});

const entry: TranscriptEntry = {
  version: 1,
  id: "evt-1",
  executionId: "run-1",
  conversationId: "chat",
  role: "assistant",
  content: "answer",
  createdAt: "2026-03-01T00:00:00.000Z",
};

/**
 * Minimal Database stub: the sweeper only ever reaches Postgres through
 * `withOperator`, so intercepting that one method is enough to observe both the
 * candidate SELECT and the acknowledgement / retry UPDATEs.
 */
function database(
  candidates: Record<string, unknown>[],
  onQuery: (sql: string, params: unknown[]) => void,
): Database {
  return {
    withOperator: async (fn: (db: { query: (sql: string, params: unknown[]) => Promise<unknown[]> }) => Promise<unknown>) =>
      fn({
        query: async (sql, params) => {
          onQuery(sql, params);
          if (sql.includes("RETURNING o.id")) return candidates;
          if (sql.includes("RETURNING attempts")) return [{ attempts: 1 }];
          return [];
        },
      }),
  } as unknown as Database;
}

describe("AssistantMirrorOutboxSweeper", () => {
  test("unwraps a legacy double-encoded (string) payload and delivers it", async () => {
    const projected: TranscriptEntry[] = [];
    const workspace = {
      appendProjected: async (_scope: unknown, e: TranscriptEntry) => {
        projected.push(e);
      },
    } as unknown as WorkspaceTranscriptStore;

    let acked = false;
    const db = database([row(JSON.stringify(entry))], (sql) => {
      if (sql.includes("SET delivered_at = now()")) acked = true;
    });

    const sweeper = new AssistantMirrorOutboxSweeper(db, workspace);
    await sweeper.sweep();

    expect(projected).toHaveLength(1);
    expect(projected[0]?.conversationId).toBe("chat");
    expect(projected[0]?.content).toBe("answer");
    expect(acked).toBe(true);
  });

  test("still delivers a native jsonb object payload unchanged", async () => {
    const projected: TranscriptEntry[] = [];
    const workspace = {
      appendProjected: async (_scope: unknown, e: TranscriptEntry) => {
        projected.push(e);
      },
    } as unknown as WorkspaceTranscriptStore;

    const db = database([row(entry)], () => undefined);
    await new AssistantMirrorOutboxSweeper(db, workspace).sweep();

    expect(projected).toHaveLength(1);
    expect(projected[0]?.id).toBe("evt-1");
  });

  test("parks a poison row once attempts reach the dead-letter cap", async () => {
    const workspace = {
      appendProjected: async () => {
        throw new Error("boom");
      },
    } as unknown as WorkspaceTranscriptStore;

    let retrySql = "";
    let retryParams: unknown[] = [];
    const db = database([row("{ not json")], (sql, params) => {
      if (sql.includes("RETURNING attempts")) {
        retrySql = sql;
        retryParams = params;
      }
    });

    await new AssistantMirrorOutboxSweeper(db, workspace).sweep();

    // The retry UPDATE must carry a cap and park the row out of the due window
    // at the threshold, instead of leaving it pending forever. Parking (not
    // marking delivered) keeps the failed projection visible as backlog.
    expect(retrySql).toContain("available_at = CASE");
    expect(retrySql).toContain(">= $4::int");
    expect(retrySql).toContain("100 years");
    expect(retrySql).not.toContain("delivered_at = now()");
    expect(retryParams[3]).toBeGreaterThan(0);
  });
});
