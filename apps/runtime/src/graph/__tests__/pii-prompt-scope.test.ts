// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * The PII vault in prompts the Runtime writes (ADR 0036): the model is told
 * what placeholders are, and the caller's own name is the same placeholder in
 * the system prompt and in tool results.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { MockLanguageModelV3 } from "ai/test";
import type { LanguageModelV3CallOptions, LanguageModelV3StreamResult } from "@ai-sdk/provider";
import type { AppConfig } from "../../config/index.js";
import type { McpWrapperService } from "../../mcp/mcp-wrapper.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import { resolveContextPlaceholders } from "../exec-context.js";
import { createGraphEngine } from "../graph-engine.js";
import { FlowPiiDetectorResolver, PiiDetectorRegistry } from "../pii-detector.js";
import { PII_PLACEHOLDER_NOTE, setPiiPromptScope } from "../pii-prompt-scope.js";
import {
  createPiiContextScope,
  createPiiToolBoundary,
  setPiiContextScope,
  setPiiToolBoundary,
} from "../pii-tool-boundary.js";
import { withPiiVault } from "../pii-vault-engine.js";
import { createPiiVault, InMemoryPiiVaultStore, type PiiVault } from "../pii-vault.js";
import { findPiiMatches } from "../output-guardrails.js";

const CALLER = "Musterfrau Erika";
const COLLEAGUE = "Beispiel Max";
const COLLEAGUE_SHORT = "Beispiel";
const NOTE_TITLE = "[Privacy placeholders]";
const PERSON = /\[\[PII:PERSON:[a-f0-9]{16}\]\]/;

const baseConfig: AppConfig = {
  port: 3000,
  flowsDir: "./flows",
  monitoringTransport: "sse",
  mcpServers: [],
  corsOrigins: ["*"],
  monitoringAuthRequired: false,
  logLevel: "error",
  maxToolSteps: 5,
  maxConcurrentExecutions: 50,
  defaultLlm: { provider: "openai", model: "mock-model" },
};

/**
 * A vault for a flow with the given detectors. `ner` finds only the colleague:
 * detectors do miss names in bare lists, and the caller must be found anyway.
 */
function newVault(detectors: readonly string[] = ["regex", "ner"], coversContext = true): PiiVault {
  const vault = createPiiVault(new InMemoryPiiVaultStore(), { enabled: true, coversContext });
  if (vault === undefined) throw new Error("vault expected");
  vault.setDetectorResolver(
    new FlowPiiDetectorResolver({
      factory: (names) => {
        const registry = new PiiDetectorRegistry();
        for (const name of names) {
          registry.add({
            name,
            priority: 10,
            detect: async (text) => {
              if (name === "regex") return findPiiMatches(text);
              const value = text.includes(COLLEAGUE) ? COLLEAGUE : COLLEAGUE_SHORT;
              const start = text.indexOf(value);
              return start < 0 ? [] : [{ start, end: start + value.length, type: "person", value }];
            },
          });
        }
        return registry;
      },
      flowLookup: () => detectors,
    }),
  );
  return vault;
}

function context(executionId: string, overrides: Partial<RequestContext> = {}): RequestContext {
  return { ssoToken: "a.b.c", executionId, clientId: "t1", userName: CALLER, ...overrides };
}

afterEach(() => {
  setPiiContextScope(undefined);
  setPiiPromptScope(undefined);
  setPiiToolBoundary(undefined);
});

describe("booking time off for oneself", () => {
  const flow: FlowDefinition = {
    id: "hr",
    name: "HR",
    nodes: [
      {
        id: "answer",
        type: "llm",
        llm: { provider: "openai", model: "mock-model" },
        systemPrompt: "Current user: {{context.userName}}\nHelp the team.",
        tools: ["hr/employees", "hr/vacation_create"],
      },
    ],
    edges: [],
  };

  function stream(parts: unknown[]): LanguageModelV3StreamResult {
    return {
      stream: new ReadableStream({
        start(controller: ReadableStreamDefaultController<unknown>) {
          for (const part of parts) controller.enqueue(part);
          controller.close();
        },
      }),
    } as unknown as LanguageModelV3StreamResult;
  }

  const finish = (reason: string): unknown => ({
    type: "finish",
    finishReason: { unified: reason, raw: reason },
    usage: {
      inputTokens: { total: 1, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: 1, text: undefined, reasoning: undefined },
    },
  });

  /**
   * Reads the list, books for the person a note under it points to, else for
   * the user of the system prompt if listed, then confirms.
   */
  function model(prompts: string[]): MockLanguageModelV3 {
    return new MockLanguageModelV3({
      doStream: async (options: LanguageModelV3CallOptions) => {
        prompts.push(JSON.stringify(options.prompt));
        const system = String(options.prompt.find((m) => m.role === "system")?.content);
        const results = options.prompt.filter((m) => m.role === "tool");
        const linked = /matches (\[\[PII:PERSON:[a-f0-9]{16}\]\])/.exec(JSON.stringify(results))?.[1];
        const self = linked ?? /Current user: (.*)/.exec(system)?.[1] ?? "";
        const toolName = (suffix: string): string =>
          options.tools?.find((t) => t.name.endsWith(suffix))?.name ?? "missing";
        if (results.length === 0) {
          return stream([
            { type: "tool-call", toolCallId: "c1", toolName: toolName("employees"), input: "{}" },
            finish("tool-calls"),
          ]);
        }
        if (results.length === 1 && JSON.stringify(results).includes(self)) {
          const input = JSON.stringify({ name: self, day: "2027-01-04" });
          return stream([
            { type: "tool-call", toolCallId: "c2", toolName: toolName("vacation_create"), input },
            finish("tool-calls"),
          ]);
        }
        const text = results.length === 2 ? `Booked for ${self}.` : "I cannot find you.";
        return stream([
          { type: "text-start", id: "t" },
          { type: "text-delta", id: "t", delta: text },
          { type: "text-end", id: "t" },
          finish("stop"),
        ]);
      },
    });
  }

  test.each([
    ["the caller", "Book Monday off for me", CALLER],
    ["a colleague named by the surname only", `Book Monday off for ${COLLEAGUE_SHORT}`, COLLEAGUE],
  ])("%s is found in the list, the tool gets the name, the model never does", async (_who, question, person) => {
    const vault = newVault();
    setPiiContextScope(createPiiContextScope(vault));
    setPiiPromptScope(vault);
    setPiiToolBoundary(createPiiToolBoundary(vault, ["hr/*"]));
    const calls: Array<{ tool: string; args: unknown }> = [];
    const mcp: McpWrapperService = {
      connect: async () => {},
      reconnect: async () => {},
      listTools: async () => ["employees", "vacation_create"],
      getFilteredToolSchema: async (_s, t) => ({
        name: t,
        annotations: { readOnlyHint: true },
        inputSchema: {
          type: "object",
          properties: { name: { type: "string" }, day: { type: "string" } },
        },
      }),
      refreshSchemaIfChanged: async () => false,
      callTool: async (_server, tool, args) => {
        calls.push({ tool, args });
        const text =
          tool === "employees"
            ? JSON.stringify([{ name: COLLEAGUE }, { name: CALLER }])
            : JSON.stringify([{ id: 1, name: CALLER }]);
        return { content: [{ type: "text", text }] };
      },
      getInstructions: () => undefined,
    };
    const prompts: string[] = [];
    const engine = withPiiVault(
      createGraphEngine(baseConfig, {
        flowRegistry: { get: () => flow, list: () => [flow] },
        mcpWrapper: mcp,
        llmProviderFactory: () => model(prompts),
      }),
      vault,
    );
    let answer = "";
    await engine.executeFlow(
      flow.id,
      [{ role: "user", content: question }],
      context("exec-hr"),
      async (chunk) => {
        answer += chunk.choices[0]?.delta?.content ?? "";
      },
      async () => {},
    );

    expect(answer).toContain(`Booked for ${person}.`);
    expect(calls.map((c) => c.tool)).toEqual(["employees", "vacation_create"]);
    expect(calls[1]?.args).toMatchObject({ name: person });
    expect(prompts).toHaveLength(3);
    for (const prompt of prompts) {
      expect(prompt).toContain(NOTE_TITLE);
      expect(prompt).not.toContain(CALLER);
      expect(prompt).not.toContain(COLLEAGUE_SHORT);
    }
  });
});

test("a classifier gets the explanation and no name", async () => {
  const flow: FlowDefinition = {
    id: "triage",
    name: "Triage",
    nodes: [
      {
        id: "triage",
        type: "classifier",
        llm: { provider: "openai", model: "mock-model" },
        systemPrompt: "Classify the request of {{context.userName}}.",
        classifierSchema: {
          classKey: "topic",
          schema: {
            type: "object",
            properties: { topic: { type: "string", enum: ["hr", "other"] } },
            required: ["topic"],
          },
        },
        config: { fallback: { topic: "other" } },
      },
    ],
    edges: [],
  };
  const vault = newVault();
  setPiiPromptScope(vault);
  const prompts: string[] = [];
  const capture = async (options: LanguageModelV3CallOptions): Promise<never> => {
    prompts.push(JSON.stringify(options.prompt));
    throw new Error("the prompt is all this test needs");
  };
  const engine = withPiiVault(
    createGraphEngine(baseConfig, {
      flowRegistry: { get: () => flow, list: () => [flow] },
      llmProviderFactory: () => new MockLanguageModelV3({ doGenerate: capture, doStream: capture }),
    }),
    vault,
  );
  await engine
    .executeFlow(flow.id, [{ role: "user", content: "Hi" }], context("exec-c"), async () => {}, async () => {})
    .catch(() => {});
  expect(prompts.length).toBeGreaterThan(0);
  expect(prompts[0]).toContain(NOTE_TITLE);
  expect(prompts[0]).toMatch(PERSON);
  expect(prompts[0]).not.toContain(CALLER);
});

describe("the caller in prompt templates", () => {
  const TEMPLATE = "User: {{context.userName}} <{{context.userEmail}}> {{context.claims.given_name}}";
  const fill = (ctx: RequestContext): string => resolveContextPlaceholders(TEMPLATE, ctx) ?? "";
  const full = {
    userEmail: "erika@example.com",
    claims: { given_name: "Erika", role: "staff" },
  };

  test("name, address and name claims become placeholders that resolve again", async () => {
    const vault = newVault();
    setPiiPromptScope(vault);
    const ctx = context("e1", full);
    vault.beginRun("f", ctx);
    const text = fill(ctx);
    expect(text).not.toMatch(/Erika|example\.com/);
    expect(await vault.detokenize("e1", text, "t1")).toBe(
      `User: ${CALLER} <erika@example.com> Erika`,
    );
    // The real context stays as it is for identity checks and tool calls.
    expect(ctx.userName).toBe(CALLER);
    expect(ctx.claims).toEqual(full.claims);
  });

  test("the placeholder is stable per caller and differs between callers and tenants", () => {
    const vault = newVault();
    setPiiPromptScope(vault);
    const of = (id: string, overrides: Partial<RequestContext> = {}): string => {
      const ctx = context(id, overrides);
      vault.beginRun("f", ctx);
      return PERSON.exec(fill(ctx))?.[0] ?? "";
    };
    const first = of("e1");
    expect(first).toMatch(PERSON);
    expect(of("e2")).toBe(first);
    expect(of("e3", { userName: "Andere Person" })).not.toBe(first);
    expect(of("e4", { clientId: "t2" })).not.toBe(first);
  });

  test("one run cannot resolve the placeholder of another caller", async () => {
    const vault = newVault();
    setPiiPromptScope(vault);
    const mine = context("e1");
    vault.beginRun("f", mine);
    vault.beginRun("f", context("e2", { userName: "Andere Person" }));
    const text = fill(mine);
    expect(await vault.detokenize("e2", text, "t1")).toBe(text);
  });

  test("nothing resolves after the run", async () => {
    const vault = newVault();
    setPiiPromptScope(vault);
    const ctx = context("e1");
    vault.beginRun("f", ctx);
    const text = fill(ctx);
    await vault.release("e1", "t1");
    expect(await vault.detokenize("e1", text, "t1")).toBe(text);
    expect(vault.promptNote("e1")).toBeUndefined();
  });

  test("a single-word name does not replace that word inside a text", async () => {
    const vault = newVault();
    vault.beginRun("f", context("e1", { userName: "Rose" }));
    expect(await vault.tokenize("e1", "t1", "A Rose for the office", "f")).toBe(
      "A Rose for the office",
    );
  });

  test("a longer detected value is not cut by the caller's name", async () => {
    const vault = newVault();
    vault.beginRun("f", context("e1", { userName: "Muster Eva" }));
    const text = await vault.tokenize("e1", "t1", "Muster Evamaria and Muster Eva", "f");
    expect(text).toMatch(/^Muster Evamaria and \[\[PII:PERSON:[a-f0-9]{16}\]\]$/);
  });
});

describe("where nothing changes", () => {
  test("detectors: [] adds no explanation and keeps the name", () => {
    const vault = newVault([]);
    setPiiPromptScope(vault);
    const ctx = context("e1");
    vault.beginRun("f", ctx);
    expect(vault.promptNote("e1")).toBeUndefined();
    expect(resolveContextPlaceholders("{{context.userName}}", ctx)).toBe(CALLER);
  });

  test("pattern-only detection explains placeholders but leaves names readable", () => {
    const vault = newVault(["regex"]);
    setPiiPromptScope(vault);
    const ctx = context("e1", { userEmail: "erika@example.com" });
    vault.beginRun("f", ctx);
    expect(vault.promptNote("e1")).toBe(PII_PLACEHOLDER_NOTE);
    expect(resolveContextPlaceholders("{{context.userName}}", ctx)).toBe(CALLER);
    expect(resolveContextPlaceholders("{{context.userEmail}}", ctx)).toMatch(/^\[\[PII:EMAIL:/);
  });

  test("PII_VAULT_SCOPE=messages explains placeholders but leaves the prompt's name", () => {
    const vault = newVault(["regex", "ner"], false);
    setPiiPromptScope(vault);
    const ctx = context("e1");
    vault.beginRun("f", ctx);
    expect(vault.promptNote("e1")).toBe(PII_PLACEHOLDER_NOTE);
    expect(resolveContextPlaceholders("{{context.userName}}", ctx)).toBe(CALLER);
  });

  test("the explanation itself holds nothing the vault would take for a placeholder", async () => {
    const vault = newVault();
    vault.beginRun("f", context("e1"));
    expect(await vault.detokenize("e1", PII_PLACEHOLDER_NOTE)).toBe(PII_PLACEHOLDER_NOTE);
    expect(await vault.tokenize("e1", "t1", PII_PLACEHOLDER_NOTE, "f")).toBe(PII_PLACEHOLDER_NOTE);
  });
});
