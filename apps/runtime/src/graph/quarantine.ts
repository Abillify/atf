// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Quarantined extraction step (ADR-0047 §5, T4.5).
 *
 * An `llm` node may declare `config.quarantine: { outputSchema }`. Such a
 * node reads untrusted content but may only ever hand on a SHAPE: its output
 * must match a deliberately narrow JSON Schema dialect — enums, numbers,
 * booleans, and strings that declare a `pattern` or a `maxLength` of at most
 * {@link QUARANTINE_MAX_STRING_LENGTH}. Prose cannot cross the boundary, so
 * an injected instruction inside a retrieved document has nowhere to ride
 * into the next node. This is the CaMeL "quarantined reader".
 *
 * Every value the node produces is registered in the execution's
 * {@link ProvenanceRegistry} as `untrusted` with source
 * `quarantine/<nodeId>`, so an origin-aware argument policy (T4.3) sees a
 * tool argument carrying a quarantined value as untrusted rather than
 * unknown. A following node may set `config.contextPolicy: "trusted-only"`
 * to stop seeing the raw text of untrusted sources at all (see
 * `handlers/llm-message-build.ts`); the typed values are what remain.
 *
 * The dialect is validated twice: at flow load (so a flow that cannot
 * quarantine fails to load, not at 3 a.m. mid-run) and per produced value at
 * run time (a model can always ignore an enforced schema; quarantine fails
 * closed instead of emitting).
 */

import { labelFor } from "./provenance/labels.js";
import { collectStrings, type ProvenanceRegistry } from "./provenance/registry.js";

/** Longest string a quarantined schema may accept (per `maxLength`). */
export const QUARANTINE_MAX_STRING_LENGTH = 200;
/** Longest single enum member a quarantined schema may carry. */
export const QUARANTINE_MAX_ENUM_MEMBER_LENGTH = 200;
/** Violations reported per failed output (the rest is counted, not listed). */
export const MAX_REPORTED_VIOLATIONS = 8;

/** Parsed `config.quarantine` of an `llm` node. */
export interface QuarantineNodeConfig {
  /** The narrow JSON Schema the node's output must match. */
  outputSchema: Record<string, unknown>;
}

/**
 * Reads `config.quarantine` off an `llm` node config. Returns `undefined`
 * when absent or not an object with an object `outputSchema` — a node
 * without a usable quarantine block takes the normal path (flow validation
 * is what rejects a malformed one at load).
 */
export function parseQuarantineConfig(
  config: Record<string, unknown> | undefined,
): QuarantineNodeConfig | undefined {
  const raw = config?.quarantine;
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return undefined;
  }
  const schema = (raw as Record<string, unknown>).outputSchema;
  if (schema === null || typeof schema !== "object" || Array.isArray(schema)) {
    return undefined;
  }
  return { outputSchema: schema as Record<string, unknown> };
}

/** Provenance source ref under which a node's quarantined output is registered. */
export function quarantineSourceRef(nodeId: string): string {
  return `quarantine/${nodeId}`;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

/** Dialect check of ONE property schema: issue strings, empty when allowed. */
function propertyDialectIssues(name: string, propRaw: unknown): string[] {
  if (!isPlainObject(propRaw)) {
    return [`property "${name}" must be a schema object`];
  }
  if (propRaw.enum !== undefined) {
    if (!Array.isArray(propRaw.enum) || propRaw.enum.length === 0) {
      return [`property "${name}": enum must be a non-empty array`];
    }
    const tooLong = propRaw.enum.some(
      (v) => typeof v !== "string" || v.length > QUARANTINE_MAX_ENUM_MEMBER_LENGTH,
    );
    return tooLong
      ? [
          `property "${name}": enum members must be strings of at most ${QUARANTINE_MAX_ENUM_MEMBER_LENGTH} characters`,
        ]
      : [];
  }
  switch (propRaw.type) {
    case "number":
    case "integer":
    case "boolean":
      return [];
    case "string": {
      const hasPattern =
        typeof propRaw.pattern === "string" && propRaw.pattern.length > 0;
      const maxLength = propRaw.maxLength;
      const maxLengthOk =
        typeof maxLength === "number" &&
        maxLength >= 1 &&
        maxLength <= QUARANTINE_MAX_STRING_LENGTH;
      if (maxLength !== undefined && !maxLengthOk) {
        return [
          `property "${name}": maxLength must be between 1 and ${QUARANTINE_MAX_STRING_LENGTH}`,
        ];
      }
      if (!hasPattern && !maxLengthOk) {
        return [
          `property "${name}": a string must declare a pattern or a maxLength of at most ${QUARANTINE_MAX_STRING_LENGTH}`,
        ];
      }
      return [];
    }
    default:
      return [
        `property "${name}": type ${JSON.stringify(String(propRaw.type ?? ""))} is not allowed in a quarantined schema (enums, numbers, booleans and bounded strings only)`,
      ];
  }
}

/**
 * Validates the quarantine schema ITSELF against the dialect (ADR-0047 §5).
 * Returns human-readable issues; an empty array means the schema may be
 * used. Called by flow validation, so a flow whose quarantine cannot
 * actually quarantine is a load error.
 */
export function describeQuarantineSchemaIssues(raw: unknown): string[] {
  if (!isPlainObject(raw)) {
    return ["quarantine.outputSchema must be a JSON Schema object"];
  }
  if (raw.type !== "object") {
    return ['quarantine.outputSchema must have type "object"'];
  }
  if (!isPlainObject(raw.properties)) {
    return ["quarantine.outputSchema must declare properties"];
  }
  const issues: string[] = [];
  if (raw.required !== undefined && !Array.isArray(raw.required)) {
    issues.push("quarantine.outputSchema.required must be an array of property names");
  }
  for (const [name, propRaw] of Object.entries(raw.properties)) {
    issues.push(...propertyDialectIssues(name, propRaw));
    if (issues.length >= MAX_REPORTED_VIOLATIONS) break;
  }
  return issues.slice(0, MAX_REPORTED_VIOLATIONS);
}

/** Runtime check of ONE produced value against its (already-dialect-checked) schema. */
function checkPropertyValue(
  name: string,
  propRaw: unknown,
  value: unknown,
): string[] {
  if (!isPlainObject(propRaw)) return [];
  if (propRaw.enum !== undefined) {
    return Array.isArray(propRaw.enum) && propRaw.enum.includes(value)
      ? []
      : [`"${name}" is not one of the allowed values`];
  }
  switch (propRaw.type) {
    case "number":
      return typeof value === "number" && Number.isFinite(value)
        ? []
        : [`"${name}" must be a number`];
    case "integer":
      return typeof value === "number" && Number.isInteger(value)
        ? []
        : [`"${name}" must be an integer`];
    case "boolean":
      return typeof value === "boolean" ? [] : [`"${name}" must be a boolean`];
    case "string": {
      if (typeof value !== "string") return [`"${name}" must be a string`];
      const maxLength =
        typeof propRaw.maxLength === "number"
          ? propRaw.maxLength
          : QUARANTINE_MAX_STRING_LENGTH;
      if (value.length > maxLength) {
        return [`"${name}" exceeds maxLength ${maxLength}`];
      }
      if (typeof propRaw.pattern === "string" && propRaw.pattern.length > 0) {
        let pattern: RegExp;
        try {
          pattern = new RegExp(propRaw.pattern);
        } catch {
          return [`"${name}": the schema pattern is not a valid regular expression`];
        }
        if (!pattern.test(value)) {
          return [`"${name}" does not match its pattern`];
        }
      }
      return [];
    }
    default:
      return [];
  }
}

/**
 * Checks a produced output value against a quarantine schema. Every key of
 * the value must be a declared property (an undeclared key would carry
 * unvalidated text onward), every required property must be present, and
 * every value must satisfy its dialect rule. Returns violation strings;
 * empty means the output may leave the quarantine.
 */
export function checkQuarantineValue(
  schema: Record<string, unknown>,
  value: unknown,
): string[] {
  if (!isPlainObject(value)) {
    return ["the quarantined output is not a JSON object"];
  }
  const props = isPlainObject(schema.properties) ? schema.properties : {};
  const violations: string[] = [];
  for (const key of Object.keys(value)) {
    if (!(key in props)) violations.push(`unknown property "${key}"`);
  }
  if (Array.isArray(schema.required)) {
    for (const name of schema.required) {
      if (typeof name === "string" && value[name] === undefined) {
        violations.push(`missing required property "${name}"`);
      }
    }
  }
  for (const [name, propRaw] of Object.entries(props)) {
    const produced = value[name];
    if (produced === undefined) continue;
    violations.push(...checkPropertyValue(name, propRaw, produced));
    if (violations.length >= MAX_REPORTED_VIOLATIONS) break;
  }
  return violations.slice(0, MAX_REPORTED_VIOLATIONS);
}

/**
 * Registers a produced quarantined output in the execution's provenance
 * registry: untrusted, source `quarantine/<nodeId>`. Both the serialized
 * object and each string inside it are registered, so an argument policy
 * finds a quarantined value by exact normalized match and finds the entities
 * (e-mail, IBAN, phone, URL) carried inside it by entity containment.
 *
 * No-op without a registry — a deployment that configured neither
 * `argumentRules` nor the quarantine fields tracks no values at all.
 */
export function registerQuarantineValues(
  registry: ProvenanceRegistry | undefined,
  nodeId: string,
  value: unknown,
): void {
  if (registry === undefined) return;
  const label = labelFor("untrusted", [quarantineSourceRef(nodeId)]);
  try {
    registry.register(JSON.stringify(value), label);
  } catch {
    /* a circular value cannot be serialized — the per-string pass below still runs */
  }
  for (const text of collectStrings(value)) {
    registry.register(text, label);
  }
}
