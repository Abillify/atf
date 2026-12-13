// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { readFileSync } from "node:fs";
import nodeTls from "node:tls";
import { Agent } from "undici";

/**
 * Optional mTLS/TLS options for outbound service-to-service calls.
 *
 * All fields are optional file paths; when none are set the helper returns
 * `undefined` and callers keep the platform default trust store. SPIFFE
 * SVIDs are supported implicitly: they are ordinary X.509 certificates and
 * work via `caCertFile` chain trust (URI SAN validation is performed by the
 * runtime and cannot be disabled here).
 */
export interface ClientTlsOptions {
  /** PEM file with additional trusted CA certificates (roots + intermediates). */
  caCertFile?: string | null;
  /** PEM file with the client certificate for mTLS. */
  clientCertFile?: string | null;
  /** PEM file with the client private key for mTLS. */
  clientKeyFile?: string | null;
}

/** Raised when a configured PEM file cannot be read. */
export class ClientTlsConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ClientTlsConfigError";
  }
}

function nonEmpty(value: string | null | undefined): value is string {
  return value !== null && value !== undefined && value.length > 0;
}

function readPem(filePath: string, label: string): string {
  try {
    return readFileSync(filePath, "utf8");
  } catch {
    throw new ClientTlsConfigError(`Unable to read ${label} from ${filePath}`);
  }
}

/**
 * The TLS material behind {@link ClientTlsOptions}, read once into the shape
 * `node:https` agents and `connect` options take. `ca` is a `string[]` (the
 * custom CA plus the bundled roots), `cert`/`key` are PEM strings.
 */
export interface ClientTlsConnect {
  ca?: string[];
  cert?: string;
  key?: string;
}

/**
 * Read the configured client TLS files into a `connect` object for
 * `node:https` agents (the transport the Runtime Egress_Guard uses) or
 * undici. Returns `undefined` when no option is set, so callers keep the
 * platform default trust store and can spread the result unconditionally.
 *
 * `ca` replaces the default trust store, so the bundled roots are added back
 * explicitly to keep public CAs working (mirrors outpost-core). SPIFFE SVIDs
 * work through ordinary chain trust via `caCertFile`; URI SAN validation is
 * performed by the TLS stack and cannot be disabled here.
 *
 * @throws {ClientTlsConfigError} when a configured PEM file cannot be read.
 */
export function readClientTlsConnect(
  options: ClientTlsOptions | null | undefined,
): ClientTlsConnect | undefined {
  const caPath = options?.caCertFile;
  const certPath = options?.clientCertFile;
  const keyPath = options?.clientKeyFile;
  if (!nonEmpty(caPath) && !nonEmpty(certPath) && !nonEmpty(keyPath)) {
    return undefined;
  }
  const connect: ClientTlsConnect = {};
  if (nonEmpty(caPath)) {
    connect.ca = [...nodeTls.rootCertificates, readPem(caPath, "CA certificate")];
  }
  if (nonEmpty(certPath)) connect.cert = readPem(certPath, "client certificate");
  if (nonEmpty(keyPath)) connect.key = readPem(keyPath, "client key");
  return connect;
}

/**
 * Build a `RequestInit` fragment that enables custom TLS trust / mTLS for
 * `fetch()` on both Bun and Node.
 *
 * Bun consumes the `tls` init extension, Node's global fetch consumes the
 * undici `dispatcher`; each runtime ignores the other's key, so the fragment
 * carries both. Returns `undefined` when no TLS option is set, so callers can
 * spread it unconditionally.
 */
export function createClientTlsInit(
  options: ClientTlsOptions | null | undefined,
): RequestInit | undefined {
  const connect = readClientTlsConnect(options);
  if (connect === undefined) return undefined;
  // The cast is needed because neither extension is part of the standard
  // `RequestInit` type.
  return {
    dispatcher: new Agent({ connect }),
    tls: connect,
  } as unknown as RequestInit;
}
