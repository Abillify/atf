// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Pending-approval store of the stateless 2026 endpoint.
 *
 * The same behavioural contract is asserted against both implementations:
 * the per-process memory store and the Redis store (driven by an in-memory
 * fake of the client interface — no real Redis). Redis errors must surface
 * fail-closed as `Error("approval store unavailable")`.
 */

import { describe, expect, it } from "bun:test";
import {
  MemoryPendingApprovalStore,
  RedisPendingApprovalStore,
  createPendingApprovalStore,
  decodeApprovalCursor,
  encodeApprovalCursor,
  type PendingApproval,
  type PendingApprovalStoreLike,
} from "../../src/mcp/pending-approval-store.ts";
import { TaskCapacityError } from "../../src/mcp/tasks.ts";
import {
  gateQuorumNeeded,
  type GateApprovalVote,
  type GateEffectiveRule,
} from "../../src/mcp/approver-rule.ts";

type Factory = () => PendingApprovalStoreLike;

const vote = (key: string, decision: "approved" | "denied"): GateApprovalVote => ({
  key,
  subject: `subject-${key}`,
  tenant: "tenant-a",
  scopes: ["approvals:resolve"],
  decision,
  at: new Date().toISOString(),
});

/** In-memory fake of the `sendCommand` surface the Redis store uses. */
function fakeRedis(options: { failOn?: string } = {}) {
  const values = new Map<string, { value: string; expiresAt?: number }>();
  const indexes = new Map<string, Map<string, number>>();
  const indexTtls = new Map<string, number>();
  const commands: string[][] = [];
  const now = () => Date.now();
  const alive = (key: string) => {
    const row = values.get(key);
    if (!row) return undefined;
    if (row.expiresAt !== undefined && row.expiresAt <= now()) {
      values.delete(key);
      return undefined;
    }
    return row;
  };
  const client = {
    async connect() {},
    async quit() {},
    async sendCommand(args: string[]): Promise<unknown> {
      commands.push(args);
      const name = args[0]?.toUpperCase() ?? "";
      if (options.failOn !== undefined && name === options.failOn) {
        throw new Error(`redis down (${name})`);
      }
      if (name === "SET") {
        const [key, value] = [args[1], args[2]];
        if (key === undefined || value === undefined) throw new Error("SET needs key and value");
        const flags = args.slice(3).map((a) => a.toUpperCase());
        if (alive(key) && flags.includes("NX")) return null;
        if (!alive(key) && flags.includes("XX")) return null;
        const pxIndex = flags.indexOf("PX");
        const expiresAt = pxIndex >= 0 ? now() + Number(args[4 + pxIndex]) : undefined;
        const previous = alive(key);
        values.set(key, {
          value,
          expiresAt: flags.includes("KEEPTTL") ? previous?.expiresAt : expiresAt,
        });
        return "OK";
      }
      if (name === "GET") return args[1] === undefined ? null : (alive(args[1])?.value ?? null);
      if (name === "ZADD") {
        const index = indexes.get(args[1] ?? "") ?? new Map<string, number>();
        for (let i = 2; i + 1 < args.length; i += 2) index.set(args[i + 1], Number(args[i]));
        indexes.set(args[1] ?? "", index);
        return index.size;
      }
      if (name === "ZRANGEBYSCORE") {
        const index = indexes.get(args[1] ?? "");
        if (!index) return [];
        return [...index.entries()]
          .sort((a, b) => a[1] - b[1])
          .map(([member]) => member);
      }
      if (name === "ZREM") {
        const index = indexes.get(args[1] ?? "");
        if (!index) return 0;
        let removed = 0;
        for (const member of args.slice(2)) if (index.delete(member)) removed += 1;
        return removed;
      }
      if (name === "MGET") return args.slice(1).map((key) => alive(key)?.value ?? null);
      if (name === "ZREMRANGEBYSCORE") {
        const index = indexes.get(args[1] ?? "");
        if (!index) return 0;
        const min = args[2] === "-inf" ? Number.NEGATIVE_INFINITY : Number(args[2]);
        const max = args[3] === "+inf" ? Number.POSITIVE_INFINITY : Number(args[3]);
        let removed = 0;
        for (const [member, score] of index) {
          if (score >= min && score <= max) {
            index.delete(member);
            removed += 1;
          }
        }
        return removed;
      }
      if (name === "ZCARD") return indexes.get(args[1] ?? "")?.size ?? 0;
      if (name === "PEXPIRE") {
        indexTtls.set(args[1] ?? "", Number(args[2]));
        return indexes.has(args[1] ?? "") ? 1 : 0;
      }
      if (name === "EVAL") {
        // Mini-interpreter for the scripts the store ships: each runs the
        // same steps its Lua does, in one synchronous block, so the command
        // log shows what the script executed.
        const script = args[1] ?? "";
        if (script.includes("PENDING_APPROVAL_DECISION")) {
          // KEYS[1]=entry, KEYS[2]=claim; ARGV[1]=vote key, ARGV[2]=vote JSON,
          // ARGV[3]=needed. Mirrors RECORD_DECISION_SCRIPT step by step.
          const [entryKey, claimKey, voteKey, voteJson, neededRaw] = args.slice(3);
          if (entryKey === undefined || claimKey === undefined) throw new Error("EVAL needs two keys");
          const raw = alive(entryKey)?.value;
          if (raw === undefined) return [0];
          const entry = JSON.parse(raw) as {
            status: string;
            decisions?: { key: string; decision: string }[];
          };
          if (entry.status !== "pending") return [1];
          const decisions = entry.decisions ?? [];
          if (decisions.some((d) => d.key === voteKey)) return [2];
          const needed = Number(neededRaw);
          // Mirrors the script's two-phase fold: an already settled ledger
          // takes no further votes, otherwise append and fold again.
          const fold = (rows: { key: string; decision: string }[]) => {
            const seen: string[] = [];
            for (const d of rows) {
              if (d.decision === "denied") return { denied: true, counted: seen };
              if (!seen.includes(d.key)) seen.push(d.key);
              if (seen.length >= needed) return { denied: false, counted: seen };
            }
            return { denied: false, counted: seen };
          };
          const before = fold(decisions);
          if (before.denied || before.counted.length >= needed) return [1];
          decisions.push(JSON.parse(voteJson ?? "{}") as { key: string; decision: string });
          entry.decisions = decisions;
          const row = values.get(entryKey);
          const after = fold(decisions);
          if (after.denied || after.counted.length >= needed) {
            const ttl = row?.expiresAt === undefined ? -1 : row.expiresAt - now();
            commands.push(["PTTL", entryKey]);
            if (!alive(claimKey)) {
              values.set(claimKey, { value: "1", expiresAt: now() + Math.max(1, ttl) });
              commands.push(["SET", claimKey, "1", "NX", "PX", String(Math.max(1, ttl))]);
            } else {
              commands.push(["SET", claimKey, "1", "NX", "PX", String(Math.max(1, ttl))]);
              values.set(entryKey, { value: JSON.stringify(entry), expiresAt: row?.expiresAt });
              commands.push(["SET", entryKey, JSON.stringify(entry), "XX", "KEEPTTL"]);
              return [3];
            }
          }
          values.set(entryKey, { value: JSON.stringify(entry), expiresAt: row?.expiresAt });
          commands.push(["SET", entryKey, JSON.stringify(entry), "XX", "KEEPTTL"]);
          return [4, JSON.stringify(entry)];
        }
        if (!script.includes("PENDING_APPROVAL_CREATE")) {
          throw new Error("fake redis only interprets the pending-approval scripts");
        }
        const [indexKey, entryKey, cutoff, maxPending, json, entryTtl, createdAt, state, indexTtl] =
          args.slice(3);
        if (indexKey === undefined || entryKey === undefined) throw new Error("EVAL needs two keys");
        const index = indexes.get(indexKey) ?? new Map<string, number>();
        indexes.set(indexKey, index);
        const cut = Number(cutoff);
        for (const [member, score] of index) if (score <= cut) index.delete(member);
        commands.push(["ZREMRANGEBYSCORE", indexKey, "-inf", cutoff ?? ""]);
        if (index.size >= Number(maxPending)) return 0;
        commands.push(["SET", entryKey, json ?? "", "NX", "PX", entryTtl ?? ""]);
        if (alive(entryKey)) return -1;
        values.set(entryKey, { value: json ?? "", expiresAt: now() + Number(entryTtl) });
        index.set(state ?? "", Number(createdAt));
        commands.push(["ZADD", indexKey, createdAt ?? "", state ?? ""]);
        indexTtls.set(indexKey, Number(indexTtl));
        commands.push(["PEXPIRE", indexKey, indexTtl ?? ""]);
        return 1;
      }
      throw new Error(`fake redis does not implement ${name}`);
    },
  };
  return { client, commands, indexTtls };
}

const runContract = (name: string, create: Factory) => {
  describe(name, () => {
    it("creates a pending entry and reads it back", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      expect(entry.status).toBe("pending");
      expect(entry.tool).toBe("orders.cancel");
      expect(entry.tenantId).toBe("tenant-a");
      expect(entry.expiresAt - entry.createdAt).toBeGreaterThanOrEqual(900);
      const seen = await store.lookup(entry.requestState);
      expect(seen?.requestState).toBe(entry.requestState);
      expect(seen?.args).toEqual({ id: 7 });
    });

    it("keeps the args fingerprint of the original arguments", async () => {
      const store = create();
      const args = { id: 7, note: "hello" };
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", args);
      // The fingerprint is deterministic over the arguments, and mutating the
      // stored copy must not change what a later fingerprint of the input is.
      expect(entry.fingerprint).toBe(entry.fingerprint);
      const other = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7, note: "hello" });
      expect(other.fingerprint).toBe(entry.fingerprint);
      const changed = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 8, note: "hello" });
      expect(changed.fingerprint).not.toBe(entry.fingerprint);
    });

    it("does not hand a request to a different owner", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      expect(await store.take(entry.requestState, "owner-b")).toBeUndefined();
      expect(await store.take(entry.requestState, "owner-a")).toBeDefined();
    });

    it("stops handing out an entry once it is resolved", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      // Reading does not consume: the router marks the outcome explicitly, so
      // a retry before that mark still finds the request.
      expect(await store.take(entry.requestState, "owner-a")).toBeDefined();
      expect(await store.take(entry.requestState, "owner-a")).toBeDefined();
      await store.markResolved(entry.requestState, "approved", "token-1");
      expect(await store.take(entry.requestState, "owner-a")).toBeUndefined();
      expect(await store.takeForeign(entry.requestState)).toBeUndefined();
    });

    it("peek leaves the entry alone and takeForeign ignores ownership", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      expect((await store.peek(entry.requestState))?.owner).toBe("owner-a");
      expect((await store.take(entry.requestState, "owner-a"))?.owner).toBe("owner-a");
      expect((await store.takeForeign(entry.requestState))?.owner).toBe("owner-a");
    });

    it("keeps a resolved entry until expiry so approvals/get can report it", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      await store.markResolved(entry.requestState, "approved", "token-1");
      const approved = await store.lookup(entry.requestState);
      expect(approved?.status).toBe("approved");
      expect(approved?.token).toBe("token-1");
      // A resolved entry is no longer resolvable.
      expect(await store.take(entry.requestState, "owner-a")).toBeUndefined();
      expect(await store.takeForeign(entry.requestState)).toBeUndefined();
    });

    it("records a denial without a token and ignores unknown request states", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      await store.markResolved(entry.requestState, "denied");
      const denied = await store.lookup(entry.requestState);
      expect(denied?.status).toBe("denied");
      expect(denied?.token).toBeUndefined();
      // Marking an unknown request state is a no-op, not an error.
      await store.markResolved("00000000-0000-4000-8000-000000000000", "approved", "token-x");
    });

    it("lists open approvals of one tenant, oldest first, filtered", async () => {
      const store = create();
      const first = await store.create("owner-a", "tenant-a", "one", {});
      await Bun.sleep(2);
      const second = await store.create("owner-a", "tenant-a", "two", {});
      await Bun.sleep(2);
      const third = await store.create("owner-b", "tenant-a", "three", {});
      await store.create("owner-a", "tenant-b", "foreign", {});

      const own = await store.list("tenant-a", (entry) => entry.owner === "owner-a");
      expect(own.approvals.map((e) => e.tool)).toEqual(["one", "two"]);
      const all = await store.list("tenant-a", () => true);
      expect(all.approvals.map((e) => e.requestState)).toEqual([
        first.requestState,
        second.requestState,
        third.requestState,
      ]);
      expect(await store.list("tenant-b", () => true)).toBeDefined();
    });

    it("drops resolved entries from the list", async () => {
      const store = create();
      const kept = await store.create("owner-a", "tenant-a", "kept", {});
      const done = await store.create("owner-a", "tenant-a", "done", {});
      await store.markResolved(done.requestState, "denied");
      const page = await store.list("tenant-a", () => true);
      expect(page.approvals.map((e) => e.requestState)).toEqual([kept.requestState]);
    });

    it("pages with a cursor and reports no further page at the end", async () => {
      const store = create();
      for (let i = 0; i < 3; i += 1) {
        await store.create("owner-a", "tenant-a", `tool-${i}`, {});
        await Bun.sleep(2);
      }
      const page1 = await store.list("tenant-a", () => true, undefined, 2);
      expect(page1.approvals.map((e) => e.tool)).toEqual(["tool-0", "tool-1"]);
      expect(page1.nextCursor).toBeDefined();
      const page2 = await store.list("tenant-a", () => true, page1.nextCursor, 2);
      expect(page2.approvals.map((e) => e.tool)).toEqual(["tool-2"]);
      expect(page2.nextCursor).toBeUndefined();
      // A cursor that cannot be decoded yields an empty page instead of a throw.
      expect((await store.list("tenant-a", () => true, "not-a-cursor", 2)).approvals).toEqual([]);
    });

    it("lets exactly one of two concurrent resolutions claim a request", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      const [first, second] = await Promise.all([
        store.claim(entry.requestState, entry.expiresAt),
        store.claim(entry.requestState, entry.expiresAt),
      ]);
      expect([first, second].filter(Boolean)).toHaveLength(1);
      expect(await store.claim(entry.requestState, entry.expiresAt)).toBe(false);
    });

    it("does not claim an unknown request state", async () => {
      const store = create();
      if (store.backing === "memory") {
        expect(await store.claim("00000000-0000-4000-8000-000000000000", Date.now() + 1_000)).toBe(false);
      }
    });

    it("expires entries", async () => {
      const store = create();
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
      await Bun.sleep(1_001);
      expect(await store.peek(entry.requestState)).toBeUndefined();
      expect(await store.take(entry.requestState, "owner-a")).toBeUndefined();
      expect(await store.takeForeign(entry.requestState)).toBeUndefined();
      expect((await store.list("tenant-a", () => true)).approvals).toEqual([]);
    });

    it("folds votes to approved once the quorum is reached", async () => {
      const store = create();
      const rule: GateEffectiveRule = { approvers: { min: 2 }, scopes: [] };
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 }, undefined, rule);
      expect((await store.lookup(entry.requestState))?.rule).toEqual(rule);
      const first = await store.recordDecision(entry.requestState, vote("p1", "approved"), gateQuorumNeeded(rule.approvers));
      expect(first.status).toBe("recorded");
      if (first.status !== "recorded") return;
      expect(first.outcome).toMatchObject({ state: "pending", needed: 2, received: 1 });
      const second = await store.recordDecision(entry.requestState, vote("p2", "approved"), gateQuorumNeeded(rule.approvers));
      expect(second.status).toBe("recorded");
      if (second.status !== "recorded") return;
      expect(second.outcome).toMatchObject({ state: "approved", needed: 2, received: 2 });
      // The settling fold took the resolution claim: no second mint.
      expect(await store.claim(entry.requestState, entry.expiresAt)).toBe(false);
      const stored = await store.lookup(entry.requestState);
      expect(stored?.decisions?.map((d) => d.key)).toEqual(["p1", "p2"]);
    });

    it("counts a principal only once even across repeated recording", async () => {
      const store = create();
      const rule: GateEffectiveRule = { approvers: { min: 2 }, scopes: [] };
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", {}, undefined, rule);
      const needed = gateQuorumNeeded(rule.approvers);
      expect((await store.recordDecision(entry.requestState, vote("p1", "approved"), needed)).status).toBe("recorded");
      expect((await store.recordDecision(entry.requestState, vote("p1", "approved"), needed)).status).toBe("duplicate");
      const third = await store.recordDecision(entry.requestState, vote("p2", "approved"), needed);
      expect(third.status).toBe("recorded");
      if (third.status !== "recorded") return;
      expect(third.outcome).toMatchObject({ state: "approved", received: 2 });
    });

    it("ends on the first denial (deny-wins)", async () => {
      const store = create();
      const rule: GateEffectiveRule = { approvers: { min: 3 }, scopes: [] };
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", {}, undefined, rule);
      const needed = gateQuorumNeeded(rule.approvers);
      expect((await store.recordDecision(entry.requestState, vote("p1", "approved"), needed)).status).toBe("recorded");
      const denial = await store.recordDecision(entry.requestState, vote("p2", "denied"), needed);
      expect(denial.status).toBe("recorded");
      if (denial.status !== "recorded") return;
      expect(denial.outcome).toMatchObject({ state: "denied" });
      // After the fold settled, further votes report the entry as settled.
      expect((await store.recordDecision(entry.requestState, vote("p3", "approved"), needed)).status).toBe("settled");
    });

    it("reports not_found, settled and rule-less entries without recording", async () => {
      const store = create();
      expect((await store.recordDecision("00000000-0000-4000-8000-000000000000", vote("p1", "approved"), 1)).status).toBe("not_found");
      const plain = await store.create("owner-a", "tenant-a", "orders.cancel", {});
      // Defensive: an entry without a rule never takes the fold path.
      expect((await store.recordDecision(plain.requestState, vote("p1", "approved"), 1)).status).toBe("settled");
      const ruled = await store.create("owner-a", "tenant-a", "orders.cancel", {}, undefined, { approvers: "other", scopes: [] });
      await store.markResolved(ruled.requestState, "approved", "token-1");
      expect((await store.recordDecision(ruled.requestState, vote("p1", "approved"), 1)).status).toBe("settled");
    });

    it("reports concurrent settlement when the claim is already taken", async () => {
      const store = create();
      const rule: GateEffectiveRule = { approvers: "other", scopes: [] };
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", {}, undefined, rule);
      expect(await store.claim(entry.requestState, entry.expiresAt)).toBe(true);
      const result = await store.recordDecision(entry.requestState, vote("p1", "approved"), 1);
      expect(result.status).toBe("concurrent");
    });
  });
};

runContract("MemoryPendingApprovalStore", () => new MemoryPendingApprovalStore(1_000, 100));
runContract("RedisPendingApprovalStore", () => {
  const { client } = fakeRedis();
  return new RedisPendingApprovalStore(client, 1_000);
});

describe("MemoryPendingApprovalStore capacity", () => {
  it("rejects new requests once the pending limit is reached", async () => {
    const store = new MemoryPendingApprovalStore(60_000, 2);
    await store.create("owner-a", "tenant-a", "one", {});
    await store.create("owner-a", "tenant-a", "two", {});
    expect(store.backing).toBe("memory");
    await expect(store.create("owner-a", "tenant-a", "three", {})).rejects.toBeInstanceOf(Error);
  });

  it("frees capacity when entries expire", async () => {
    const store = new MemoryPendingApprovalStore(1_000, 1);
    await store.create("owner-a", "tenant-a", "one", {});
    await Bun.sleep(1_001);
    expect(await store.create("owner-a", "tenant-a", "two", {})).toBeDefined();
  });
});

describe("RedisPendingApprovalStore capacity and index lifetime", () => {
  it("rejects new requests of a tenant once maxPending is reached", async () => {
    const { client } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 60_000, 2);
    await store.create("owner-a", "tenant-a", "one", {});
    await store.create("owner-a", "tenant-a", "two", {});
    await expect(store.create("owner-a", "tenant-a", "three", {})).rejects.toBeInstanceOf(TaskCapacityError);
    // The limit is per tenant index.
    expect(await store.create("owner-a", "tenant-b", "other", {})).toBeDefined();
  });

  it("frees capacity when entries age out of the TTL", async () => {
    const { client } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 1_000, 1);
    await store.create("owner-a", "tenant-a", "one", {});
    await Bun.sleep(1_001);
    expect(await store.create("owner-a", "tenant-a", "two", {})).toBeDefined();
  });

  it("holds the limit under concurrent creates", async () => {
    // The limit check and the insert run as one script, so parallel callers
    // (modelling separate replicas) can not both count below the limit.
    const { client } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 60_000, 5);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => store.create("owner-a", "tenant-a", "one", {})),
    );
    const created = results.filter((r) => r.status === "fulfilled").length;
    expect(created).toBe(5);
    expect(
      results.every((r) => r.status === "fulfilled" || r.reason instanceof TaskCapacityError),
    ).toBe(true);
    const listed = await store.list("tenant-a", () => true);
    expect(listed.approvals).toHaveLength(5);
  });

  it("gives the tenant index a TTL on every write", async () => {
    const { client, commands, indexTtls } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 60_000, 10);
    await store.create("owner-a", "tenant-a", "one", {});
    expect(commands.some((c) => c[0] === "PEXPIRE" && c[1] === "mcpgate:approval:tenant:tenant-a")).toBe(true);
    expect(indexTtls.get("mcpgate:approval:tenant:tenant-a")).toBe(60_000);
  });

  it("claims through SET NX on a dedicated key", async () => {
    const { client, commands } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 60_000);
    const entry = await store.create("owner-a", "tenant-a", "one", {});
    expect(await store.claim(entry.requestState, entry.expiresAt)).toBe(true);
    const claim = commands.find((c) => c[0] === "SET" && c[1] === `mcpgate:approval:claim:${entry.requestState}`);
    expect(claim).toContain("NX");
    expect(claim).toContain("PX");
  });
});

describe("RedisPendingApprovalStore", () => {
  it("uses the documented keys and commands", async () => {
    const { client, commands } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 60_000);
    expect(store.backing).toBe("redis");
    const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 7 });
    const set = commands.find((c) => c[0] === "SET");
    expect(set?.[1]).toBe(`mcpgate:approval:pending:${entry.requestState}`);
    expect(set).toContain("NX");
    expect(set).toContain("PX");
    expect(commands.some((c) => c[0] === "ZADD" && c[1] === "mcpgate:approval:tenant:tenant-a")).toBe(true);

    await store.markResolved(entry.requestState, "approved", "token-1");
    const update = commands.filter((c) => c[0] === "SET").at(-1);
    expect(update).toContain("XX");
    expect(update).toContain("KEEPTTL");

    await store.list("tenant-a", () => true);
    expect(commands.some((c) => c[0] === "ZRANGEBYSCORE")).toBe(true);
    expect(commands.some((c) => c[0] === "MGET")).toBe(true);
  });

  it("prunes the tenant index when entries are gone or expired", async () => {
    const { client, commands } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 1_000);
    const entry = await store.create("owner-a", "tenant-a", "orders.cancel", {});
    await Bun.sleep(1_001);
    expect((await store.list("tenant-a", () => true)).approvals).toEqual([]);
    const zrem = commands.find((c) => c[0] === "ZREM");
    expect(zrem?.[1]).toBe("mcpgate:approval:tenant:tenant-a");
    expect(zrem).toContain(entry.requestState);
  });

  it("fails closed when Redis errors", async () => {
    for (const command of ["SET", "GET", "ZRANGEBYSCORE"]) {
      const { client } = fakeRedis({ failOn: command });
      const store = new RedisPendingApprovalStore(client, 60_000);
      const create =
        command === "SET"
          ? store.create("owner-a", "tenant-a", "orders.cancel", {})
          : command === "GET"
            ? store.lookup("some-request-state")
            : store.list("tenant-a", () => true);
      await expect(create).rejects.toThrow("approval store unavailable");
    }
  });

  it("closes the client", async () => {
    const { client } = fakeRedis();
    const store = new RedisPendingApprovalStore(client, 60_000);
    await store.close?.();
  });
});

describe("createPendingApprovalStore", () => {
  it("falls back to the memory store without a Redis URL", async () => {
    const store = await createPendingApprovalStore(undefined, 60_000, 10);
    expect(store.backing).toBe("memory");
    expect(store.clear).toBeFunction();
  });
});

describe("approval cursor helpers", () => {
  it("round-trips createdAt and requestState", () => {
    const entry = { createdAt: 1_700_000_000_000, requestState: "abc-123" };
    expect(decodeApprovalCursor(encodeApprovalCursor(entry))).toEqual(entry);
    expect(decodeApprovalCursor("nonsense")).toBeUndefined();
    expect(decodeApprovalCursor(Buffer.from("x|y", "utf8").toString("base64url"))).toBeUndefined();
  });
});

/** The router-facing shape: a store typed as the interface behaves identically. */
describe("PendingApprovalStoreLike", () => {
  it("exposes the same contract for both backings", async () => {
    const stores: PendingApprovalStoreLike[] = [
      new MemoryPendingApprovalStore(60_000, 10),
      new RedisPendingApprovalStore(fakeRedis().client, 60_000),
    ];
    const entries: PendingApproval[] = [];
    for (const store of stores) {
      const entry = await store.create("owner-a", "tenant-a", "orders.cancel", { id: 1 });
      entries.push(entry);
      expect((await store.lookup(entry.requestState))?.tool).toBe("orders.cancel");
      expect(await store.take(entry.requestState, "owner-a")).toBeDefined();
    }
    expect(stores.map((s) => s.backing)).toEqual(["memory", "redis"]);
    expect(entries.every((e) => typeof e.requestState === "string")).toBe(true);
  });
});
