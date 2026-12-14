// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Peer-certificate thumbprints for sender-constrained transaction tokens
 * (ADR 0070 (c), RFC 8705 `cnf.x5t#S256`).
 *
 * A transaction token bound to a workload carries the SHA-256 thumbprint of
 * the mTLS client certificate the Runtime presents (`x5t#S256`, base64url per
 * RFC 8705 §3.1). The verifier recomputes the thumbprint of the certificate
 * the peer actually presented on this connection and rejects the request on
 * any mismatch — a stolen token is useless without the certificate.
 *
 * RFC 8705 §6.5 deliberately excludes proxy-forwarded certificates
 * (`X-Forwarded-Cert`-style headers): only the certificate from the TLS
 * handshake of *this* connection is trusted, so a fronting proxy cannot
 * vouch for a client it did not terminate. That is why the thumbprint is read
 * from the socket — and why the services terminate mTLS with the
 * {@link SpiffeMtlsServer} composite whenever a client CA is configured:
 * Bun's `node:https` server does not expose peer certificates to handlers.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash, timingSafeEqual, X509Certificate } from "node:crypto";
import type { PeerIdentitySocket } from "./spiffe.ts";

/**
 * The `x5t#S256` thumbprint of a certificate: base64url of the SHA-256 over
 * its DER encoding (RFC 8705 §3.1). Accepts a PEM string or raw DER bytes.
 */
export function certificateThumbprintS256(
  certificate: string | Uint8Array,
): string {
  const der =
    typeof certificate === "string"
      ? new X509Certificate(certificate).raw
      : certificate;
  return createHash("sha256").update(der).digest("base64url");
}

/**
 * The `x5t#S256` thumbprint of the certificate the TLS peer presented on this
 * connection. `undefined` when there is no peer certificate (plain TLS, no
 * mTLS), the handshake was not authorised, or the socket does not expose
 * certificates at all — callers treat that as "no binding available", which
 * fails closed against a token that demands one.
 */
export function peerCertificateThumbprintS256(
  socket: PeerIdentitySocket | null | undefined,
): string | undefined {
  if (socket === null || socket === undefined) return undefined;
  // Same rule as the SPIFFE reader: an unauthorised chain has no usable
  // identity, even when the certificate bytes are readable.
  if (socket.authorized === false) return undefined;
  const modern = socket.getPeerX509Certificate?.();
  if (modern !== null && modern !== undefined) {
    // `X509Certificate.raw` is the DER encoding, declared on the structural
    // socket type for exactly this read.
    if (modern.raw !== undefined) return certificateThumbprintS256(modern.raw);
  }
  const legacy = socket.getPeerCertificate?.();
  const legacyRaw = legacy?.raw;
  if (legacyRaw instanceof Uint8Array) {
    return certificateThumbprintS256(legacyRaw);
  }
  return undefined;
}

/**
 * Constant-time comparison of two thumbprints. A length mismatch short-circuits
 * (base64url SHA-256 is always 43 characters, so a wrong length is not a
 * secret-dependent signal worth hiding).
 */
export function thumbprintsMatch(
  expected: string | undefined,
  actual: string | undefined,
): boolean {
  if (expected === undefined || actual === undefined) return false;
  const a = Buffer.from(expected, "utf8");
  const b = Buffer.from(actual, "utf8");
  if (a.length !== b.length) return false;
  return timingSafeEqual(a, b);
}

/** The per-connection peer-certificate facts available to request handlers. */
export interface PeerCertificateContext {
  /** `x5t#S256` of the certificate presented by the peer, if any. */
  readonly thumbprintS256?: string;
}

const peerCertificateStorage = new AsyncLocalStorage<PeerCertificateContext>();

/**
 * Run `fn` with the peer certificate of `socket` available to anything it
 * awaits (the transaction verification deep inside the MCP dispatch). Called
 * at the transport boundary of each service, where the Express request — and
 * with it the terminating `TLSSocket` — is in scope.
 */
export function runWithPeerCertificate<T>(
  socket: PeerIdentitySocket | null | undefined,
  fn: () => T,
): T {
  const thumbprintS256 = peerCertificateThumbprintS256(socket);
  return peerCertificateStorage.run(
    thumbprintS256 === undefined ? {} : { thumbprintS256 },
    fn,
  );
}

/**
 * The thumbprint bound by {@link runWithPeerCertificate} for the current
 * request, or `undefined` outside a bound scope (plain HTTP, unit tests,
 * background jobs).
 */
export function currentPeerCertificateThumbprintS256(): string | undefined {
  return peerCertificateStorage.getStore()?.thumbprintS256;
}
