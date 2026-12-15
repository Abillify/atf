// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * TSA egress adapter (ADR 0068 (a)).
 *
 * The `@atf/security-kit` RFC 3161 client takes an injectable fetch seam so it
 * stays runtime-agnostic. In the runtime that seam is always the process-wide
 * Egress_Guard: TSA requests get the same SSRF protection as every other
 * outbound call (host allow-list, DNS pinning, redirect re-validation, size
 * limit). A bare global fetch would bypass all of it — `check:raw-fetch` pins
 * that, and this module is the only place the TSA seam is wired.
 *
 * Allow-list interaction: when `EGRESS_ALLOWED_HOSTS` is configured, the TSA
 * host must appear in it explicitly — the `TSA_URLS` hosts are NOT added
 * automatically. The guard's `checkUrl` rejects any other host before a
 * socket opens, so an operator who restricts egress never silently grants the
 * TSA; {@link findTsaEgressViolations} warns about such a URL at startup.
 */

import type { TsaFetch } from "@atf/security-kit";
import { egressFetch, getRuntimeEgress, type RuntimeEgress } from "./egress.js";

/**
 * Adapts a guarded fetch (default: the process-wide Egress_Guard) to the
 * TSA client's minimal fetch seam.
 */
export function createEgressTsaFetch(fetchFn: typeof fetch = egressFetch): TsaFetch {
  return async (url, init) =>
    // The seam's body is a plain Uint8Array view; RequestInit wants concrete
    // bytes, so copy it (the request body is a few hundred bytes).
    fetchFn(url, { ...init, body: new Uint8Array(init.body) });
}

/**
 * Startup check for `TSA_URLS`: returns one message per URL the guard would
 * refuse (scheme, credentials, or a host missing from `EGRESS_ALLOWED_HOSTS`).
 * Synchronous and DNS-free (`checkUrl`); address rules still apply at connect
 * time. A non-empty result means every timestamp request to that URL will fail
 * with reason `network` — the caller logs it, it never blocks startup (ADR 0068).
 */
export function findTsaEgressViolations(
  urls: readonly string[],
  egress: RuntimeEgress = getRuntimeEgress(),
): string[] {
  const violations: string[] = [];
  for (const raw of urls) {
    const url = raw.trim();
    if (!url) continue;
    const blocked = egress.checkUrl(url);
    if (blocked) violations.push(`${redactUrl(url)}: ${blocked}`);
  }
  return violations;
}

/** Keeps credentials or query noise out of logs (mirrors the TSA client). */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}
