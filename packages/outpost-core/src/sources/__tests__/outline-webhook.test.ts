// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { validateConfig } from "../../config/validate.js";
import {
  ensureOutlineWebhook,
  OUTLINE_WEBHOOK_EVENTS,
  outlineSignatureCheck,
} from "../outline-webhook.js";
import type { SourceFetch } from "../types.js";

const SECRET = "test-signing-value";
const NOW = 1_800_000_000_000;
const CALLBACK = "https://sync.example.com/hooks/outline/wiki";

const sign = (body: string, t = NOW, secret = SECRET): string =>
  `t=${t},s=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;

function verify(header: string | undefined, body: string, now = NOW): boolean {
  const check = outlineSignatureCheck(header, SECRET, now);
  if (check === undefined) return false;
  for (const byte of Buffer.from(body)) check.update(Uint8Array.of(byte));
  return check.matches();
}

describe("outlineSignatureCheck", () => {
  it("accepts a valid signature, also over a body in pieces", () => {
    expect(verify(sign('{"a":"ü"}'), '{"a":"ü"}')).toBe(true);
  });

  it.each([
    ["another body", sign("x")],
    ["another secret", sign("body", NOW, "other")],
    ["a changed timestamp", sign("body").replace(`t=${NOW}`, `t=${NOW + 1}`)],
    ["no header", undefined],
    ["a malformed header", "s=abc"],
    ["a short signature", `t=${NOW},s=abcd`],
  ])("rejects %s", (_name, header) => {
    expect(verify(header, "body")).toBe(false);
  });

  it("rejects old and future signatures before reading the body", () => {
    expect(outlineSignatureCheck(sign("body"), SECRET, NOW + 5 * 60_000 + 1)).toBeUndefined();
    expect(outlineSignatureCheck(sign("body"), SECRET, NOW - 5 * 60_000 - 1)).toBeUndefined();
    expect(verify(sign("body"), "body", NOW + 60_000)).toBe(true);
  });

  it("never accepts an empty secret", () => {
    expect(outlineSignatureCheck(sign("body", NOW, ""), "", NOW)).toBeUndefined();
  });
});

function wiki(subscriptions: Array<Record<string, unknown>>, status = 200) {
  const calls: Array<{ method: string; body: Record<string, unknown>; url: string; auth: string | undefined }> = [];
  const fetchImpl: SourceFetch = async (url, init) => {
    const method = url.split("/api/")[1] ?? "";
    const body = JSON.parse(init?.body ?? "{}") as Record<string, unknown>;
    calls.push({ method, body, url, auth: init?.headers?.authorization });
    const offset = Number(body.offset ?? 0);
    const data = method === "webhookSubscriptions.list" ? subscriptions.slice(offset, offset + 100) : {};
    return {
      status,
      ok: status < 400,
      json: async () => ({ data }),
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  const ensure = () =>
    ensureOutlineWebhook(
      { url: "https://wiki.example.com/", token: "tok", name: "ATF Outpost (wiki)", callbackUrl: CALLBACK, secret: SECRET },
      { fetchImpl },
    );
  return { calls, ensure };
}

describe("ensureOutlineWebhook", () => {
  const good = { id: "1", name: "n", url: CALLBACK, enabled: true, events: [...OUTLINE_WEBHOOK_EVENTS], secret: SECRET };

  it("creates a missing subscription and leaves others alone", async () => {
    const { calls, ensure } = wiki([{ ...good, url: "https://other.example.com/x" }]);
    await expect(ensure()).resolves.toBe("created");
    expect(calls.map((c) => c.method)).toEqual(["webhookSubscriptions.list", "webhookSubscriptions.create"]);
    expect(calls[1]).toMatchObject({
      url: "https://wiki.example.com/api/webhookSubscriptions.create",
      auth: "Bearer tok",
      body: { url: CALLBACK, secret: SECRET, events: [...OUTLINE_WEBHOOK_EVENTS] },
    });
  });

  it.each([
    ["complete", good],
    ["for all events", { ...good, events: ["*"] }],
    ["with a secret the token may not see", { ...good, secret: undefined }],
  ])("leaves a subscription %s unchanged", async (_name, entry) => {
    const { calls, ensure } = wiki([entry]);
    await expect(ensure()).resolves.toBe("unchanged");
    expect(calls).toHaveLength(1);
  });

  it.each([
    ["switched off", { ...good, enabled: false }],
    ["lacking an event", { ...good, events: OUTLINE_WEBHOOK_EVENTS.slice(1) }],
    ["with another secret", { ...good, secret: "old" }],
    ["without a secret", { ...good, secret: null }],
  ])("repairs a subscription %s", async (_name, entry) => {
    const { calls, ensure } = wiki([entry]);
    await expect(ensure()).resolves.toBe("updated");
    expect(calls[1]).toMatchObject({ method: "webhookSubscriptions.update", body: { id: "1", name: "n", secret: SECRET } });
  });

  it("finds its subscription on a later page", async () => {
    const others = Array.from({ length: 100 }, (_, i) => ({ ...good, url: `https://o.example.com/${i}` }));
    await expect(wiki([...others, good]).ensure()).resolves.toBe("unchanged");
  });

  it("names the missing administrator without the token", async () => {
    await expect(wiki([], 403).ensure()).rejects.toThrow(/list failed with 403 \(the token needs an administrator\)$/);
  });
});

describe("webhook configuration", () => {
  const config = (webhooks?: Record<string, unknown>) =>
    validateConfig({
      extractUrl: "https://extract.example.com",
      collection: "docs",
      ...(webhooks !== undefined ? { webhooks } : {}),
      sources: [
        { type: "outline", id: "wiki", url: "https://wiki.example.com", tokenFile: "/t", acl: { groups: ["staff"] }, webhook: true },
      ],
    });

  it("needs a public https address", () => {
    expect(config()).toMatchObject({ ok: false, errors: [{ path: "sources[0].webhook" }] });
    expect(config({ publicUrl: "http://sync.example.com" }).ok).toBe(false);
    expect(config({ publicUrl: "https://sync.example.com" })).toMatchObject({
      ok: true,
      value: { webhooks: { bind: "127.0.0.1", port: 8788 } },
    });
  });
});
