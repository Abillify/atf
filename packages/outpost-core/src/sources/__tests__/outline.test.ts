// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the Outline adapter: listing, access lists, portable
 * Markdown, files, images, retries, and full runs. The wiki is a fake.
 */

import type { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import {
  collectListing,
  createOutlineSource,
  sourceConfigSchema,
  type OutlineSourceOptions,
  type SourceFetch,
  type SourceItem,
} from "../../index.js";
import { toPortableMarkdown } from "../outline-markdown.js";
import { makeHarness } from "../../../tests/fakes/run-harness.js";

const ORIGIN = "https://wiki.example.com";
const TOKEN = "test-token";
const noSignal = new AbortController().signal;
const uuid = (n: number): string => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);

interface Doc {
  id: string;
  collectionId: string;
  title: string;
  text: string;
  revision?: number;
  updatedAt?: string;
  parentDocumentId?: string;
  publishedAt?: string | null;
  archivedAt?: string | null;
  url?: string;
}

interface Wiki {
  collections: Array<{ id: string; name: string; permission: string | null; groups?: string[]; archivedAt?: string }>;
  docs: Doc[];
  files?: Record<string, Buffer | number>;
  /** Runs before each request; a returned status answers it. */
  before?: (method: string, body: Record<string, unknown>) => number | undefined;
}

function serve(wiki: Wiki) {
  const calls: Array<{ method: string; body: Record<string, unknown>; authorization?: string }> = [];
  const fetchImpl: SourceFetch = async (url, init) => {
    const parsed = new URL(url);
    const method = parsed.pathname.replace("/api/", "");
    const body = (init?.body !== undefined ? JSON.parse(init.body) : {}) as Record<string, unknown>;
    calls.push({ method, body, authorization: init?.headers?.["authorization"] });
    const reply = (status: number, data?: unknown, total?: number, bytes: Buffer = Buffer.alloc(0)) => ({
      status,
      ok: status < 300,
      json: async () => ({ data, ...(total !== undefined ? { pagination: { total } } : {}) }),
      text: async () => "",
      arrayBuffer: async () => new Uint8Array(bytes).buffer as ArrayBuffer,
      header: (name: string) => (status === 429 && name === "retry-after" ? "2" : undefined),
    });
    const forced = wiki.before?.(method, body);
    if (forced !== undefined) return reply(forced);
    const slice = <T,>(rows: T[]): T[] => {
      const offset = Number(body["offset"] ?? 0);
      return rows.slice(offset, offset + Number(body["limit"] ?? 25));
    };
    switch (method) {
      case "collections.list":
        return reply(200, slice(wiki.collections), wiki.collections.length);
      case "collections.group_memberships": {
        const groups = wiki.collections.find((c) => c.id === body["id"])?.groups ?? [];
        return reply(200, {
          groups: slice(groups).map((name) => ({ id: `id-${name}`, name })),
          groupMemberships: slice(groups).map((name) => ({ groupId: `id-${name}` })),
        });
      }
      case "documents.list": {
        const docs = wiki.docs.filter((d) => d.collectionId === body["collectionId"]);
        return reply(200, slice(docs).map((d) => ({ publishedAt: "2026-01-01T00:00:00Z", ...d })), docs.length);
      }
      case "documents.info": {
        const doc = wiki.docs.find((d) => d.id === body["id"]);
        return doc === undefined ? reply(404) : reply(200, { publishedAt: "2026-01-01T00:00:00Z", ...doc });
      }
      case "attachments.redirect": {
        const file = wiki.files?.[parsed.searchParams.get("id") ?? ""];
        if (file === undefined || typeof file === "number") return reply(file ?? 404);
        return reply(200, undefined, undefined, file);
      }
      default:
        return reply(404);
    }
  };
  return { fetchImpl, calls };
}

function source(wiki: Wiki, extra: Partial<OutlineSourceOptions> = {}) {
  const { fetchImpl, calls } = serve(wiki);
  const sleeps: number[] = [];
  const warnings: Array<Record<string, unknown>> = [];
  const adapter = createOutlineSource(
    { id: "wiki", url: ORIGIN, token: TOKEN, aclFromPermissions: true, attachments: true, embedImages: false, ...extra },
    {
      fetchImpl,
      sleep: async (ms) => void sleeps.push(ms),
      logger: { warn: (fields) => void warnings.push(fields) },
    },
  );
  const openItem = async (item: SourceItem | undefined): Promise<Readable> => {
    if (item === undefined) throw new Error("expected an item");
    return adapter.open(item, noSignal);
  };
  return { adapter, openItem, calls, sleeps, warnings };
}

async function list(adapter: ReturnType<typeof createOutlineSource>) {
  const result = await collectListing(adapter, noSignal);
  if (result.kind === "incomplete") throw result.error;
  return result.items;
}

async function read(stream: Readable): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of stream) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

const open = { id: "c1", name: "Handbook", permission: "read" };
const page = (n: number, extra: Partial<Doc> = {}): Doc => ({
  id: uuid(n),
  collectionId: "c1",
  title: `Page ${n}`,
  text: `Text ${n}`,
  revision: n,
  updatedAt: "2026-02-03T04:05:06.000Z",
  url: `/doc/page-${n}-abc`,
  ...extra,
});

describe("outline listing", () => {
  it("yields a page with title, breadcrumb, revision and an absolute link", async () => {
    const { adapter, calls } = source({
      collections: [open],
      docs: [page(1, { title: "Ops/Deploy" }), page(2, { parentDocumentId: uuid(1) })],
    });
    const items = await list(adapter);
    expect(items[1]).toMatchObject({
      quellId: uuid(2),
      name: `${uuid(2)}.md`,
      title: "Page 2",
      version: "2",
      link: `${ORIGIN}/doc/page-2-abc`,
      tags: ["Handbook"],
      metadata: { collection_name: "Handbook", path: "Handbook/Ops-Deploy/Page 2" },
      mimeType: "text/markdown",
    });
    expect(items[1]?.acl).toBeUndefined();
    expect(calls.every((c) => c.authorization === `Bearer ${TOKEN}`)).toBe(true);
  });

  it("leaves out empty, unpublished and archived pages and archived collections", async () => {
    const { adapter } = source({
      collections: [open, { id: "c2", name: "Old", permission: "read", archivedAt: "2026-01-01T00:00:00Z" }],
      docs: [
        page(1),
        page(2, { text: " \n" }),
        page(3, { publishedAt: null }),
        page(4, { archivedAt: "2026-01-01T00:00:00Z" }),
        page(5, { collectionId: "c2" }),
      ],
    });
    expect((await list(adapter)).map((i) => i.quellId)).toEqual([uuid(1)]);
  });

  it("applies include and exclude to the breadcrumb, and survives a parent cycle", async () => {
    const { adapter } = source(
      {
        collections: [open],
        docs: [page(1, { parentDocumentId: uuid(2) }), page(2, { parentDocumentId: uuid(1) }), page(3)],
      },
      { exclude: ["Handbook/Page 3"] },
    );
    expect((await list(adapter)).map((i) => i.quellId)).toEqual([uuid(1), uuid(2)]);
  });

  it("lists again when a page disappears between two requests", async () => {
    const wiki: Wiki = { collections: [open], docs: Array.from({ length: 150 }, (_, i) => page(i + 1)) };
    let removed = false;
    wiki.before = (method, body) => {
      if (!removed && method === "documents.list" && body["offset"] === 100) {
        removed = true;
        wiki.docs.shift(); // hides page 101 from the running listing
      }
      return undefined;
    };
    const ids = (await list(source(wiki).adapter)).map((i) => i.quellId);
    expect(ids).toHaveLength(149);
    expect(ids).toContain(uuid(101));
  });

  it("ends incomplete when the listing never settles", async () => {
    const wiki: Wiki = { collections: [open], docs: Array.from({ length: 300 }, (_, i) => page(i + 1)) };
    wiki.before = (method, body) => {
      if (method === "documents.list" && body["offset"] === 100) wiki.docs.shift();
      return undefined;
    };
    expect((await collectListing(source(wiki).adapter, noSignal)).kind).toBe("incomplete");
  });
});

describe("outline access", () => {
  const secret = { id: "c2", name: "Secret", permission: null, groups: ["Leads", "Guests"] };
  const docs = [page(1), page(2, { collectionId: "c2" })];

  it("maps the groups of a private collection by name or id; others do not count", async () => {
    const maps: Array<Record<string, string>> = [{ Leads: "team-leads" }, { "id-Leads": "team-leads" }];
    for (const aclGroupMap of maps) {
      const items = await list(source({ collections: [open, secret], docs }, { aclGroupMap }).adapter);
      expect(items.map((i) => i.acl)).toEqual([undefined, { allowedUsers: [], allowedGroups: ["team-leads"] }]);
    }
  });

  it("withdraws a private collection without a mapped group", async () => {
    const cases: Array<Partial<OutlineSourceOptions>> = [
      {},
      { aclGroupMap: { Other: "x" } },
      { aclFromPermissions: false, aclGroupMap: { Leads: "x" } },
    ];
    for (const extra of cases) {
      const { adapter, warnings } = source({ collections: [open, secret], docs }, extra);
      expect((await list(adapter)).map((i) => i.removal)).toEqual([undefined, "access-revoked"]);
      expect(warnings).toMatchObject([{ event: "outline.collection_skipped_no_acl", collectionId: "c2", documents: 1 }]);
    }
  });

  it("treats an unknown permission as private", async () => {
    const { adapter } = source({ collections: [{ ...open, permission: "something-new" }], docs: [page(1)] });
    expect((await list(adapter))[0]?.removal).toBe("access-revoked");
  });

  it("does not upload a page that moved after the listing", async () => {
    const wiki: Wiki = { collections: [open], docs: [page(1)] };
    const { adapter, openItem } = source(wiki);
    const [item] = await list(adapter);
    wiki.docs[0] = page(1, { collectionId: "c2" });
    await expect(openItem(item)).rejects.toThrow(/moved or was withdrawn/);
  });

  it("requires an effective access list and a safe address in the configuration", () => {
    const base = { type: "outline", id: "w", url: ORIGIN, tokenFile: "/t" };
    const ok = (extra: object): boolean => sourceConfigSchema.safeParse({ ...base, ...extra }).success;
    expect(ok({ acl: { groups: ["staff"] } })).toBe(true);
    expect(ok({ allowedGroups: ["staff"] })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ acl: {}, allowedGroups: ["staff"] })).toBe(false);
    expect(ok({ allowedGroups: [" "] })).toBe(false);
    expect(ok({ allowedGroups: ["staff"], url: "http://wiki.example.com" })).toBe(false);
    expect(ok({ allowedGroups: ["staff"], url: "http://localhost:3000" })).toBe(true);
  });
});

describe("outline markdown", () => {
  const A = uuid(7);

  it("makes links absolute and drops wiki-only markers", () => {
    const text = [
      ":::info",
      "Siehe [Über uns](/doc/ueber-uns-x1) und [extern](https://example.org/a).",
      ":::",
      "\\",
      `@[Kim](mention://${uuid(1)}/user/${uuid(2)}) pflegt [Plan](mention://${uuid(1)}/document/${uuid(3)})`,
      `![Skizze](/api/attachments.redirect?id=${A} "right-50 =269x284")`,
      "+++ Details",
    ].join("\n");
    expect(toPortableMarkdown(text, ORIGIN).split("\n")).toEqual([
      "",
      `Siehe [Über uns](${ORIGIN}/doc/ueber-uns-x1) und [extern](https://example.org/a).`,
      "",
      "",
      `@Kim pflegt [Plan](${ORIGIN}/doc/${uuid(3)})`,
      `![Skizze](${ORIGIN}/api/attachments.redirect?id=${A})`,
      "Details",
    ]);
  });

  it("never touches code", () => {
    const text = "`[a](/doc/x)` [b](/doc/y)\n```md\n[c](/doc/z)\n:::info\n\\\n```\n[d](/doc/w)";
    expect(toPortableMarkdown(text, ORIGIN)).toBe(
      `\`[a](/doc/x)\` [b](${ORIGIN}/doc/y)\n\`\`\`md\n[c](/doc/z)\n:::info\n\\\n\`\`\`\n[d](${ORIGIN}/doc/w)`,
    );
  });

  it("drops control characters that would make Extract refuse the page", () => {
    const text = "# Ein\u000bTitel\n\n| a\u000bb | c |\n\u0000x\u0008y\u001fz\n\n```\ncode\u0001\n```\ttab\u000cff\r\n";
    expect(toPortableMarkdown(text, ORIGIN)).toBe(
      "# Ein Titel\n\n| a b | c |\nxyz\n\n```\ncode\n```\ttab\u000cff\r\n",
    );
  });

  it("stays linear on hostile input", () => {
    const started = performance.now();
    toPortableMarkdown(`${"[".repeat(50_000)}\n${"![a](".repeat(20_000)}\n${"`".repeat(50_001)}`, ORIGIN);
    expect(performance.now() - started).toBeLessThan(3_000);
  });
});

describe("outline files and images", () => {
  const A = uuid(21);
  const B = uuid(22);

  it("yields readable files as documents linked to their page", async () => {
    const wiki: Wiki = {
      collections: [open],
      docs: [
        page(1, {
          text: `[Plan v2.pdf 4711](/api/attachments.redirect?id=${A}) [app.exe 5](/api/attachments.redirect?id=${B})`,
        }),
      ],
      files: { [A]: Buffer.from("%PDF-1.7") },
    };
    const { adapter, openItem } = source(wiki);
    const items = await list(adapter);
    expect(items).toHaveLength(2);
    expect(items[1]).toMatchObject({
      quellId: `${uuid(1)}/${A}`,
      name: "Plan v2.pdf",
      marker: A,
      link: `${ORIGIN}/doc/page-1-abc`,
      metadata: { attached_to: "Page 1" },
    });
    expect(items[1]?.version).toBeUndefined();
    expect(await read(await openItem(items[1]))).toBe("%PDF-1.7");
    expect(await list(source(wiki, { attachments: false }).adapter)).toHaveLength(1);
  });

  it("embeds images when asked to, and keeps a link for those it cannot load", async () => {
    const wiki: Wiki = {
      collections: [open],
      docs: [page(1, { text: `![a](/api/attachments.redirect?id=${A}) ![b](/api/attachments.redirect?id=${B})` })],
      files: { [A]: PNG, [B]: 403 },
    };
    const { adapter, openItem, warnings } = source(wiki, { embedImages: true });
    const [item] = await list(adapter);
    expect(await read(await openItem(item))).toBe(
      `![a](data:image/png;base64,${PNG.toString("base64")}) ![b](${ORIGIN}/api/attachments.redirect?id=${B})`,
    );
    expect(warnings).toMatchObject([{ event: "outline.image_not_embedded", attachmentId: B, reason: "status_403" }]);
  });

  it("fails the page on an outage instead of sending it without its images", async () => {
    const wiki: Wiki = {
      collections: [open],
      docs: [page(1, { text: `![a](/api/attachments.redirect?id=${A})` })],
      files: { [A]: 503 },
    };
    const { adapter, openItem } = source(wiki, { embedImages: true });
    const [item] = await list(adapter);
    await expect(openItem(item)).rejects.toThrow(/503/);
  });
});

describe("outline requests", () => {
  it("waits as told on 429 and reports a rejected token", async () => {
    let first = true;
    const wiki: Wiki = { collections: [open], docs: [page(1)] };
    wiki.before = () => {
      if (!first) return undefined;
      first = false;
      return 429;
    };
    const { adapter, sleeps } = source(wiki);
    expect(await list(adapter)).toHaveLength(1);
    expect(sleeps).toEqual([2000]);

    const rejected = await collectListing(source({ ...wiki, before: () => 401 }).adapter, noSignal);
    expect(rejected).toMatchObject({ kind: "incomplete", error: { name: "SourceRejectedError" } });
  });
});

describe("outline runs", () => {
  async function runs(wiki: Wiki, steps: Array<() => void>, config: Record<string, unknown> = {}) {
    const src = sourceConfigSchema.parse({
      type: "outline",
      id: "wiki",
      url: ORIGIN,
      tokenFile: "/t",
      dedup: "off",
      acl: { groups: ["staff"] },
    });
    const makeAdapter = () => source(wiki, { aclGroupMap: { Leads: "team-leads" } }).adapter;
    const first = await makeHarness({ items: [], source: src, makeAdapter, config });
    const reports = [await first.run()];
    await first.close();
    for (const step of steps) {
      step();
      const next = await makeHarness({ items: [], source: src, makeAdapter, config, dir: first.dir, fake: first.fake });
      reports.push(await next.run());
      await next.close();
    }
    return { fake: first.fake, reports };
  }

  it("uploads once, follows an edit and a new group, and removes a withdrawn collection", async () => {
    const wiki: Wiki = { collections: [{ ...open }], docs: [page(1), page(2)] };
    const { fake, reports } = await runs(
      wiki,
      [
        () => {},
        () => {
          wiki.docs[0] = page(1, { text: "Neu", revision: 9 });
        },
        () => {
          wiki.collections[0] = { ...open, permission: null, groups: ["Leads"] };
        },
        () => {
          wiki.collections[0] = { ...open, permission: null, groups: [] };
        },
      ],
      { mirrorDelete: false },
    );
    expect(reports.map((r) => r.outcome)).toEqual(["ok", "ok", "ok", "ok", "ok"]);
    expect(fake.ingests.map((i) => i.headers["x-allowed-groups"])).toEqual([
      "staff", "staff", "staff", "team-leads", "team-leads",
    ]);
    expect(fake.ingests[2]?.headers).toMatchObject({ "x-version": "9", "x-link": `${ORIGIN}/doc/page-1-abc` });
    expect(reports[4]?.counters.deleted).toBe(2);
  });
});
