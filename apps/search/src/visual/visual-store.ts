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
 * Rows are scoped by tenant and collection and carry a row ACL
 * (`allowed_users` / `allowed_groups`), checked with the same predicate as the
 * text rows (`buildAccessSql`). Deleting a document, erasing a subject and
 * dropping or renaming a collection cover these tables too; the patches follow
 * their page through the foreign key.
 */

import { AccessDeniedError, type AccessScope, operatorScope, type MutationAcl } from "../access-scope.js";
import { isTenantRlsEnabled, tenantRlsStatements } from "../tenant-rls.js";
import { buildAccessSql, SqlParams } from "../query-builder.js";
import { maxSim, meanPool, packPatches, unpackPatches } from "./visual-math.js";
import type { VisualEmbedClient } from "./visual-embed-client.js";

/**
 * Executes one fixed statement of this store inside a tenant-scoped
 * transaction (ADR 0061, WS02-T21). The scope decides the transaction's tenant
 * GUC; the SQL keeps its own tenant predicates so both lines hold. DDL runs
 * under the operator scope, data statements under the caller's scope.
 */
export type SqlRunner = (
  sql: string,
  params: readonly unknown[] | undefined,
  scope: AccessScope,
) => Promise<{ rows: Array<Record<string, unknown>>; rowCount: number }>;

export interface VisualPageKey {
  /** The tenant comes from the scope, never from the request. */
  scope: AccessScope;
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

function requireTenant(scope: AccessScope): string {
  const tenantId = scope.tenantId?.trim();
  if (!tenantId) throw new AccessDeniedError("A tenant is required", "TENANT_REQUIRED");
  return tenantId;
}

const vectorLiteral = (v: readonly number[]): string => `[${v.join(",")}]`;

export class VisualStore {
  private ensured = false;

  constructor(
    private readonly run: SqlRunner,
    private readonly dim: number,
  ) {}

  /**
   * Schema DDL is tenant-neutral and runs under the operator scope: it must
   * work no matter which tenant's request happens to trigger it first, and it
   * never touches row data (ADR 0061).
   */
  async ensure(): Promise<void> {
    if (this.ensured) return;
    const ddl = operatorScope();
    await this.run(`CREATE TABLE IF NOT EXISTS vs_visual_pages (
      id          BIGSERIAL PRIMARY KEY,
      tenant_id   TEXT NOT NULL,
      collection  TEXT NOT NULL,
      reference   TEXT NOT NULL,
      page        INTEGER NOT NULL,
      pooled      vector(${this.dim}) NOT NULL,
      patch_count INTEGER NOT NULL,
      allowed_users  TEXT[] NOT NULL DEFAULT '{}',
      allowed_groups TEXT[] NOT NULL DEFAULT '{}',
      created     TIMESTAMPTZ NOT NULL DEFAULT NOW(),
      UNIQUE (tenant_id, collection, reference, page)
    )`, undefined, ddl);
    // Tables created before the row ACL existed: their pages keep an empty ACL,
    // which DOCUMENT_ACL_DEFAULT decides about like for every other row.
    await this.run(`ALTER TABLE vs_visual_pages
      ADD COLUMN IF NOT EXISTS allowed_users  TEXT[] NOT NULL DEFAULT '{}',
      ADD COLUMN IF NOT EXISTS allowed_groups TEXT[] NOT NULL DEFAULT '{}'`, undefined, ddl);
    await this.run(`CREATE TABLE IF NOT EXISTS vs_visual_patches (
      page_id   BIGINT PRIMARY KEY REFERENCES vs_visual_pages(id) ON DELETE CASCADE,
      tenant_id TEXT NOT NULL,
      dim       INTEGER NOT NULL,
      data      BYTEA NOT NULL
    )`, undefined, ddl);
    // Tables created before the patches carried their own tenant column (the
    // v12 migration backfills existing rows from the owning page; a fresh
    // table is empty and gets the constraint directly).
    await this.run(`ALTER TABLE vs_visual_patches ADD COLUMN IF NOT EXISTS tenant_id TEXT`, undefined, ddl);
    await this.run(`
      UPDATE vs_visual_patches p SET tenant_id = v.tenant_id
        FROM vs_visual_pages v
       WHERE p.page_id = v.id AND p.tenant_id IS NULL`, undefined, ddl);
    await this.run(`ALTER TABLE vs_visual_patches ALTER COLUMN tenant_id SET NOT NULL`, undefined, ddl);
    await this.run(`CREATE INDEX IF NOT EXISTS vs_visual_pages_pooled_idx
      ON vs_visual_pages USING hnsw (pooled vector_cosine_ops)`, undefined, ddl);
    // ADR 0061 / WS02-T11: the lazy ensure applies the tenant isolation policy
    // too, so a store created outside the migration track is covered. The
    // patches table carries its own tenant column (backfilled from the page),
    // so the policy protects the MaxSim reads independently of the FK.
    if (isTenantRlsEnabled()) {
      for (const table of ["vs_visual_pages", "vs_visual_patches"]) {
        for (const statement of tenantRlsStatements(table)) {
          await this.run(statement, undefined, ddl);
        }
      }
    }
    this.ensured = true;
  }

  /**
   * Write one page. Returns false when the page exists and the caller may not
   * read it: a hidden page is never overwritten.
   */
  async upsertPage(
    key: VisualPageKey,
    patches: readonly (readonly number[])[],
    acl: MutationAcl,
  ): Promise<boolean> {
    await this.ensure();
    const p = new SqlParams();
    const tenant = p.add(requireTenant(key.scope));
    const values = [
      tenant,
      p.add(key.collection),
      p.add(key.reference),
      p.add(key.page),
      `${p.add(vectorLiteral(meanPool(patches)))}::vector`,
      p.add(patches.length),
      `${p.add(acl.allowedUsers)}::text[]`,
      `${p.add(acl.allowedGroups)}::text[]`,
    ].join(", ");
    const aclUpdate = acl.preserveExistingOnConflict
      ? ""
      : ", allowed_users = EXCLUDED.allowed_users, allowed_groups = EXCLUDED.allowed_groups";
    const access = buildAccessSql(p, key.scope, "vs_visual_pages");
    const dim = p.add(this.dim);
    const data = p.add(packPatches(patches));
    // One statement: the page row and its patches are written together or not at all.
    const res = await this.run(
      `WITH p AS (
         INSERT INTO vs_visual_pages
           (tenant_id, collection, reference, page, pooled, patch_count, allowed_users, allowed_groups)
         VALUES (${values})
         ON CONFLICT (tenant_id, collection, reference, page)
         DO UPDATE SET pooled = EXCLUDED.pooled, patch_count = EXCLUDED.patch_count, created = NOW()${aclUpdate}
           WHERE TRUE${access}
         RETURNING id
       )
       INSERT INTO vs_visual_patches (tenant_id, page_id, dim, data)
       SELECT ${tenant}, id, ${dim}::integer, ${data}::bytea FROM p
       ON CONFLICT (page_id) DO UPDATE SET dim = EXCLUDED.dim, data = EXCLUDED.data`,
      p.values,
      key.scope,
    );
    return res.rowCount > 0;
  }

  /** Remove the pages of a document the caller may read. */
  async deleteDocument(scope: AccessScope, collection: string, reference: string): Promise<number> {
    await this.ensure();
    const p = new SqlParams();
    const where = `collection = ${p.add(collection)} AND reference = ${p.add(reference)}`;
    const res = await this.run(
      `DELETE FROM vs_visual_pages WHERE ${where}${buildAccessSql(p, scope)}`,
      p.values,
      scope,
    );
    return res.rowCount;
  }

  async candidates(
    scope: AccessScope,
    collection: string,
    pooledQuery: readonly number[],
    limit: number,
  ): Promise<Array<{ id: string; reference: string; page: number; similarity: number }>> {
    await this.ensure();
    const p = new SqlParams();
    const coll = p.add(collection);
    const vec = `${p.add(vectorLiteral(pooledQuery))}::vector`;
    const access = buildAccessSql(p, scope);
    const res = await this.run(
      `SELECT id::text AS id, reference, page, 1 - (pooled <=> ${vec}) AS similarity
         FROM vs_visual_pages
        WHERE collection = ${coll}${access}
        ORDER BY pooled <=> ${vec}
        LIMIT ${p.add(limit)}`,
      p.values,
      scope,
    );
    return res.rows.map((r) => ({
      id: String(r["id"]),
      reference: String(r["reference"]),
      page: Number(r["page"]),
      similarity: Number(r["similarity"]),
    }));
  }

  /**
   * Patch vectors for candidate pages. The scope is required, not optional:
   * `vs_visual_patches` carries its own tenant column and isolation policy
   * (v12), so a read without the tenant GUC sees nothing — the candidate ids
   * already came from a policy-filtered page query, and the tenant predicate
   * keeps the second hop explicit too (ADR 0061).
   */
  async patchesFor(
    scope: AccessScope,
    ids: readonly string[],
  ): Promise<Map<string, number[][]>> {
    const out = new Map<string, number[][]>();
    if (ids.length === 0) return out;
    const res = await this.run(
      `SELECT page_id::text AS page_id, dim, data FROM vs_visual_patches WHERE page_id = ANY($1::bigint[])`,
      [ids],
      scope,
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
  req: { scope: AccessScope; collection: string; query: string; limit: number; candidates: number },
): Promise<VisualSearchResult> {
  const emb = await deps.embed.embedQuery(req.query);
  if (!emb.ok) return { ok: false, error: emb.error };
  const tokens = emb.result.tokens;
  const cands = await deps.store.candidates(
    req.scope,
    req.collection,
    meanPool(tokens),
    Math.max(req.candidates, req.limit),
  );
  const patches = await deps.store.patchesFor(req.scope, cands.map((c) => c.id));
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
