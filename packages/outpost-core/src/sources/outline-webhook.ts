// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Outline webhooks: registration and signature check.
 *
 * A delivery only says "something changed"; the normal run then reads the wiki
 * itself. Its content is never used, so a forged or replayed delivery could at
 * most cause a run that finds nothing, and permissions and deletions keep
 * being decided in one place.
 */

import { createHmac, timingSafeEqual } from "node:crypto";
import type { SourceFetch } from "./types.js";

/**
 * Everything that changes what the source lists. Outline also matches by
 * prefix: `documents.update` includes its delayed variants.
 */
export const OUTLINE_WEBHOOK_EVENTS: readonly string[] = [
  "documents.publish",
  "documents.unpublish",
  "documents.update",
  "documents.title_change",
  "documents.move",
  "documents.archive",
  "documents.unarchive",
  "documents.restore",
  "documents.delete",
  "documents.permanent_delete",
  "collections.create",
  "collections.update",
  "collections.delete",
  "collections.archive",
  "collections.restore",
  "collections.permission_changed",
  "collections.add_group",
  "collections.remove_group",
  "groups.update",
  "groups.delete",
];

/** Clock difference and delivery time a signature may have. */
const MAX_SIGNATURE_AGE_MS = 5 * 60_000;
const REQUEST_TIMEOUT_MS = 30_000;
const PAGE_SIZE = 100;

export interface SignatureCheck {
  update(chunk: Uint8Array): void;
  /** true when the signature fits the bytes seen so far. */
  matches(): boolean;
}

/**
 * Check of an `Outline-Signature` header (`t=<ms>,s=<hex>`, HMAC-SHA256 over
 * `<t>.<body>`), fed while the body arrives. `undefined` when the header is
 * missing, malformed or too old, so the body need not be read at all.
 */
export function outlineSignatureCheck(
  header: string | undefined,
  secret: string,
  now: number = Date.now(),
): SignatureCheck | undefined {
  const match = /^t=(\d{1,16}),s=([0-9a-f]{64})$/.exec(header ?? "");
  const timestamp = match?.[1];
  const signature = match?.[2];
  if (timestamp === undefined || signature === undefined || secret === "") return undefined;
  if (Math.abs(now - Number(timestamp)) > MAX_SIGNATURE_AGE_MS) return undefined;
  const hmac = createHmac("sha256", secret).update(`${timestamp}.`);
  return {
    update: (chunk) => void hmac.update(chunk),
    matches: () => timingSafeEqual(hmac.digest(), Buffer.from(signature, "hex")),
  };
}

export interface OutlineWebhookOptions {
  /** Address of the wiki. */
  url: string;
  /** API token of an Outline administrator. */
  token: string;
  /** Name shown in Outline's settings. */
  name: string;
  /** Address Outline delivers to; identifies the subscription. */
  callbackUrl: string;
  secret: string;
}

interface Subscription {
  id: string;
  name: string;
  url: string;
  enabled?: boolean;
  events?: string[];
  /** Only present when the token may also change the subscription. */
  secret?: string | null;
}

export type WebhookOutcome = "unchanged" | "created" | "updated";

/**
 * Makes sure the wiki delivers to `callbackUrl`: creates a missing
 * subscription and repairs one that is switched off (Outline does that after
 * failed deliveries), lacks events or has another secret. Subscriptions with
 * another address are never touched.
 */
export async function ensureOutlineWebhook(
  options: OutlineWebhookOptions,
  deps: { fetchImpl: SourceFetch; signal?: AbortSignal },
): Promise<WebhookOutcome> {
  const origin = new URL(options.url).origin;
  const call = async <T>(method: string, body: Record<string, unknown>): Promise<T> => {
    const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    const response = await deps.fetchImpl(`${origin}/api/${method}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${options.token}`,
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(body),
      signal: deps.signal === undefined ? timeout : AbortSignal.any([deps.signal, timeout]),
    });
    if (!response.ok) {
      const hint = response.status === 401 || response.status === 403 ? " (the token needs an administrator)" : "";
      throw new Error(`outline ${method} failed with ${response.status}${hint}`);
    }
    return ((await response.json()) as { data: T }).data;
  };

  let existing: Subscription | undefined;
  for (let offset = 0; existing === undefined; offset += PAGE_SIZE) {
    const page = await call<Subscription[]>("webhookSubscriptions.list", { limit: PAGE_SIZE, offset });
    if (!Array.isArray(page)) throw new Error("outline webhookSubscriptions.list returned no list");
    existing = page.find((entry) => entry.url === options.callbackUrl);
    if (page.length < PAGE_SIZE) break;
  }

  const wanted = {
    name: options.name,
    url: options.callbackUrl,
    secret: options.secret,
    events: [...OUTLINE_WEBHOOK_EVENTS],
  };
  if (existing === undefined) {
    await call("webhookSubscriptions.create", wanted);
    return "created";
  }
  const events = new Set(existing.events ?? []);
  const complete = events.has("*") || OUTLINE_WEBHOOK_EVENTS.every((event) => events.has(event));
  const sameSecret = existing.secret === undefined || existing.secret === options.secret;
  if (existing.enabled === true && complete && sameSecret) return "unchanged";
  // An update also switches the subscription on again.
  await call("webhookSubscriptions.update", { ...wanted, id: existing.id, name: existing.name });
  return "updated";
}
