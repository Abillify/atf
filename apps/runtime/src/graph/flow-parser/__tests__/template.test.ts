// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import fs from "node:fs";
import path from "node:path";
import {
  expandInstanceFlow,
  expandTemplate,
  ExtendsSchema,
  FlowTemplateFileSchema,
  isTemplateFileName,
  parseExtendsRef,
  resolveTemplateVersion,
  selectTemplate,
  TEMPLATE_PROVENANCE_KEY,
  validateTemplateParams,
  type TemplateExpansion,
  type TemplateParamDecl,
} from "../template.js";
import { applyIncludePatches } from "../normalize.js";

const decl = (over: Partial<TemplateParamDecl>): TemplateParamDecl => ({
  type: "string",
  ...over,
});

/** Narrows a successful expansion; throws with the errors otherwise. */
const ok = (r: TemplateExpansion): { raw: Record<string, unknown> } => {
  if ("errors" in r) throw new Error(`expected expansion: ${r.errors.join("; ")}`);
  return r;
};

const source = (
  params: Record<string, TemplateParamDecl>,
  flow: Record<string, unknown> = { nodes: [] },
) => ({
  file: FlowTemplateFileSchema.parse({
    template: { id: "research-assistant", version: "1.2.0", params },
    flow,
  }),
  sha256: "a".repeat(64),
});

describe("FlowTemplateFileSchema", () => {
  test("accepts a template file with typed params", () => {
    const parsed = FlowTemplateFileSchema.parse({
      template: {
        id: "research-assistant",
        version: "1.2.0",
        description: "Multi-step research over one collection.",
        params: {
          collection: { type: "string", required: true, pattern: "^[a-z0-9_-]+$" },
          model_worker: { type: "string", default: "thinking-pool" },
          max_steps: { type: "integer", default: 12, minimum: 1, maximum: 40 },
          languages: { type: "string[]", default: ["de", "en"] },
          rerank: { type: "boolean", default: true },
        },
      },
      flow: { nodes: [{ id: "research", type: "llm" }] },
    });
    expect(parsed.template.id).toBe("research-assistant");
  });

  test("rejects an id inside the flow block", () => {
    const result = FlowTemplateFileSchema.safeParse({
      template: { id: "t", version: "1.0.0" },
      flow: { id: "oops", nodes: [] },
    });
    expect(result.success).toBe(false);
  });

  test("rejects required together with default (fail closed)", () => {
    const result = FlowTemplateFileSchema.safeParse({
      template: {
        id: "t",
        version: "1.0.0",
        params: { a: { type: "string", required: true, default: "x" } },
      },
      flow: {},
    });
    expect(result.success).toBe(false);
  });

  test("rejects constraints on the wrong type", () => {
    expect(
      FlowTemplateFileSchema.safeParse({
        template: {
          id: "t",
          version: "1.0.0",
          params: { a: { type: "boolean", pattern: "^x$" } },
        },
        flow: {},
      }).success,
    ).toBe(false);
    expect(
      FlowTemplateFileSchema.safeParse({
        template: {
          id: "t",
          version: "1.0.0",
          params: { a: { type: "string", minimum: 1 } },
        },
        flow: {},
      }).success,
    ).toBe(false);
  });

  test("rejects a default that violates its own type or constraints", () => {
    expect(
      FlowTemplateFileSchema.safeParse({
        template: {
          id: "t",
          version: "1.0.0",
          params: { a: { type: "integer", default: "zehn" } },
        },
        flow: {},
      }).success,
    ).toBe(false);
    expect(
      FlowTemplateFileSchema.safeParse({
        template: {
          id: "t",
          version: "1.0.0",
          params: { a: { type: "integer", default: 99, maximum: 40 } },
        },
        flow: {},
      }).success,
    ).toBe(false);
  });

  test("rejects a non-SemVer template version and an uppercase id", () => {
    expect(
      FlowTemplateFileSchema.safeParse({
        template: { id: "t", version: "1.2" },
        flow: {},
      }).success,
    ).toBe(false);
    expect(
      FlowTemplateFileSchema.safeParse({
        template: { id: "Research", version: "1.2.0" },
        flow: {},
      }).success,
    ).toBe(false);
  });
});

describe("ExtendsSchema / parseExtendsRef", () => {
  test("accepts id@range and splits at the first @", () => {
    const ok = ExtendsSchema.safeParse({
      template: "research-assistant@^1.2",
      params: { collection: "acme" },
    });
    expect(ok.success).toBe(true);
    expect(parseExtendsRef("research-assistant@^1.2")).toEqual({
      id: "research-assistant",
      range: "^1.2",
    });
  });

  test("rejects a missing range or id", () => {
    expect(ExtendsSchema.safeParse({ template: "research" }).success).toBe(false);
    expect(parseExtendsRef("@^1.0.0")).toHaveProperty("error");
    expect(parseExtendsRef("t@")).toHaveProperty("error");
  });
});

describe("validateTemplateParams", () => {
  test("missing required parameter names the path", () => {
    const r = validateTemplateParams({ collection: decl({ required: true }) }, {});
    expect(r).toEqual({ errors: ["extends.params.collection: required"] });
  });

  test("wrong type names type and path", () => {
    const r = validateTemplateParams(
      { max_steps: decl({ type: "integer" }) },
      { max_steps: "zehn" },
    );
    expect(r).toHaveProperty("errors");
    const errors = (r as { errors: string[] }).errors;
    expect(errors[0]).toContain("extends.params.max_steps");
    expect(errors[0]).toContain("expected integer");
  });

  test("pattern violation is an error", () => {
    const r = validateTemplateParams(
      { collection: decl({ pattern: "^[a-z0-9_-]+$" }) },
      { collection: "Acme Corp" },
    );
    expect((r as { errors: string[] }).errors[0]).toContain("pattern");
  });

  test("minimum/maximum and string lengths are enforced", () => {
    expect(
      (
        validateTemplateParams(
          { n: decl({ type: "integer", minimum: 1, maximum: 40 }) },
          { n: 41 },
        ) as { errors: string[] }
      ).errors[0],
    ).toContain("must be <= 40");
    expect(
      (
        validateTemplateParams(
          { c: decl({ type: "string", minLength: 2 }) },
          { c: "x" },
        ) as { errors: string[] }
      ).errors[0],
    ).toContain("at least 2 characters");
    expect(
      (
        validateTemplateParams(
          { l: decl({ type: "string[]", maxLength: 1 }) },
          { l: ["de", "en"] },
        ) as { errors: string[] }
      ).errors[0],
    ).toContain("at most 1 entries");
  });

  test("enum values are checked", () => {
    const r = validateTemplateParams(
      { mode: decl({ enum: ["fast", "deep"] }) },
      { mode: "medium" },
    );
    expect((r as { errors: string[] }).errors[0]).toContain("must be one of");
  });

  test("unknown given parameter lists the known ones", () => {
    const r = validateTemplateParams(
      { collection: decl({ required: true }) },
      { colletion: "acme" },
    );
    const errors = (r as { errors: string[] }).errors;
    expect(errors[0]).toContain("extends.params.colletion: unknown parameter");
    expect(errors[0]).toContain("collection");
  });

  test("defaults fill in and valid values pass through with their type", () => {
    const r = validateTemplateParams(
      {
        model: decl({ type: "string", default: "thinking-pool" }),
        steps: decl({ type: "integer", default: 12 }),
        on: decl({ type: "boolean", default: true }),
      },
      { steps: 20 },
    );
    expect(r).toEqual({
      values: { model: "thinking-pool", steps: 20, on: true },
    });
  });
});

describe("expandTemplate placeholder rules", () => {
  const params = {
    collection: decl({ required: true }),
    max_steps: decl({ type: "integer", default: 12 }),
    ratio: decl({ type: "number", default: 0.5 }),
    rerank: decl({ type: "boolean", default: true }),
    languages: decl({ type: "string[]", default: ["de", "en"] }),
  };

  test("whole-value placeholder keeps the JSON type", () => {
    const r = expandTemplate(
      source(params, {
        config: {
          maxToolSteps: "{{params.max_steps}}",
          rerank: "{{params.rerank}}",
          langs: "{{params.languages}}",
        },
      }),
      { template: "research-assistant@^1.2", params: { collection: "acme" } },
    );
    const raw = ok(r).raw.config as {
      maxToolSteps: unknown;
      rerank: unknown;
      langs: unknown;
    };
    expect(raw.maxToolSteps).toBe(12);
    expect(typeof raw.maxToolSteps).toBe("number");
    expect(raw.rerank).toBe(true);
    expect(raw.langs).toEqual(["de", "en"]);
  });

  test("embedded placeholders interpolate strings (scalars only)", () => {
    const r = expandTemplate(
      source(params, {
        systemPrompt: "Search {{params.collection}} with {{params.max_steps}} steps",
      }),
      { template: "research-assistant@^1.2", params: { collection: "acme" } },
    );
    expect(ok(r).raw.systemPrompt).toBe("Search acme with 12 steps");
  });

  test("embedded boolean or string[] is an error", () => {
    const bool = expandTemplate(
      source(params, { text: "rerank={{params.rerank}}" }),
      { template: "research-assistant@^1.2", params: { collection: "acme" } },
    );
    expect((bool as { errors: string[] }).errors[0]).toContain("cannot be embedded");
    const arr = expandTemplate(
      source(params, { text: "langs={{params.languages}}" }),
      { template: "research-assistant@^1.2", params: { collection: "acme" } },
    );
    expect((arr as { errors: string[] }).errors[0]).toContain("cannot be embedded");
  });

  test("unknown placeholder in the template body is an error", () => {
    const r = expandTemplate(
      source(params, { x: "{{params.colletion}}" }),
      { template: "research-assistant@^1.2", params: { collection: "acme" } },
    );
    expect((r as { errors: string[] }).errors[0]).toContain('unknown parameter "colletion"');
  });

  test("placeholder in an object key is an error (residual check)", () => {
    const r = expandTemplate(
      source(params, { map: { "{{params.collection}}": 1 } }),
      { template: "research-assistant@^1.2", params: { collection: "acme" } },
    );
    expect((r as { errors: string[] }).errors[0]).toContain("placeholder in key");
  });

  test("{{vars.*}} and other placeholders stay untouched", () => {
    const r = expandTemplate(
      source(params, {
        cond: "{{vars.topic}}",
        calc: "{{= vars.n + 1 }}",
        nested: [{ v: "{{vars.x}}" }],
      }),
      { template: "research-assistant@^1.2", params: { collection: "acme" } },
    );
    const raw = ok(r).raw;
    expect(raw.cond).toBe("{{vars.topic}}");
    expect(raw.calc).toBe("{{= vars.n + 1 }}");
    expect((raw.nested as [{ v: string }])[0].v).toBe("{{vars.x}}");
  });

  test("expansion never mutates the template and reports provenance", () => {
    const src = source(params, { p: "{{params.collection}}" });
    const r = expandTemplate(src, {
      template: "research-assistant@^1.2",
      params: { collection: "acme" },
    });
    expect(ok(r).raw.p).toBe("acme");
    expect(src.file.flow.p).toBe("{{params.collection}}");
    expect((r as { provenance: unknown }).provenance).toEqual({
      templateId: "research-assistant",
      version: "1.2.0",
      sha256: "a".repeat(64),
    });
    expect(TEMPLATE_PROVENANCE_KEY).toBe("$templateProvenance");
  });
});

describe("resolveTemplateVersion", () => {
  const available = ["1.0.0", "1.2.0", "1.2.3", "1.9.0", "2.0.0", "2.1.0-rc.1"];

  test("caret picks the highest match", () => {
    expect(resolveTemplateVersion("^1.2", available)).toEqual({ version: "1.9.0" });
    expect(resolveTemplateVersion("^1.2.3", available)).toEqual({ version: "1.9.0" });
    expect(resolveTemplateVersion("^2.0.0", available)).toEqual({ version: "2.0.0" });
  });

  test("tilde bounds at the minor", () => {
    expect(resolveTemplateVersion("~1.2", available)).toEqual({ version: "1.2.3" });
    expect(resolveTemplateVersion("~1", available)).toEqual({ version: "1.9.0" });
  });

  test("comparators and conjunctions", () => {
    expect(resolveTemplateVersion(">=1.2.0 <2.0.0", available)).toEqual({
      version: "1.9.0",
    });
    expect(resolveTemplateVersion("=1.0.0", available)).toEqual({ version: "1.0.0" });
    expect(resolveTemplateVersion("<1.1.0", available)).toEqual({ version: "1.0.0" });
  });

  test("alternatives with ||", () => {
    expect(resolveTemplateVersion("1.0.0 || 2.0.0", available)).toEqual({
      version: "2.0.0",
    });
  });

  test("no match names the range and the available versions", () => {
    const r = resolveTemplateVersion("^3.0.0", available);
    expect((r as { error: string }).error).toContain('^3.0.0');
    expect((r as { error: string }).error).toContain("1.0.0");
    expect((r as { error: string }).error).toContain("2.0.0");
  });

  test("prereleases match only an exact range mention", () => {
    expect(resolveTemplateVersion("^2.0.0", available)).toEqual({ version: "2.0.0" });
    expect(resolveTemplateVersion(">=2.0.0-0", available)).toEqual({ version: "2.0.0" });
    expect(resolveTemplateVersion("2.1.0-rc.1", available)).toEqual({
      version: "2.1.0-rc.1",
    });
  });

  test("invalid range syntax is an error", () => {
    expect(resolveTemplateVersion("latest", available)).toHaveProperty("error");
    expect(resolveTemplateVersion("^", available)).toHaveProperty("error");
    expect(resolveTemplateVersion("", available)).toHaveProperty("error");
  });
});

describe("isTemplateFileName", () => {
  test("matches .template.yaml/.json only", () => {
    expect(isTemplateFileName("research-assistant.template.yaml")).toBe(true);
    expect(isTemplateFileName("t.template.json")).toBe(true);
    expect(isTemplateFileName("flow.yaml")).toBe(false);
    expect(isTemplateFileName("template.yaml")).toBe(false);
  });
});

describe("selectTemplate (registry resolution)", () => {
  const registry = new Map<string, readonly string[]>([
    ["research-assistant", ["1.0.0", "1.2.0", "2.0.0"]],
    ["summarizer", ["0.3.1"]],
  ]);

  test("unknown template id names the id and the available ids", () => {
    const r = selectTemplate("research-assistantx@^1.0", registry);
    expect((r as { error: string }).error).toContain(
      'template "research-assistantx" not found',
    );
    expect((r as { error: string }).error).toContain("research-assistant");
    expect((r as { error: string }).error).toContain("summarizer");
  });

  test("empty registry says none are available", () => {
    const r = selectTemplate("t@1.0.0", new Map());
    expect((r as { error: string }).error).toContain("available: none");
  });

  test("no version satisfies the range: names range and available versions", () => {
    const r = selectTemplate("research-assistant@^3.0", registry);
    expect((r as { error: string }).error).toContain("^3.0");
    expect((r as { error: string }).error).toContain("1.0.0, 1.2.0, 2.0.0");
  });

  test("picks the highest matching version for a known id", () => {
    expect(selectTemplate("research-assistant@^1.0", registry)).toEqual({
      id: "research-assistant",
      version: "1.2.0",
    });
  });

  test("malformed ref is rejected before the registry is consulted", () => {
    expect(selectTemplate("research-assistant", registry)).toHaveProperty(
      "error",
    );
  });
});

describe("one level only (D-13, ADR 0075 decision 2)", () => {
  test("a template whose flow block extends another template is rejected", () => {
    const result = FlowTemplateFileSchema.safeParse({
      template: { id: "base", version: "1.0.0" },
      flow: {
        extends: { template: "other@^1.0", params: {} },
        nodes: [],
      },
    });
    expect(result.success).toBe(false);
    if (!result.success) {
      const issue = result.error.issues.find((i) => i.path.includes("extends"));
      expect(issue?.message).toContain("never extends another template");
    }
  });
});

describe("instance patches on an expanded template", () => {
  const params: Record<string, TemplateParamDecl> = {
    collection: decl({ required: true }),
    max_steps: decl({ type: "integer", default: 12 }),
  };

  test("patch for an unknown node id is a load error (as $include.patches)", () => {
    const expanded = ok(
      expandTemplate(
        source(params, {
          nodes: [{ id: "research", type: "llm" }],
        }),
        { template: "research-assistant@^1.2", params: { collection: "acme" } },
      ),
    ).raw;
    expect(() =>
      applyIncludePatches(expanded, { researchr: { config: { maxToolSteps: 20 } } }),
    ).toThrow("patch targets unknown node researchr");
  });

  test("patch for an existing node applies over the expansion", () => {
    const expanded = ok(
      expandTemplate(
        source(params, {
          nodes: [
            {
              id: "research",
              type: "llm",
              config: { maxToolSteps: "{{params.max_steps}}" },
            },
          ],
        }),
        { template: "research-assistant@^1.2", params: { collection: "acme" } },
      ),
    ).raw;
    applyIncludePatches(expanded, { research: { config: { maxToolSteps: 20 } } });
    const node = (expanded.nodes as Record<string, unknown>[])[0];
    expect(node.config).toEqual({ maxToolSteps: 20 });
  });
});

describe("expandInstanceFlow (instance overlay, ADR 0075 decision 5)", () => {
  const params: Record<string, TemplateParamDecl> = {
    collection: decl({ required: true }),
    max_steps: decl({ type: "integer", default: 12 }),
  };
  const templateSource = () =>
    source(params, {
      nodes: [
        {
          id: "research",
          type: "llm",
          config: { maxToolSteps: "{{params.max_steps}}" },
        },
      ],
      metadata: { owner: "template", version: "1.0.0" },
    });

  test("instance id, metadata and patches overlay the expansion", () => {
    const r = expandInstanceFlow(templateSource(), {
      id: "acme-research",
      extends: { template: "research-assistant@^1.2", params: { collection: "acme" } },
      metadata: { version: "3.0.0" },
      patches: { research: { config: { maxToolSteps: 20 } } },
    });
    const raw = ok(r).raw;
    expect(raw.id).toBe("acme-research");
    // metadata merges: instance wins per key, template keys survive.
    expect(raw.metadata).toEqual({ owner: "template", version: "3.0.0" });
    // extends and patches are consumed before validation.
    expect(raw).not.toHaveProperty("extends");
    expect(raw).not.toHaveProperty("patches");
    const node = (raw.nodes as Record<string, unknown>[])[0];
    expect(node.config).toEqual({ maxToolSteps: 20 });
    expect((r as { provenance: unknown }).provenance).toEqual({
      templateId: "research-assistant",
      version: "1.2.0",
      sha256: "a".repeat(64),
    });
  });

  test("instance variables and nodeDefaults win over the template body", () => {
    const src = source(params, {
      nodes: [{ id: "n", type: "llm" }],
      variables: { topic: { default: "template-topic" } },
      nodeDefaults: { llm: { temperature: 0.2 } },
    });
    const r = expandInstanceFlow(src, {
      id: "inst",
      extends: { template: "research-assistant@^1.2", params: { collection: "acme" } },
      variables: { topic: { default: "instance-topic" } },
    });
    const raw = ok(r).raw;
    expect(raw.variables).toEqual({ topic: { default: "instance-topic" } });
    expect(raw.nodeDefaults).toEqual({ llm: { temperature: 0.2 } });
  });

  test("provenance is returned, not written into metadata (digest stays clean)", () => {
    const r = expandInstanceFlow(templateSource(), {
      id: "inst",
      extends: { template: "research-assistant@^1.2", params: { collection: "acme" } },
    });
    const raw = ok(r).raw;
    expect((raw.metadata as Record<string, unknown>)).not.toHaveProperty(
      TEMPLATE_PROVENANCE_KEY,
    );
    expect((r as { provenance: { templateId: string } }).provenance.templateId).toBe(
      "research-assistant",
    );
  });

  test("malformed extends block is reported with paths", () => {
    const r = expandInstanceFlow(templateSource(), {
      id: "inst",
      extends: { template: "research-assistant" },
    });
    expect((r as { errors: string[] }).errors[0]).toContain("extends.template");
  });

  test("parameter errors propagate as load errors", () => {
    const r = expandInstanceFlow(templateSource(), {
      id: "inst",
      extends: { template: "research-assistant@^1.2", params: {} },
    });
    expect((r as { errors: string[] }).errors).toContain(
      "extends.params.collection: required",
    );
  });

  test("patch for an unknown node is a load error, not a throw", () => {
    const r = expandInstanceFlow(templateSource(), {
      id: "inst",
      extends: { template: "research-assistant@^1.2", params: { collection: "acme" } },
      patches: { nope: { config: {} } },
    });
    expect((r as { errors: string[] }).errors[0]).toContain(
      "patch targets unknown node nope",
    );
  });

  test("instance and template objects are never mutated", () => {
    const src = templateSource();
    const instance = {
      id: "inst",
      extends: { template: "research-assistant@^1.2", params: { collection: "acme" } },
      patches: { research: { config: { maxToolSteps: 20 } } },
    };
    expandInstanceFlow(src, instance);
    expect(src.file.flow.nodes).toEqual([
      {
        id: "research",
        type: "llm",
        config: { maxToolSteps: "{{params.max_steps}}" },
      },
    ]);
    expect(instance.patches).toEqual({ research: { config: { maxToolSteps: 20 } } });
  });
});

describe("request path cannot override template params (ADR 0075 decision 5)", () => {
  // The request override surface is `variables` / `metadata.variables`
  // (routes/chat.ts -> requestCtx.variableOverrides). Template `params` are
  // resolved at load time and must never appear there, so a client cannot
  // swap a customer constant at request time. Source-level assertions keep
  // this true without a running server.
  const srcDir = path.resolve(import.meta.dir, "../../..");

  test("ChatCompletionRequest has no params field", () => {
    const types = fs.readFileSync(path.join(srcDir, "types/openai.ts"), "utf8");
    const m = /export interface ChatCompletionRequest \{[\s\S]*?\n\}/.exec(types);
    expect(m).not.toBeNull();
    expect(m?.[0]).not.toMatch(/\bparams\b/);
    // Positive control: the intended override surface exists.
    expect(m?.[0]).toMatch(/variables\?:\s*Record<string, unknown>/);
  });

  test("chat route reads no params property from the request", () => {
    const chat = fs.readFileSync(path.join(srcDir, "routes/chat.ts"), "utf8");
    expect(chat).not.toMatch(/\brequest\.params\b/);
    expect(chat).not.toMatch(/\bmetadata\.params\b/);
    // Positive control: variables is the only override surface wired in.
    expect(chat).toMatch(/requestCtx\.variableOverrides\s*=/);
  });
});

describe("parameter names inherited from Object.prototype", () => {
  test("a placeholder for an undeclared name is an error, not a function", () => {
    for (const text of ["{{params.constructor}}", "x {{params.constructor}}"]) {
      const result = expandTemplate(source({}, { nodes: [{ id: "a", prompt: text }] }), {
        template: "research-assistant@1.2.0",
      });
      expect("errors" in result && result.errors.join()).toContain(
        'unknown parameter "constructor"',
      );
    }
  });

  test("an undeclared argument is rejected and a required one is not satisfied", () => {
    expect(validateTemplateParams({}, { constructor: "x" })).toHaveProperty("errors");
    expect(
      validateTemplateParams({ constructor: decl({ required: true }) }, {}),
    ).toEqual({ errors: ["extends.params.constructor: required"] });
  });
});
