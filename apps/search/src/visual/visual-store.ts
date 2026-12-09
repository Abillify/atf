// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Storage and retrieval for visual multi-vector pages (T8.3, ADR 0050).
 *
 * Two tables, created lazily when `VISUAL_EMBED_URL` is set:
 *   vs_visual_pages    one row per page: the mean-pooled vector the candidate
 *                      search runs on (pgvector HNSW, cosine);
 *   vs_visual_patches  the page's patch vectors as float16 bytes, read only
 *                      for the few candidates that are re-scored with MaxSim
 *                      in the application.
 * Rows are scoped by tenant and collection. The collection's ACL gates access
 * (middleware); there is no per-row ACL on visual pages yet.
 */

import { maxSim, meanPool, packPatches, unpackPatches } from "./visual-math.js";
import type { VisualEmbedClient } from "./visual-embed-client.js";

export type SqlRunner = (
  sql: string,
  params?: readonly unknown[],
) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }>;

export interface VisualPageKey {
  tenantId: string;
  collection: string;
  reference: string;
  page: number;
}

export interface VisualHit {
  reference: string;
  page: number;
  /** Late-interaction score: the sum over query tokens of the best patch match. */
  score: number;
  /** Cosine similarity of the pooled vectors that selected this candidate. */
  candidate_score: number;
}

const vectorLiteral = (v: readonly number[]): string => `[${v.join(",")}]`;

export class VisualStore {
  private ensured = false;

  constructor(
    private readonly run: SqlRunner,
    private readonly dim: number,
  ) {}

  async ensure(): Promise<void> {
    if (this.ensured) return;
    await this.run(`CREATE TABLE IF NOT EXISTS vs_visual_pages (
      id          BIGSERIAL PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      collection  TEXT NOT NULL,
      reference   TEXT NOT NULL,
      page        INTEGER NOT NULL,
      pooled      vector(${this.dim}) NOT NULL,
      patch_count INTEGER NOT NULL,
      created     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, collection, reference, page)
    )`);
    await this.run(`CREATE TABLE IF NOT EXISTS vs_visual_patches (
      page_id BIGINT PRIMARY KEY REFERENCES vs_visual_pages(id) ON DELETE CASCADE,
      dim     INTEGER NOT NULL,
      data    BYTEA NOT NULL
    )`);
    await this.run(`CREATE INDEX IF NOT EXISTS vs_visual_pages_pooled_idx
      ON vs_visual_pages USING hnsw (pooled vector_cosine_ops)`);
    this.ensured = true;
  }

  async upsertPage(key: VisualPageKey, patches: readonly (readonly number[])[]): Promise<void> {
    await this.ensure();
    const pooled = meanPool(patches);
    // One statement: the page row and its patches are written together or not at all.
    await this.run(
      `WITH p AS (
         INSERT INTO vs_visual_pages (tenant_id, collection, reference, page, pooled, patch_count)
         VALUES ($1, $2, $3, $4, $5::vector, $6)
         ON CONFLICT (tenant_id, collection, reference, page)
         DO UPDATE SET pooled = EXCLUDED.pooled, patch_count = EXCLUDED.patch_count, created = NOW()
         RETURNING id
       )
       INSERT INTO vs_visual_patches (page_id, dim, data)
       SELECT id, $7, $8 FROM p
       ON CONFLICT (page_id) DO UPDATE SET dim = EXCLUDED.dim, data = EXCLUDED.data`,
      [
        key.tenantId,
        key.collection,
        key.reference,
        key.page,
        vectorLiteral(pooled),
        patches.length,
        this.dim,
        packPatches(patches),
      ],
    );
  }

  async deleteDocument(tenantId: string, collection: string, reference: string): Promise<number> {
    await this.ensure();
    const res = await this.run(
      `DELETE FROM vs_visual_pages WHERE tenant_id = $1 AND collection = $2 AND reference = $3`,
      [tenantId, collection, reference],
    );
    return res.rowCount;
  }

  async candidates(
    tenantId: string,
    collection: string,
    pooledQuery: readonly number[],
    limit: number,
  ): Promise<Array<{ id: string; reference: string; page: number; similarity: number }>> {
    await this.ensure();
    const res = await this.run(
      `SELECT id::text AS id, reference, page, 1 - (pooled <=> $3::vector) AS similarity
         FROM vs_visual_pages
        WHERE tenant_id = $1 AND collection = $2
        ORDER BY pooled <=> $3::vector
        LIMIT $4`,
      [tenantId, collection, vectorLiteral(pooledQuery), limit],
    );
    return res.rows.map((r) => ({
      id: String(r["id"]),
      reference: String(r["reference"]),
      page: Number(r["page"]),
      similarity: Number(r["similarity"]),
    }));
  }

  async patchesFor(ids: readonly string[]): Promise<Map<string, number[][]>> {
    const out = new Map<string, number[][]>();
    if (ids.length === 0) return out;
    const res = await this.run(
      `SELECT page_id::text AS page_id, dim, data FROM vs_visual_patches WHERE page_id = ANY($1::bigint[])`,
      [ids],
    );
    for (const r of res.rows) {
      out.set(String(r["page_id"]), unpackPatches(r["data"] as Buffer, Number(r["dim"])));
    }
    return out;
  }
}

export type VisualSearchResult =
  | { ok: true; hits: VisualHit[]; candidates: number }
  | { ok: false; error: { code: string; message: string } };

/** Candidate search on pooled vectors, then MaxSim re-scoring of the best candidates. */
export async function searchVisualPages(
  deps: { store: VisualStore; embed: VisualEmbedClient },
  req: { tenantId: string; collection: string; query: string; limit: number; candidates: number },
): Promise<VisualSearchResult> {
  const emb = await deps.embed.embedQuery(req.query);
  if (!emb.ok) return { ok: false, error: emb.error };
  const tokens = emb.result.tokens;
  const cands = await deps.store.candidates(
    req.tenantId,
    req.collection,
    meanPool(tokens),
    Math.max(req.candidates, req.limit),
  );
  const patches = await deps.store.patchesFor(cands.map((c) => c.id));
  const hits: VisualHit[] = [];
  for (const c of cands) {
    const p = patches.get(c.id);
    // A page whose patches are missing cannot be re-scored; it is left out
    // rather than ranked by a score on another scale.
    if (p === undefined) continue;
    hits.push({
      reference: c.reference,
      page: c.page,
      score: maxSim(tokens, p),
      candidate_score: c.similarity,
    });
  }
  hits.sort((a, b) => b.score - a.score || a.reference.localeCompare(b.reference) || a.page - b.page);
  return { ok: true, hits: hits.slice(0, req.limit), candidates: cands.length };
}
