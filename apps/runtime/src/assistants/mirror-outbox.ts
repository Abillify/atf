// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import crypto from "node:crypto";
import type { Database } from "../db/database.js";
import type { Logger } from "../observability/logger.js";
import type { AssistantScope } from "./types.js";
import type { TranscriptEntry } from "./transcript-store.js";
import type { WorkspaceTranscriptStore } from "./transcript-store.js";

interface OutboxRow {
  id: string;
  tenant_id: string;
  user_id: string;
  assistant_id: string;
  // Typed as the entry, but legacy rows (written before the enqueue used a
  // native jsonb bind) stored the entry double-encoded, so the driver hands
  // back a JSON string here. `normalizePayload` unwraps that.
  payload: TranscriptEntry | string;
}

/**
 * Attempts after which a failing row is parked out of the due window instead of
 * being retried forever. Without a cap a single poison row (e.g. a legacy
 * double-encoded payload that predates the unwrap below) is retried on every
 * sweep for the life of the deployment, flooding the logs and the retry
 * backoff. 25 attempts already spans hours under the exponential schedule.
 */
const MAX_DELIVERY_ATTEMPTS = 25;

/**
 * Returns the transcript entry regardless of whether the stored payload is a
 * jsonb object (current writes) or a double-encoded JSON string (legacy rows).
 * Throws on unparseable payloads so the caller's retry/parking path runs.
 */
function normalizePayload(raw: TranscriptEntry | string): TranscriptEntry {
  if (typeof raw !== "string") return raw;
  return JSON.parse(raw) as TranscriptEntry;
}

/**
 * Delivers the optional workspace JSONL projection after the authoritative
 * Postgres commit. A lease makes concurrent sweepers safe; appendProjected is
 * event-id idempotent, so a crash after file write and before acknowledgement is
 * reconciled by the next sweep.
 */
export class AssistantMirrorOutboxSweeper {
  constructor(private readonly db: Database, private readonly workspace: WorkspaceTranscriptStore, private readonly logger?: Logger) {}

  async sweep(limit = 50, leaseMs = 60_000): Promise<number> {
    const owner = crypto.randomUUID();
    const rows = await this.db.withOperator((db) => db.query<OutboxRow>(
      `WITH candidates AS (
         SELECT id FROM assistant_mirror_outbox
          WHERE delivered_at IS NULL AND available_at <= now()
            AND (lease_expires_at IS NULL OR lease_expires_at <= now())
          ORDER BY available_at ASC LIMIT $1 FOR UPDATE SKIP LOCKED
       )
       UPDATE assistant_mirror_outbox o SET lease_owner = $2,
         lease_expires_at = now() + ($3::bigint * interval '1 millisecond')
       FROM candidates WHERE o.id = candidates.id
       RETURNING o.id, o.tenant_id, o.user_id, o.assistant_id, o.payload`,
      [Math.min(Math.max(limit, 1), 200), owner, Math.min(Math.max(leaseMs, 1_000), 15 * 60_000)],
    ));
    for (const row of rows) {
      const scope: AssistantScope = { tenantId: row.tenant_id, userId: row.user_id, assistantId: row.assistant_id };
      try {
        await this.workspace.appendProjected(scope, normalizePayload(row.payload));
        await this.db.withOperator((db) => db.query(
          `UPDATE assistant_mirror_outbox SET delivered_at = now(), lease_owner = NULL, lease_expires_at = NULL
            WHERE id = $1::uuid AND lease_owner = $2`, [row.id, owner],
        ));
      } catch (error) {
        // Park a row that keeps failing instead of retrying it forever. The row
        // is pushed out of the due window rather than marked delivered: the
        // projection genuinely never happened, so it must stay visible as an
        // undelivered backlog entry, and a later fix can still release it.
        const attempts = await this.db.withOperator((db) => db.query<{ attempts: number }>(
          `UPDATE assistant_mirror_outbox SET attempts = attempts + 1, last_error = $3,
             available_at = CASE WHEN attempts + 1 >= $4::int
               THEN now() + interval '100 years'
               ELSE now() + (LEAST(3600, 2 ^ LEAST(attempts, 10)) * interval '1 second')
             END,
             lease_owner = NULL, lease_expires_at = NULL
           WHERE id = $1::uuid AND lease_owner = $2 RETURNING attempts`,
          [row.id, owner, error instanceof Error ? error.message : String(error), MAX_DELIVERY_ATTEMPTS],
        ));
        this.logger?.warn("Assistant workspace mirror delivery failed; retained for retry", {
          outboxId: row.id,
          attempts: attempts[0]?.attempts,
          parked: (attempts[0]?.attempts ?? 0) >= MAX_DELIVERY_ATTEMPTS,
        });
      }
    }
    return rows.length;
  }
}

export class AssistantMirrorOutboxScheduler {
  private timer: ReturnType<typeof setInterval> | undefined;
  constructor(private readonly sweeper: AssistantMirrorOutboxSweeper) {}
  start(intervalMs = 10_000): void {
    if (this.timer !== undefined) return;
    this.timer = setInterval(() => { void this.sweeper.sweep(); }, Math.max(1_000, intervalMs));
    this.timer.unref?.();
    void this.sweeper.sweep();
  }
  stop(): void { if (this.timer !== undefined) clearInterval(this.timer); this.timer = undefined; }
}
