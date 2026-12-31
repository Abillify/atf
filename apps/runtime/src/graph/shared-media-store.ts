// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Shared media store (`src/graph/shared-media-store.ts`)
 *
 * A link minted by `show_figure` or an image tool on one Runtime replica must
 * resolve on every other replica: the browser that opens `/v1/media/<id>` is
 * load-balanced independently of the chat request that produced it.
 *
 * Write-through over the in-process {@link InMemoryMediaStore}:
 *
 * - `put` stays synchronous (every caller in the graph engine is), stores the
 *   bytes locally and writes them to PostgreSQL (`media_objects`) in the
 *   background. A failed write is logged; the local copy still serves the
 *   replica that produced it, which is the pre-shared behaviour.
 * - `get` is the local, synchronous lookup the in-run consumers use
 *   (`inspect_image`, image references): those run on the replica that put.
 * - `lookup` is what the HTTP route calls: local first, then the shared table,
 *   waiting for a still-running write of the same id first.
 *
 * Bytes travel base64-encoded (`decode($n,'base64')` / `encode(…,'base64')`),
 * so no driver-specific bytea parameter handling is involved. Entries carry
 * the same TTL as the local store; {@link SharedMediaStore.sweep} deletes the
 * expired rows and is scheduled by the bootstrap.
 *
 * SECURITY: unchanged from the in-memory store — the v4 UUID is the
 * capability, there is no listing, and the id is validated before it reaches
 * SQL.
 */
import type { Database } from "../db/database.js";
import type { Logger } from "../observability/logger.js";
import { InMemoryMediaStore, type MediaStore, type StoredMedia } from "./media-store.js";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface SharedMediaStoreOptions {
  /** Local cache; defaults to a fresh {@link InMemoryMediaStore}. */
  local?: InMemoryMediaStore;
  logger?: Logger;
  /**
   * Waits before re-reading a missing row. The producing replica writes in the
   * background, so a browser that opens the link at once can arrive before the
   * row; a few short retries cover that window. Default [100, 250, 500] ms.
   */
  missRetryDelaysMs?: readonly number[];
}

export class SharedMediaStore implements MediaStore {
  private readonly local: InMemoryMediaStore;
  private readonly logger: Logger | undefined;
  private readonly pending = new Map<string, Promise<void>>();
  private readonly missRetryDelaysMs: readonly number[];

  constructor(
    private readonly db: Database,
    options: SharedMediaStoreOptions = {},
  ) {
    this.local = options.local ?? new InMemoryMediaStore();
    this.logger = options.logger;
    this.missRetryDelaysMs = options.missRetryDelaysMs ?? [100, 250, 500];
  }

  put(data: Uint8Array, mediaType: string): string | undefined {
    const id = this.local.put(data, mediaType);
    if (id === undefined) return undefined;
    const ttlSeconds = Math.ceil(this.local.ttlMilliseconds / 1000);
    const write = this.db
      .query(
        `INSERT INTO media_objects (id, media_type, data, expires_at)
         VALUES ($1, $2, decode($3, 'base64'), now() + make_interval(secs => $4))
         ON CONFLICT (id) DO NOTHING`,
        [id, mediaType, Buffer.from(data).toString("base64"), ttlSeconds],
      )
      .then(
        () => undefined,
        (err: unknown) => {
          this.logger?.warn("Shared media write failed; the link resolves only on this replica", {
            error: err instanceof Error ? err.message : String(err),
          });
        },
      )
      .finally(() => {
        this.pending.delete(id);
      });
    this.pending.set(id, write);
    return id;
  }

  get(id: string): StoredMedia | undefined {
    return this.local.get(id);
  }

  async lookup(id: string): Promise<StoredMedia | undefined> {
    const local = this.local.get(id);
    if (local !== undefined) return local;
    if (!UUID_RE.test(id)) return undefined;
    await this.pending.get(id);
    let row = await this.readRow(id);
    for (const delay of this.missRetryDelaysMs) {
      if (row !== undefined) break;
      await new Promise((resolve) => setTimeout(resolve, delay));
      row = await this.readRow(id);
    }
    if (row === undefined) return undefined;
    return {
      mediaType: row.media_type,
      data: new Uint8Array(Buffer.from(row.data_b64.replace(/\s+/g, ""), "base64")),
    };
  }

  private async readRow(id: string): Promise<{ media_type: string; data_b64: string } | undefined> {
    const rows = await this.db.query<{ media_type: string; data_b64: string }>(
      `SELECT media_type, encode(data, 'base64') AS data_b64
         FROM media_objects
        WHERE id = $1 AND expires_at > now()`,
      [id],
    );
    return rows[0];
  }

  /** Deletes expired rows; returns how many were removed. */
  async sweep(): Promise<number> {
    const rows = await this.db.query<{ id: string }>(
      "DELETE FROM media_objects WHERE expires_at <= now() RETURNING id",
    );
    return rows.length;
  }

  /** Resolves once every background write started so far has settled. */
  async flush(): Promise<void> {
    await Promise.all([...this.pending.values()]);
  }
}
