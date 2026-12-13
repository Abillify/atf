// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Hot reload of the server TLS material (ADR 0070 (b)).
 *
 * ATF consumes SVIDs as files from a volume written by the SPIFFE Workload
 * API helper; rotation rewrites those files in place (often atomically, via
 * rename). `watchServerTlsFiles` re-reads and validates the material when a
 * watched file changes and hands the new content to the service; a failed
 * read or validation keeps the previous context and is reported instead.
 *
 * `startNodeTlsReload` wires that watch to the Node-style HTTPS servers
 * (Gate, Search, Extract): the new server is built and validated first, the
 * old one is closed gracefully (existing connections finish on it) and the
 * new one binds the same address — the listener is never replaced by a
 * half-configured one. Bun's `Bun.serve` has no `setSecureContext`, so the
 * Runtime swaps its server through `stop()`/re-`serve` with the same
 * validate-first guarantee (see `apps/runtime/src/server/tls-listener.ts`).
 */

import { randomBytes, createPrivateKey, sign, verify, X509Certificate } from "node:crypto";
import { watch, type FSWatcher } from "node:fs";
import { basename, dirname } from "node:path";
import {
  createServerFromTlsMaterial,
  readServerTlsMaterial,
  type RequestListener,
  type ServerTlsConfig,
  type ServerTlsMaterial,
  TlsServerConfigError,
} from "./tls-server.ts";
import type { TlsListenerHandle } from "./spiffe-server.ts";

/**
 * Parse and cross-check TLS material before it reaches a listener: the
 * certificate (chain) must parse, the key must parse, and the two must
 * belong together — a rotation that swaps only one of the files would
 * otherwise take the listener down at the next handshake. The client CA
 * bundle, when present, must contain at least one parseable certificate.
 * Throws `TlsServerConfigError` on any problem.
 */
export function validateServerTlsMaterial(material: ServerTlsMaterial): void {
  let leaf: X509Certificate;
  try {
    leaf = new X509Certificate(material.cert);
  } catch (cause) {
    throw new TlsServerConfigError("TLS certificate could not be parsed", { cause });
  }
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey({ key: material.key, format: "pem" });
  } catch (cause) {
    throw new TlsServerConfigError("TLS private key could not be parsed", { cause });
  }
  // Pairing proof: sign a nonce with the key and verify it against the
  // certificate's public key. Ed keys must be signed without a digest.
  const nonce = randomBytes(16);
  const digest =
    key.asymmetricKeyType === "ed25519" || key.asymmetricKeyType === "ed448"
      ? null
      : "sha256";
  let paired = false;
  try {
    const signature = sign(digest, nonce, key);
    paired = verify(digest, nonce, leaf.publicKey, signature);
  } catch {
    paired = false;
  }
  if (!paired) {
    throw new TlsServerConfigError("TLS certificate and private key do not match");
  }
  if (material.clientCa !== undefined) {
    const blocks = material.clientCa
      .split("-----END CERTIFICATE-----")
      .filter((block) => block.includes("-----BEGIN CERTIFICATE-----"));
    if (blocks.length === 0) {
      throw new TlsServerConfigError("TLS client CA bundle contains no certificate");
    }
    for (const block of blocks) {
      try {
        new X509Certificate(`${block}-----END CERTIFICATE-----`);
      } catch (cause) {
        throw new TlsServerConfigError(
          "TLS client CA bundle contains an unparseable certificate",
          { cause },
        );
      }
    }
  }
}

export interface TlsFileWatchOptions {
  /** Called with validated material after a watched file changed. */
  onReload: (material: ServerTlsMaterial) => void;
  /** Called when the material could not be re-read/validated after retries. */
  onError?: (error: unknown) => void;
  /** Quiet period before re-reading, coalescing multi-file rewrites. */
  debounceMs?: number;
  /** Re-read attempts while a rewrite may still be in flight. */
  retries?: number;
  /** Delay between re-read attempts. */
  retryDelayMs?: number;
}

/**
 * Watch the files behind `tls` for changes and deliver validated material
 * through `onReload`. The parent directories are watched (not the files)
 * so that atomic rename-replaces — how a Workload API helper publishes a
 * rotated SVID — are seen as well. A failed read/validation is retried a
 * few times (the writer may still be mid-rewrite) and only then reported
 * through `onError`; until then the previous context stays in effect.
 * Returns the close function.
 */
export function watchServerTlsFiles(
  tls: ServerTlsConfig,
  options: TlsFileWatchOptions,
): () => void {
  const paths = [
    tls.certFile,
    tls.keyFile,
    ...(tls.clientCaFile !== null && tls.clientCaFile !== undefined
      ? [tls.clientCaFile]
      : []),
  ];
  const names = new Set(paths.map((path) => basename(path)));
  const dirs = [...new Set(paths.map((path) => dirname(path)))];
  const debounceMs = options.debounceMs ?? 250;
  const retries = options.retries ?? 5;
  const retryDelayMs = options.retryDelayMs ?? 500;

  let timer: ReturnType<typeof setTimeout> | undefined;
  let running = false;
  const run = (): void => {
    if (running) return;
    running = true;
    const attempt = (remaining: number): void => {
      let material: ServerTlsMaterial;
      try {
        material = readServerTlsMaterial(tls);
        validateServerTlsMaterial(material);
      } catch (error) {
        if (remaining > 0) {
          const t = setTimeout(() => attempt(remaining - 1), retryDelayMs);
          t.unref?.();
          return;
        }
        running = false;
        options.onError?.(error);
        return;
      }
      running = false;
      try {
        options.onReload(material);
      } catch (error) {
        options.onError?.(error);
      }
    };
    attempt(retries);
  };

  const watchers: FSWatcher[] = dirs.map((dir) =>
    watch(dir, (_event, filename) => {
      // Atomic writers replace files by renaming a temporary (cert.pem.new,
      // cert.pem.tmp, …) over the target, and the event may carry either
      // name — accept the watched names and anything prefixed with them.
      if (filename !== null) {
        const name = filename.toString();
        const relevant = [...names].some(
          (watched) => name === watched || name.startsWith(`${watched}.`),
        );
        if (!relevant) return;
      }
      if (timer !== undefined) clearTimeout(timer);
      timer = setTimeout(() => {
        timer = undefined;
        run();
      }, debounceMs);
      timer.unref?.();
    }),
  );
  for (const watcher of watchers) watcher.unref?.();

  return () => {
    if (timer !== undefined) clearTimeout(timer);
    for (const watcher of watchers) watcher.close();
  };
}

export interface NodeTlsReloadOptions {
  /** The request listener every (re)created server serves. */
  app: RequestListener;
  /** The configured file locations; only watched, never re-parsed by callers. */
  tls: ServerTlsConfig;
  /** The address the service listens on; the swapped server binds it again. */
  address: { port: number; host?: string };
  /**
   * SPIFFE URI-prefix allowlist (ADR 0070 (d)); a swap rebuilds the same
   * listener kind — composite server when set, plain HTTPS when not.
   */
  allowedSpiffeIds?: readonly string[];
  /** Current server, so a swap can close it and callers keep one handle. */
  getServer: () => TlsListenerHandle;
  /** Receives the new server before it starts listening. */
  setServer: (server: TlsListenerHandle) => void;
  /** Re-applies per-service socket timeouts to the new server. */
  configure?: (server: TlsListenerHandle) => void;
  onReloaded?: () => void;
  onError?: (error: unknown) => void;
}

/**
 * Keep a Node-style HTTPS server's TLS material current: on a validated
 * file change, the old listener is closed gracefully first (connections
 * already established finish on it, ADR 0070 (b)) and the freshly built
 * server binds the same address. If binding fails, the old server is
 * restored best-effort. Swaps are serialised. Returns the close function.
 */
export function startNodeTlsReload(options: NodeTlsReloadOptions): () => void {
  let queue: Promise<void> = Promise.resolve();
  const swap = async (material: ServerTlsMaterial): Promise<void> => {
    const old = options.getServer();
    const next = createServerFromTlsMaterial(
      options.app,
      material,
      options.allowedSpiffeIds,
    );
    options.configure?.(next);
    // Graceful: stop accepting new connections on the old server;
    // established ones finish there. The listening socket is released
    // immediately, so the new server can bind the same port right away.
    old.close((error) => {
      if (
        error !== undefined &&
        (error as NodeJS.ErrnoException).code !== "ERR_SERVER_NOT_RUNNING"
      ) {
        options.onError?.(error);
      }
    });
    try {
      await new Promise<void>((resolve, reject) => {
        const onListening = (): void => {
          next.removeListener("error", onError);
          resolve();
        };
        const onError = (error: Error): void => {
          next.removeListener("listening", onListening);
          reject(error);
        };
        next.once("error", onError);
        next.once("listening", onListening);
        next.listen(options.address.port, options.address.host);
      });
    } catch (error) {
      next.close();
      // Best-effort restore of the previous listener on the same address.
      try {
        old.listen(options.address.port, options.address.host);
      } catch {
        /* the restore failure is secondary; the original error is reported */
      }
      throw error;
    }
    options.setServer(next);
    options.onReloaded?.();
  };
  const close = watchServerTlsFiles(options.tls, {
    onReload: (material) => {
      queue = queue.then(() => swap(material)).catch((error: unknown) => {
        options.onError?.(error);
      });
    },
    onError: options.onError,
  });
  return close;
}
