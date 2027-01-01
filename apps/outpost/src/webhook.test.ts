// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { createHmac } from "node:crypto";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MemoryCredentialStore,
  outlineWebhookSecretKey,
  SecretRedactor,
  validateConfig,
  type SourceFetch,
} from "@atf/outpost-core";
import { startWebhookReceiver, type WebhookReceiver } from "./webhook.js";

let dir: string;
let receiver: WebhookReceiver | undefined;
const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() };

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "outpost-webhook-"));
  await writeFile(join(dir, "token"), "tok\n");
  vi.clearAllMocks();
});
afterEach(async () => {
  await receiver?.close();
  receiver = undefined;
  await rm(dir, { recursive: true, force: true });
});

/** Outline with a list of subscriptions; `fail` answers so often with 500. */
function wiki(fail = 0) {
  const subscriptions: Array<Record<string, unknown>> = [];
  const methods: string[] = [];
  const fetchImpl: SourceFetch = async (url, init) => {
    const method = url.split("/api/webhookSubscriptions.")[1] ?? "";
    methods.push(method);
    const ok = methods.length > fail;
    if (ok && method === "create") {
      subscriptions.push({ ...(JSON.parse(init?.body ?? "{}") as object), id: "1", enabled: true });
    }
    return {
      status: ok ? 200 : 500,
      ok,
      json: async () => ({ data: method === "list" ? subscriptions : {} }),
      text: async () => "",
      arrayBuffer: async () => new ArrayBuffer(0),
    };
  };
  return { subscriptions, methods, fetchImpl };
}

async function start(fetchImpl: SourceFetch, webhook = true, store = new MemoryCredentialStore()) {
  const cfg = validateConfig({
    extractUrl: "https://extract.example.com",
    collection: "docs",
    webhooks: { publicUrl: "https://sync.example.com/hooks/", port: 0 },
    sources: [
      { type: "outline", id: "wiki", url: "https://wiki.example.com", tokenFile: join(dir, "token"), acl: { groups: ["staff"] }, webhook },
    ],
  });
  if (!cfg.ok) throw new Error("config");
  const trigger = vi.fn();
  receiver = await startWebhookReceiver({
    rt: { cfg: cfg.value, credentialStore: store, redactor: new SecretRedactor(), logger: logger as never },
    trigger,
    fetchImpl,
    debounceMs: 20,
    maxDelayMs: 200,
    checkIntervalMs: 60_000,
    retryBaseMs: 10,
  });
  return { trigger, store };
}

const post = (path: string, body: string, secret: string | null, method = "POST") => {
  const t = Date.now();
  const signature = secret === null ? undefined : `t=${t},s=${createHmac("sha256", secret).update(`${t}.${body}`).digest("hex")}`;
  return fetch(`http://127.0.0.1:${receiver?.port}${path}`, {
    method,
    ...(method === "POST" ? { body } : {}),
    headers: signature !== undefined ? { "outline-signature": signature } : {},
  });
};

describe("startWebhookReceiver", () => {
  it("registers the webhook and turns signed deliveries into one run", async () => {
    const { subscriptions, fetchImpl } = wiki();
    const { trigger, store } = await start(fetchImpl);
    await vi.waitFor(() => expect(subscriptions).toHaveLength(1));
    const secret = (await store.get(outlineWebhookSecretKey("wiki"))) ?? "";
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(subscriptions[0]).toMatchObject({ url: "https://sync.example.com/hooks/outline/wiki", secret });

    const answers = await Promise.all([1, 2, 3].map((n) => post("/hooks/outline/wiki", `{"n":${n}}`, secret)));
    expect(answers.map((a) => a.status)).toEqual([204, 204, 204]);
    await vi.waitFor(() => expect(trigger).toHaveBeenCalledWith("wiki"));
    await new Promise((r) => setTimeout(r, 60));
    expect(trigger).toHaveBeenCalledTimes(1);
  });

  it("starts nothing for unsigned, wrongly signed or misdirected requests", async () => {
    const { trigger, store } = await start(wiki().fetchImpl);
    const secret = (await store.get(outlineWebhookSecretKey("wiki"))) ?? "";
    expect((await post("/hooks/outline/wiki", "{}", null)).status).toBe(401);
    expect((await post("/hooks/outline/wiki", "{}", "wrong")).status).toBe(401);
    expect((await post("/hooks/outline/other", "{}", secret)).status).toBe(404);
    expect((await post("/hooks/outline/wiki", "", null, "GET")).status).toBe(405);
    await new Promise((r) => setTimeout(r, 60));
    expect(trigger).not.toHaveBeenCalled();
  });

  it("keeps the secret across restarts", async () => {
    const { subscriptions, methods, fetchImpl } = wiki();
    const { store } = await start(fetchImpl);
    await vi.waitFor(() => expect(subscriptions).toHaveLength(1));
    await receiver?.close();
    await start(fetchImpl, true, store);
    await vi.waitFor(() => expect(methods).toEqual(["list", "create", "list"]));
  });

  it("retries a failed registration and never logs the token", async () => {
    const { subscriptions, fetchImpl } = wiki(2);
    await start(fetchImpl);
    await vi.waitFor(() => expect(subscriptions).toHaveLength(1));
    expect(logger.warn).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(logger.warn.mock.calls)).not.toContain("tok\"");
  });

  it("opens no port when no source asks for webhooks", async () => {
    const { methods, fetchImpl } = wiki();
    await start(fetchImpl, false);
    expect(receiver).toBeUndefined();
    expect(methods).toEqual([]);
  });
});
