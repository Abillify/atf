// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Renews an expired operator token before a request is sent.
 *
 * The AuthProvider renews on a timer, but browsers suspend timers in sleeping
 * or background tabs. On wake-up every panel would then send the expired token
 * at once and get a 401. `request()` therefore asks for a usable token first.
 */
import { decodeTokenExpSeconds } from "./oidc";

type Renew = () => Promise<string | null>;

let renewHandler: Renew | undefined;
let inFlight: Promise<string | null> | undefined;
/** Expired token whose renewal failed; it is not tried again. */
let deadToken: string | undefined;
/** Latest renewal, for callers that still hold the token it replaced. */
let renewed: { from: string; to: string } | undefined;

/** Registers the renewal used by `request()`; returns the unregister function. */
export function registerTokenRenewal(renew: Renew): () => void {
  renewHandler = renew;
  return () => {
    if (renewHandler !== renew) return;
    renewHandler = undefined;
    inFlight = undefined;
    deadToken = undefined;
    renewed = undefined;
  };
}

function isExpired(token: string): boolean {
  const exp = decodeTokenExpSeconds(token);
  return exp !== null && exp <= Date.now() / 1000;
}

/**
 * Returns `token` unless it has expired and can be renewed. Parallel callers
 * share one renewal: the IdP may rotate the refresh token on every use, so a
 * second concurrent refresh could invalidate the session.
 */
export async function usableToken(token: string): Promise<string> {
  if (renewHandler === undefined || token === deadToken || !isExpired(token)) {
    return token;
  }
  if (renewed?.from === token && !isExpired(renewed.to)) return renewed.to;
  if (inFlight === undefined) {
    const current = renewHandler().finally(() => {
      if (inFlight === current) inFlight = undefined;
    });
    inFlight = current;
  }
  const next = await inFlight;
  if (next === null) {
    deadToken = token;
    return token;
  }
  renewed = { from: token, to: next };
  return next;
}
