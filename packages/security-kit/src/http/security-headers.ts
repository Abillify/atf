// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Response security headers for the ATF HTTP services.
 *
 * Two sets:
 *
 * - {@link baseSecurityHeaders} for every response (JSON APIs included): no MIME
 *   sniffing, no referrer, no framing. A CSP with only `frame-ancestors`,
 *   `base-uri` and `object-src` is harmless for JSON and makes a reflected body
 *   inert if a browser ever renders one.
 * - {@link htmlPageSecurityHeaders} for the server-rendered operator pages
 *   (Extract upload UI, Search test page). Scripts run only with the
 *   per-response nonce; `style-src 'unsafe-inline'` stays because the pages use
 *   `style="…"` attributes, which a nonce cannot cover and which cannot execute
 *   code.
 *
 * The values are plain header maps so any framework can apply them.
 */
import { randomBytes } from "node:crypto";

/** 128-bit, base64-encoded CSP nonce for one response. */
export function createCspNonce(): string {
  return randomBytes(16).toString("base64");
}

export function baseSecurityHeaders(): Record<string, string> {
  return {
    "X-Content-Type-Options": "nosniff",
    "Referrer-Policy": "no-referrer",
    "X-Frame-Options": "DENY",
    "Cross-Origin-Opener-Policy": "same-origin",
    "Content-Security-Policy": "frame-ancestors 'none'; base-uri 'none'; object-src 'none'",
  };
}

const NONCE_RE = /^[A-Za-z0-9+/]{16,}={0,2}$/;

export function htmlPageSecurityHeaders(nonce: string): Record<string, string> {
  if (!NONCE_RE.test(nonce)) throw new Error("htmlPageSecurityHeaders: invalid nonce");
  return {
    ...baseSecurityHeaders(),
    "Content-Security-Policy": [
      "default-src 'self'",
      `script-src 'nonce-${nonce}'`,
      "style-src 'self' 'unsafe-inline'",
      "img-src 'self' data: blob:",
      "font-src 'self' data:",
      "connect-src 'self'",
      "form-action 'self'",
      "frame-ancestors 'none'",
      "base-uri 'none'",
      "object-src 'none'",
    ].join("; "),
    "Cache-Control": "no-store",
  };
}

/** Adds `nonce="…"` to every `<script>` and `<script …>` opening tag of a page. */
export function applyScriptNonce(html: string, nonce: string): string {
  if (!NONCE_RE.test(nonce)) throw new Error("applyScriptNonce: invalid nonce");
  return html.replace(/<script(?=[\s>])/g, `<script nonce="${nonce}"`);
}
