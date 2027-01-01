// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Webhook receiver of the daemon.
 *
 * One listener, separate from the unauthenticated health endpoint, takes
 * `POST <path of webhooks.publicUrl>/outline/<sourceId>`. A delivery with a
 * valid signature starts the normal run of that source after a short quiet
 * window. The subscriptions in Outline are checked at start and every hour; the
 * interval sync keeps running, so a lost delivery only costs time.
 */

import { randomBytes } from "node:crypto";
import { readFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import {
  createDebouncedTrigger,
  ensureOutlineWebhook,
  outlineSignatureCheck,
  outlineWebhookSecretKey,
  type DebouncedTrigger,
  type SourceConfig,
  type SourceFetch,
} from "@atf/outpost-core";
import type { Runtime } from "./runtime.js";

type OutlineConfig = Extract<SourceConfig, { type: "outline" }>;

/** An author saves often; one run per pause in writing is enough. */
const DEBOUNCE_MS = 15_000;
const MAX_DELAY_MS = 120_000;
/** Deliveries carry the page; they are hashed, not kept. */
const MAX_BODY_BYTES = 64 * 1024 * 1024;
const CHECK_INTERVAL_MS = 60 * 60_000;
const RETRY_BASE_MS = 30_000;

export interface WebhookReceiverOptions {
  rt: Pick<Runtime, "cfg" | "credentialStore" | "redactor" | "logger">;
  trigger: (sourceId: string) => void;
  fetchImpl: SourceFetch;
  debounceMs?: number;
  maxDelayMs?: number;
  checkIntervalMs?: number;
  retryBaseMs?: number;
}

export interface WebhookReceiver {
  port: number;
  close(): Promise<void>;
}

/** Path part of the address for one source, without a trailing slash. */
function callbackUrl(publicUrl: string, sourceId: string): URL {
  const url = new URL(publicUrl);
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/outline/${encodeURIComponent(sourceId)}`;
  return url;
}

/**
 * Starts the receiver and the subscription checks; `undefined` when no source
 * asks for webhooks. A failing registration is logged and retried, it never
 * keeps the daemon from syncing.
 */
export async function startWebhookReceiver(options: WebhookReceiverOptions): Promise<WebhookReceiver | undefined> {
  const { cfg, credentialStore, redactor, logger } = options.rt;
  const sources = cfg.sources.filter((src): src is OutlineConfig => src.type === "outline" && src.webhook);
  const publicUrl = cfg.webhooks.publicUrl;
  if (sources.length === 0 || publicUrl === undefined) return undefined;

  const routes = new Map<string, { sourceId: string; secret: string; trigger: DebouncedTrigger }>();
  for (const src of sources) {
    const key = outlineWebhookSecretKey(src.id);
    let secret = await credentialStore.get(key);
    if (secret === null || secret === "") {
      secret = randomBytes(32).toString("hex");
      await credentialStore.set(key, secret);
    }
    redactor.register(secret);
    routes.set(callbackUrl(publicUrl, src.id).pathname, {
      sourceId: src.id,
      secret,
      trigger: createDebouncedTrigger({
        trigger: () => options.trigger(src.id),
        debounceMs: options.debounceMs ?? DEBOUNCE_MS,
        maxDelayMs: options.maxDelayMs ?? MAX_DELAY_MS,
      }),
    });
  }

  const reject = (res: ServerResponse, status: number): void => {
    // The rest of an unwanted body is not read.
    res.writeHead(status, { connection: "close" });
    res.end();
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const route = routes.get((req.url ?? "").split("?")[0] ?? "");
    if (route === undefined) return reject(res, 404);
    if (req.method !== "POST") return reject(res, 405);
    const header = req.headers["outline-signature"];
    const check = outlineSignatureCheck(Array.isArray(header) ? undefined : header, route.secret);
    if (check !== undefined) {
      let size = 0;
      for await (const chunk of req as AsyncIterable<Buffer>) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) return reject(res, 413);
        check.update(chunk);
      }
    }
    if (check === undefined || !check.matches()) {
      logger.warn({ event: "webhook.rejected", sourceId: route.sourceId });
      return reject(res, 401);
    }
    route.trigger.notify();
    logger.debug({ event: "webhook.received", sourceId: route.sourceId });
    res.writeHead(204);
    res.end();
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch(() => {
      // The sender went away while the body was read.
      res.destroy();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 10_000;
  server.maxConnections = 100;
  await new Promise<void>((resolve, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(cfg.webhooks.port, cfg.webhooks.bind, () => resolve());
  });
  const port = (server.address() as AddressInfo).port;
  logger.info({ event: "webhook.listening", bind: cfg.webhooks.bind, port, sources: sources.length });

  // Only now: Outline may deliver as soon as the subscription exists.
  const abort = new AbortController();
  const timers = new Map<string, ReturnType<typeof setTimeout>>();
  const register = async (src: OutlineConfig, secret: string, attempt: number): Promise<void> => {
    let wait = options.checkIntervalMs ?? CHECK_INTERVAL_MS;
    let failures = 0;
    try {
      const token = (await readFile(src.tokenFile, "utf8")).trim();
      redactor.register(token);
      const outcome = await ensureOutlineWebhook(
        {
          url: src.url,
          token,
          name: `ATF Outpost (${src.id})`,
          callbackUrl: callbackUrl(publicUrl, src.id).href,
          secret,
        },
        { fetchImpl: options.fetchImpl, signal: abort.signal },
      );
      logger[outcome === "unchanged" ? "debug" : "info"]({ event: "webhook.subscription", sourceId: src.id, outcome });
    } catch (error) {
      if (abort.signal.aborted) return;
      failures = attempt + 1;
      wait = Math.min((options.retryBaseMs ?? RETRY_BASE_MS) * 2 ** attempt, wait);
      logger.warn({
        event: "webhook.subscription_failed",
        sourceId: src.id,
        retryInMs: wait,
        message: error instanceof Error ? error.message : String(error),
      });
    }
    if (abort.signal.aborted) return;
    const timer = setTimeout(() => void register(src, secret, failures), wait);
    timer.unref();
    timers.set(src.id, timer);
  };
  for (const src of sources) {
    const route = routes.get(callbackUrl(publicUrl, src.id).pathname);
    if (route !== undefined) void register(src, route.secret, 0);
  }

  return {
    port,
    async close() {
      abort.abort();
      for (const timer of timers.values()) clearTimeout(timer);
      for (const route of routes.values()) route.trigger.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections();
      });
    },
  };
}
