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
 * The two verdicts are deliberately asymmetric. ONE untrusted hit anywhere in
 * a value makes it `untrusted`; `trusted` requires that EVERYTHING in the
 * value is accounted for. A trusted address next to text nobody vouched for
 * is `unknown` — otherwise quoting one trusted value would launder the rest.
 *
 * The registry is a bounded heuristic index, not a ledger: entries are
 * capped, oldest entries evict, and a miss means `unknown` — never a silent
 * `trusted`.
 */

import { createHash } from "node:crypto";
import { findPiiMatches } from "../output-guardrails.js";
import { join, MAX_LABEL_SOURCES, type ProvenanceLabel } from "./labels.js";

/** Strings shorter than this (after normalization) are never keyed. */
export const MIN_KEY_LENGTH = 6;
/** Maximum registered values; the oldest evicts. */
export const DEFAULT_MAX_ENTRIES = 2000;

/** Nesting depth up to which the strings of an argument are inspected. */
const MAX_DEPTH = 6;
/**
 * Entity detection runs over windows of this size, so one scan stays cheap
 * however long the value is. Neighbouring windows overlap, so an entity up to
 * `SCAN_OVERLAP` characters long always lies whole inside at least one.
 */
const SCAN_WINDOW = 8192;
const SCAN_OVERLAP = 1024;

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
  const out = new Set<string>();
  for (let start = 0; ; start += SCAN_WINDOW - SCAN_OVERLAP) {
    const window = text.slice(start, start + SCAN_WINDOW);
    for (const m of findPiiMatches(window, ["email", "iban", "phone"])) {
      out.add(normalizeValue(m.value));
    }
    for (const m of window.matchAll(URL_PATTERN)) {
      // A full stop after a link belongs to the sentence, not to the URL.
      out.add(normalizeValue(m[0].replace(/[.!?:]+$/, "")));
    }
    if (start + SCAN_WINDOW >= text.length) break;
  }
  return [...out];
}

/** Separators and brackets: text that carries no content of its own. */
const SEPARATORS_ONLY = /^[\s,;|<>()[\]"']*$/;

/** True when nothing but separators is left once the entities are removed. */
function consistsOf(normalized: string, entities: readonly string[]): boolean {
  let rest = normalized;
  // Longest first, so an address inside a URL does not split the URL.
  for (const entity of [...entities].sort((a, b) => b.length - a.length)) {
    rest = rest.replaceAll(entity, " ");
  }
  return SEPARATORS_ONLY.test(rest);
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
}

export interface ProvenanceRegistry {
  /** Record the label of one string value and of the entities inside it. */
  register(text: string, label: ProvenanceLabel): void;
  /**
   * Origin of a candidate string. `untrusted` when an exact (normalized) hit
   * or any entity it contains is untrusted. `trusted` only when the whole
   * string is accounted for: an exact trusted hit, or nothing but trusted
   * entities and separators. `unknown` otherwise.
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
  if (depth > MAX_DEPTH) return out;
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

/** True when `value` nests strings or containers deeper than `MAX_DEPTH`. */
function exceedsDepth(value: unknown, depth = 0): boolean {
  if (value === null || (typeof value !== "object" && typeof value !== "string"))
    return false;
  if (depth > MAX_DEPTH) return true;
  if (typeof value === "string") return false;
  return Object.values(value).some((nested) => exceedsDepth(nested, depth + 1));
}

/** Every object key inside a JSON-ish value, depth-bounded. */
function collectKeys(value: unknown, out: string[] = [], depth = 0): string[] {
  if (depth > MAX_DEPTH || value === null || typeof value !== "object") return out;
  for (const [key, nested] of Object.entries(value)) {
    if (!Array.isArray(value)) out.push(key);
    collectKeys(nested, out, depth + 1);
  }
  return out;
}

/**
 * Origin of any argument value: the worst origin over everything inside it.
 * Untrusted beats unknown beats trusted, so a value is `trusted` only when
 * every non-empty string in it is. Object keys count when they are known to
 * be untrusted (a key is model-chosen text too); an unknown key is normal.
 */
export function originOfArgument(
  registry: ProvenanceRegistry,
  value: unknown,
): OriginInfo {
  let trusted: OriginInfo | undefined;
  // Strings below the depth bound are never looked at, hence never vouched for.
  let unknown = exceedsDepth(value);
  for (const text of collectStrings(value)) {
    if (text.trim() === "") continue;
    const info = registry.originOf(text);
    if (info.origin === "untrusted") return info;
    if (info.origin === "unknown") unknown = true;
    else trusted ??= info;
  }
  for (const key of collectKeys(value)) {
    const info = registry.originOf(key);
    if (info.origin === "untrusted") return info;
  }
  return unknown || trusted === undefined
    ? { origin: "unknown", sources: [] }
    : trusted;
}

/** One registered value: its label and the entity keys it contributed. */
interface ValueRecord {
  label: ProvenanceLabel;
  readonly entityKeys: string[];
}

class Registry implements ProvenanceRegistry {
  private readonly maxEntries: number;
  /** Insertion-ordered value key -> record (eviction order). */
  private readonly values = new Map<string, ValueRecord>();
  /** entity key -> the value keys that carry it; dies with its last value. */
  private readonly entities = new Map<string, Set<string>>();

  constructor(limits: ProvenanceRegistryLimits = {}) {
    this.maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get size(): number {
    return this.values.size;
  }

  register(text: string, label: ProvenanceLabel): void {
    const normalized = normalizeValue(text);
    if (normalized.length < MIN_KEY_LENGTH) return;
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
    let untrusted = false;
    const sources: string[] = [];
    const absorb = (label: ProvenanceLabel): void => {
      for (const s of label.sources) {
        if (sources.length >= MAX_LABEL_SOURCES) break;
        if (!sources.includes(s)) sources.push(s);
      }
      if (label.trust === "untrusted") untrusted = true;
    };
    const hit =
      normalized.length >= MIN_KEY_LENGTH
        ? this.values.get(keyOf(normalized))
        : undefined;
    if (hit !== undefined) absorb(hit.label);
    const entities = extractEntities(candidate);
    let everyEntityKnown = entities.length > 0;
    for (const entityKey of entities) {
      const carriers = this.entities.get(entityKey);
      if (carriers === undefined) {
        everyEntityKnown = false;
        continue;
      }
      for (const valueKey of carriers) {
        const record = this.values.get(valueKey);
        if (record !== undefined) absorb(record.label);
      }
    }
    if (untrusted) return { origin: "untrusted", sources };
    const accountedFor =
      hit !== undefined || (everyEntityKnown && consistsOf(normalized, entities));
    return accountedFor
      ? { origin: "trusted", sources }
      : { origin: "unknown", sources: [] };
  }
}

/** Create a per-execution registry. Callers own it; nothing is global. */
export function createProvenanceRegistry(
  limits?: ProvenanceRegistryLimits,
): ProvenanceRegistry {
  return new Registry(limits);
}
