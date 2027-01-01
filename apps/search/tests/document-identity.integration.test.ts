// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration tests for document identity against a REAL PostgreSQL + pgvector:
 *
 *   - source identification: exact (sha256 / text / Message-ID) duplicates
 *     collection-wide, near-duplicates of the same document key decided by
 *     version, the canonical reference of a document key, expiring claims, and
 *     a deleted document no longer counting;
 *   - version order in the final switch: an older version arriving late is
 *     indexed but does not become the latest;
 *   - e-mail threading across independent ingests (reply before parent, thread
 *     merge, subject fallback), attachment groups, and `expand=document`
 *     reading the whole thread chronologically.
 *
 * Self-skips when TEST_POSTGRES_URL is unset.
 */

import { createHash } from "node:crypto";
import express from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { Pool } from "pg";
import { pino } from "pino";
import type { DocumentVersion, EmailHeaders } from "@atf/extract-contract";
import type {
  EmbeddingBatchResponse,
  EmbeddingClient,
  EmbeddingResponse,
} from "../src/embedding-client.js";
import { createPostgresClient, type PostgresClient } from "../src/postgres-client.js";
import { createRevisionStore, type RevisionStore } from "../src/revision-store.js";
import { createBatchWorker } from "../src/batch-worker.js";
import {
  DEFAULT_IDENTITY_OPTIONS,
  identifySource,
  listDocumentSources,
  resolveDocumentGroups,
  type IdentifyInput,
} from "../src/document-identity.js";
import type { AccessScope } from "../src/access-scope.js";
import { createDocumentSourceHandlers } from "../src/handlers/document-sources.js";
import { createRevisionHandlers } from "../src/handlers/revisions.js";

const CONNECTION = process.env.TEST_POSTGRES_URL;
const describeIfPg = CONNECTION ? describe : describe.skip;

const VECTOR_SIZE = 8;
const TENANT = `idtest-${Date.now()}`;
const logger = pino({ level: "silent" });

const scope: AccessScope = {
  principal: { userId: undefined, userGroups: [], scopes: [], source: "asserted" },
  userId: undefined,
  userGroups: [],
  tenantId: TENANT,
  scopes: [],
  service: true,
};

function fakeEmbeddingClient(): EmbeddingClient {
  const vector = (): number[] =>
    new Array<number>(VECTOR_SIZE).fill(0).map((_, i) => (i === 0 ? 1 : 0.01));
  return {
    async embed(): Promise<EmbeddingResponse> {
      return { ok: true, result: { vector: vector() } };
    },
    async embedBatch(texts: string[]): Promise<EmbeddingBatchResponse> {
      return { ok: true, result: { vectors: texts.map(() => vector()) } };
    },
  };
}

function ndjson(record: unknown): { body: Buffer; digest: string } {
  const body = Buffer.from(`${JSON.stringify(record)}\n`);
  return { body, digest: createHash("sha256").update(body).digest("hex") };
}

const sha = (s: string): string => createHash("sha256").update(s).digest("hex");

describeIfPg("document identity · real postgres", () => {
  let pool: Pool;
  let store: RevisionStore;
  let pg: PostgresClient;
  const collection = `idtest_${Date.now()}_${Math.floor(Math.random() * 1e6)}`;

  beforeAll(async () => {
    pool = new Pool({ connectionString: CONNECTION });
    store = createRevisionStore(pool);
    await store.ensureSchema();
    pg = createPostgresClient({
      connectionString: CONNECTION ?? "",
      logger,
      statsFlushIntervalMs: 3_600_000,
    });
    const ensured = await pg.ensureCollection(collection, VECTOR_SIZE);
    expect(ensured.ok).toBe(true);
    // The legacy asset table (global migration v4) that delete-by-reference
    // cleans up; a bare test database has not run the migrations.
    await pool.query(`
      CREATE TABLE IF NOT EXISTS vs_document_assets (
        tenant_id TEXT NOT NULL, collection TEXT NOT NULL, asset_id TEXT NOT NULL,
        document_reference TEXT NOT NULL, figure_id TEXT NOT NULL, mime_type TEXT NOT NULL,
        data BYTEA NOT NULL, checksum TEXT,
        created TIMESTAMPTZ NOT NULL DEFAULT NOW(), modified TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (tenant_id, collection, asset_id)
      )`).catch(() => {});
  }, 60_000);

  afterAll(async () => {
    try {
      await pg?.deleteCollection(collection);
    } catch {
      /* ignore */
    }
    for (const table of [
      "vs_ingest_batches",
      "vs_segments",
      "vs_document_revisions",
      "vs_revisions",
      "vs_document_sources",
      "vs_mail_messages",
      "vs_document_groups",
    ]) {
      await pool.query(`DELETE FROM ${table} WHERE tenant_id = $1`, [TENANT]).catch(() => {});
    }
    await pg?.close();
    await pool.end();
  });

  function identify(input: Partial<IdentifyInput> & Pick<IdentifyInput, "sourceId" | "reference">) {
    const reference = input.reference;
    return identifySource(pool, {
      tenantId: TENANT,
      collection,
      phase: "source",
      documentKey: reference.replace(/\.[a-z]+$/, ""),
      sourceSha256: sha(input.sourceId),
      dedup: "auto",
      acl: { allowedUsers: [], allowedGroups: [] },
      ...input,
    });
  }

  async function drain(): Promise<void> {
    const worker = createBatchWorker(pool, fakeEmbeddingClient(), { intervalMs: 0, onlyTenantId: TENANT });
    const outcomes = await worker.drain();
    worker.stop();
    expect(outcomes.filter((o) => o.kind === "error" || o.kind === "deferred")).toEqual([]);
  }

  /** Stage and commit a one-page revision; returns the commit result. */
  async function ingest(args: {
    reference: string;
    text: string;
    sourceId?: string;
    version?: DocumentVersion;
    metadata?: Record<string, unknown>;
    /** Accept the final commit before the batches are processed. */
    leavePending?: boolean;
    email?: EmailHeaders;
    parentReference?: string;
    acl?: { allowedUsers: string[]; allowedGroups: string[] };
  }) {
    const created = await store.createRevision({
      tenantId: TENANT,
      collection,
      reference: args.reference,
      ttlMs: 60_000,
      ...(args.sourceId ? { sourceId: args.sourceId } : {}),
      ...(args.acl ? { acl: args.acl } : {}),
    });
    if (!created.ok) throw new Error(`create failed: ${created.error.code}`);
    const revisionId = created.result.revision.revisionId;
    const begin = {
      type: "document.begin",
      contract: "atf-extract/2.1.0",
      reference: args.reference,
      source: { filename: args.reference, mimeType: "application/pdf", bytes: 1, sha256: "a".repeat(64) },
      pipeline: { extractor: "test" },
      pageCount: 1,
      ...(args.version ? { version: args.version } : {}),
      ...(args.metadata ? { metadata: args.metadata } : {}),
      ...(args.email ? { email: args.email } : {}),
      ...(args.parentReference ? { parentReference: args.parentReference } : {}),
    };
    const page = {
      type: "page",
      page: 1,
      size: { wPt: 595, hPt: 842 },
      class: "text",
      blocks: [{ type: "paragraph", id: "p1-b1", page: 1, text: args.text }],
      assets: [],
      warnings: [],
    };
    const end = { type: "document.end", reference: args.reference, pageCount: 1 };
    for (const [seq, record] of [[0, begin], [1, page], [2, end]] as const) {
      const batch = ndjson(record);
      const staged = await store.stageBatch({
        tenantId: TENANT,
        collection,
        revisionId,
        seq,
        body: batch.body,
        contentDigest: batch.digest,
        ttlMs: 60_000,
      });
      if (!staged.ok) throw new Error(`stage failed: ${staged.error.code} ${JSON.stringify(staged.error.issues)}`);
    }
    if (!args.leavePending) await drain();
    const committed = await store.finalCommit({ tenantId: TENANT, collection, revisionId });
    if (!committed.ok) throw new Error(`commit failed: ${committed.error.code}`);
    return { revisionId, ...committed.result };
  }

  async function searchTerm(term: string, as: AccessScope = scope) {
    const res = await pg.search(
      term,
      new Array<number>(VECTOR_SIZE).fill(0),
      50,
      collection,
      as,
      undefined,
      false,
      false,
      0,
      undefined,
      undefined,
      undefined,
      undefined,
      true,
    );
    if (!res.ok) throw new Error(`search failed: ${res.error.code}`);
    return res.result;
  }

  describe("identify", () => {
    it("a concurrent ingest of the same file is a duplicate of the pending claim", async () => {
      const first = await identify({ sourceId: "job-a1", reference: "/dup/a.pdf", sourceSha256: sha("bytes-a") });
      expect(first).toEqual({ decision: "new", canonicalReference: "/dup/a.pdf" });
      const second = await identify({ sourceId: "job-a2", reference: "/other/a-copy.pdf", sourceSha256: sha("bytes-a") });
      expect(second.decision).toBe("duplicate");
      expect(second.duplicateOf).toMatchObject({ reference: "/dup/a.pdf", sourceId: "job-a1", match: "sha256" });
      // Replays keep the decision.
      const replay = await identify({ sourceId: "job-a2", reference: "/other/a-copy.pdf", phase: "content", sourceSha256: sha("bytes-a") });
      expect(replay.decision).toBe("duplicate");
    });

    it("the same normalised text is a duplicate anywhere in the collection", async () => {
      await identify({ sourceId: "job-t1", reference: "/t/one.pdf", phase: "content", textHash: sha("text-t") });
      const other = await identify({ sourceId: "job-t2", reference: "/t/two.docx", phase: "content", textHash: sha("text-t") });
      expect(other.decision).toBe("duplicate");
      expect(other.duplicateOf?.match).toBe("text");
    });

    it("dedup=off registers without skipping", async () => {
      await identify({ sourceId: "job-o1", reference: "/o/x.pdf", sourceSha256: sha("bytes-o") });
      const off = await identify({ sourceId: "job-o2", reference: "/o/y.pdf", sourceSha256: sha("bytes-o"), dedup: "off" });
      expect(off.decision).toBe("new");
    });

    it("an expired claim no longer counts", async () => {
      await identifySource(
        pool,
        {
          tenantId: TENANT,
          collection,
          sourceId: "job-e1",
          phase: "source",
          reference: "/e/x.pdf",
          documentKey: "/e/x",
          sourceSha256: sha("bytes-e"),
          dedup: "auto",
          acl: { allowedUsers: [], allowedGroups: [] },
        },
        { ...DEFAULT_IDENTITY_OPTIONS, claimTtlMs: 1 },
      );
      await new Promise((r) => setTimeout(r, 20));
      const again = await identify({ sourceId: "job-e2", reference: "/e/y.pdf", sourceSha256: sha("bytes-e") });
      expect(again.decision).toBe("new");
    });

    it("another format of an indexed document resolves to its reference; same version is a near-duplicate, a new version is not", async () => {
      const signature = Array.from({ length: 64 }, (_, i) => i);
      const nearly = signature.map((v, i) => (i < 2 ? v + 1000 : v)); // 62/64 ≈ 0.97
      const v1 = { label: "1.0", source: "page_label" as const };
      await identify({
        sourceId: "job-h1", reference: "/hb/handbuch.pdf", phase: "content",
        minhash: signature, version: v1, textHash: sha("hb-pdf"),
      });
      const committed = await ingest({ reference: "/hb/handbuch.pdf", text: "Handbuch Version eins", sourceId: "job-h1", version: v1 });
      expect(committed.isLatest).toBe(true);

      const sameVersion = await identify({
        sourceId: "job-h2", reference: "/hb/handbuch.docx", phase: "content",
        minhash: nearly, version: v1, textHash: sha("hb-docx"),
      });
      expect(sameVersion.decision).toBe("duplicate");
      expect(sameVersion.canonicalReference).toBe("/hb/handbuch.pdf");
      expect(sameVersion.duplicateOf).toMatchObject({ reference: "/hb/handbuch.pdf", match: "similar" });

      const newer = await identify({
        sourceId: "job-h3", reference: "/hb/handbuch.docx", phase: "content",
        minhash: nearly, version: { label: "1.1", source: "page_label" }, textHash: sha("hb-docx-11"),
      });
      expect(newer).toEqual({ decision: "new_version", canonicalReference: "/hb/handbuch.pdf" });

      const sources = await listDocumentSources(pool, {
        tenantId: TENANT,
        collection,
        reference: "/hb/handbuch.pdf",
        scope,
      });
      expect(sources.map((s) => [s.sourceId, s.status])).toEqual([
        ["job-h1", "indexed"],
        ["job-h2", "duplicate"],
        ["job-h3", "pending"],
      ]);
    });

    it("a deleted document is not a duplicate target any more", async () => {
      await identify({ sourceId: "job-d1", reference: "/del/x.pdf", sourceSha256: sha("bytes-d") });
      await ingest({ reference: "/del/x.pdf", text: "Loeschkandidat", sourceId: "job-d1" });
      const dup = await identify({ sourceId: "job-d2", reference: "/del/x.pdf", sourceSha256: sha("bytes-d") });
      expect(dup.decision).toBe("duplicate");
      const deleted = await pg.delete({}, collection, scope, "/del/x.pdf");
      expect(deleted).toMatchObject({ ok: true });
      const again = await identify({ sourceId: "job-d3", reference: "/del/x.pdf", sourceSha256: sha("bytes-d") });
      expect(again).toEqual({ decision: "new", canonicalReference: "/del/x.pdf" });
    });
  });

  describe("version order", () => {
    it("an older version committed later is indexed but not latest; a newer one switches", async () => {
      const v2 = await ingest({ reference: "/ver/doc.pdf", text: "zweitausgabe inhalt", version: { label: "2.0", source: "page_label" } });
      expect(v2.isLatest).toBe(true);
      const v1 = await ingest({ reference: "/ver/doc.pdf", text: "erstausgabe inhalt", version: { label: "1.0", source: "page_label" } });
      expect(v1.committed).toBe(true);
      expect(v1.isLatest).toBe(false);
      expect(await searchTerm("zweitausgabe")).toHaveLength(1);
      expect(await searchTerm("erstausgabe")).toHaveLength(0);

      // A replayed commit of the older revision is still a success.
      const replay = await store.finalCommit({ tenantId: TENANT, collection, revisionId: v1.revisionId });
      expect(replay.ok && replay.result.isLatest).toBe(false);

      const v3 = await ingest({ reference: "/ver/doc.pdf", text: "drittausgabe inhalt", version: { label: "3.0", source: "page_label" } });
      expect(v3.isLatest).toBe(true);
      expect(await searchTerm("zweitausgabe")).toHaveLength(0);
      expect(await searchTerm("drittausgabe")).toHaveLength(1);
    });

    it("without comparable versions the last commit wins", async () => {
      await ingest({ reference: "/ver/free.pdf", text: "freiversion alpha", version: { label: "2.0", source: "page_label" } });
      const later = await ingest({ reference: "/ver/free.pdf", text: "freiversion beta", version: { date: "2020-01-01", source: "page_date" } });
      expect(later.isLatest).toBe(true);
    });
  });

  describe("e-mail threads", () => {
    const mail = (messageId: string, extra: Partial<EmailHeaders> = {}): EmailHeaders => ({
      messageId,
      inReplyTo: [],
      references: [],
      to: [{ address: "team@example.com" }],
      cc: [],
      attachments: [],
      from: { address: "anna@example.com" },
      ...extra,
    });

    it("threads independently ingested messages, in any order, and merges threads", async () => {
      // The reply arrives before its parent.
      await ingest({
        reference: "/mail/b.eml", text: "Antwort bravo",
        email: mail("b@x", { inReplyTo: ["a@x"], references: ["a@x"], subject: "AW: Angebot", date: "2025-01-02T10:00:00Z" }),
      });
      await ingest({
        reference: "/mail/a.eml", text: "Frage alpha",
        email: mail("a@x", { subject: "Angebot", date: "2025-01-01T10:00:00Z" }),
      });
      // An unrelated message starts its own thread …
      await ingest({
        reference: "/mail/d.eml", text: "Separat delta",
        email: mail("d@x", { subject: "Lieferung", date: "2025-01-03T10:00:00Z" }),
      });
      let groups = await resolveDocumentGroups(pool, {
        tenantId: TENANT, collection, references: ["/mail/a.eml", "/mail/b.eml", "/mail/d.eml"],
      });
      expect(groups.get("/mail/a.eml")?.id).toBe(groups.get("/mail/b.eml")?.id);
      expect(groups.get("/mail/d.eml")?.id).not.toBe(groups.get("/mail/a.eml")?.id);

      // … until a message references both: the threads merge.
      await ingest({
        reference: "/mail/e.eml", text: "Zusammen echo",
        email: mail("e@x", { references: ["a@x", "d@x"], subject: "AW: Angebot", date: "2025-01-04T10:00:00Z" }),
      });
      groups = await resolveDocumentGroups(pool, {
        tenantId: TENANT, collection, references: ["/mail/a.eml", "/mail/b.eml", "/mail/d.eml", "/mail/e.eml"],
      });
      const ids = new Set([...groups.values()].map((g) => g.id));
      expect(ids.size).toBe(1);
      expect(groups.get("/mail/a.eml")?.kind).toBe("email_thread");
    });

    it("joins a reply without threading headers by subject and participant", async () => {
      await ingest({
        reference: "/mail/f.eml", text: "Nachtrag foxtrot",
        email: mail("f@x", { subject: "Re: Angebot", date: "2025-01-05T10:00:00Z" }),
      });
      const groups = await resolveDocumentGroups(pool, {
        tenantId: TENANT, collection, references: ["/mail/a.eml", "/mail/f.eml"],
      });
      expect(groups.get("/mail/f.eml")?.id).toBe(groups.get("/mail/a.eml")?.id);
    });

    it("an attachment inherits its e-mail's thread", async () => {
      await ingest({ reference: "/mail/a.eml/preisliste.pdf", text: "Preisliste golf", parentReference: "/mail/a.eml" });
      const groups = await resolveDocumentGroups(pool, {
        tenantId: TENANT, collection, references: ["/mail/a.eml", "/mail/a.eml/preisliste.pdf"],
      });
      expect(groups.get("/mail/a.eml/preisliste.pdf")).toMatchObject({
        id: groups.get("/mail/a.eml")?.id,
        kind: "email_thread",
      });
    });

    it("expand=document returns the whole thread chronologically", async () => {
      const res = await pg.expandUnit(collection, scope, "document", { baseRef: "/mail/b.eml" });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      const text = res.result.map((u) => u.content).join(" | ");
      expect(text.indexOf("alpha")).toBeLessThan(text.indexOf("bravo"));
      expect(text.indexOf("bravo")).toBeLessThan(text.indexOf("delta"));
      expect(text.indexOf("delta")).toBeLessThan(text.indexOf("echo"));
      expect(text).toContain("foxtrot");
      // Attachments are not part of the conversation text.
      expect(text).not.toContain("golf");
    });

    it("expand=document of a plain document is the document", async () => {
      const res = await pg.expandUnit(collection, scope, "document", { baseRef: "/ver/doc.pdf" });
      expect(res.ok && res.result.map((u) => u.content).join(" ")).toContain("drittausgabe");
    });
  });

  describe("GET /v2/documents/{ref}", () => {
    const user = (userId: string): AccessScope => ({
      ...scope,
      principal: { userId, userGroups: [], scopes: [], source: "asserted" },
      userId,
      service: false,
    });

    async function current(reference: string, as: AccessScope | null = scope) {
      const a = express();
      a.use((_req, res, next) => {
        if (as) res.locals.accessScope = as;
        res.locals.resolvedCollection = collection;
        next();
      });
      a.get("/v2/documents/:ref", createRevisionHandlers(store, { revisionTtlMs: 60_000, logger }).getDocument);
      const res = await request(a).get(`/v2/documents/${encodeURIComponent(reference)}`);
      return { status: res.status, body: res.body };
    }
    const missing = {
      status: 404,
      body: { error: "document has no current revision", code: "DOCUMENT_NOT_FOUND" },
    };

    it("names the live revision and version, before and after a switch", async () => {
      const reference = "/cur/doc.pdf";
      const first = { label: "1.0", date: "2026-01-01", source: "explicit" as const };
      const v1 = await ingest({ reference, text: "aktuell eins", version: first });
      expect(await current(reference)).toEqual({
        status: 200,
        body: { reference, revisionId: v1.revisionId, status: "committed", commitPending: false, version: first },
      });

      // A staged but uncommitted revision is not live.
      const open = await store.createRevision({ tenantId: TENANT, collection, reference, ttlMs: 60_000 });
      expect(open.ok).toBe(true);
      expect((await current(reference)).body.revisionId).toBe(v1.revisionId);

      const v2 = await ingest({ reference, text: "aktuell zwei", version: { label: "2.0", source: "explicit" } });
      expect((await current(reference)).body).toMatchObject({
        revisionId: v2.revisionId,
        version: { label: "2.0" },
      });

      // An older version arriving late does not become the live one.
      await ingest({ reference, text: "aktuell alt", version: { label: "1.5", source: "explicit" } });
      expect((await current(reference)).body.revisionId).toBe(v2.revisionId);

      // The route agrees with search.
      expect((await searchTerm("aktuell")).map((r) => r.revision_id)).toEqual([v2.revisionId]);
    });

    it("omits version when none is stored and canonicalises the reference", async () => {
      const { revisionId } = await ingest({ reference: "/cur/ohne.pdf", text: "ohne version" });
      expect((await current("cur/ohne.pdf")).body).toEqual({
        reference: "/cur/ohne.pdf",
        revisionId,
        status: "committed",
        commitPending: false,
      });
    });

    it("answers an unreadable document exactly like a missing one", async () => {
      const reference = "/cur/geheim.pdf";
      await ingest({ reference, text: "nur anna", acl: { allowedUsers: ["anna"], allowedGroups: [] } });
      const allowed = await current(reference, user("anna"));
      expect(allowed.status).toBe(200);
      expect(allowed.body).not.toHaveProperty("acl");
      expect(await current(reference, user("bob"))).toEqual(missing);
      expect(await current("/cur/gibt-es-nicht.pdf")).toEqual(missing);
    });

    it("is scoped to the tenant and requires one", async () => {
      expect((await current("/cur/doc.pdf")).status).toBe(200);
      expect(await current("/cur/doc.pdf", { ...scope, tenantId: `${TENANT}-other` })).toEqual(missing);
      expect((await current("/cur/doc.pdf", null)).status).toBe(403);
    });

    it("answers 404 after the document is deleted and while only a draft exists", async () => {
      const reference = "/cur/weg.pdf";
      const draft = await store.createRevision({ tenantId: TENANT, collection, reference, ttlMs: 60_000 });
      expect(draft.ok).toBe(true);
      expect(await current(reference)).toEqual(missing);
      await ingest({ reference, text: "bald weg" });
      expect((await current(reference)).status).toBe(200);
      expect(await pg.delete({}, collection, scope, reference)).toMatchObject({ ok: true });
      expect(await current(reference)).toEqual(missing);
    });

    it("reports a first progressive revision as partial", async () => {
      const reference = "/cur/wachsend.pdf";
      const created = await store.createRevision({
        tenantId: TENANT, collection, reference, ttlMs: 60_000, visibility: "progressive",
      });
      if (!created.ok) throw new Error(created.error.code);
      const { revisionId } = created.result.revision;
      const version = { label: "0.9", source: "explicit" };
      const records = [
        {
          type: "document.begin", contract: "atf-extract/2.1.0", reference, version, pageCount: 2,
          source: { filename: reference, mimeType: "application/pdf", bytes: 1, sha256: "a".repeat(64) },
          pipeline: { extractor: "test" },
        },
        {
          type: "page", page: 1, size: { wPt: 595, hPt: 842 }, class: "text", assets: [], warnings: [],
          blocks: [{ type: "paragraph", id: "p1-b1", page: 1, text: "wachsend seite eins" }],
        },
      ];
      for (const [seq, record] of records.entries()) {
        const { body, digest } = ndjson(record);
        const staged = await store.stageBatch({
          tenantId: TENANT, collection, revisionId, seq, body, contentDigest: digest, ttlMs: 60_000,
        });
        expect(staged.ok).toBe(true);
      }
      await drain();
      expect(await current(reference)).toEqual(missing);
      const segment = await store.commitSegment({
        tenantId: TENANT, collection, revisionId, reference, segment: 0, pages: { from: 1, to: 1 },
      });
      expect(segment).toMatchObject({ ok: true });
      expect((await current(reference)).body).toEqual({
        reference, revisionId, status: "partial", commitPending: false, version,
      });
    });

    it("rejects a reference with malformed percent-encoding", async () => {
      expect((await current("/cur/100%.pdf")).status).toBe(400);
    });
  });

  describe("POST /v2/documents/{ref}/revisions/{rev}/confirm", () => {
    const label = (value: string): DocumentVersion => ({ label: value, source: "explicit" });
    const fingerprint = (value: string) => ({ metadata: { content_fingerprint: value } });

    function app(as: AccessScope = scope) {
      const a = express();
      a.use(express.json());
      a.use((_req, res, next) => {
        res.locals.accessScope = as;
        res.locals.resolvedCollection = collection;
        next();
      });
      const handlers = createRevisionHandlers(store, { revisionTtlMs: 60_000, logger });
      a.get("/v2/documents/:ref", handlers.getDocument);
      a.post("/v2/documents/:ref/revisions/:rev/confirm", handlers.confirm);
      return a;
    }
    const read = async (reference: string) =>
      (await request(app()).get(`/v2/documents/${encodeURIComponent(reference)}`)).body;
    async function confirm(reference: string, revisionId: string, body: object, as?: AccessScope) {
      const res = await request(app(as))
        .post(`/v2/documents/${encodeURIComponent(reference)}/revisions/${revisionId}/confirm`)
        .send(body);
      return { status: res.status, code: res.body.code, body: res.body };
    }

    it("records the version without a new revision and keeps the stored one", async () => {
      const reference = "/conf/doc.md";
      const { revisionId } = await ingest({ reference, text: "bestaetigt", version: label("1.0"), ...fingerprint("fp-1") });
      expect(await read(reference)).toEqual({
        reference, revisionId, status: "committed", commitPending: false,
        version: label("1.0"), contentFingerprint: "fp-1",
      });

      const expected = {
        reference, revisionId, status: "committed", commitPending: false,
        version: label("1.0"), confirmedVersion: label("2.0"), contentFingerprint: "fp-1",
      };
      for (let i = 0; i < 2; i++) {
        const res = await confirm(reference, revisionId, { contentFingerprint: "fp-1", version: label("2.0") });
        expect(res).toMatchObject({ status: 200, body: expected });
        expect(res.body).not.toHaveProperty("acl");
      }
      expect(await read(reference)).toEqual(expected);
      const count = await pool.query(
        "SELECT count(*)::int AS n FROM vs_revisions WHERE tenant_id = $1 AND collection = $2 AND reference = $3",
        [TENANT, collection, reference],
      );
      expect(count.rows[0].n).toBe(1);
      expect((await searchTerm("bestaetigt")).map((r) => r.revision_id)).toEqual([revisionId]);

      // An older version arriving late replaces nothing.
      expect(await confirm(reference, revisionId, { contentFingerprint: "fp-1", version: label("1.5") }))
        .toMatchObject({ status: 409, code: "DOCUMENT_VERSION_OLDER" });
      expect(await read(reference)).toEqual(expected);
    });

    it("counts the confirmed version in the order of later commits", async () => {
      const reference = "/conf/order.md";
      const first = await ingest({ reference, text: "eins", version: label("1.0"), ...fingerprint("fp-1") });
      await confirm(reference, first.revisionId, { contentFingerprint: "fp-1", version: label("3.0") });
      expect((await ingest({ reference, text: "zwei", version: label("2.0") })).isLatest).toBe(false);
      expect((await read(reference)).revisionId).toBe(first.revisionId);

      // A new revision starts without a confirmation.
      const next = await ingest({ reference, text: "vier", version: label("4.0"), ...fingerprint("fp-4") });
      const body = await read(reference);
      expect(body).toMatchObject({ revisionId: next.revisionId, contentFingerprint: "fp-4" });
      expect(body).not.toHaveProperty("confirmedVersion");
      expect(await confirm(reference, first.revisionId, { contentFingerprint: "fp-1", version: label("5.0") }))
        .toMatchObject({ status: 409, code: "REVISION_NOT_CURRENT" });
    });

    it("reads and confirms a reference with umlauts in either Unicode form", async () => {
      const reference = "/conf/Übersicht/Verträge & Größen.md".normalize("NFC");
      const { revisionId } = await ingest({ reference, text: "umlaute", version: label("1.0"), ...fingerprint("fp-u") });
      const decomposed = reference.normalize("NFD");
      expect(decomposed).not.toBe(reference);
      for (const form of [reference, decomposed]) {
        expect(await read(form)).toMatchObject({ reference, revisionId });
        expect(await confirm(form, revisionId, { contentFingerprint: "fp-u", version: label("2.0") }))
          .toMatchObject({ status: 200, body: { reference, confirmedVersion: label("2.0") } });
      }
    });

    it("waits for a concurrent switch and then refuses the superseded revision", async () => {
      const reference = "/conf/race.md";
      const old = await ingest({ reference, text: "vorher", version: label("1.0"), ...fingerprint("fp-1") });
      // The final switch of another revision, held open: supersede the current
      // row and move the pointer in one uncommitted transaction.
      const other = await pool.connect();
      try {
        await other.query("BEGIN");
        await other.query(
          "UPDATE vs_revisions SET status = 'superseded' WHERE tenant_id = $1 AND collection = $2 AND revision_id = $3",
          [TENANT, collection, old.revisionId],
        );
        await other.query(
          `INSERT INTO vs_revisions (tenant_id, collection, revision_id, reference, status)
           VALUES ($1, $2, 'race-next', $3, 'committed')`,
          [TENANT, collection, reference],
        );
        await other.query(
          `UPDATE vs_document_revisions SET current_revision_id = 'race-next'
            WHERE tenant_id = $1 AND collection = $2 AND reference = $3`,
          [TENANT, collection, reference],
        );
        const pid = (await other.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        const pending = confirm(reference, old.revisionId, { contentFingerprint: "fp-1", version: label("2.0") });
        // Commit only once the confirmation is provably blocked on this lock.
        await vi.waitFor(async () => {
          const blocked = await pool.query(
            "SELECT 1 FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))",
            [pid],
          );
          expect(blocked.rows.length).toBe(1);
        }, { timeout: 5_000, interval: 20 });
        await other.query("COMMIT");
        expect(await pending).toMatchObject({ status: 409, code: "REVISION_NOT_CURRENT" });
      } finally {
        await other.query("ROLLBACK").catch(() => {});
        other.release();
      }
      const row = await pool.query(
        `SELECT document_info->'confirmedVersion' AS confirmed FROM vs_revisions
          WHERE tenant_id = $1 AND collection = $2 AND revision_id = $3`,
        [TENANT, collection, old.revisionId],
      );
      expect(row.rows[0].confirmed).toBeNull();
      expect(await read(reference)).toMatchObject({ revisionId: "race-next" });
    });

    it("refuses a different or missing fingerprint and a foreign reference", async () => {
      const a = await ingest({ reference: "/conf/a.md", text: "a", ...fingerprint("fp-a") });
      const b = await ingest({ reference: "/conf/b.md", text: "b" });
      const body = { contentFingerprint: "fp-x", version: label("1.0") };
      expect(await confirm("/conf/a.md", a.revisionId, body))
        .toMatchObject({ status: 409, code: "CONTENT_FINGERPRINT_MISMATCH" });
      expect(await confirm("/conf/b.md", b.revisionId, body))
        .toMatchObject({ status: 409, code: "CONTENT_FINGERPRINT_MISMATCH" });
      expect(await confirm("/conf/b.md", a.revisionId, { ...body, contentFingerprint: "fp-a" }))
        .toMatchObject({ status: 409, code: "REVISION_REFERENCE_MISMATCH" });
      expect(await confirm("/conf/a.md", "gibt-es-nicht", body))
        .toMatchObject({ status: 404, code: "REVISION_NOT_FOUND" });
    });

    it("refuses while another revision waits to be switched", async () => {
      const reference = "/conf/pending.md";
      const live = await ingest({ reference, text: "live", version: label("1.0"), ...fingerprint("fp-1") });
      const next = await ingest({ reference, text: "wartet", version: label("2.0"), leavePending: true });
      expect(next.pending).toBe(true);
      expect(await read(reference)).toMatchObject({ revisionId: live.revisionId, commitPending: true });
      const body = { contentFingerprint: "fp-1", version: label("3.0") };
      expect(await confirm(reference, live.revisionId, body))
        .toMatchObject({ status: 409, code: "REVISION_COMMIT_PENDING" });
      expect(await confirm(reference, next.revisionId, body))
        .toMatchObject({ status: 409, code: "REVISION_NOT_CURRENT" });
      await drain();
      expect(await read(reference)).toMatchObject({ revisionId: next.revisionId, commitPending: false });
    });

    it("applies the row ACL and the tenant, without revealing the document", async () => {
      const reference = "/conf/geheim.md";
      const { revisionId } = await ingest({
        reference, text: "nur anna", acl: { allowedUsers: ["anna"], allowedGroups: [] }, ...fingerprint("fp-1"),
      });
      const as = (userId: string): AccessScope => ({
        ...scope,
        principal: { userId, userGroups: [], scopes: [], source: "asserted" },
        userId,
        service: false,
      });
      const body = { contentFingerprint: "fp-1", version: label("1.0") };
      const missing = { status: 404, code: "REVISION_NOT_FOUND" };
      expect(await confirm(reference, revisionId, body, as("bob"))).toMatchObject(missing);
      expect(await confirm(reference, revisionId, body, { ...scope, tenantId: `${TENANT}-other` })).toMatchObject(missing);
      expect(await read(reference)).not.toHaveProperty("confirmedVersion");
      expect((await confirm(reference, revisionId, body, as("anna"))).status).toBe(200);
    });

    it("validates the body", async () => {
      for (const body of [
        {},
        { contentFingerprint: "", version: label("1.0") },
        { contentFingerprint: "fp" },
        { contentFingerprint: "fp", version: { source: "explicit" } },
      ]) {
        expect(await confirm("/conf/doc.md", "rev", body))
          .toMatchObject({ status: 400, code: "INVALID_CONFIRM_REQUEST" });
      }
    });
  });

  describe("HTTP routes", () => {
    function app(withTenant = true) {
      const handlers = createDocumentSourceHandlers(pool, { identity: DEFAULT_IDENTITY_OPTIONS, logger });
      const a = express();
      a.use(express.json());
      a.use((_req, res, next) => {
        if (withTenant) res.locals.accessScope = scope;
        res.locals.resolvedCollection = collection;
        next();
      });
      a.post("/v2/sources/identify", handlers.identify);
      a.get("/v2/documents/:ref/sources", handlers.list);
      return a;
    }

    it("identifies over HTTP and validates the body", async () => {
      const ok = await request(app())
        .post("/v2/sources/identify")
        .send({
          sourceId: "http-1",
          phase: "source",
          reference: "/http/a.pdf",
          documentKey: "/http/a",
          sourceSha256: sha("http-bytes"),
        });
      expect(ok.status).toBe(200);
      expect(ok.body).toEqual({ decision: "new", canonicalReference: "/http/a.pdf" });

      const bad = await request(app()).post("/v2/sources/identify").send({ sourceId: "x", phase: "later" });
      expect(bad.status).toBe(400);
      expect(bad.body.code).toBe("INVALID_IDENTIFY_REQUEST");

      const noTenant = await request(app(false)).post("/v2/sources/identify").send({});
      expect(noTenant.status).toBe(403);
    });

    it("rejects a sources reference with malformed percent-encoding", async () => {
      const res = await request(app()).get(`/v2/documents/${encodeURIComponent("/hb/100%.pdf")}/sources`);
      expect(res.status).toBe(400);
      expect(res.body.error).toContain("percent-encoding");
    });

    it("lists a document's sources, duplicates included", async () => {
      const res = await request(app()).get(`/v2/documents/${encodeURIComponent("/hb/handbuch.pdf")}/sources`);
      expect(res.status).toBe(200);
      expect(res.body.sources.map((s: { sourceId: string }) => s.sourceId)).toEqual(["job-h1", "job-h2", "job-h3"]);
      expect(res.body.sources[1]).toMatchObject({
        status: "duplicate",
        requestedReference: "/hb/handbuch.docx",
        duplicateOf: { reference: "/hb/handbuch.pdf", match: "similar" },
      });
    });
  });

  describe("access control", () => {
    const userScope = (userId: string, groups: string[] = []): AccessScope => ({
      principal: { userId, userGroups: groups, scopes: [], source: "asserted" },
      userId,
      userGroups: groups,
      tenantId: TENANT,
      scopes: [],
      service: false,
    });
    const anna = { allowedUsers: ["anna"], allowedGroups: [] };
    const bob = { allowedUsers: ["bob"], allowedGroups: [] };

    it("units of a revision carry its row ACL", async () => {
      await ingest({ reference: "/acl/privat.pdf", text: "geheimwort kilo", acl: anna });
      expect(await searchTerm("geheimwort", userScope("anna"))).toHaveLength(1);
      expect(await searchTerm("geheimwort", userScope("bob"))).toHaveLength(0);
      expect(await searchTerm("geheimwort", userScope("carl", ["team"]))).toHaveLength(0);
      const expanded = await pg.expandUnit(collection, userScope("bob"), "document", { baseRef: "/acl/privat.pdf" });
      expect(expanded.ok && expanded.result).toEqual([]);
    });

    it("a document ingested for the group finance is visible to its members only", async () => {
      // The list Outpost sets from a source ACL and Extract passes on unchanged.
      await ingest({
        reference: "/acl/finanzen.pdf",
        text: "quartalszahl november",
        acl: { allowedUsers: [], allowedGroups: ["finance"] },
      });
      expect(await searchTerm("quartalszahl", userScope("carl", ["finance"]))).toHaveLength(1);
      expect(await searchTerm("quartalszahl", userScope("carl", ["team"]))).toHaveLength(0);
      expect(await searchTerm("quartalszahl", userScope("dora"))).toHaveLength(0);
    });

    it("the same file under another ACL is neither a duplicate nor a version of it", async () => {
      await identify({ sourceId: "acl-a1", reference: "/acl/bericht.pdf", sourceSha256: sha("acl-bytes"), acl: anna });
      await ingest({ reference: "/acl/bericht.pdf", text: "bericht lima", sourceId: "acl-a1", acl: anna });

      const other = await identify({
        sourceId: "acl-b1", reference: "/acl/bericht.docx", sourceSha256: sha("acl-bytes"), acl: bob,
      });
      expect(other).toEqual({ decision: "new", canonicalReference: "/acl/bericht.docx" });

      const same = await identify({
        sourceId: "acl-a2", reference: "/acl/bericht.docx", sourceSha256: sha("acl-bytes"), acl: anna,
      });
      expect(same.decision).toBe("duplicate");
      expect(same.canonicalReference).toBe("/acl/bericht.pdf");
    });

    it("a legacy document of another audience is not taken as the canonical reference", async () => {
      await ingest({ reference: "/acl/alt.pdf", text: "altbestand mike", acl: anna });
      const res = await identify({ sourceId: "acl-b2", reference: "/acl/alt.docx", acl: bob });
      expect(res.canonicalReference).toBe("/acl/alt.docx");
      const own = await identify({ sourceId: "acl-a3", reference: "/acl/alt.docx", acl: anna });
      expect(own.canonicalReference).toBe("/acl/alt.pdf");
    });

    it("lists a document's sources only to readers of the document", async () => {
      const forAnna = await listDocumentSources(pool, {
        tenantId: TENANT, collection, reference: "/acl/bericht.pdf", scope: userScope("anna"),
      });
      expect(forAnna.map((s) => s.sourceId)).toEqual(["acl-a1", "acl-a2"]);
      const forBob = await listDocumentSources(pool, {
        tenantId: TENANT, collection, reference: "/acl/bericht.pdf", scope: userScope("bob"),
      });
      expect(forBob).toEqual([]);
    });
  });
});
