// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Control session mode (Req 8.7).
 *
 * `token`: the operator session token lives in the browser (sessionStorage)
 * and is sent as `Authorization: Bearer …` — the behaviour every deployment
 * used before 0.15. Default outside the production profile.
 *
 * `bff`: the token is held ONLY server-side (encrypted HttpOnly cookie, see
 * `session-crypto.ts`); API calls go through the Next.js route handlers,
 * which inject the bearer token. The browser never sees it. Default since 0.48
 * when `ATF_PROFILE=production`; it needs `CONTROL_SESSION_SECRET` (32+
 * characters) and refuses the login without one.
 *
 * An explicit `CONTROL_SESSION_MODE` always wins. An invalid value fails every
 * request (fail closed), matching the `CONTROL_CSP_MODE` handling in
 * `src/proxy.ts` — a typo must never silently downgrade a deployment that
 * intended the hardened mode. An unknown `ATF_PROFILE` fails the same way.
 */
export type ControlSessionMode = "token" | "bff";
const PROFILES = new Set(["development", "staging", "production", "test"]);
export function parseControlSessionMode(
  raw: string | undefined,
  profile?: string,
): ControlSessionMode {
  if (raw === "token") return "token";
  if (raw === "bff") return "bff";
  if (raw !== undefined && raw !== "") {
    throw new Error(
      `Invalid CONTROL_SESSION_MODE "${raw}" — expected "token" or "bff"`,
    );
  }
  if (profile === undefined || profile === "") return "token";
  if (!PROFILES.has(profile)) {
    throw new Error(
      `Invalid ATF_PROFILE "${profile}" — expected development, staging, production or test`,
    );
  }
  return profile === "production" ? "bff" : "token";
}
/** Reads the mode from the server environment (never bundled to the client). */
export function controlSessionMode(): ControlSessionMode {
  return parseControlSessionMode(
    process.env["CONTROL_SESSION_MODE"],
    process.env["ATF_PROFILE"],
  );
}
