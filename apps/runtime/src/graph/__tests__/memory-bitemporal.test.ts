// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** Bitemporal memory consolidation (ADR 0052, MEMORY_CONSOLIDATION). */
import { describe, expect, test } from "bun:test";
import { Hono } from "hono";
import {
  createMemoryStore,
  type MemoryScope,
  type MemoryStore,
} from "../memory-store.js";
import {
  factId,
  isValidAt,
  sanitizeOperations,
  type MemoryOperation,
  type MemoryOperationsExtract,
} from "../memory-consolidation.js";
import { InMemoryRagStore } from "../vector-store.js";
import type { Embedder } from "../semantic-cache.js";
import { memoryRetentionTarget } from "../../observability/retention-targets.js";
import { createComplianceRouter } from "../../routes/compliance.js";
import { RetentionService } from "../../observability/retention.js";
import { TOKEN_KEY, type AuthContext } from "../../middleware/auth.js";
import type { JwtVerifier } from "../../middleware/jwt-verifier.js";

/** Axes: kürzel, city, coffee. Words decide the vector, so ranking is predictable. */
const embedder: Embedder = {
  async embed(text: string): Promise<number[]> {
    const t = text.toLowerCase();
    return [
      t.includes("kürzel") ? 1 : 0,
      t.includes("berlin") || t.includes("paris") ? 1 : 0,
      t.includes("coffee") ? 1 : 0,
    ];
  },
};

const alice: MemoryScope = { userId: "alice", tenantId: "acme" };
const bob: MemoryScope = { userId: "bob", tenantId: "acme" };

function build(opts: {
  on: boolean;
  extract?: MemoryOperationsExtract;
  clock?: { t: number };
}) {
  const vectors = new InMemoryRagStore();
  const clock = opts.clock ?? { t: Date.parse("2026-12-01T10:00:00Z") };
  const store = createMemoryStore(
    {
      enabled: true,
      ...(opts.on
        ? {
            consolidation: {
              ...(opts.extract !== undefined ? { extract: opts.extract } : {}),
              now: () => new Date(clock.t),
            },
          }
        : {}),
    },
    vectors,
    embedder,
  ) as MemoryStore;
  return { store, vectors, clock };
}

const ops =
  (...list: MemoryOperation[]): MemoryOperationsExtract =>
  async () =>
    list;

describe("MEMORY_CONSOLIDATION=off keeps the stored shape", () => {
  test("a write carries only kind and createdAt, whatever the caller asks", async () => {
    const { store, vectors } = build({ on: false });
    await store.remember(alice, "Kürzel ALPHA-1", {
      id: "a",
      temporal: { validTo: "2020-01-01T00:00:00Z", sourceTrust: "untrusted" },
    });
    const docs = await vectors.listDocuments("mem\u001facme\u001falice");
    expect(Object.keys(docs[0]?.metadata ?? {}).sort()).toEqual(["createdAt", "kind"]);
    expect(store.captureTurn).toBeUndefined();
  });

  test("recall ignores validity-looking metadata and listing adds no attributes", async () => {
    const { store } = build({ on: false });
    await store.remember(alice, "Kürzel ALPHA-1", {
      id: "a",
      metadata: { validTo: "2020-01-01T00:00:00Z" },
    });
    expect((await store.recall(alice, "Kürzel", 5)).map((m) => m.id)).toEqual(["a"]);
    const [entry] = await store.listEntries(alice);
    expect(Object.keys(entry ?? {}).sort()).toEqual(["createdAt", "id", "kind", "text"]);
  });
});

describe("validity", () => {
  test("isValidAt: no attributes is valid, bounds are half-open, garbage is ignored", () => {
    const at = new Date("2026-12-01T10:00:00Z");
    expect(isValidAt(undefined, at)).toBe(true);
    expect(isValidAt({}, at)).toBe(true);
    expect(isValidAt({ validTo: "2026-12-01T10:00:00Z" }, at)).toBe(false);
    expect(isValidAt({ validTo: "2026-12-01T10:00:01Z" }, at)).toBe(true);
    expect(isValidAt({ validFrom: "2026-12-01T10:00:01Z" }, at)).toBe(false);
    expect(isValidAt({ validFrom: "2026-12-01T10:00:00Z" }, at)).toBe(true);
    expect(isValidAt({ validTo: "not a date", validFrom: 5 }, at)).toBe(true);
  });

  test("on: a write records recordedAt and the given attributes; reserved client keys are dropped", async () => {
    const { store } = build({ on: true });
    await store.remember(alice, "Kürzel ALPHA-1", {
      id: "a",
      metadata: { validTo: "2020-01-01T00:00:00Z", supersededBy: "x", note: "kept" },
      temporal: { sourceExecutionId: "ex-1", sourceTrust: "untrusted", confidence: 7 },
    });
    const [e] = await store.listEntries(alice);
    expect(e?.recordedAt).toBe("2026-12-01T10:00:00.000Z");
    expect(e?.sourceExecutionId).toBe("ex-1");
    expect(e?.sourceTrust).toBe("untrusted");
    expect(e?.confidence).toBe(1); // clamped
    expect(e?.validTo).toBeUndefined();
    expect(e?.supersededBy).toBeUndefined();
    expect((await store.recall(alice, "Kürzel", 5)).map((m) => m.id)).toEqual(["a"]);
  });

  test("recall hides closed and not-yet-valid facts and still fills topK from the rest", async () => {
    const { store, vectors } = build({ on: true });
    // Five closed facts rank above the one valid fact.
    for (let i = 0; i < 5; i++) {
      await store.remember(alice, `Kürzel OLD-${i}`, { id: `old${i}` });
    }
    await store.remember(alice, "Kürzel", { id: "cur" });
    await store.remember(alice, "Kürzel FUTURE", { id: "fut" });
    const col = "mem\u001facme\u001falice";
    for (const d of await vectors.listDocuments(col)) {
      if (d.id.startsWith("old"))
        await vectors.upsert(col, [{ id: d.id, text: d.text, embedding: [1, 0, 0], metadata: { ...d.metadata, validTo: "2026-11-01T00:00:00Z" } }]);
      if (d.id === "fut")
        await vectors.upsert(col, [{ id: d.id, text: d.text, embedding: [1, 0, 0], metadata: { ...d.metadata, validFrom: "2027-01-01T00:00:00Z" } }]);
    }
    expect((await store.recall(alice, "Kürzel", 1)).map((m) => m.id)).toEqual(["cur"]);
    const all = await store.listEntries(alice);
    expect(all.length).toBe(7); // history is kept
  });
});

describe("sanitizeOperations", () => {
  const known = new Set(["k1"]);
  test("keeps well-formed operations and drops the rest", () => {
    const { ops: kept, rejected } = sanitizeOperations(
      [
        { op: "add", text: "  a fact  ", confidence: 3 },
        { op: "update", id: "k1", text: "new" },
        { op: "update", id: "ghost", text: "new" },
        { op: "invalidate", id: "k1" },
        { op: "invalidate", id: "ghost" },
        { op: "add", text: "   " },
        { op: "frobnicate" },
        "junk",
        null,
      ],
      known,
      10,
      240,
    );
    expect(kept).toEqual([
      { op: "add", text: "a fact", confidence: 1 },
      { op: "update", id: "k1", text: "new" },
      { op: "invalidate", id: "k1" },
    ]);
    expect(rejected).toBe(6);
  });
  test("bounds the count and the text length; non-arrays give nothing", () => {
    const many = Array.from({ length: 5 }, (_, i) => ({ op: "add", text: `f${i}` }));
    expect(sanitizeOperations(many, known, 2, 240).ops.length).toBe(2);
    expect(sanitizeOperations([{ op: "add", text: "x".repeat(500) }], known, 2, 10).ops[0]).toEqual({ op: "add", text: "x".repeat(10) });
    expect(sanitizeOperations("nope", known, 2, 10)).toEqual({ ops: [], rejected: 0 });
  });
});

describe("consolidating capture", () => {
  const turn = { userMessage: "Mein Kürzel ist BETA-2" };

  test("an update supersedes the old fact: closed, linked, and recall returns only the new one", async () => {
    const clock = { t: Date.parse("2026-12-01T10:00:00Z") };
    const oldId = factId("Kürzel ALPHA-1");
    const { store } = build({
      on: true,
      clock,
      extract: ops({ op: "update", id: oldId, text: "Kürzel BETA-2", confidence: 0.9 }),
    });
    await store.remember(alice, "Kürzel ALPHA-1", { id: oldId });
    clock.t = Date.parse("2026-12-05T08:00:00Z");
    const r = await store.captureTurn?.(alice, turn, { sourceExecutionId: "ex-9", sourceTrust: "trusted" });
    expect(r).toEqual({ added: 0, updated: 1, invalidated: 0, rejected: 0 });

    const newId = factId("Kürzel BETA-2");
    const entries = await store.listEntries(alice);
    const o = entries.find((e) => e.id === oldId);
    const n = entries.find((e) => e.id === newId);
    expect(o?.validTo).toBe("2026-12-05T08:00:00.000Z");
    expect(o?.supersededBy).toBe(newId);
    expect(n?.validFrom).toBe("2026-12-05T08:00:00.000Z");
    expect(n?.recordedAt).toBe("2026-12-05T08:00:00.000Z");
    expect(n?.sourceExecutionId).toBe("ex-9");
    expect(n?.sourceTrust).toBe("trusted");
    expect(n?.confidence).toBe(0.9);
    expect((await store.recall(alice, "Kürzel", 5)).map((m) => m.id)).toEqual([newId]);
  });

  test("invalidate closes a fact without replacement; add stores a new one", async () => {
    const id = factId("Kürzel ALPHA-1");
    const { store } = build({
      on: true,
      extract: ops({ op: "invalidate", id }, { op: "add", text: "Trinkt coffee" }),
    });
    await store.remember(alice, "Kürzel ALPHA-1", { id });
    const r = await store.captureTurn?.(alice, { userMessage: "Kürzel gilt nicht mehr, ich trinke coffee" }, {});
    expect(r).toEqual({ added: 1, updated: 0, invalidated: 1, rejected: 0 });
    expect((await store.recall(alice, "Kürzel", 5, 0.5)).length).toBe(0);
    expect((await store.recall(alice, "coffee", 5, 0.5)).map((m) => m.text)).toEqual(["Trinkt coffee"]);
    const closed = (await store.listEntries(alice)).find((e) => e.id === id);
    expect(closed?.validTo).toBeDefined();
    expect(closed?.supersededBy).toBeUndefined();
  });

  test("the model can only name ids it was shown: another user's fact is untouched", async () => {
    const bobId = factId("Kürzel ZETA-9");
    const { store } = build({
      on: true,
      extract: ops({ op: "invalidate", id: bobId }, { op: "update", id: bobId, text: "Kürzel HACKED" }),
    });
    await store.remember(bob, "Kürzel ZETA-9", { id: bobId });
    const r = await store.captureTurn?.(alice, turn, {});
    expect(r).toEqual({ added: 0, updated: 0, invalidated: 0, rejected: 2 });
    expect((await store.recall(bob, "Kürzel", 5)).map((m) => m.text)).toEqual(["Kürzel ZETA-9"]);
    expect(await store.count(alice)).toBe(0);
  });

  test("an update to the same text changes nothing; two operations on one fact apply once", async () => {
    const id = factId("Kürzel ALPHA-1");
    const { store } = build({
      on: true,
      extract: ops(
        { op: "update", id, text: "Kürzel ALPHA-1" },
        { op: "update", id, text: "Kürzel BETA-2" },
        { op: "invalidate", id },
      ),
    });
    await store.remember(alice, "Kürzel ALPHA-1", { id });
    const r = await store.captureTurn?.(alice, turn, {});
    expect(r).toEqual({ added: 0, updated: 1, invalidated: 0, rejected: 2 });
  });

  test("an extractor that throws captures nothing and does not throw", async () => {
    const { store } = build({
      on: true,
      extract: async () => {
        throw new Error("model down");
      },
    });
    await store.remember(alice, "Kürzel ALPHA-1", { id: "a" });
    const r = await store.captureTurn?.(alice, turn, {});
    expect(r).toEqual({ added: 0, updated: 0, invalidated: 0, rejected: 0 });
    expect(await store.count(alice)).toBe(1);
  });

  test("untrusted provenance is stored as such", async () => {
    const { store } = build({ on: true, extract: ops({ op: "add", text: "Kürzel GAMMA-3" }) });
    await store.captureTurn?.(alice, turn, { sourceExecutionId: "ex-2", sourceTrust: "untrusted" });
    const [e] = await store.listEntries(alice);
    expect(e?.sourceTrust).toBe("untrusted");
    expect(e?.sourceExecutionId).toBe("ex-2");
  });

  test("on without an extractor tracks validity but offers no consolidating capture", () => {
    const { store } = build({ on: true });
    expect(store.captureTurn).toBeUndefined();
  });

  test("re-adding a closed fact makes it current again", async () => {
    const id = factId("Kürzel ALPHA-1");
    const { store } = build({ on: true, extract: ops({ op: "invalidate", id }) });
    await store.remember(alice, "Kürzel ALPHA-1", { id });
    await store.captureTurn?.(alice, turn, {});
    expect((await store.recall(alice, "Kürzel", 5)).length).toBe(0);
    await store.remember(alice, "Kürzel ALPHA-1", { id });
    expect((await store.recall(alice, "Kürzel", 5)).length).toBe(1);
  });
});

describe("erasure covers every version", () => {
  test("the subject erasure removes current and superseded facts", async () => {
    const oldId = factId("Kürzel ALPHA-1");
    const { store } = build({ on: true, extract: ops({ op: "update", id: oldId, text: "Kürzel BETA-2" }) });
    await store.remember(alice, "Kürzel ALPHA-1", { id: oldId });
    await store.captureTurn?.(alice, { userMessage: "Kürzel BETA-2" }, {});
    expect(await store.count(alice)).toBe(2);
    const erased = await memoryRetentionTarget(store).eraseSubject?.({ userId: "alice", tenantId: "acme" });
    expect(erased).toBe(2);
    expect(await store.count(alice)).toBe(0);
    expect(await store.listEntries(alice)).toEqual([]);
  });
});

describe("GET /v1/me/memory and DELETE /v1/me/memory/:id", () => {
  const CALLER = { iss: "https://idp.example.test/", sub: "alice", email: "alice@x.de", email_verified: true, tenant_id: "acme" };
  const verifier = (claims: Record<string, unknown>): JwtVerifier => ({
    enabled: true,
    verify: async () => true,
    decodePayload: () => claims,
  });
  function app(store: MemoryStore | undefined, claims: Record<string, unknown> = CALLER) {
    const a = new Hono<AuthContext>();
    a.use("*", async (c, next) => {
      c.set(TOKEN_KEY, "tok");
      await next();
    });
    a.route("/", createComplianceRouter({ retention: new RetentionService([]), jwtVerifier: verifier(claims), ...(store !== undefined ? { memoryStore: store } : {}) }));
    return a;
  }

  test("not mounted without a memory store", async () => {
    expect((await app(undefined).request("/v1/me/memory")).status).toBe(404);
  });

  test("lists own facts with provenance and validity, including closed versions", async () => {
    const oldId = factId("Kürzel ALPHA-1");
    const { store } = build({ on: true, extract: ops({ op: "update", id: oldId, text: "Kürzel BETA-2" }) });
    await store.remember(alice, "Kürzel ALPHA-1", { id: oldId });
    await store.captureTurn?.(alice, { userMessage: "Kürzel BETA-2" }, { sourceExecutionId: "ex-1", sourceTrust: "trusted" });
    await store.remember(bob, "Kürzel ZETA-9", { id: "bobs" });

    const res = await app(store).request("/v1/me/memory");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { facts: Array<Record<string, unknown>> };
    expect(body.facts.map((f) => f["text"]).sort()).toEqual(["Kürzel ALPHA-1", "Kürzel BETA-2"]);
    const closed = body.facts.find((f) => f["id"] === oldId);
    const current = body.facts.find((f) => f["id"] === factId("Kürzel BETA-2"));
    expect(closed?.["current"]).toBe(false);
    expect(closed?.["supersededBy"]).toBe(factId("Kürzel BETA-2"));
    expect(current?.["current"]).toBe(true);
    expect(current?.["sourceExecutionId"]).toBe("ex-1");
    expect(current?.["sourceTrust"]).toBe("trusted");
  });

  test("deletes one own fact; another user's id and an unknown id are 404", async () => {
    const { store } = build({ on: true });
    await store.remember(alice, "Kürzel ALPHA-1", { id: "mine" });
    await store.remember(bob, "Kürzel ZETA-9", { id: "bobs" });
    const a = app(store);
    expect((await a.request("/v1/me/memory/bobs", { method: "DELETE" })).status).toBe(404);
    expect(await store.count(bob)).toBe(1);
    expect((await a.request("/v1/me/memory/nope", { method: "DELETE" })).status).toBe(404);
    const ok = await a.request("/v1/me/memory/mine", { method: "DELETE" });
    expect(ok.status).toBe(200);
    expect(await store.count(alice)).toBe(0);
  });

  test("a token without iss/sub is rejected", async () => {
    const { store } = build({ on: true });
    const res = await app(store, { sub: "alice" }).request("/v1/me/memory");
    expect(res.status).toBe(401);
  });

  test("works with consolidation off too (plain listing, no attributes)", async () => {
    const { store } = build({ on: false });
    await store.remember(alice, "Kürzel ALPHA-1", { id: "a" });
    const body = (await (await app(store).request("/v1/me/memory")).json()) as { facts: Array<Record<string, unknown>> };
    expect(Object.keys(body.facts[0] ?? {}).sort()).toEqual(["createdAt", "current", "id", "kind", "text"]);
  });
});
