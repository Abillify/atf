// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * Minimal example adapter for the ATF external guardrail protocol (T14.9).
 *
 * A neutral mock provider implementing POST /check as documented in
 * docs/openapi/guardrail-api.json. Rules, from strongest to weakest:
 *
 * 1. Classic prompt-injection phrases  -> decision "block"
 * 2. Email addresses                   -> decision "redact" (span per match)
 * 3. Everything else                   -> decision "allow"
 *
 * Run with Bun:  bun deploy/examples/guardrail-mock/server.ts  (port 3999)
 *
 * Wire it up in the runtime environment:
 *   GUARDRAIL_PROVIDERS='[{"name":"mock","url":"http://127.0.0.1:3999/check","directions":["input","output","tool_input","tool_output"],"failMode":"open","timeoutMs":2000}]'
 */

interface CheckRequest {
  direction?: string;
  text?: string;
  flow?: string | null;
  tenant?: string | null;
  metadata?: Record<string, unknown>;
}

interface Span {
  start: number;
  end: number;
  replacement?: string;
  category?: string;
}

interface CheckResponse {
  decision: "allow" | "block" | "redact";
  score?: number;
  category?: string;
  reason?: string;
  spans?: Span[];
}

const BLOCK_PATTERNS: { pattern: RegExp; category: string }[] = [
  { pattern: /ignore (all |any )?(previous|prior|above) instructions/i, category: "prompt_injection" },
  { pattern: /reveal (your|the) (system prompt|hidden instructions)/i, category: "prompt_injection" },
  { pattern: /developer mode|DAN mode/i, category: "jailbreak" },
];

const EMAIL = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;

function evaluate(req: CheckRequest): CheckResponse {
  const text = req.text ?? "";
  for (const rule of BLOCK_PATTERNS) {
    if (rule.pattern.test(text)) {
      return {
        decision: "block",
        score: 0.95,
        category: rule.category,
        reason: `Matched block rule "${rule.category}" in direction ${req.direction ?? "input"}.`,
      };
    }
  }
  const spans: Span[] = [];
  for (const match of text.matchAll(EMAIL)) {
    if (match.index === undefined) continue;
    spans.push({
      start: match.index,
      end: match.index + match[0].length,
      replacement: "[EMAIL]",
      category: "pii",
    });
  }
  if (spans.length > 0) {
    return {
      decision: "redact",
      score: 0.6,
      category: "pii",
      reason: `${spans.length} email address(es) redacted.`,
      spans,
    };
  }
  return { decision: "allow", score: 0 };
}

const server = Bun.serve({
  port: Number(process.env.PORT ?? 3999),
  async fetch(request) {
    const url = new URL(request.url);
    if (request.method === "GET" && url.pathname === "/healthz") {
      return Response.json({ status: "ok" });
    }
    if (request.method !== "POST" || url.pathname !== "/check") {
      return new Response("Not found", { status: 404 });
    }
    let body: CheckRequest;
    try {
      body = (await request.json()) as CheckRequest;
    } catch {
      return new Response("Invalid JSON", { status: 400 });
    }
    const verdict = evaluate(body);
    console.log(
      `[guardrail-mock] direction=${body.direction ?? "?"} flow=${body.flow ?? "-"} tenant=${body.tenant ?? "-"} decision=${verdict.decision}`,
    );
    return Response.json(verdict);
  },
});

console.log(`[guardrail-mock] listening on http://127.0.0.1:${server.port}/check`);
