// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Optional TLS (and mTLS) termination for the ATF service HTTP servers
 *
 * Services listen on plain HTTP by default — in Kubernetes the mesh or the
 * ingress terminates TLS, and a sidecar-less deployment would otherwise have
 * to proxy to itself. When a deployment does want service-terminated TLS,
 * `TLS_CERT_FILE`/`TLS_KEY_FILE` switch the listener to `https`; adding
 * `TLS_CLIENT_CA_FILE` additionally requests and verifies client
 * certificates (mTLS). The client CA is free to be a workload-identity CA:
 * verification is chain-based, and SPIFFE SVIDs carry their identity in a
 * URI SAN, which Node validates as part of ordinary X.509 chain trust — no
 * SPIFFE-specific parsing is required to accept them.
 *
 * Certificate validation is always on; there is deliberately no
 * "skip verification" switch.
 */

import { readFileSync } from "node:fs";
import * as http from "node:http";
import * as https from "node:https";
import { SpiffeMtlsServer, type TlsListenerHandle } from "./spiffe-server.ts";

/** Request listener shape accepted by both `http` and `https` servers. */
export type RequestListener = (
  req: http.IncomingMessage,
  res: http.ServerResponse,
) => void;

/** The TLS material a service was configured with; `null` means plain HTTP. */
export interface ServerTlsConfig {
  /** TLS_CERT_FILE — PEM-encoded server certificate (chain). */
  certFile: string;
  /** TLS_KEY_FILE — PEM-encoded private key for the certificate. */
  keyFile: string;
  /**
   * TLS_CLIENT_CA_FILE — PEM CA bundle used to verify client certificates.
   * When set, the server requests and requires a client certificate (mTLS);
   * SPIFFE-compatible SVIDs are accepted through ordinary chain trust.
   */
  clientCaFile?: string | null;
}

/** Raised when a configured TLS file cannot be read. */
export class TlsServerConfigError extends Error {
  /** Parameter properties are avoided on purpose: Node's strip-only
   * type-stripping (used by `node --test`) does not support them. */
  readonly options?: { cause?: unknown };

  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "TlsServerConfigError";
    this.options = options;
  }
}

function readPem(path: string, label: string): string {
  try {
    return readFileSync(path, "utf8");
  } catch (cause) {
    throw new TlsServerConfigError(
      `${label} could not be read: ${path}`,
      { cause },
    );
  }
}

/**
 * The PEM content behind a `ServerTlsConfig`, read once. Kept separate from
 * the file paths so a reload can validate new content before any listener
 * sees it (ADR 0070 (b)).
 */
export interface ServerTlsMaterial {
  cert: string;
  key: string;
  clientCa?: string;
}

/** Read the PEM files behind `tls`. Throws `TlsServerConfigError` on unreadable files. */
export function readServerTlsMaterial(tls: ServerTlsConfig): ServerTlsMaterial {
  const cert = readPem(tls.certFile, "TLS certificate");
  const key = readPem(tls.keyFile, "TLS private key");
  const clientCa =
    tls.clientCaFile !== null && tls.clientCaFile !== undefined
      ? readPem(tls.clientCaFile, "TLS client CA")
      : undefined;
  return clientCa === undefined ? { cert, key } : { cert, key, clientCa };
}

/**
 * Build a TLS listener from already-read material. mTLS is on when the
 * material carries a client CA: the client must present a certificate
 * chaining to it, handshakes without one are rejected.
 *
 * Every mTLS listener is a {@link SpiffeMtlsServer}, and plain TLS (no client
 * CA) stays a plain `https.Server`. The composite is required for mTLS not
 * only by `allowedSpiffeIds` (ADR 0070 (d)) — Bun's `node:https` server does
 * not expose peer certificates to request handlers, so sender-constrained
 * transaction tokens (ADR 0070 (c), `cnf.x5t#S256`) could not read the client
 * certificate without it. With `allowedSpiffeIds`, every verified peer must
 * additionally carry a URI SAN matching one of the prefixes, checked at the
 * HTTP layer with 401; without it the certificate is merely readable and no
 * 401 check runs.
 */
export function createServerFromTlsMaterial(
  app: RequestListener,
  material: ServerTlsMaterial,
  allowedSpiffeIds?: readonly string[],
): TlsListenerHandle {
  if (allowedSpiffeIds !== undefined && allowedSpiffeIds.length > 0) {
    if (material.clientCa === undefined) {
      throw new TlsServerConfigError(
        "TLS_ALLOWED_SPIFFE_IDS requires TLS_CLIENT_CA_FILE: without a client " +
          "CA the server does not request client certificates, so no SPIFFE " +
          "identity can be read",
      );
    }
  }
  if (material.clientCa !== undefined) {
    return new SpiffeMtlsServer(app, material, allowedSpiffeIds);
  }
  return https.createServer({ cert: material.cert, key: material.key }, app);
}

/**
 * Create the HTTP(S) server for `app`: a plain `http.Server` when `tls` is
 * `null`, an `https.Server` otherwise — or a {@link SpiffeMtlsServer} when
 * `allowedSpiffeIds` is set (requires mTLS; a lone allowlist without TLS is
 * ignored, the config layer rejects that combination). The returned server
 * supports the same `listen`/`close`/timeout properties either way, so call
 * sites stay uniform.
 */
export function createServerWithOptionalTls(
  app: RequestListener,
  tls: ServerTlsConfig | null,
  allowedSpiffeIds?: readonly string[],
): TlsListenerHandle {
  if (tls === null) return http.createServer(app);
  return createServerFromTlsMaterial(
    app,
    readServerTlsMaterial(tls),
    allowedSpiffeIds,
  );
}
