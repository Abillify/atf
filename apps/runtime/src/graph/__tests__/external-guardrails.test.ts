// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * T14.9: generic external guardrail HTTP protocol. Covers all four
 * directions, span redaction (bounds, overlap, right-to-left), both fail
 * modes on timeout and invalid responses, max-score combination, block
 * precedence, truncation metadata and the structured-value helper.
 */
import { describe, it, expect } from "bun:test";
import {
  applyGuardrailSpans,
  checkExternalStructured,
  createExternalGuardrailClient,
  ExternalGuardrailProviderSchema,
  mergeGuardrailSpans,
  type ExternalGuardrailFetch,
  type ExternalGuardrailProviderConfig,
} from "../external-guardrails.js";

// Parse through the real schema so defaults match production configs.
function provider(
  overrides: Partial<ExternalGuardrailProviderConfig> & {
    name: string;
    url: string;
    directions: ExternalGuardrailProviderConfig["directions"];
  },
): ExternalGuardrailProviderConfig {
  return ExternalGuardrailProviderSchema.parse({
    failMode: "open",
    timeoutMs: 2_000,
    ...overrides,
  });
}

type JsonBody = Record<string, unknown>;

function fetchReturning(
  responses: Record<string, unknown> | (() => Promise<never>),
  captured?: JsonBody[],
): ExternalGuardrailFetch {
  return async (url, init) => {
    captured?.push({ url, ...init });
    if (typeof responses === "function") return responses();
    return {
      ok: true,
      status: 200,
      json: async () => responses,
    };
  };
}

function fetchFailing(name: string, message: string): ExternalGuardrailFetch {
  return async () => {
    const err = new Error(message);
    err.name = name;
    throw err;
  };
}

describe("createExternalGuardrailClient", () => {
  it("returns undefined without providers (feature off, R1)", () => {
    expect(createExternalGuardrailClient({ providers: [] })).toBeUndefined();
  });

  it("calls only providers subscribed to the checked direction", async () => {
    const calls: JsonBody[] = [];
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "in-only",
          url: "https://g.example/in",
          directions: ["input"],
        }),
        provider({
          name: "out-only",
          url: "https://g.example/out",
          directions: ["output"],
        }),
      ],
      fetchImpl: fetchReturning({ decision: "allow" }, calls),
    });
    expect(client).toBeDefined();
    const outcome = await client?.check("input", "hello", {
      flow: "my-flow",
      tenant: "t1",
    });
    expect(outcome?.decision).toBe("allow");
    expect(calls.length).toBe(1);
    const body = JSON.parse(String(calls[0]?.body)) as JsonBody;
    expect(body["direction"]).toBe("input");
    expect(body["text"]).toBe("hello");
    expect(body["flow"]).toBe("my-flow");
    expect(body["tenant"]).toBe("t1");
    expect(String(calls[0]?.url)).toBe("https://g.example/in");
    expect(calls[0]?.method).toBe("POST");
  });

  it("allows without any HTTP call for empty text", async () => {
    const calls: JsonBody[] = [];
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "p",
          url: "https://g.example/x",
          directions: ["input", "output", "tool_input", "tool_output"],
        }),
      ],
      fetchImpl: fetchReturning({ decision: "block" }, calls),
    });
    const outcome = await client?.check("input", "");
    expect(outcome?.decision).toBe("allow");
    expect(calls.length).toBe(0);
  });

  it("truncates long text and flags it in metadata", async () => {
    const calls: JsonBody[] = [];
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "p",
          url: "https://g.example/x",
          directions: ["input"],
        }),
      ],
      fetchImpl: fetchReturning({ decision: "allow" }, calls),
      maxTextChars: 10,
    });
    await client?.check("input", "0123456789ABCDEFGHIJ");
    const body = JSON.parse(String(calls[0]?.body)) as {
      text: string;
      metadata: JsonBody;
    };
    expect(body.text).toBe("0123456789");
    expect(body.metadata["text_truncated"]).toBe(true);
    expect(body.metadata["text_full_length"]).toBe(20);
  });
});

describe("verdict combination", () => {
  it("combines scores by max and unions categories", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "a",
          url: "https://g.example/a",
          directions: ["input"],
        }),
        provider({
          name: "b",
          url: "https://g.example/b",
          directions: ["input"],
        }),
      ],
      fetchImpl: (async (_url, init) => {
        const body = JSON.parse(String(init.body)) as { text: string };
        void body;
        return {
          ok: true,
          status: 200,
          json: async () => ({
            decision: "redact",
            score: 0.4,
            category: "pii",
            spans: [{ start: 0, end: 2, replacement: "XY" }],
          }),
        };
      }) as ExternalGuardrailFetch,
    });
    const outcome = await client?.check("input", "abcd");
    expect(outcome?.decision).toBe("redact");
    expect(outcome?.score).toBe(0.4);
    expect(outcome?.categories).toEqual(["pii"]);
    expect(outcome?.text).toBe("XYcd");
    expect(outcome?.redacted).toBe(true);
  });

  it("block from any provider wins over redact", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "redactor",
          url: "https://g.example/r",
          directions: ["input"],
        }),
        provider({
          name: "blocker",
          url: "https://g.example/b",
          directions: ["input"],
        }),
      ],
      fetchImpl: (async (url) => ({
        ok: true,
        status: 200,
        json: async () =>
          url.includes("/b")
            ? { decision: "block", score: 0.9, category: "injection" }
            : {
                decision: "redact",
                score: 0.3,
                spans: [{ start: 0, end: 1 }],
              },
      })) as ExternalGuardrailFetch,
    });
    const outcome = await client?.check("input", "hello");
    expect(outcome?.decision).toBe("block");
    expect(outcome?.score).toBe(0.9);
    expect(outcome?.redacted).toBe(false);
    expect(outcome?.text).toBe("hello");
    expect(outcome?.categories).toContain("injection");
  });

  it("defaults the score: allow→0, non-allow without score→1", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "p",
          url: "https://g.example/x",
          directions: ["input"],
        }),
      ],
      fetchImpl: fetchReturning({ decision: "block" }) as ExternalGuardrailFetch,
    });
    const outcome = await client?.check("input", "hello");
    expect(outcome?.score).toBe(1);
  });
});

describe("fail modes", () => {
  for (const failMode of ["open", "closed"] as const) {
    it(`timeout with failMode=${failMode}`, async () => {
      const client = createExternalGuardrailClient({
        providers: [
          provider({
            name: "slow",
            url: "https://g.example/slow",
            directions: ["input"],
            failMode,
          }),
        ],
        fetchImpl: fetchFailing("TimeoutError", "timeout"),
      });
      const outcome = await client?.check("input", "hello");
      expect(outcome?.decision).toBe(failMode === "closed" ? "block" : "allow");
      expect(outcome?.score).toBe(failMode === "closed" ? 1 : 0);
      expect(outcome?.verdicts[0]?.degraded).toBe("timeout");
    });

    it(`transport error with failMode=${failMode}`, async () => {
      const client = createExternalGuardrailClient({
        providers: [
          provider({
            name: "down",
            url: "https://g.example/down",
            directions: ["output"],
            failMode,
          }),
        ],
        fetchImpl: fetchFailing("TypeError", "connection refused"),
      });
      const outcome = await client?.check("output", "answer");
      expect(outcome?.decision).toBe(failMode === "closed" ? "block" : "allow");
      expect(outcome?.verdicts[0]?.degraded).toBe("error");
    });

    it(`invalid response with failMode=${failMode}`, async () => {
      const client = createExternalGuardrailClient({
        providers: [
          provider({
            name: "broken",
            url: "https://g.example/broken",
            directions: ["input"],
            failMode,
          }),
        ],
        fetchImpl: fetchReturning({
          unexpected: "shape",
        }) as ExternalGuardrailFetch,
      });
      const outcome = await client?.check("input", "hello");
      expect(outcome?.decision).toBe(failMode === "closed" ? "block" : "allow");
      expect(outcome?.verdicts[0]?.degraded).toBe("invalid_response");
    });
  }

  it("HTTP 500 counts as error", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "err",
          url: "https://g.example/err",
          directions: ["input"],
          failMode: "closed",
        }),
      ],
      fetchImpl: (async () => ({
        ok: false,
        status: 500,
        json: async () => ({}),
      })) as ExternalGuardrailFetch,
    });
    const outcome = await client?.check("input", "hello");
    expect(outcome?.decision).toBe("block");
    expect(outcome?.verdicts[0]?.degraded).toBe("error");
  });
});

describe("span redaction (pure helpers)", () => {
  it("mergeGuardrailSpans drops invalid spans, sorts, merges overlaps first-wins", () => {
    const merged = mergeGuardrailSpans(
      [
        { start: 10, end: 12 },
        { start: 2, end: 5, replacement: "A" },
        { start: 3, end: 8, replacement: "B" },
        { start: 20, end: 30 },
        { start: -1, end: 2 },
        { start: 5, end: 3 },
      ],
      15,
    );
    // 20..30 exceeds the length, -1..2 and 5..3 are invalid; 3..8 overlaps
    // 2..5 and loses (first-wins after sorting by start).
    expect(merged).toEqual([
      { start: 2, end: 5, replacement: "A" },
      { start: 10, end: 12 },
    ]);
  });

  it("applyGuardrailSpans applies right-to-left with default replacement", () => {
    const result = applyGuardrailSpans("abcdefghij", [
      { start: 0, end: 2 },
      { start: 6, end: 8, replacement: "XY" },
    ]);
    expect(result.text).toBe("[REDACTED]cdefXYij");
    expect(result.applied).toBe(2);
  });

  it("applyGuardrailSpans returns the same reference when nothing applies", () => {
    const text = "hello";
    const result = applyGuardrailSpans(text, []);
    expect(result.text).toBe(text);
    expect(result.applied).toBe(0);
  });

  it("redact with only out-of-bounds spans degrades to allow", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "p",
          url: "https://g.example/x",
          directions: ["input"],
        }),
      ],
      fetchImpl: fetchReturning({
        decision: "redact",
        score: 0.5,
        spans: [{ start: 99, end: 120 }],
      }) as ExternalGuardrailFetch,
    });
    const outcome = await client?.check("input", "short");
    expect(outcome?.decision).toBe("allow");
    expect(outcome?.score).toBe(0.5);
    expect(outcome?.redacted).toBe(false);
  });
});

describe("checkExternalStructured", () => {
  it("passes the value through when no client is configured", async () => {
    const result = await checkExternalStructured(undefined, "tool_input", {
      a: 1,
    });
    expect(result).toEqual({ blocked: false, value: { a: 1 } });
  });

  it("redacts a JSON value and re-parses it", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "p",
          url: "https://g.example/x",
          directions: ["tool_input"],
        }),
      ],
      // Serialised: {"secret":"hunter2"} — redact the password value
      // (offsets 11..18 cover `hunter2` between the quotes).
      fetchImpl: fetchReturning({
        decision: "redact",
        spans: [{ start: 11, end: 18, replacement: "***" }],
      }) as ExternalGuardrailFetch,
    });
    const result = await checkExternalStructured(
      client,
      "tool_input",
      { secret: "hunter2" },
      { flow: "f", tenant: "t" },
    );
    expect(result.blocked).toBe(false);
    expect(result.value).toEqual({ secret: "***" });
  });

  it("treats a structurally broken redaction as blocked", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "p",
          url: "https://g.example/x",
          directions: ["tool_output"],
        }),
      ],
      fetchImpl: fetchReturning({
        decision: "redact",
        spans: [{ start: 1, end: 2, replacement: "" }],
      }) as ExternalGuardrailFetch,
    });
    const result = await checkExternalStructured(
      client,
      "tool_output",
      { a: 1 },
    );
    expect(result.blocked).toBe(true);
  });

  it("blocks on a block verdict", async () => {
    const client = createExternalGuardrailClient({
      providers: [
        provider({
          name: "p",
          url: "https://g.example/x",
          directions: ["tool_output"],
        }),
      ],
      fetchImpl: fetchReturning({
        decision: "block",
        category: "injection",
      }) as ExternalGuardrailFetch,
    });
    const result = await checkExternalStructured(
      client,
      "tool_output",
      { a: 1 },
    );
    expect(result.blocked).toBe(true);
  });
});
