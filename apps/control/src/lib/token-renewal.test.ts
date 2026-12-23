// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { afterEach, describe, expect, test, vi } from "vitest";

import { authFetch } from "./auth-fetch";
import { registerTokenRenewal } from "./token-renewal";

function jwt(expOffsetSeconds: number, id: string): string {
  const exp = Math.floor(Date.now() / 1000) + expOffsetSeconds;
  return `${btoa("{}")}.${btoa(JSON.stringify({ exp, id }))}.sig`;
}

let unregister: (() => void) | undefined;

function setup(renew: () => Promise<string | null>) {
  const sent: (string | null)[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(new Headers(init.headers).get("Authorization"));
      return new Response("{}");
    }),
  );
  unregister = registerTokenRenewal(renew);
  return sent;
}

afterEach(() => {
  unregister?.();
  vi.unstubAllGlobals();
});

describe("token renewal before requests", () => {
  test("parallel and later requests with an expired token share one renewal", async () => {
    const fresh = jwt(600, "new");
    const stale = jwt(-10, "old");
    const renew = vi.fn(async () => fresh);
    const sent = setup(renew);
    await Promise.all([authFetch("/a", stale), authFetch("/b", stale)]);
    await authFetch("/c", stale);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(sent).toEqual(Array(3).fill(`Bearer ${fresh}`));
  });

  test("a valid token and an opaque token are sent unchanged", async () => {
    const valid = jwt(600, "ok");
    const renew = vi.fn(async () => "unused");
    const sent = setup(renew);
    await authFetch("/a", valid);
    await authFetch("/b", "static-token");
    expect(renew).not.toHaveBeenCalled();
    expect(sent).toEqual([`Bearer ${valid}`, "Bearer static-token"]);
  });

  test("a failed renewal is not repeated for the same token", async () => {
    const stale = jwt(-10, "old");
    const renew = vi.fn(async () => null);
    const sent = setup(renew);
    await authFetch("/a", stale);
    await authFetch("/b", stale);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(sent).toEqual([`Bearer ${stale}`, `Bearer ${stale}`]);
  });
});
