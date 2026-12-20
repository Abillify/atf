// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Staged versions of the flow store (`stageVersion`): candidates that are in
 * the history but not live. The same contract runs against the in-memory store
 * and, with TEST_POSTGRES_URL, against a real database.
 */

import { afterAll, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { type Database, wrapBunSql } from "../../db/database.js";
import type { FlowDefinition } from "../../types/flow.js";
import { type FlowStore, InMemoryFlowStore, PostgresFlowStore } from "../flow-store.js";

const PG_URL = process.env["TEST_POSTGRES_URL"];

const def = (name: string): FlowDefinition => ({
  id: "f",
  name,
  nodes: [{ id: "n", type: "llm" }],
  edges: [],
});

function contract(getStore: () => FlowStore): void {
  test("a staged version changes nothing that is live", async () => {
    const store = getStore();
    await store.saveDraft("f", def("live"));
    await store.publish("f");
    const before = await store.get("f");

    const staged = await store.stageVersion("f", def("candidate"), "optimizer:candidate");
    expect(staged).toMatchObject({ flowId: "f", version: 2, publishedBy: "optimizer:candidate" });
    expect(await store.get("f")).toEqual(before);
    expect((await store.listPublished()).map((f) => f.name)).toEqual(["live"]);
    expect((await store.listVersions("f")).map((v) => [v.version, v.definition.name])).toEqual([
      [2, "candidate"],
      [1, "live"],
    ]);
  });

  test("publish and rollback never reuse the number of a staged version", async () => {
    const store = getStore();
    await store.saveDraft("f", def("live"));
    await store.publish("f");
    await store.stageVersion("f", def("candidate"));
    await store.saveDraft("f", def("edited"));
    expect((await store.publish("f")).version).toBe(3);
    const live = await store.rollback("f", 2, "alice");
    expect(live).toMatchObject({ version: 4, published: { name: "candidate" } });
    expect((await store.listVersions("f")).map((v) => v.definition.name)).toEqual([
      "candidate",
      "edited",
      "candidate",
      "live",
    ]);
  });

  test("a flow that only exists as a file: staged, invisible, then made live", async () => {
    const store = getStore();
    expect((await store.stageVersion("f", def("candidate"))).version).toBe(1);
    expect(await store.get("f")).toBeUndefined();
    expect(await store.listAll()).toEqual([]);
    const live = await store.rollback("f", 1, "alice");
    expect(live).toMatchObject({ version: 2, updatedBy: "alice", published: { name: "candidate" } });
    expect((await store.listPublished()).map((f) => f.name)).toEqual(["candidate"]);
  });

  test("rollback still rejects unknown flows and versions", async () => {
    const store = getStore();
    await expect(store.rollback("f", 1)).rejects.toMatchObject({ code: "not_found" });
    await store.stageVersion("f", def("candidate"));
    await expect(store.rollback("f", 9)).rejects.toMatchObject({ code: "no_version" });
  });
}

describe("InMemoryFlowStore — staged versions", () => {
  let store: FlowStore;
  beforeEach(() => {
    store = new InMemoryFlowStore();
  });
  contract(() => store);
});

describe.skipIf(PG_URL === undefined)("PostgresFlowStore — staged versions", () => {
  const schema = `flow_store_${crypto.randomUUID().replaceAll("-", "")}`;
  let sql: InstanceType<typeof Bun.SQL>;
  let db: Database;

  beforeAll(async () => {
    sql = new Bun.SQL(PG_URL ?? "", { max: 1 });
    db = wrapBunSql(sql);
    await sql.unsafe(`CREATE SCHEMA ${schema}`);
    await sql.unsafe(`SET search_path TO ${schema}`);
    await sql.unsafe(`CREATE TABLE flows (
      id TEXT PRIMARY KEY, name TEXT NOT NULL, draft JSONB, published JSONB,
      version INTEGER NOT NULL DEFAULT 0, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by TEXT)`);
    await sql.unsafe(`CREATE TABLE flow_versions (
      flow_id TEXT NOT NULL, version INTEGER NOT NULL, definition JSONB NOT NULL,
      published_at TIMESTAMPTZ NOT NULL DEFAULT now(), published_by TEXT,
      PRIMARY KEY (flow_id, version))`);
    await sql.unsafe(`CREATE TABLE flow_drafts (
      flow_id TEXT NOT NULL, draft_id TEXT NOT NULL, label TEXT NOT NULL,
      definition JSONB NOT NULL, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      updated_by TEXT, PRIMARY KEY (flow_id, draft_id))`);
  });
  beforeEach(async () => {
    await sql.unsafe("TRUNCATE flows, flow_versions, flow_drafts");
  });
  afterAll(async () => {
    await sql?.unsafe(`DROP SCHEMA IF EXISTS ${schema} CASCADE`).catch(() => {});
    await sql?.close();
  });
  contract(() => new PostgresFlowStore(db));
});
