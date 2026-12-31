// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * listCollections keeps the list when the document counts fail, but flags the
 * zero counts as unavailable and logs the failure, so a caller that filters on
 * the counts (the Runtime's knowledge view) can answer with an error.
 */
import type { PoolClient } from "pg";
import { describe, expect, it, vi } from "vitest";
import { tenantScope } from "../src/access-scope.js";
import type { PgFactoryCtx } from "../src/pg-factory-ctx.js";
import { createCollectionsMethods } from "../src/pg-methods-collections.js";

const REGISTRY_ROW = {
  collection_table: "vc_handbook",
  fts_language: "simple",
  sparse_enabled: false,
  sparse_vocab_size: null,
  quantization: "none",
  vector_size: 8,
  embedding_model: null,
  embedding_model_revision: null,
  index_build_version: null,
  index_algorithm: null,
  index_parameters: null,
  allowed_users: [],
  allowed_groups: [],
  created: new Date(0),
  updated_at: new Date(0),
  table_exists: true,
};

function methods(countFails: boolean) {
  const warn = vi.fn();
  const client = {
    async query(sql: string, params?: unknown[]) {
      if (sql.includes("FROM pg_attribute")) return { rows: [{ n: (params as unknown[][])[1]?.length }] };
      if (sql.includes("FROM vs_collection_config")) return { rows: [REGISTRY_ROW] };
      if (sql.includes("COUNT(DISTINCT base_ref)")) {
        if (countFails) throw new Error("permission denied for table vc_handbook");
        return { rows: [{ tbl: "vc_handbook", total_chunks: "3", total_docs: "1" }] };
      }
      return { rows: [] };
    },
  } as unknown as PoolClient;
  const ctx = {
    logger: { warn },
    withTenantClient: async (_scope: unknown, operation: (c: PoolClient) => Promise<unknown>) => ({
      ok: true,
      result: await operation(client),
    }),
  } as unknown as PgFactoryCtx;
  return { list: createCollectionsMethods(ctx).listCollections, warn };
}

describe("listCollections document counts", () => {
  it("returns the counts without the flag when they succeed", async () => {
    const { list, warn } = methods(false);
    const res = await list(tenantScope("tenant-a"));
    expect(res.ok && res.result[0]).toMatchObject({ collection: "handbook", totalDocs: 1, totalChunks: 3 });
    expect(res.ok && res.result[0]).not.toHaveProperty("countsUnavailable");
    expect(warn).not.toHaveBeenCalled();
  });

  it("flags zero counts as unavailable and logs when the count query fails", async () => {
    const { list, warn } = methods(true);
    const res = await list(tenantScope("tenant-a"));
    expect(res.ok && res.result[0]).toMatchObject({ collection: "handbook", totalDocs: 0, totalChunks: 0, countsUnavailable: true });
    expect(warn).toHaveBeenCalledOnce();
  });
});
