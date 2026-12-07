// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-execution value registry (ADR-0047).
 *
 * Holds the provenance label of string values seen during one execution, so
 * an argument policy can ask where a tool argument came from. Same lifetime
 * as `ExecutionTaint`: process-local, per run, never persisted.
 *
 * Keys are a normalized SHA-256 (trim, collapse whitespace, casefold) and
 * only strings of at least MIN_KEY_LENGTH characters are registered — below
 * that, "yes" from the user and "yes" from a document collide more often
 * than the distinction is worth. Because a model rewrites what it passes on,
 * exact lookup alone would find nothing, so the registry also indexes the
 * entities inside registered values (e-mail, IBAN, phone via the existing
 * PII detectors, URL via the pattern below): an argument matches a
 * registered value when it normalizes to it, equals one of its entities, or
 * contains one of them.
 *
 * The registry is a bounded heuristic index, not a ledger: entries and value
 * length are capped, oldest entries evict, and a miss means `unknown` —
 * never a silent `trusted`.
 */

import { createHash } from "node:crypto";
import { findPiiMatches } from "../output-guardrails.js";
import { join, MAX_LABEL_SOURCES, type ProvenanceLabel } from "./labels.js";

/** Strings shorter than this (after normalization) are never keyed. */
export const MIN_KEY_LENGTH = 6;
/** Values longer than this are not registered (a whole document is not a value). */
export const DEFAULT_MAX_VALUE_LENGTH = 8192;
/** Maximum registered values; the oldest evicts. */
export const DEFAULT_MAX_ENTRIES = 2000;

/**
 * URL pattern for entity indexing. `PiiType` has no URL type (URL
 * exfiltration exists only as a Search content-trust signal), so provenance
 * carries its own conservative pattern: scheme, host, optional path — no
 * trailing sentence punctuation.
 */
const URL_PATTERN = /\bhttps?:\/\/[^\s<>"'()\[\]{},;]+/gi;

/** Trim, collapse whitespace, casefold. The identity a value is keyed under. */
export function normalizeValue(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

function keyOf(normalized: string): string {
  return createHash("sha256").update(normalized, "utf8").digest("hex");
}

/** The entities of a string the registry indexes: e-mail, IBAN, phone, URL. */
export function extractEntities(text: string): string[] {
  const out: string[] = [];
  for (const m of findPiiMatches(text, ["email", "iban", "phone"])) {
    out.push(normalizeValue(m.value));
  }
  URL_PATTERN.lastIndex = 0;
  for (const m of text.matchAll(URL_PATTERN)) {
    out.push(normalizeValue(m[0]));
  }
  return out;
}

/** Where a value came from, as an argument policy sees it. */
export type ValueOrigin = "trusted" | "untrusted" | "unknown";

export interface OriginInfo {
  readonly origin: ValueOrigin;
  readonly sources: readonly string[];
}

export interface ProvenanceRegistryLimits {
  /** Maximum registered values (default {@link DEFAULT_MAX_ENTRIES}). */
  maxEntries?: number;
  /** Values longer than this are not registered (default {@link DEFAULT_MAX_VALUE_LENGTH}). */
  maxValueLength?: number;
}

export interface ProvenanceRegistry {
  /** Record the label of one string value and of the entities inside it. */
  register(text: string, label: ProvenanceLabel): void;
  /**
   * Origin of a candidate string: the worst label among an exact
   * (normalized) hit and every entity the candidate contains. `unknown` when
   * the registry knows neither the value nor any of its entities.
   */
  originOf(candidate: string): OriginInfo;
  /** Number of registered values (entities are indexed within them). */
  readonly size: number;
}

/**
 * Walk a JSON-ish value and collect every string, depth-bounded, so a policy
 * on a top-level argument also sees a string nested in an object or array.
 */
export function collectStrings(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > 6) return out;
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (Array.isArray(value)) {
    for (const item of value) collectStrings(item, out, depth + 1);
    return out;
  }
  if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value as Record<string, unknown>)) {
      collectStrings(nested, out, depth + 1);
    }
  }
  return out;
}

/** Origin of any argument value: worst origin over every string inside it. */
export function originOfArgument(
  registry: ProvenanceRegistry,
  value: unknown,
): OriginInfo {
  let worst: OriginInfo = { origin: "unknown", sources: [] };
  for (const text of collectStrings(value)) {
    const info = registry.originOf(text);
    if (info.origin === "untrusted") return info;
    if (info.origin === "trusted" && worst.origin === "unknown") worst = info;
  }
  return worst;
}

/** One registered value: its label and the entity keys it contributed. */
interface ValueRecord {
  label: ProvenanceLabel;
  readonly entityKeys: string[];
}

class Registry implements ProvenanceRegistry {
  private readonly maxEntries: number;
  private readonly maxValueLength: number;
  /** Insertion-ordered value key -> record (eviction order). */
  private readonly values = new Map<string, ValueRecord>();
  /** entity key -> the value keys that carry it; dies with its last value. */
  private readonly entities = new Map<string, Set<string>>();

  constructor(limits: ProvenanceRegistryLimits = {}) {
    this.maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
    this.maxValueLength = limits.maxValueLength ?? DEFAULT_MAX_VALUE_LENGTH;
  }

  get size(): number {
    return this.values.size;
  }

  register(text: string, label: ProvenanceLabel): void {
    const normalized = normalizeValue(text);
    if (normalized.length < MIN_KEY_LENGTH) return;
    if (normalized.length > this.maxValueLength) return;
    const key = keyOf(normalized);
    const existing = this.values.get(key);
    if (existing !== undefined) {
      // Known value: the trust class may only get worse, never better.
      existing.label = join(existing.label, label);
      return;
    }
    const entityKeys: string[] = [];
    for (const entity of extractEntities(text)) {
      if (entity.length < MIN_KEY_LENGTH) continue;
      entityKeys.push(entity);
      let carriers = this.entities.get(entity);
      if (carriers === undefined) {
        carriers = new Set<string>();
        this.entities.set(entity, carriers);
      }
      carriers.add(key);
    }
    this.values.set(key, { label, entityKeys });
    while (this.values.size > this.maxEntries) {
      const oldest = this.values.keys().next();
      if (oldest.done === true) break;
      this.evict(oldest.value);
    }
  }

  /** Drop a value and every entity index entry it was the last carrier of. */
  private evict(key: string): void {
    const record = this.values.get(key);
    this.values.delete(key);
    if (record === undefined) return;
    for (const entityKey of record.entityKeys) {
      const carriers = this.entities.get(entityKey);
      if (carriers === undefined) continue;
      carriers.delete(key);
      if (carriers.size === 0) this.entities.delete(entityKey);
    }
  }

  originOf(candidate: string): OriginInfo {
    const normalized = normalizeValue(candidate);
    let origin: ValueOrigin = "unknown";
    const sources: string[] = [];
    const absorb = (label: ProvenanceLabel): void => {
      for (const s of label.sources) {
        if (sources.length >= MAX_LABEL_SOURCES) break;
        if (!sources.includes(s)) sources.push(s);
      }
      if (label.trust === "untrusted") origin = "untrusted";
      else if (origin === "unknown") origin = "trusted";
    };
    if (normalized.length >= MIN_KEY_LENGTH) {
      const hit = this.values.get(keyOf(normalized));
      if (hit !== undefined) absorb(hit.label);
    }
    for (const entityKey of extractEntities(candidate)) {
      const carriers = this.entities.get(entityKey);
      if (carriers === undefined) continue;
      for (const valueKey of carriers) {
        const record = this.values.get(valueKey);
        if (record !== undefined) absorb(record.label);
      }
    }
    return { origin, sources };
  }
}

/** Create a per-execution registry. Callers own it; nothing is global. */
export function createProvenanceRegistry(
  limits?: ProvenanceRegistryLimits,
): ProvenanceRegistry {
  return new Registry(limits);
}
