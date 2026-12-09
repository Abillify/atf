// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Batch API (`BATCH_API_ENABLED=true`, experimental) — OpenAI-compatible
 * `/v1/files` and `/v1/batches`.
 *
 *   POST   /v1/files                 multipart: file (JSONL) + purpose=batch
 *   GET    /v1/files/:id             file object
 *   GET    /v1/files/:id/content     the file's JSONL
 *   DELETE /v1/files/:id
 *   POST   /v1/batches               { input_file_id, endpoint, completion_window, metadata? }
 *   GET    /v1/batches/:id
 *   POST   /v1/batches/:id/cancel
 *
 * Every line runs as a normal chat completion with the submitter's identity
 * (see `batch/batch-runner.ts`), so all governance applies. Files and batches
 * belong to the submitting tenant or credential; anything else answers 404.
 * Mounted under `/v1`, behind the standard auth middleware.
 *
 * No `any` at module boundaries.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import {
  AUTH_PRINCIPAL_KEY,
  TOKEN_KEY,
  deriveAuthenticatedOwner,
  type AuthContext,
} from "../middleware/auth.js";
import {
  BATCH_ENDPOINT,
  COMPLETION_WINDOW_MS,
  MAX_FILE_BYTES,
  newId,
  nowSeconds,
  ownerHash,
  parseBatchInput,
  type BatchRecord,
  type BatchStores,
  type StoredBatch,
} from "../batch/batch-store.js";
import { STALE_MS, forwardableHeaders, type BatchRunner } from "../batch/batch-runner.js";

export interface BatchRouterDeps {
  stores: BatchStores;
  runner: BatchRunner;
  now?: () => number;
}

const notFound = (ctx: Context, what: string, id: string) =>
  ctx.json({ error: { message: `${what} "${id}" not found.`, type: "not_found_error" } }, 404);

const invalid = (ctx: Context, message: string, code = "invalid_request_error", line?: number) =>
  ctx.json(
    { error: { message, type: "invalid_request_error", code, ...(line !== undefined ? { line } : {}) } },
    400,
  );

export function createBatchRouter(deps: BatchRouterDeps): Hono<AuthContext> {
  const router = new Hono<AuthContext>();
  const { stores, runner } = deps;
  const now = deps.now ?? Date.now;

  const ownerOf = (ctx: Context<AuthContext>): string =>
    ownerHash(deriveAuthenticatedOwner(ctx.get(AUTH_PRINCIPAL_KEY), ctx.get(TOKEN_KEY) ?? ""));

  // --- Files ----------------------------------------------------------------
  router.post("/v1/files", async (ctx) => {
    let form: Record<string, unknown>;
    try {
      form = await ctx.req.parseBody();
    } catch {
      return invalid(ctx, "Expected a multipart/form-data body.");
    }
    const purpose = form.purpose;
    if (purpose !== "batch") return invalid(ctx, 'purpose must be "batch".');
    const file = form.file;
    if (!(file instanceof File)) return invalid(ctx, "A file part named `file` is required.");
    if (file.size > MAX_FILE_BYTES) {
      return invalid(ctx, `The file exceeds ${MAX_FILE_BYTES} bytes.`, "file_too_large");
    }
    const content = await file.text();
    const id = newId("file");
    const meta = {
      id,
      object: "file" as const,
      bytes: Buffer.byteLength(content),
      created_at: nowSeconds(now()),
      filename: file.name === "" ? "batch.jsonl" : file.name,
      purpose: "batch" as const,
      status: "processed" as const,
    };
    await stores.putFile({ meta, owner: ownerOf(ctx), content });
    return ctx.json(meta);
  });

  router.get("/v1/files/:id", async (ctx) => {
    const id = ctx.req.param("id");
    const file = await stores.getFile(id, ownerOf(ctx));
    return file === undefined ? notFound(ctx, "File", id) : ctx.json(file.meta);
  });

  router.get("/v1/files/:id/content", async (ctx) => {
    const id = ctx.req.param("id");
    const file = await stores.getFile(id, ownerOf(ctx));
    if (file === undefined) return notFound(ctx, "File", id);
    return new Response(file.content, {
      headers: { "content-type": "application/jsonl; charset=utf-8" },
    });
  });

  router.delete("/v1/files/:id", async (ctx) => {
    const id = ctx.req.param("id");
    const file = await stores.getFile(id, ownerOf(ctx));
    if (file === undefined) return notFound(ctx, "File", id);
    await stores.files.delete(id);
    return ctx.json({ id, object: "file", deleted: true });
  });

  // --- Batches --------------------------------------------------------------
  /** A running batch nobody has touched for a long time died with its process. */
  const settleStale = async (entry: StoredBatch): Promise<StoredBatch> => {
    const live = entry.batch.status === "in_progress" || entry.batch.status === "finalizing" || entry.batch.status === "cancelling";
    if (!live || runner.isRunning(entry.batch.id) || now() - entry.touchedAt < STALE_MS) return entry;
    const at = nowSeconds(now());
    const settled: StoredBatch = {
      ...entry,
      batch: {
        ...entry.batch,
        status: "failed",
        failed_at: at,
        errors: {
          object: "list",
          data: [
            {
              code: "interrupted",
              message:
                "The process running this batch stopped. Resubmit the requests that have no result.",
            },
          ],
        },
      },
    };
    await stores.putBatch(settled);
    return settled;
  };

  router.post("/v1/batches", async (ctx) => {
    const body = (await ctx.req.json().catch(() => null)) as Record<string, unknown> | null;
    if (body === null || typeof body !== "object") return invalid(ctx, "Expected a JSON body.");
    if (typeof body.input_file_id !== "string") return invalid(ctx, "input_file_id is required.");
    if (body.endpoint !== BATCH_ENDPOINT) {
      return invalid(ctx, `endpoint must be "${BATCH_ENDPOINT}".`);
    }
    if (body.completion_window !== "24h") return invalid(ctx, 'completion_window must be "24h".');
    let metadata: Record<string, string> | null = null;
    if (body.metadata !== undefined && body.metadata !== null) {
      const m = body.metadata;
      if (typeof m !== "object" || Array.isArray(m) || !Object.values(m).every((v) => typeof v === "string")) {
        return invalid(ctx, "metadata must be an object of strings.");
      }
      metadata = m as Record<string, string>;
    }
    const owner = ownerOf(ctx);
    const file = await stores.getFile(body.input_file_id, owner);
    if (file === undefined) return notFound(ctx, "File", body.input_file_id);
    if (file.meta.purpose !== "batch") return invalid(ctx, 'The file does not have purpose "batch".');
    const parsed = parseBatchInput(file.content);
    if ("error" in parsed) {
      return invalid(ctx, parsed.error.message, parsed.error.code, parsed.error.line);
    }

    const created = nowSeconds(now());
    const batch: BatchRecord = {
      id: newId("batch"),
      object: "batch",
      endpoint: BATCH_ENDPOINT,
      errors: null,
      input_file_id: file.meta.id,
      completion_window: "24h",
      status: "validating",
      output_file_id: null,
      error_file_id: null,
      created_at: created,
      in_progress_at: null,
      expires_at: created + COMPLETION_WINDOW_MS / 1000,
      finalizing_at: null,
      completed_at: null,
      failed_at: null,
      expired_at: null,
      cancelling_at: null,
      cancelled_at: null,
      request_counts: { total: parsed.lines.length, completed: 0, failed: 0 },
      metadata,
    };
    const entry: StoredBatch = { batch, owner, touchedAt: now() };
    await stores.putBatch(entry);
    runner.start(entry, parsed.lines, forwardableHeaders(ctx.req.raw.headers));
    return ctx.json(batch);
  });

  router.get("/v1/batches/:id", async (ctx) => {
    const id = ctx.req.param("id");
    const found = await stores.getBatch(id, ownerOf(ctx));
    if (found === undefined) return notFound(ctx, "Batch", id);
    return ctx.json((await settleStale(found)).batch);
  });

  router.post("/v1/batches/:id/cancel", async (ctx) => {
    const id = ctx.req.param("id");
    const found = await stores.getBatch(id, ownerOf(ctx));
    if (found === undefined) return notFound(ctx, "Batch", id);
    const entry = await settleStale(found);
    const { status } = entry.batch;
    if (status !== "validating" && status !== "in_progress" && status !== "finalizing") {
      return ctx.json(
        {
          error: {
            message: `Batch "${id}" is ${status} and cannot be cancelled.`,
            type: "invalid_request_error",
          },
        },
        409,
      );
    }
    const at = nowSeconds(now());
    if (runner.cancel(id)) {
      // The runner finishes the cancellation; report the intermediate state.
      const next: StoredBatch = {
        ...entry,
        batch: { ...entry.batch, status: "cancelling", cancelling_at: at },
      };
      await stores.putBatch(next);
      return ctx.json(next.batch);
    }
    // No process runs it: cancelled at once.
    const next: StoredBatch = {
      ...entry,
      batch: { ...entry.batch, status: "cancelled", cancelling_at: at, cancelled_at: at },
    };
    await stores.putBatch(next);
    return ctx.json(next.batch);
  });

  return router;
}
