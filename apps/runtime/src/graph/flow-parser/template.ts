// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Flow templates with typed parameters (ADR 0075) — pure module, no I/O.
 *
 * A flow family that differs per customer only in a few literals was copied
 * per customer. This module gives one template file (`flows/templates/
 * *.template.yaml`) typed parameters and lets short instance files create a
 * flow from it via `extends: { template: "<id>@<range>", params: {...} }`.
 *
 * Everything here is side-effect free: the Zod schemas for template files and
 * the `extends` block, parameter validation, `{{params.*}}` substitution and
 * the SemVer range resolution. File reading, registration and hot-reload stay
 * in the loader (`loader.ts`), which calls {@link expandTemplate} before the
 * existing pipeline runs. Per D-13 one level only: a template never extends
 * another template, and parameters are resolved at LOAD time only — the
 * request path never sees `params` (unlike `{{vars.*}}`, which stays
 * request-overridable and is left untouched here).
 */

import { z } from "zod";
import { compareSemVer, RELEASE_SEMVER_RE } from "../../eval/flow-release.js";
import { applyIncludePatches } from "./normalize.js";
import { TEMPLATE_ID_RE } from "./template-id.js";

// Re-exported for existing importers; the definition lives in the leaf
// module `template-id.ts` (see the note there about the import cycle).
export { TEMPLATE_ID_RE };

// ---------------------------------------------------------------------------
// Error type
// ---------------------------------------------------------------------------

/** Load-time failure while resolving or expanding a template. */
export class FlowTemplateError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "FlowTemplateError";
  }
}

/** Metadata bookkeeping key holding `{ id, version, sha256 }` of the template
 * an instance was expanded from. Non-behavioural: excluded from the flow
 * digest like `$subflowVersions` (ADR 0075 decision 7). */
export const TEMPLATE_PROVENANCE_KEY = "$templateProvenance";

// ---------------------------------------------------------------------------
// Schemas
// ---------------------------------------------------------------------------

export const TEMPLATE_PARAM_TYPES = [
  "string",
  "integer",
  "number",
  "boolean",
  "string[]",
] as const;
export type TemplateParamType = (typeof TEMPLATE_PARAM_TYPES)[number];

/**
 * One declared parameter. `required: true` together with `default` is a
 * template-file error (ambiguous intent, fail closed); constraints apply only
 * to the types listed in ADR 0075 decision 3.
 */
export const TemplateParamDeclSchema = z
  .object({
    type: z.enum(TEMPLATE_PARAM_TYPES),
    required: z.boolean().optional(),
    default: z.unknown().optional(),
    enum: z.array(z.unknown()).optional(),
    pattern: z.string().optional(),
    minimum: z.number().optional(),
    maximum: z.number().optional(),
    minLength: z.number().int().nonnegative().optional(),
    maxLength: z.number().int().nonnegative().optional(),
  })
  .superRefine((decl, ctx) => {
    if (decl.required === true && decl.default !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["default"],
        message: "required parameter must not declare a default",
      });
    }
    if (decl.pattern !== undefined && decl.type !== "string") {
      ctx.addIssue({
        code: "custom",
        path: ["pattern"],
        message: `pattern is only allowed on type string, not ${decl.type}`,
      });
    }
    if (
      (decl.minimum !== undefined || decl.maximum !== undefined) &&
      decl.type !== "integer" &&
      decl.type !== "number"
    ) {
      ctx.addIssue({
        code: "custom",
        message: `minimum/maximum are only allowed on integer/number, not ${decl.type}`,
      });
    }
    if (
      (decl.minLength !== undefined || decl.maxLength !== undefined) &&
      decl.type !== "string" &&
      decl.type !== "string[]"
    ) {
      ctx.addIssue({
        code: "custom",
        message: `minLength/maxLength are only allowed on string/string[], not ${decl.type}`,
      });
    }
    if (decl.pattern !== undefined) {
      try {
        new RegExp(decl.pattern);
      } catch {
        ctx.addIssue({
          code: "custom",
          path: ["pattern"],
          message: `invalid regular expression: ${decl.pattern}`,
        });
      }
    }
    if (decl.enum !== undefined) {
      decl.enum.forEach((entry, i) => {
        const err = typeError(entry, decl.type);
        if (err !== undefined) {
          ctx.addIssue({
            code: "custom",
            path: ["enum", i],
            message: `enum entry does not match type ${decl.type}`,
          });
        }
      });
    }
    if (decl.default !== undefined) {
      for (const problem of checkValue(decl, decl.default, "default")) {
        ctx.addIssue({ code: "custom", path: ["default"], message: problem });
      }
    }
  });
export type TemplateParamDecl = z.infer<typeof TemplateParamDeclSchema>;

/** A parsed `*.template.yaml` file: the `template` header plus a flow body
 * without `id` (the id belongs to the instance). */
export const FlowTemplateFileSchema = z.object({
  template: z.object({
    id: z
      .string()
      .regex(TEMPLATE_ID_RE, "template id must be lowercase [a-z][a-z0-9._-]*"),
    version: z
      .string()
      .regex(RELEASE_SEMVER_RE, "template version must be a SemVer version"),
    description: z.string().optional(),
    params: z.record(z.string(), TemplateParamDeclSchema).optional(),
  }),
  flow: z
    .record(z.string(), z.unknown())
    .superRefine((flow, ctx) => {
      if ("id" in flow) {
        ctx.addIssue({
          code: "custom",
          path: ["id"],
          message:
            "template flow block must not declare an id — the id belongs to the instance",
        });
      }
      if ("extends" in flow) {
        ctx.addIssue({
          code: "custom",
          path: ["extends"],
          message:
            "template flow block must not contain extends — a template never extends another template (one level, ADR 0075 decision 2)",
        });
      }
    }),
});
export type FlowTemplateFile = z.infer<typeof FlowTemplateFileSchema>;

/** The `extends` block of an instance flow file. */
export const ExtendsSchema = z.object({
  template: z
    .string()
    .regex(
      /^[a-z][a-z0-9._-]*@\S+$/,
      'extends.template must be "<id>@<version-range>", e.g. "research-assistant@^1.2"',
    ),
  params: z.record(z.string(), z.unknown()).optional(),
});
export type ExtendsSpec = z.infer<typeof ExtendsSchema>;

/** Provenance recorded for an expanded instance (debug trace, AI-BOM). */
export interface TemplateProvenance {
  templateId: string;
  version: string;
  /** SHA-256 hex over the template file's raw bytes (supplied by the loader). */
  sha256: string;
}

/** A parsed template file plus the hash of its raw bytes. */
export interface TemplateSource {
  file: FlowTemplateFile;
  sha256: string;
}

export type TemplateParamResult =
  | { values: Record<string, unknown> }
  | { errors: string[] };

export type TemplateExpansion =
  | { raw: Record<string, unknown>; provenance: TemplateProvenance }
  | { errors: string[] };

// ---------------------------------------------------------------------------
// Value checking
// ---------------------------------------------------------------------------

function jsonKind(value: unknown): string {
  if (value === null) return "null";
  if (Array.isArray(value)) return "array";
  return typeof value;
}

/** Type conformance only (used by the schema and by validateTemplateParams). */
function typeError(value: unknown, type: TemplateParamType): string | undefined {
  switch (type) {
    case "string":
      return typeof value === "string"
        ? undefined
        : `expected string, got ${jsonKind(value)}`;
    case "integer":
      return Number.isInteger(value)
        ? undefined
        : `expected integer, got ${jsonKind(value) === "number" ? `number ${String(value)}` : jsonKind(value)}`;
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? undefined
        : `expected number, got ${jsonKind(value)}`;
    case "boolean":
      return typeof value === "boolean"
        ? undefined
        : `expected boolean, got ${jsonKind(value)}`;
    case "string[]":
      return Array.isArray(value) && value.every((v) => typeof v === "string")
        ? undefined
        : `expected string[], got ${jsonKind(value)}`;
  }
}

/** Full check of one value against one declaration; returns error messages. */
function checkValue(
  decl: TemplateParamDecl,
  value: unknown,
  path: string,
): string[] {
  const typeProblem = typeError(value, decl.type);
  if (typeProblem !== undefined) return [`${path}: ${typeProblem}`];
  const errors: string[] = [];
  if (decl.enum !== undefined && !decl.enum.some((e) => e === value)) {
    errors.push(
      `${path}: must be one of ${decl.enum.map((e) => JSON.stringify(e)).join(", ")}`,
    );
  }
  if (decl.pattern !== undefined && typeof value === "string") {
    if (!new RegExp(decl.pattern).test(value)) {
      errors.push(`${path}: does not match pattern ${decl.pattern}`);
    }
  }
  if (typeof value === "number") {
    if (decl.minimum !== undefined && value < decl.minimum) {
      errors.push(`${path}: must be >= ${String(decl.minimum)}`);
    }
    if (decl.maximum !== undefined && value > decl.maximum) {
      errors.push(`${path}: must be <= ${String(decl.maximum)}`);
    }
  }
  if (decl.minLength !== undefined || decl.maxLength !== undefined) {
    const len =
      typeof value === "string" ? value.length : (value as unknown[]).length;
    const unit = typeof value === "string" ? "characters" : "entries";
    if (decl.minLength !== undefined && len < decl.minLength) {
      errors.push(`${path}: must have at least ${String(decl.minLength)} ${unit}`);
    }
    if (decl.maxLength !== undefined && len > decl.maxLength) {
      errors.push(`${path}: must have at most ${String(decl.maxLength)} ${unit}`);
    }
  }
  return errors;
}

/**
 * Validates the `extends.params` of one instance against the template's
 * declarations: required parameters, defaults (which are themselves
 * validated), types and constraints. Unknown given parameters are errors —
 * a typo must surface at load time, not expand to nothing.
 */
export function validateTemplateParams(
  decls: Record<string, TemplateParamDecl>,
  given: Record<string, unknown> | undefined,
): TemplateParamResult {
  const errors: string[] = [];
  const values: Record<string, unknown> = {};
  for (const name of Object.keys(given ?? {})) {
    if (!Object.hasOwn(decls, name)) {
      const known = Object.keys(decls).join(", ");
      errors.push(
        `extends.params.${name}: unknown parameter (known: ${known === "" ? "none" : known})`,
      );
    }
  }
  for (const [name, decl] of Object.entries(decls)) {
    const path = `extends.params.${name}`;
    if (given !== undefined && Object.hasOwn(given, name)) {
      const problems = checkValue(decl, given[name], path);
      if (problems.length > 0) {
        errors.push(...problems);
        continue;
      }
      values[name] = given[name];
    } else if (decl.required === true) {
      errors.push(`${path}: required`);
    } else if (decl.default !== undefined) {
      const problems = checkValue(
        decl,
        decl.default,
        `template.params.${name}.default`,
      );
      if (problems.length > 0) {
        errors.push(...problems);
        continue;
      }
      values[name] = structuredClone(decl.default);
    }
  }
  return errors.length > 0 ? { errors } : { values };
}

// ---------------------------------------------------------------------------
// Placeholder substitution (ADR 0075 decision 4)
// ---------------------------------------------------------------------------

const PARAM_PLACEHOLDER_RE = /\{\{params\.([A-Za-z_][A-Za-z0-9_]*)\}\}/g;
const EXACT_PLACEHOLDER_RE = /^\{\{params\.([A-Za-z_][A-Za-z0-9_]*)\}\}$/;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function substitute(
  value: unknown,
  values: Record<string, unknown>,
  path: string,
  errors: string[],
): unknown {
  if (typeof value === "string") {
    const exact = EXACT_PLACEHOLDER_RE.exec(value);
    if (exact !== null) {
      const name = exact[1] as string;
      if (!Object.hasOwn(values, name)) {
        errors.push(`${path}: unknown parameter "${name}"`);
        return value;
      }
      // Whole-value placeholder: the typed value is inserted as-is, so an
      // integer stays a number and a boolean stays a boolean.
      return values[name];
    }
    if (value.includes("{{params.")) {
      return value.replace(
        PARAM_PLACEHOLDER_RE,
        (match: string, name: string) => {
          if (!Object.hasOwn(values, name)) {
            errors.push(`${path}: unknown parameter "${name}"`);
            return match;
          }
          const v = values[name];
          if (typeof v === "boolean" || Array.isArray(v)) {
            errors.push(
              `${path}: parameter "${name}" (${Array.isArray(v) ? "string[]" : "boolean"}) cannot be embedded in a string — use it as the whole value`,
            );
            return match;
          }
          return String(v);
        },
      );
    }
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item, i) =>
      substitute(item, values, `${path}[${String(i)}]`, errors),
    );
  }
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [key, child] of Object.entries(value)) {
      out[key] = substitute(
        child,
        values,
        path === "" ? key : `${path}.${key}`,
        errors,
      );
    }
    return out;
  }
  return value;
}

/** Any `{{params.` left after expansion (typo, key position, value that
 * itself contains the marker) is a load error — fail closed. */
function collectResidual(value: unknown, path: string, found: string[]): void {
  if (typeof value === "string") {
    if (value.includes("{{params.")) {
      found.push(
        `${path === "" ? "<flow>" : path}: unresolved parameter placeholder "${value}"`,
      );
    }
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, i) => {
      collectResidual(item, `${path}[${String(i)}]`, found);
    });
    return;
  }
  if (isPlainObject(value)) {
    for (const [key, child] of Object.entries(value)) {
      if (key.includes("{{params.")) {
        found.push(
          `${path === "" ? "<flow>" : path}: parameter placeholder in key "${key}" is not substituted`,
        );
      }
      collectResidual(child, path === "" ? key : `${path}.${key}`, found);
    }
  }
}

/**
 * Expands one template for one instance: validate parameters, substitute
 * `{{params.*}}` over a deep copy of the flow body, and report provenance.
 * The template object is never mutated (the loader may keep it cached).
 * Overlaying instance fields (`id`, `metadata`, `variables`, `nodeDefaults`,
 * `patches`) is the loader's job — ADR 0075 decision 5 fixes the order.
 */
export function expandTemplate(
  source: TemplateSource,
  instance: ExtendsSpec,
): TemplateExpansion {
  const decls = source.file.template.params ?? {};
  const params = validateTemplateParams(decls, instance.params);
  if ("errors" in params) return params;
  const errors: string[] = [];
  const raw = substitute(
    structuredClone(source.file.flow),
    params.values,
    "",
    errors,
  );
  collectResidual(raw, "", errors);
  if (errors.length > 0) return { errors };
  return {
    raw: raw as Record<string, unknown>,
    provenance: {
      templateId: source.file.template.id,
      version: source.file.template.version,
      sha256: source.sha256,
    },
  };
}

/**
 * Full expansion of an instance flow file that carries `extends` — the pure
 * half of ADR 0075 decision 5, called by the loader before the existing
 * pipeline. Order (fixed): expand the template body, overlay the instance's
 * own top-level fields over it (`id`, `metadata` merged, `variables`,
 * `nodeDefaults`, and any other instance key win), apply the instance's
 * `patches` (same semantics as `$include.patches`), then strip `extends` and
 * `patches` and record provenance under {@link TEMPLATE_PROVENANCE_KEY}.
 *
 * The instance and template objects are never mutated. A malformed `extends`,
 * a parameter error, or a patch for an unknown node id returns `{ errors }`
 * so the loader records a load failure rather than throwing.
 */
export function expandInstanceFlow(
  source: TemplateSource,
  instanceRaw: Record<string, unknown>,
): TemplateExpansion {
  const parsedExtends = ExtendsSchema.safeParse(instanceRaw.extends);
  if (!parsedExtends.success) {
    return {
      errors: parsedExtends.error.issues.map(
        (i) => `extends.${i.path.join(".") || "<root>"}: ${i.message}`,
      ),
    };
  }
  const expanded = expandTemplate(source, parsedExtends.data);
  if ("errors" in expanded) return expanded;

  const { patches, extends: _drop, ...instanceFields } = instanceRaw;
  const merged: Record<string, unknown> = { ...expanded.raw };
  for (const [key, value] of Object.entries(instanceFields)) {
    if (key === "metadata") {
      const baseMeta =
        typeof merged.metadata === "object" &&
        merged.metadata !== null &&
        !Array.isArray(merged.metadata)
          ? (merged.metadata as Record<string, unknown>)
          : {};
      const overMeta =
        typeof value === "object" && value !== null && !Array.isArray(value)
          ? (value as Record<string, unknown>)
          : {};
      merged.metadata = { ...baseMeta, ...overMeta };
    } else {
      merged[key] = value;
    }
  }

  if (patches !== undefined) {
    try {
      applyIncludePatches(merged, patches);
    } catch (error) {
      return {
        errors: [
          error instanceof Error ? error.message : String(error),
        ],
      };
    }
  }

  // Provenance is returned, not written into `metadata` here: recording it
  // under TEMPLATE_PROVENANCE_KEY (and excluding it from the flow digest) is
  // WS21-T08's job, so this step never changes the digest on its own.
  return { raw: merged, provenance: expanded.provenance };
}

// ---------------------------------------------------------------------------
// Version resolution (ADR 0075 decision 6)
// ---------------------------------------------------------------------------

/** Splits `"<id>@<range>"`; the id never contains `@`. */
export function parseExtendsRef(
  ref: string,
): { id: string; range: string } | { error: string } {
  const at = ref.indexOf("@");
  if (at <= 0 || at === ref.length - 1) {
    return {
      error: `extends.template must be "<id>@<version-range>", got "${ref}"`,
    };
  }
  const id = ref.slice(0, at);
  const range = ref.slice(at + 1);
  if (!TEMPLATE_ID_RE.test(id)) {
    return { error: `invalid template id "${id}" in extends.template` };
  }
  return { id, range };
}

interface Comparator {
  op: "eq" | "gt" | "gte" | "lt" | "lte";
  version: string;
}

const FULL_VERSION_RE = RELEASE_SEMVER_RE;
const PARTIAL_VERSION_RE = /^\d+(?:\.\d+)?(?:\.\d+)?$/;

function partialToFull(partial: string): string {
  const parts = partial.split(".");
  while (parts.length < 3) parts.push("0");
  return parts.join(".");
}

/** `^1.2.3` → `>=1.2.3 <2.0.0` (0.x rules per SemVer). */
function expandCaret(partial: string): Comparator[] | undefined {
  if (!PARTIAL_VERSION_RE.test(partial) && !FULL_VERSION_RE.test(partial)) {
    return undefined;
  }
  const lower = partialToFull(partial);
  const [major, minor, patch] = lower.split(".").map((n) => Number.parseInt(n, 10));
  let upper: string;
  if (major !== undefined && major > 0) upper = `${String(major + 1)}.0.0`;
  else if (minor !== undefined && minor > 0) upper = `0.${String(minor + 1)}.0`;
  else if (partial.split(".").length === 3)
    upper = `0.0.${String((patch ?? 0) + 1)}`;
  else upper = "0.1.0";
  return [
    { op: "gte", version: lower },
    { op: "lt", version: upper },
  ];
}

/** `~1.2.3` → `>=1.2.3 <1.3.0`; `~1` → `>=1.0.0 <2.0.0`. */
function expandTilde(partial: string): Comparator[] | undefined {
  if (!PARTIAL_VERSION_RE.test(partial) && !FULL_VERSION_RE.test(partial)) {
    return undefined;
  }
  const lower = partialToFull(partial);
  const parts = partial.split(".");
  const [major, minor] = lower.split(".").map((n) => Number.parseInt(n, 10));
  const upper =
    parts.length >= 2 ? `${String(major)}.${String((minor ?? 0) + 1)}.0` : `${String((major ?? 0) + 1)}.0.0`;
  return [
    { op: "gte", version: lower },
    { op: "lt", version: upper },
  ];
}

function parseComparator(token: string): Comparator | undefined {
  const m = /^([<>]=?|=)?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)$/.exec(token);
  if (m === null) return undefined;
  const op = m[1] ?? "=";
  const version = m[2] as string;
  switch (op) {
    case "=":
      return { op: "eq", version };
    case ">":
      return { op: "gt", version };
    case ">=":
      return { op: "gte", version };
    case "<":
      return { op: "lt", version };
    default:
      return { op: "lte", version };
  }
}

function satisfiesSet(version: string, set: Comparator[]): boolean {
  if (version.includes("-")) {
    // Prereleases match only when the range names this exact version.
    if (!set.some((c) => c.version === version)) return false;
  }
  return set.every((c) => {
    const d = compareSemVer(version, c.version);
    switch (c.op) {
      case "eq":
        return d === 0;
      case "gt":
        return d > 0;
      case "gte":
        return d >= 0;
      case "lt":
        return d < 0;
      case "lte":
        return d <= 0;
      default:
        return false;
    }
  });
}

export type TemplateVersionResolution =
  | { version: string }
  | { error: string };

/**
 * Resolves a version range against the versions available for one template
 * id; the HIGHEST match wins. Grammar (closed subset, no new dependency):
 * exact, `=`/`>=`/`>`/`<=`/`<`, `^`, `~`, whitespace-separated conjunctions
 * and `||` alternatives.
 */
export function resolveTemplateVersion(
  range: string,
  available: string[],
): TemplateVersionResolution {
  for (const v of available) {
    if (!FULL_VERSION_RE.test(v)) {
      return { error: `invalid template version "${v}"` };
    }
  }
  const sets: Comparator[][] = [];
  for (const alternative of range.split("||")) {
    const trimmed = alternative.trim();
    if (trimmed === "") {
      return { error: `invalid template version range "${range}"` };
    }
    const set: Comparator[] = [];
    for (const token of trimmed.split(/\s+/)) {
      if (token.startsWith("^") || token.startsWith("~")) {
        const expanded =
          token[0] === "^"
            ? expandCaret(token.slice(1))
            : expandTilde(token.slice(1));
        if (expanded === undefined) {
          return { error: `invalid template version range "${range}"` };
        }
        set.push(...expanded);
      } else {
        const comparator = parseComparator(token);
        if (comparator === undefined) {
          return { error: `invalid template version range "${range}"` };
        }
        set.push(comparator);
      }
    }
    sets.push(set);
  }
  const matches = available.filter((v) =>
    sets.some((set) => satisfiesSet(v, set)),
  );
  if (matches.length === 0) {
    return {
      error: `no template version satisfies "${range}" (available: ${
        available.length === 0 ? "none" : [...available].sort(compareSemVer).join(", ")
      })`,
    };
  }
  matches.sort(compareSemVer);
  return { version: matches[matches.length - 1] as string };
}

/** True for the file names the loader treats as templates. */
export function isTemplateFileName(fileName: string): boolean {
  return (
    fileName.endsWith(".template.yaml") || fileName.endsWith(".template.json")
  );
}

/**
 * Resolves an `extends.template` reference against the templates the loader
 * has discovered: split the ref, pick the version for the id, and fail with a
 * message that names what was looked for and what exists. Kept pure (the
 * registry is a plain map) so both error cases — unknown id and unsatisfied
 * range — are testable without a file system. The loader calls this before
 * {@link expandTemplate}.
 */
export function selectTemplate(
  ref: string,
  available: ReadonlyMap<string, readonly string[]>,
):
  | { id: string; version: string }
  | { error: string } {
  const parsed = parseExtendsRef(ref);
  if ("error" in parsed) return parsed;
  const versions = available.get(parsed.id);
  if (versions === undefined) {
    const ids = [...available.keys()].sort();
    return {
      error: `template "${parsed.id}" not found (available: ${
        ids.length === 0 ? "none" : ids.join(", ")
      })`,
    };
  }
  const resolved = resolveTemplateVersion(parsed.range, [...versions]);
  if ("error" in resolved) return resolved;
  return { id: parsed.id, version: resolved.version };
}
