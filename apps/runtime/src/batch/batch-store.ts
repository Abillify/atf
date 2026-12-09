// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Storage and validation of the Batch API (`BATCH_API_ENABLED`).
 *
 * Files and batch records live in the central StoreFactory key-value store
 * (Redis or Postgres when configured, memory otherwise), so a batch survives
 * a restart wherever the deployment is durable. Records carry only a hash of
 * the owner, never the bearer token. Input files hold prompts: they expire
 * (`FILE_TTL_MS`) and can be deleted by their owner.
 *
 * Experimental: see STABILITY.md.
 */

import crypto from "node:crypto";
import type { Store } from "../db/store/index.js";

export const BATCH_ENDPOINT = "/v1/chat/completions";
export const MAX_FILE_BYTES = 10 * 1024 * 1024;
export const MAX_BATCH_LINES = 1000;
export const FILE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
// Below 2^31 ms (24.8 days): the in-memory store schedules eviction with setTimeout.
export const BATCH_TTL_MS = 24 * 24 * 60 * 60 * 1000;
export const COMPLETION_WINDOW_MS = 24 * 60 * 60 * 1000;

export type FilePurpose = "batch" | "batch_output";

export interface FileMeta {
  id: string;
  object: "file";
  bytes: number;
  created_at: number;
  filename: string;
  purpose: FilePurpose;
  status: "processed";
}

export interface StoredFile {
  meta: FileMeta;
  /** SHA-256 of the owner identity. */
  owner: string;
  content: string;
}

export type BatchStatus =
  | "validating"
  | "failed"
  | "in_progress"
  | "finalizing"
  | "completed"
  | "expired"
  | "cancelling"
  | "cancelled";

export interface BatchRecord {
  id: string;
  object: "batch";
  endpoint: string;
  errors: { object: "list"; data: Array<{ code: string; message: string; line?: number }> } | null;
  input_file_id: string;
  completion_window: "24h";
  status: BatchStatus;
  output_file_id: string | null;
  error_file_id: string | null;
  created_at: number;
  in_progress_at: number | null;
  expires_at: number;
  finalizing_at: number | null;
  completed_at: number | null;
  failed_at: number | null;
  expired_at: number | null;
  cancelling_at: number | null;
  cancelled_at: number | null;
  request_counts: { total: number; completed: number; failed: number };
  metadata: Record<string, string> | null;
}

export interface StoredBatch {
  batch: BatchRecord;
  owner: string;
  /** Last time the executing process touched the record (ms). */
  touchedAt: number;
}

export const newId = (prefix: string): string =>
  `${prefix}_${crypto.randomUUID().replace(/-/g, "")}`;

export const ownerHash = (identity: string): string =>
  crypto.createHash("sha256").update(identity).digest("hex");

export const nowSeconds = (ms: number = Date.now()): number => Math.floor(ms / 1000);

export interface BatchLine {
  custom_id: string;
  body: Record<string, unknown>;
}

export interface ParsedBatchFile {
  lines: BatchLine[];
}

/**
 * Parses and validates a batch input file (JSONL, one request per line).
 * Returns the first problem with its 1-based line number, never partial data.
 */
export function parseBatchInput(
  content: string,
): ParsedBatchFile | { error: { code: string; message: string; line?: number } } {
  const rawLines = content.split("\n").filter((l) => l.trim() !== "");
  if (rawLines.length === 0) {
    return { error: { code: "empty_file", message: "The input file has no requests." } };
  }
  if (rawLines.length > MAX_BATCH_LINES) {
    return {
      error: {
        code: "too_many_requests",
        message: `A batch holds at most ${MAX_BATCH_LINES} requests.`,
      },
    };
  }
  const seen = new Set<string>();
  const lines: BatchLine[] = [];
  for (const [index, raw] of rawLines.entries()) {
    const line = index + 1;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { error: { code: "invalid_json_line", message: "Line is not valid JSON.", line } };
    }
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
      return { error: { code: "invalid_request", message: "Line must be a JSON object.", line } };
    }
    const entry = parsed as Record<string, unknown>;
    const customId = entry.custom_id;
    if (typeof customId !== "string" || customId === "" || customId.length > 512) {
      return { error: { code: "invalid_custom_id", message: "custom_id must be a non-empty string.", line } };
    }
    if (seen.has(customId)) {
      return { error: { code: "duplicate_custom_id", message: `custom_id "${customId}" is used twice.`, line } };
    }
    seen.add(customId);
    if (entry.method !== "POST") {
      return { error: { code: "invalid_method", message: 'method must be "POST".', line } };
    }
    if (entry.url !== BATCH_ENDPOINT) {
      return {
        error: { code: "invalid_url", message: `url must be "${BATCH_ENDPOINT}".`, line },
      };
    }
    const body = entry.body;
    if (body === null || typeof body !== "object" || Array.isArray(body)) {
      return { error: { code: "invalid_body", message: "body must be a JSON object.", line } };
    }
    if ((body as Record<string, unknown>).stream === true) {
      return { error: { code: "streaming_unsupported", message: "Batch requests cannot stream.", line } };
    }
    lines.push({ custom_id: customId, body: body as Record<string, unknown> });
  }
  return { lines };
}

export class BatchStores {
  constructor(
    readonly files: Store<string, StoredFile>,
    readonly batches: Store<string, StoredBatch>,
  ) {}

  async putFile(file: StoredFile): Promise<void> {
    await this.files.set(file.meta.id, file, { ttlMs: FILE_TTL_MS });
  }

  /** The file when it exists and belongs to `owner`; otherwise `undefined`. */
  async getFile(id: string, owner: string): Promise<StoredFile | undefined> {
    const file = await this.files.get(id);
    return file !== undefined && file.owner === owner ? file : undefined;
  }

  async putBatch(entry: StoredBatch): Promise<void> {
    await this.batches.set(entry.batch.id, entry, { ttlMs: BATCH_TTL_MS });
  }

  async getBatch(id: string, owner: string): Promise<StoredBatch | undefined> {
    const entry = await this.batches.get(id);
    return entry !== undefined && entry.owner === owner ? entry : undefined;
  }
}
