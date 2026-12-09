// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * T14.12: unit tests for the content-logging helpers and the TTL-cached
 * tenant resolver.
 */

import { describe, test, expect } from "bun:test";
import {
  createContentLoggingResolver,
  isMetadataOnlyContentLogging,
  parseContentLoggingMode,
  type ContentLoggingMode,
} from "../content-logging.js";

describe("parseContentLoggingMode", () => {
  test("accepts exactly the two literals", () => {
    expect(parseContentLoggingMode("full")).toBe("full");
    expect(parseContentLoggingMode("metadata-only")).toBe("metadata-only");
  });

  test("everything else is undefined (inherit / default full)", () => {
    expect(parseContentLoggingMode(undefined)).toBeUndefined();
    expect(parseContentLoggingMode(null)).toBeUndefined();
    expect(parseContentLoggingMode("")).toBeUndefined();
    expect(parseContentLoggingMode("metadata_only")).toBeUndefined();
    expect(parseContentLoggingMode("OFF")).toBeUndefined();
    expect(parseContentLoggingMode(42)).toBeUndefined();
    expect(parseContentLoggingMode({ mode: "full" })).toBeUndefined();
  });
});

describe("isMetadataOnlyContentLogging", () => {
  test("only the explicit metadata-only mode counts", () => {
    expect(isMetadataOnlyContentLogging("metadata-only")).toBe(true);
    expect(isMetadataOnlyContentLogging("full")).toBe(false);
    expect(isMetadataOnlyContentLogging(undefined)).toBe(false);
  });
});

describe("createContentLoggingResolver", () => {
  function fakeStore(
    tenants: Map<string, ContentLoggingMode | undefined>,
    opts?: { fail?: boolean },
  ): {
    calls: string[];
    getTenant: (id: string) => Promise<{ contentLogging?: ContentLoggingMode } | undefined>;
  } {
    const calls: string[] = [];
    return {
      calls,
      getTenant: async (id: string) => {
        calls.push(id);
        if (opts?.fail === true) throw new Error("db down");
        const mode = tenants.get(id);
        if (!tenants.has(id)) return undefined;
        return { ...(mode !== undefined ? { contentLogging: mode } : {}) };
      },
    };
  }

  test("resolves the tenant attribute", async () => {
    const store = fakeStore(
      new Map<string, ContentLoggingMode | undefined>([
        ["t-quiet", "metadata-only"],
        ["t-open", "full"],
      ]),
    );
    const resolve = createContentLoggingResolver(store);
    expect(await resolve("t-quiet")).toBe("metadata-only");
    expect(await resolve("t-open")).toBe("full");
    expect(await resolve("t-unknown")).toBeUndefined();
  });

  test("caches within the TTL and refreshes after it", async () => {
    const store = fakeStore(
      new Map<string, ContentLoggingMode | undefined>([["t", "full"]]),
    );
    let clock = 1_000;
    const resolve = createContentLoggingResolver(store, {
      ttlMs: 500,
      now: () => clock,
    });
    expect(await resolve("t")).toBe("full");
    expect(await resolve("t")).toBe("full");
    expect(store.calls).toEqual(["t"]); // second call served from cache

    clock += 501; // TTL expired
    expect(await resolve("t")).toBe("full");
    expect(store.calls).toEqual(["t", "t"]);
  });

  test("store failures degrade to undefined (never break auth)", async () => {
    const store = fakeStore(new Map(), { fail: true });
    const resolve = createContentLoggingResolver(store);
    expect(await resolve("t")).toBeUndefined();
    // The failure is cached too — the next call inside the TTL stays silent.
    expect(await resolve("t")).toBeUndefined();
    expect(store.calls).toEqual(["t"]);
  });
});
