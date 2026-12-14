// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * SPIFFE workload identity read from a TLS peer certificate (ADR 0070 (d)).
 *
 * Chain trust answers *which CA* signed a client certificate; it does not
 * answer *which workload* presented it. `TLS_ALLOWED_SPIFFE_IDS` closes that
 * gap: after the handshake succeeded, the peer certificate's URI SANs are
 * matched against a list of URI prefixes and a request from a peer without a
 * matching identity is rejected at the HTTP layer with 401. Handshake failures
 * stay at the TLS level — they never reach this code.
 *
 * The list is deliberately a prefix allowlist and not a SPIFFE parser: an
 * operator who does not run SPIFFE can list any URI SAN they control, and one
 * who does not set the variable keeps plain chain-trust behaviour. Because the
 * match is a prefix, an entry that is not terminated at a path boundary also
 * admits longer siblings (`…/sa/atf-gate` admits `…/sa/atf-gate-evil`); end an
 * entry at the last path segment you mean to allow.
 */

/**
 * The part of a TLS socket this module needs. Both shapes Node exposes are
 * accepted: the legacy `getPeerCertificate()` object with its lower-case
 * `subjectaltname` string and the modern `getPeerX509Certificate()` with
 * `subjectAltName` (and the DER `raw` the thumbprint binding reads, ADR 0070
 * (c)). A socket that reports neither simply has no identity.
 */
export interface PeerIdentitySocket {
  /** Chain verification outcome of the handshake, when the runtime exposes it. */
  readonly authorized?: boolean;
  getPeerCertificate?: (() => Record<string, unknown> | null) | undefined;
  getPeerX509Certificate?:
    | (() => { subjectAltName?: string; raw?: Uint8Array } | null)
    | undefined;
}

/**
 * Parse the `TLS_ALLOWED_SPIFFE_IDS` value: comma-separated URI prefixes,
 * whitespace trimmed, empty entries dropped. Empty or unset yields `undefined`
 * so callers can distinguish "no allowlist configured" from "allowlist with
 * entries" — the former keeps chain-trust-only behaviour.
 */
export function parseAllowedSpiffeIds(
  raw: string | null | undefined,
): string[] | undefined {
  if (raw === null || raw === undefined) return undefined;
  const ids = raw
    .split(",")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  return ids.length > 0 ? ids : undefined;
}

/**
 * The `subjectAltName` list of a peer certificate, found under whichever
 * casing the runtime uses (`subjectaltname` on Node's legacy object,
 * `subjectAltName` on `X509Certificate`).
 */
function subjectAltNameList(cert: Record<string, unknown> | null): string | undefined {
  if (cert === null || cert === undefined) return undefined;
  for (const [key, value] of Object.entries(cert)) {
    if (key.toLowerCase() === "subjectaltname" && typeof value === "string") {
      return value;
    }
  }
  return undefined;
}

/**
 * The URI SANs of the peer certificate, in certificate order. A socket with no
 * peer certificate, a peer certificate without SANs, or a handshake that was
 * not authorised yields an empty list — never an identity to match against.
 */
export function peerSpiffeIds(
  socket: PeerIdentitySocket | null | undefined,
): string[] {
  if (socket === null || socket === undefined) return [];
  // A socket that reports an unauthorised chain has no usable identity, even
  // if the certificate itself is readable (rejectUnauthorized is off in a
  // fronting proxy, for example).
  if (socket.authorized === false) return [];
  const modern = socket.getPeerX509Certificate?.();
  const list =
    modern?.subjectAltName ??
    subjectAltNameList(socket.getPeerCertificate?.() ?? null);
  if (list === undefined || list.length === 0) return [];
  const uris: string[] = [];
  for (const entry of list.split(",")) {
    const [type, ...rest] = entry.trim().split(":");
    if (type !== undefined && type.toUpperCase() === "URI") {
      const value = rest.join(":").trim();
      if (value.length > 0 && !uris.includes(value)) uris.push(value);
    }
  }
  return uris;
}

/**
 * Whether the peer carries at least one URI SAN matching one of the allowed
 * prefixes. An empty or missing allowlist is not "deny everything" — callers
 * must not reach this function without one; it returns `true` so a
 * misconfigured empty list can never lock a service shut.
 */
export function peerMatchesSpiffeAllowlist(
  socket: PeerIdentitySocket | null | undefined,
  allowedSpiffeIds: readonly string[] | undefined,
): boolean {
  if (allowedSpiffeIds === undefined || allowedSpiffeIds.length === 0) return true;
  const uris = peerSpiffeIds(socket);
  if (uris.length === 0) return false;
  return uris.some((uri) =>
    allowedSpiffeIds.some((prefix) => prefix.length > 0 && uri.startsWith(prefix)),
  );
}
