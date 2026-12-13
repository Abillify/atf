// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Bun.serve listener with optional TLS/mTLS and certificate hot reload
 * (ADR 0070 (b), WS16-T03).
 *
 * `Bun.serve` reads its TLS material once and exposes no
 * `setSecureContext`, so a rotation cannot update the context in place the
 * way Node's `https.Server` can. The listener therefore swaps the whole
 * server: the material is re-read and validated first, the running server is
 * stopped gracefully (established connections finish on it), and a new
 * `Bun.serve` binds the same port with the new material. If the new server
 * cannot start, the previous material is served again.
 */

import {
  readServerTlsMaterial,
  validateServerTlsMaterial,
  watchServerTlsFiles,
  type ServerTlsConfig,
  type ServerTlsMaterial,
} from "@atf/security-kit";

export interface RuntimeTlsListenerOptions {
  /** Listen port; the swapped server binds the same port. */
  port: number;
  /** The fetch handler every (re)created server serves. */
  fetch: (request: Request) => Response | Promise<Response>;
  /** Bun server idle timeout, passed through unchanged. */
  idleTimeout?: number;
  /** `null` keeps plain HTTP — no watch, no swap. */
  tls: ServerTlsConfig | null;
  /** Called after the TLS material was swapped successfully. */
  onReloaded?: () => void;
  /** Called when a reload failed even after retries (old material stays). */
  onReloadError?: (error: unknown) => void;
}

export interface RuntimeTlsListener {
  /** The currently active server; changes on every TLS reload. */
  getServer(): Bun.Server<undefined>;
  /** Stop the current server; mirrors `Bun.serve().stop()`. */
  stop(closeActiveConnections?: boolean): void;
}

function serveOptions(
  options: RuntimeTlsListenerOptions,
  material: ServerTlsMaterial,
  // With `port: 0` the OS picks the port on first bind; a swap must reuse
  // that resolved port instead of getting a new random one.
  boundPort: number,
): Bun.Serve.Options<undefined> {
  return {
    port: boundPort,
    fetch: options.fetch,
    ...(options.idleTimeout !== undefined ? { idleTimeout: options.idleTimeout } : {}),
    tls: {
      cert: material.cert,
      key: material.key,
      ...(material.clientCa !== undefined
        ? {
            // mTLS: the client must present a certificate chaining to the
            // configured CA; handshakes without one are rejected.
            ca: material.clientCa,
            requestCert: true,
            rejectUnauthorized: true,
          }
        : {}),
    },
  };
}

/**
 * Start the listener. With `tls` set, the material is validated before the
 * first `Bun.serve` (a half-configured listener fails at startup, matching
 * the other services) and the certificate files are watched afterwards.
 */
export function startRuntimeTlsListener(
  options: RuntimeTlsListenerOptions,
): RuntimeTlsListener {
  if (options.tls === null) {
    const server = Bun.serve<undefined>({
      port: options.port,
      fetch: options.fetch,
      ...(options.idleTimeout !== undefined
        ? { idleTimeout: options.idleTimeout }
        : {}),
    });
    return {
      getServer: () => server,
      stop: (closeActiveConnections?: boolean) => {
        server.stop(closeActiveConnections);
      },
    };
  }

  let material = readServerTlsMaterial(options.tls);
  // Fail fast and loudly on unusable material, before any port is bound.
  validateServerTlsMaterial(material);
  let server = Bun.serve<undefined>(serveOptions(options, material, options.port));
  // `port` is only undefined for Unix-socket servers, which this listener
  // never creates; the fallback keeps the type honest.
  const boundPort = server.port ?? options.port;

  let closeWatch: (() => void) | undefined;
  let queue: Promise<void> = Promise.resolve();
  const swap = async (nextMaterial: ServerTlsMaterial): Promise<void> => {
    const previousMaterial = material;
    const previousServer = server;
    // Graceful: the listening socket is released, established connections
    // finish on the old server while the new one takes the port.
    previousServer.stop();
    material = nextMaterial;
    try {
      server = Bun.serve<undefined>(serveOptions(options, nextMaterial, boundPort));
    } catch (error) {
      material = previousMaterial;
      // Restore the previous listener; if this fails too the error surfaces
      // and the operator sees it — the process keeps running without a
      // listener rather than with an unvalidated one.
      server = Bun.serve<undefined>(serveOptions(options, previousMaterial, boundPort));
      throw error;
    }
    options.onReloaded?.();
  };
  closeWatch = watchServerTlsFiles(options.tls, {
    onReload: (nextMaterial) => {
      queue = queue
        .then(() => swap(nextMaterial))
        .catch((error: unknown) => {
          options.onReloadError?.(error);
        });
    },
    onError: options.onReloadError,
  });

  return {
    getServer: () => server,
    stop: (closeActiveConnections?: boolean) => {
      closeWatch?.();
      closeWatch = undefined;
      server.stop(closeActiveConnections);
    },
  };
}
