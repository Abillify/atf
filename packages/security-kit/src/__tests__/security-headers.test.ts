// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { describe, expect, test } from "bun:test";
import {
  applyScriptNonce,
  baseSecurityHeaders,
  createCspNonce,
  htmlPageSecurityHeaders,
} from "../http/security-headers.ts";

describe("security headers", () => {
  test("base headers forbid sniffing and framing", () => {
    const h = baseSecurityHeaders();
    expect(h["X-Content-Type-Options"]).toBe("nosniff");
    expect(h["X-Frame-Options"]).toBe("DENY");
    expect(h["Content-Security-Policy"]).toContain("frame-ancestors 'none'");
  });
  test("page CSP allows scripts only with the nonce", () => {
    const nonce = createCspNonce();
    const csp = htmlPageSecurityHeaders(nonce)["Content-Security-Policy"] ?? "";
    expect(csp).toContain(`script-src 'nonce-${nonce}'`);
    expect(csp).not.toContain("'unsafe-inline' ;");
    expect(csp.split("; ").find((d) => d.startsWith("script-src"))).not.toContain("unsafe");
  });
  test("nonces are unique and validated", () => {
    expect(createCspNonce()).not.toBe(createCspNonce());
    expect(() => htmlPageSecurityHeaders("x'; script-src *")).toThrow();
    expect(() => applyScriptNonce("<script>", "bad nonce")).toThrow();
  });
  test("applyScriptNonce tags every script element and nothing else", () => {
    const nonce = createCspNonce();
    const html = '<script type="application/json" id="c">{}</script><script>x()</script><scripts>';
    expect(applyScriptNonce(html, nonce)).toBe(
      `<script nonce="${nonce}" type="application/json" id="c">{}</script><script nonce="${nonce}">x()</script><scripts>`,
    );
  });
});
