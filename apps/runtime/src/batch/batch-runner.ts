// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Executes the lines of a batch (`BATCH_API_ENABLED`).
 *
 * Each line is sent as a normal `POST /v1/chat/completions` through the
 * application's own HTTP stack with the submitter's credentials, so
 * authentication, rate limits, guardrails, authorization, compliance, budgets,
 * metering and receipts apply exactly as for an interactive call. Provider
 * load is throttled by the same overload queue as every other call. A few
 * lines run at a time (`LINE_CONCURRENCY`).
 *
 * The submitter's credential is held in memory for the duration of the run
 * only. It is never written to the store, so a process that dies mid-batch
 * cannot continue it: the batch is reported `failed` (see {@link STALE_MS}) and
 * the client resubmits the lines that have no result.
 */

import type { Logger } from "../observability/logger.js";
import {
  newId,
  nowSeconds,
  type BatchLine,
  type BatchRecord,
  type BatchStores,
  type StoredBatch,
  type StoredFile,
  BATCH_ENDPOINT,
} from "./batch-store.js";

export const LINE_CONCURRENCY = 4;
/** A running batch nobody touched for this long is treated as interrupted. */
export const STALE_MS = 10 * 60 * 1000;

export type Dispatch = (request: Request) => Promise<Response>;

interface LineOutcome {
  /** HTTP answer (any status) or an execution error. */
  kind: "response" | "error";
  line: string;
  ok: boolean;
}

const HOP_HEADERS = new Set([
  "host",
  "connection",
  "content-length",
  "content-type",
  "transfer-encoding",
  "accept-encoding",
  "expect",
  "upgrade",
]);

/** The submitter's request headers a line needs for authentication and tenancy. */
export function forwardableHeaders(source: Headers): Record<string, string> {
  const out: Record<string, string> = {};
  source.forEach((value, key) => {
    if (!HOP_HEADERS.has(key.toLowerCase())) out[key] = value;
  });
  return out;
}

interface Running {
  controller: AbortController;
  cancelled: boolean;
}

export class BatchRunner {
  private readonly running = new Map<string, Running>();

  constructor(
    private readonly stores: BatchStores,
    private readonly dispatch: Dispatch,
    private readonly logger: Pick<Logger, "warn" | "error"> | undefined,
    private readonly now: () => number = Date.now,
  ) {}

  isRunning(batchId: string): boolean {
    return this.running.has(batchId);
  }

  /** Asks a locally running batch to stop; `false` when this process does not run it. */
  cancel(batchId: string): boolean {
    const run = this.running.get(batchId);
    if (run === undefined) return false;
    run.cancelled = true;
    run.controller.abort();
    return true;
  }

  /**
   * Starts the batch in the background and returns immediately. `headers` are
   * the submitter's credentials; they stay in memory.
   */
  start(entry: StoredBatch, lines: readonly BatchLine[], headers: Record<string, string>): void {
    const run: Running = { controller: new AbortController(), cancelled: false };
    this.running.set(entry.batch.id, run);
    void this.run(entry, lines, headers, run)
      .catch((error) => {
        this.logger?.error("Batch run failed", {
          batch: entry.batch.id,
          error: error instanceof Error ? error.message : String(error),
        });
      })
      .finally(() => this.running.delete(entry.batch.id));
  }

  private async save(entry: StoredBatch, patch: Partial<BatchRecord>): Promise<void> {
    entry.batch = { ...entry.batch, ...patch };
    entry.touchedAt = this.now();
    await this.stores.putBatch(entry);
  }

  private async run(
    entry: StoredBatch,
    lines: readonly BatchLine[],
    headers: Record<string, string>,
    run: Running,
  ): Promise<void> {
    const batch = entry.batch;
    await this.save(entry, { status: "in_progress", in_progress_at: nowSeconds(this.now()) });

    const outputs: string[] = [];
    const errors: string[] = [];
    let completed = 0;
    let failed = 0;
    let expired = false;
    let next = 0;
    const deadline = batch.expires_at * 1000;

    const errorLine = (customId: string, code: string, message: string): string =>
      JSON.stringify({
        id: newId("batch_req"),
        custom_id: customId,
        response: null,
        error: { code, message },
      });

    const worker = async (): Promise<void> => {
      for (;;) {
        const index = next;
        next += 1;
        const line = lines[index];
        if (line === undefined) return;
        if (run.cancelled) {
          errors.push(errorLine(line.custom_id, "batch_cancelled", "The batch was cancelled."));
          failed += 1;
          continue;
        }
        if (this.now() > deadline) {
          expired = true;
          errors.push(errorLine(line.custom_id, "batch_expired", "The batch missed its completion window."));
          failed += 1;
          continue;
        }
        const outcome = await this.runLine(line, headers, run.controller.signal);
        if (outcome.kind === "response") outputs.push(outcome.line);
        else errors.push(outcome.line);
        if (outcome.ok) completed += 1;
        else failed += 1;
        await this.save(entry, { request_counts: { total: lines.length, completed, failed } });
      }
    };
    await Promise.all(Array.from({ length: Math.min(LINE_CONCURRENCY, lines.length) }, () => worker()));

    await this.save(entry, { status: "finalizing", finalizing_at: nowSeconds(this.now()) });
    const outputId = outputs.length > 0 ? await this.writeFile(entry, outputs, "batch_output", "output") : null;
    const errorId = errors.length > 0 ? await this.writeFile(entry, errors, "batch_output", "errors") : null;
    const at = nowSeconds(this.now());
    await this.save(entry, {
      status: run.cancelled ? "cancelled" : expired ? "expired" : "completed",
      output_file_id: outputId,
      error_file_id: errorId,
      request_counts: { total: lines.length, completed, failed },
      ...(run.cancelled
        ? { cancelling_at: batch.cancelling_at ?? at, cancelled_at: at }
        : expired
          ? { expired_at: at }
          : { completed_at: at }),
    });
  }

  private async runLine(
    line: BatchLine,
    headers: Record<string, string>,
    signal: AbortSignal,
  ): Promise<LineOutcome> {
    const requestId = newId("batch_req");
    try {
      const response = await this.dispatch(
        new Request(`http://batch.internal${BATCH_ENDPOINT}`, {
          method: "POST",
          headers: { ...headers, "content-type": "application/json" },
          body: JSON.stringify({ ...line.body, stream: false }),
          signal,
        }),
      );
      const text = await response.text();
      let body: unknown;
      try {
        body = JSON.parse(text);
      } catch {
        body = { error: { message: "The response was not JSON.", type: "invalid_response" } };
      }
      return {
        kind: "response",
        ok: response.ok,
        line: JSON.stringify({
          id: requestId,
          custom_id: line.custom_id,
          response: {
            status_code: response.status,
            request_id: response.headers.get("x-request-id") ?? requestId,
            body,
          },
          error: null,
        }),
      };
    } catch (error) {
      const aborted = signal.aborted;
      return {
        kind: "error",
        ok: false,
        line: JSON.stringify({
          id: requestId,
          custom_id: line.custom_id,
          response: null,
          error: {
            code: aborted ? "batch_cancelled" : "request_failed",
            message: aborted
              ? "The batch was cancelled."
              : error instanceof Error
                ? error.message
                : String(error),
          },
        }),
      };
    }
  }

  private async writeFile(
    entry: StoredBatch,
    lines: readonly string[],
    purpose: "batch_output",
    kind: "output" | "errors",
  ): Promise<string> {
    const content = `${lines.join("\n")}\n`;
    const id = newId("file");
    const file: StoredFile = {
      meta: {
        id,
        object: "file",
        bytes: Buffer.byteLength(content),
        created_at: nowSeconds(this.now()),
        filename: `${entry.batch.id}_${kind}.jsonl`,
        purpose,
        status: "processed",
      },
      owner: entry.owner,
      content,
    };
    await this.stores.putFile(file);
    return id;
  }
}

