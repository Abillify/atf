// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration proof for Extract tenant row level security (ADR 0061, mirroring the Search
 * tests) against a REAL PostgreSQL:
 *
 *   - tenant A writes through the store under its scope; tenant B reading the
 *     same tables with NO application predicate sees 0 rows;
 *   - a raw query with no GUC at all sees 0 rows (FORCE RLS holds even for
 *     the table owner);
 *   - an INSERT carrying a foreign `created_by_tenant` — or no tenant at all —
 *     is rejected by WITH CHECK;
 *   - the JOIN-policy children (`page_stages`) inherit the tenant from the
 *     owning job: tenant B can neither read nor attach a stage to A's job;
 *   - the same erasure-ledger key coexists per tenant under the
 *     `(tenant_id, key)` primary key;
 *   - the explicit operator scope sees every row.
 *
 * Superusers and BYPASSRLS roles skip the policies by design, so the test
 * creates a throwaway non-privileged role that OWNS a dedicated database —
 * exactly the production posture (Extract's role owns its schema, FORCE
 * closes the owner bypass). The dedicated database also isolates this file
 * from `persistence.test.ts`, which runs concurrently against the shared
 * test database. Self-skips when TEST_POSTGRES_URL is unset.
 */

import { randomBytes } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { Pool, type PoolClient } from "pg";
import { pino } from "pino";
import { createExtractStore, type ExtractStore } from "../src/persistence/extract-store.js";
import { checkRlsOnboarding } from "../src/rls-onboarding.js";
import {
  checkConnectionRlsRole,
  runInTenantTransaction,
  runWithDbScope,
} from "../src/tenant-rls.js";

const CONNECTION = process.env["TEST_POSTGRES_URL"];
const describeIfPg = CONNECTION ? describe : describe.skip;

const suffix = randomBytes(4).toString("hex");
const probeRole = `rls_x_probe_${suffix}`;
const probePassword = randomBytes(12).toString("hex");
const probeDb = `atf_rls_it_${suffix}`;
const tenantA = `rls-x-a-${suffix}`;
const tenantB = `rls-x-b-${suffix}`;

const silentLogger = pino({ level: "silent" });

async function count(
  client: PoolClient,
  sql: string,
  values: unknown[] = [],
): Promise<string> {
  const res = await client.query<{ count: string }>(sql, values);
  return res.rows[0]?.count ?? "";
}

describeIfPg("extract tenant RLS integration", () => {
  let admin: Pool;
  let raw: Pool;
  let store: ExtractStore;
  let probeUrl: string;

  beforeAll(async () => {
    admin = new Pool({ connectionString: CONNECTION, max: 2 });
    // afterAll force-terminates every backend on the probe database; a FATAL
    // 57P01 can still be in flight while pool.end() closes the socket, and
    // pg-pool re-emits it on the pool. Without a pool-level 'error' listener
    // that surfaces as an uncaught exception and fails the whole run even
    // though every test passed (seen on main CI for v0.38.0). Swallow it here:
    // during teardown a terminated probe connection is expected, not a failure.
    admin.on("error", () => undefined);
    // Throwaway owner role: no superuser, no BYPASSRLS — otherwise the
    // policies are skipped and the test would prove nothing.
    await admin.query(
      `CREATE ROLE ${probeRole} LOGIN PASSWORD '${probePassword}' NOSUPERUSER NOBYPASSRLS`,
    );
    await admin.query(`CREATE DATABASE ${probeDb}`);
    // The probe role owns the database's extract schema, mirroring
    // production where Extract's connection role owns its own tables.
    await admin.query(`GRANT CONNECT, CREATE ON DATABASE ${probeDb} TO ${probeRole}`);

    const url = new URL(CONNECTION as string);
    url.pathname = `/${probeDb}`;
    url.username = probeRole;
    url.password = probePassword;
    probeUrl = url.toString();

    raw = new Pool({ connectionString: probeUrl, max: 2 });
    // Same teardown guard as the admin pool above — this pool's database is
    // the one pg_terminate_backend/DROP DATABASE target.
    raw.on("error", () => undefined);
    store = createExtractStore(
      { url: probeUrl, poolMax: 4, statementTimeoutMs: 30_000, migrateOnStart: true },
      silentLogger,
    );
    // Migrations run as the owner; migration 6 creates the policies (the
    // process-wide RLS flag defaults to on) under the runner's operator scope.
    await store.init();
  }, 60_000);

  afterAll(async () => {
    await store?.close().catch(() => undefined);
    await raw?.end().catch(() => undefined);
    if (admin !== undefined) {
      await admin
        .query(
          `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1`,
          [probeDb],
        )
        .catch(() => undefined);
      await admin.query(`DROP DATABASE IF EXISTS ${probeDb} WITH (FORCE)`).catch(() => undefined);
      await admin.query(`DROP OWNED BY ${probeRole}`).catch(() => undefined);
      await admin.query(`DROP ROLE IF EXISTS ${probeRole}`).catch(() => undefined);
      await admin.end();
    }
  });

  it("migration 6 left every tenant table enabled, forced and covered", async () => {
    const client = await raw.connect();
    try {
      const status = await checkRlsOnboarding(client);
      expect(status.missingTables).toEqual([]);
      expect(status.fullyEnforced).toBe(true);
    } finally {
      client.release();
    }
  });

  it("the probe connection role does not bypass RLS; the admin does", async () => {
    const probeClient = await raw.connect();
    try {
      expect(await checkConnectionRlsRole(probeClient)).toEqual({
        found: true,
        superuser: false,
        bypassrls: false,
      });
    } finally {
      probeClient.release();
    }
    const adminClient = await admin.connect();
    try {
      expect((await checkConnectionRlsRole(adminClient)).superuser).toBe(true);
    } finally {
      adminClient.release();
    }
  });

  it("tenant A writes a job through the store under its scope", async () => {
    const id = crypto.randomUUID();
    const created = await runWithDbScope({ tenantId: tenantA }, () =>
      store.createJob({
        id,
        reference: "tests/rls-a.pdf",
        source_sha256: "a".repeat(64),
        created_by_tenant: tenantA,
      }),
    );
    expect(created.id).toBe(id);
    expect(created.created_by_tenant).toBe(tenantA);
  });

  it("tenant B sees 0 jobs; a raw no-GUC session also sees 0 (FORCE on the owner)", async () => {
    const client = await raw.connect();
    try {
      const scoped = await runInTenantTransaction(client, { tenantId: tenantB }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.jobs`),
      );
      expect(scoped).toBe("0");
      const noGuc = await count(client, `SELECT COUNT(*)::text AS count FROM extract.jobs`);
      expect(noGuc).toBe("0");
    } finally {
      client.release();
    }
  });

  it("tenant A still sees exactly its own job", async () => {
    const client = await raw.connect();
    try {
      const n = await runInTenantTransaction(client, { tenantId: tenantA }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.jobs`),
      );
      expect(n).toBe("1");
    } finally {
      client.release();
    }
  });

  it("INSERT with a foreign created_by_tenant is rejected by WITH CHECK", async () => {
    const client = await raw.connect();
    try {
      await expect(
        runInTenantTransaction(client, { tenantId: tenantA }, (c) =>
          c.query(
            `INSERT INTO extract.jobs (id, reference, source_sha256, created_by_tenant)
             VALUES ($1, 'forged', $2, $3)`,
            [crypto.randomUUID(), "f".repeat(64), tenantB],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);
    } finally {
      client.release();
    }
  });

  it("a tenant-scoped INSERT without a tenant column is rejected too (fail closed)", async () => {
    const client = await raw.connect();
    try {
      await expect(
        runInTenantTransaction(client, { tenantId: tenantA }, (c) =>
          c.query(
            `INSERT INTO extract.jobs (id, reference, source_sha256)
             VALUES ($1, 'ownerless', $2)`,
            [crypto.randomUUID(), "o".repeat(64)],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);
    } finally {
      client.release();
    }
  });

  it("the JOIN policy: B can neither read nor attach a stage to A's job", async () => {
    // A's job exists from the write test above; A may checkpoint its pages.
    const aJob = await runWithDbScope({ tenantId: tenantA }, () => store.listJobs(10, 0));
    expect(aJob).toHaveLength(1);
    const jobId = aJob[0]?.id as string;

    const client = await raw.connect();
    try {
      await runInTenantTransaction(client, { tenantId: tenantA }, (c) =>
        c.query(
          `INSERT INTO extract.page_stages (job_id, page, stage, input_hash, status)
           VALUES ($1, 1, 'vision1', 'h', 'done')`,
          [jobId],
        ),
      );
      const aStages = await runInTenantTransaction(client, { tenantId: tenantA }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.page_stages`),
      );
      expect(aStages).toBe("1");

      const bStages = await runInTenantTransaction(client, { tenantId: tenantB }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.page_stages`),
      );
      expect(bStages).toBe("0");

      // A child row is only insertable when its owning job passes the policy.
      await expect(
        runInTenantTransaction(client, { tenantId: tenantB }, (c) =>
          c.query(
            `INSERT INTO extract.page_stages (job_id, page, stage, input_hash)
             VALUES ($1, 1, 'vision1', 'h')`,
            [jobId],
          ),
        ),
      ).rejects.toThrow(/row-level security policy/);

      // No GUC at all: FORCE hides the child from the owner as well.
      const noGuc = await count(client, `SELECT COUNT(*)::text AS count FROM extract.page_stages`);
      expect(noGuc).toBe("0");
    } finally {
      client.release();
    }
  });

  it("uploads carry their tenant and vanish for another tenant", async () => {
    const uploadId = crypto.randomUUID();
    await runWithDbScope({ tenantId: tenantA }, () =>
      store.createUpload({
        upload_id: uploadId,
        reference: "tests/rls-a-upload.pdf",
        size: 10,
        created_by_tenant: tenantA,
      }),
    );
    const visible = await runWithDbScope({ tenantId: tenantA }, () => store.getUpload(uploadId));
    expect(visible?.upload_id).toBe(uploadId);
    const hidden = await runWithDbScope({ tenantId: tenantB }, () => store.getUpload(uploadId));
    expect(hidden).toBeNull();
  });

  it("vision_daily_usage is keyed to its own tenant column", async () => {
    const client = await raw.connect();
    try {
      await runInTenantTransaction(client, { tenantId: tenantA }, (c) =>
        c.query(
          `INSERT INTO extract.vision_daily_usage (tenant_id, day, pages_used)
           VALUES ($1, CURRENT_DATE, 3)`,
          [tenantA],
        ),
      );
      const own = await runInTenantTransaction(client, { tenantId: tenantA }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.vision_daily_usage`),
      );
      expect(own).toBe("1");
      const other = await runInTenantTransaction(client, { tenantId: tenantB }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.vision_daily_usage`),
      );
      expect(other).toBe("0");
    } finally {
      client.release();
    }
  });

  it("the same erasure-ledger key coexists per tenant under (tenant_id, key)", async () => {
    const key = `req-${suffix}`;
    const aClaim = await runWithDbScope({ tenantId: tenantA }, () =>
      store.claimErasure(tenantA, key, "fp-a"),
    );
    expect(aClaim.kind).toBe("claimed");
    // Tenant B claims the SAME key without seeing or colliding with A's row.
    const bClaim = await runWithDbScope({ tenantId: tenantB }, () =>
      store.claimErasure(tenantB, key, "fp-b"),
    );
    expect(bClaim.kind).toBe("claimed");

    await runWithDbScope({ tenantId: tenantA }, () =>
      store.transitionErasure(tenantA, key, "fp-a", "committed", { deleted: 0 }),
    );
    // A replays its committed result; B's row is untouched (still in flight).
    const replay = await runWithDbScope({ tenantId: tenantA }, () =>
      store.claimErasure(tenantA, key, "fp-a"),
    );
    expect(replay.kind).toBe("replay");
    const bAgain = await runWithDbScope({ tenantId: tenantB }, () =>
      store.claimErasure(tenantB, key, "fp-b"),
    );
    expect(bAgain.kind).toBe("in_flight");

    const client = await raw.connect();
    try {
      const both = await runInTenantTransaction(client, { operator: true }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.erasure_ledger WHERE key = $1`, [key]),
      );
      expect(both).toBe("2");
    } finally {
      client.release();
    }
  });

  it("the operator scope sees every row across tenants", async () => {
    const client = await raw.connect();
    try {
      const jobs = await runInTenantTransaction(client, { operator: true }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.jobs`),
      );
      expect(jobs).toBe("1");
      const stages = await runInTenantTransaction(client, { operator: true }, (c) =>
        count(c, `SELECT COUNT(*)::text AS count FROM extract.page_stages`),
      );
      expect(stages).toBe("1");
    } finally {
      client.release();
    }
    // The store's own read path honours the ambient operator scope too.
    const listed = await runWithDbScope({ operator: true }, () => store.listJobs(10, 0));
    expect(listed).toHaveLength(1);
  });

  it("onboarding reports the multi-tenant data under the operator scope", async () => {
    // A second tenant's job, so the count is a real multi-tenant signal.
    await runWithDbScope({ tenantId: tenantB }, () =>
      store.createJob({
        id: crypto.randomUUID(),
        reference: "tests/rls-b.pdf",
        source_sha256: "b".repeat(64),
        created_by_tenant: tenantB,
      }),
    );
    const client = await raw.connect();
    try {
      const status = await checkRlsOnboarding(client);
      expect(status.fullyEnforced).toBe(true);
      expect(status.roleBypassesRls).toBe(false);
      // Read via the policy's operator arm — an owner without the GUC would
      // count zero and falsely report "single-tenant".
      expect(status.tenantCount).toBe(2);
      expect(status.multiTenantDetected).toBe(true);
    } finally {
      client.release();
    }
  });
});
