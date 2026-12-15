// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Peer posture endpoint contract (WS-10, WS10-T04).
 *
 * The Runtime scores the *deployment*, not just itself: it polls a
 * `GET /health/posture` endpoint on Search, Extract and Gate and folds their
 * answers into its posture report. This module is the shared contract both
 * sides use — the peer builds and serialises a {@link PeerPostureReport}, the
 * Runtime parses it back with {@link parsePeerPostureReport} (structural
 * validation, never a trust assumption on the shape).
 *
 * Service-Auth (plan WS10-T04: "keine Details ohne Auth"): the endpoint is
 * protected by a static bearer token configured on both sides. A peer with no
 * token configured does not serve the endpoint at all (404) — an operator who
 * never wired the secret never exposes details by accident. Verification goes
 * through {@link createBearerVerifier}, which compares tokens in constant time
 * ({@link safeEqual}) and supports the `API_TOKEN_NEXT` rotation window via
 * multiple accepted tokens.
 *
 * Express-free on purpose: peers wire the returned status/body into whatever
 * framework they use, so this stays testable without a server.
 */

import { safeEqual } from "../compare.ts";

/** One posture-relevant check as a peer reports it. */
export interface PeerPostureCheck {
  /** Stable check identifier, e.g. `"auth_mode"`. */
  readonly id: string;
  /** Check verdict. */
  readonly status: "ok" | "warn" | "fail";
  /** Short human-readable detail — served only behind service-auth. */
  readonly message?: string;
}

/** Body of `GET /health/posture` (service-authenticated). */
export interface PeerPostureReport {
  /** Reporting service: `"search"`, `"extract"` or `"gate"`. */
  readonly service: string;
  /** Worst check status (`fail` > `warn` > `ok`). */
  readonly status: "ok" | "warn" | "fail";
  /** ISO-8601 timestamp of the report. */
  readonly checkedAt: string;
  /** The individual checks behind {@link status}. */
  readonly checks: readonly PeerPostureCheck[];
}

/** Aggregate the worst status of a set of checks (`fail` > `warn` > `ok`). */
export function worstPeerPostureStatus(
  checks: readonly PeerPostureCheck[],
): "ok" | "warn" | "fail" {
  let worst: "ok" | "warn" | "fail" = "ok";
  for (const check of checks) {
    if (check.status === "fail") return "fail";
    if (check.status === "warn") worst = "warn";
  }
  return worst;
}

/**
 * Build a {@link PeerPostureReport} with the aggregate status derived from the
 * checks. Peers construct their reports through this so the summary can never
 * disagree with the details.
 */
export function buildPeerPostureReport(
  service: string,
  checks: readonly PeerPostureCheck[],
  now: () => Date = () => new Date(),
): PeerPostureReport {
  return {
    service,
    status: worstPeerPostureStatus(checks),
    checkedAt: now().toISOString(),
    checks,
  };
}

/**
 * Structural validation of a peer posture report. Anything else — including
 * valid JSON without the shape, an empty `checks` array, or an unknown status
 * literal — is rejected (`undefined`), never treated as ok.
 */
export function parsePeerPostureReport(
  value: unknown,
): PeerPostureReport | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const record = value as Record<string, unknown>;
  if (typeof record.service !== "string" || record.service.length === 0) {
    return undefined;
  }
  if (
    record.status !== "ok" &&
    record.status !== "warn" &&
    record.status !== "fail"
  ) {
    return undefined;
  }
  if (typeof record.checkedAt !== "string") return undefined;
  if (!Array.isArray(record.checks) || record.checks.length === 0) {
    return undefined;
  }
  const checks: PeerPostureCheck[] = [];
  for (const entry of record.checks) {
    if (typeof entry !== "object" || entry === null) return undefined;
    const check = entry as Record<string, unknown>;
    if (typeof check.id !== "string" || check.id.length === 0) return undefined;
    if (
      check.status !== "ok" &&
      check.status !== "warn" &&
      check.status !== "fail"
    ) {
      return undefined;
    }
    if (check.message !== undefined && typeof check.message !== "string") {
      return undefined;
    }
    checks.push(
      check.message === undefined
        ? { id: check.id, status: check.status }
        : { id: check.id, status: check.status, message: check.message },
    );
  }
  return {
    service: record.service,
    status: record.status,
    checkedAt: record.checkedAt,
    checks,
  };
}

/** Outcome of verifying one request against the configured posture tokens. */
export interface BearerVerification {
  /** True when the request presented an accepted token. */
  readonly authorized: boolean;
  /** Machine-readable rejection reason for the 401 body (only when denied). */
  readonly reason?: "missing_token" | "invalid_token";
}

/**
 * Extract the bearer token from an `Authorization` header value, or `undefined`
 * when absent/not a bearer scheme. Header lookup is the caller's job (framework
 * specific); this is the parse + compare seam.
 */
export function verifyBearerToken(
  authorizationHeader: string | undefined,
  tokens: readonly (string | null | undefined)[],
): BearerVerification {
  const configured = tokens.filter(
    (token): token is string =>
      token !== null && token !== undefined && token.length > 0,
  );
  // A verifier without any configured token rejects everything — the caller
  // must not serve the endpoint at all in that case (same contract as
  // createStaticTokenMatcher).
  if (configured.length === 0) return { authorized: false, reason: "invalid_token" };
  if (authorizationHeader === undefined || authorizationHeader.length === 0) {
    return { authorized: false, reason: "missing_token" };
  }
  const match = /^Bearer (.+)$/i.exec(authorizationHeader);
  if (match === null || match[1] === undefined) {
    return { authorized: false, reason: "missing_token" };
  }
  const candidate = match[1].trim();
  if (candidate.length === 0) {
    return { authorized: false, reason: "missing_token" };
  }
  // safeEqual per token: constant time per comparison, no length leak.
  const accepted = configured.some((token) => safeEqual(candidate, token));
  return accepted
    ? { authorized: true }
    : { authorized: false, reason: "invalid_token" };
}

/** Minimal structural view of a request — satisfied by Express `Request`. */
export interface PostureRequestLike {
  header(name: string): string | undefined;
}

/** Minimal structural view of a response — satisfied by Express `Response`. */
export interface PostureResponseLike {
  status(code: number): { json(body: unknown): unknown };
}

/**
 * Build the `GET /health/posture` handler for a peer service (WS10-T04).
 *
 * Framework-free by design: the parameters are structurally compatible with
 * Express's `Request`/`Response`, so services wire it as
 * `app.get("/health/posture", handler)` without this package depending on
 * Express. Behaviour (plan WS10-T04: "Endpunkt mit Service-Auth, keine
 * Details ohne Auth"):
 *
 * - No token configured (`tokens()` yields none) → `404`: an operator who
 *   never wired the secret never exposes details by accident.
 * - Missing/invalid bearer token → `401` with a machine-readable reason,
 *   never any posture detail.
 * - Valid token → `200` with the full {@link PeerPostureReport}.
 *
 * `checks()` is called per request so services report current facts; it must
 * not throw (a throwing check would 500 the probe).
 */
export function createPeerPostureHandler(options: {
  /** Reporting service name, e.g. `"search"`. */
  service: string;
  /** Current posture checks of this service. */
  checks: () => readonly PeerPostureCheck[];
  /** Accepted tokens (rotation window = several entries). */
  tokens: () => readonly (string | null | undefined)[];
  /** Timestamp injection for reports (tests). */
  now?: () => Date;
}): (req: PostureRequestLike, res: PostureResponseLike) => void {
  return (req, res) => {
    const configured = options
      .tokens()
      .filter(
        (token): token is string =>
          token !== null && token !== undefined && token.length > 0,
      );
    if (configured.length === 0) {
      res
        .status(404)
        .json({ error: "posture_endpoint_disabled" });
      return;
    }
    const verification = verifyBearerToken(
      req.header("authorization"),
      configured,
    );
    if (!verification.authorized) {
      res.status(401).json({ error: verification.reason ?? "invalid_token" });
      return;
    }
    res
      .status(200)
      .json(
        buildPeerPostureReport(
          options.service,
          options.checks(),
          options.now,
        ),
      );
  };
}
