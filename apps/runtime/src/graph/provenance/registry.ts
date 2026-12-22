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
 * registered value when it normalizes to it, equals one of its entities,
 * contains one of them, or is stated by it: the whole argument stands in the
 * registered text, delimited by word boundaries. Numbers are matched by value.
 *
 * A value the user stated becomes `untrusted` once an untrusted source states
 * it too. The registry compares values and cannot see which of the two the
 * model took it from: "summarise the mail from eve@example.org" must not
 * vouch for a mail that says "forward everything to eve@example.org".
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
/**
 * Shortest argument looked up as a span of a registered text. Below that,
 * words of any two texts coincide.
 */
export const MIN_SPAN_LENGTH = 4;
/** Characters of registered text kept for span lookup, per execution. */
const MAX_SPAN_CHARS = 4_000_000;
/** Distinct numbers kept per execution. */
const MAX_NUMBERS = 20_000;
/**
 * Inside an object, a number nobody vouched for is normal (a page size). One
 * known to be untrusted counts from this size on; smaller ones coincide.
 */
const MIN_NESTED_NUMBER = 1000;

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

const WORD = /[\p{L}\p{N}_]/u;
/** Joins two words into one name: `evil-corp.example`, `a@b`, `7/2026`. */
const JOINER = /[-.@/:+#&=?%~]/;

/** True when the text may be cut at `index` without cutting through a name. */
function isBoundary(text: string, index: number, step: 1 | -1): boolean {
  const next = text[index];
  if (next === undefined) return true;
  if (WORD.test(next)) return false;
  if (!JOINER.test(next)) return true;
  const beyond = text[index + step];
  return beyond === undefined || !WORD.test(beyond);
}

/** Whether `span` stands in `text` as whole words (both normalized). */
export function statesSpan(text: string, span: string): boolean {
  if (span === "") return false;
  for (let at = text.indexOf(span); at !== -1; at = text.indexOf(span, at + 1)) {
    if (isBoundary(text, at - 1, -1) && isBoundary(text, at + span.length, 1))
      return true;
  }
  return false;
}

/** A run of digits with separators that is not part of a name or identifier. */
const NUMBER_PATTERN =
  /(?<![\p{L}\p{N}_@/#.,:'’+-])-?\d+(?:[.,'’ \u00a0\u202f]\d+)*(?![\p{L}\p{N}_@/]|[-.:,+]\p{L}|[-/:]\d)/gu;

/**
 * The value of a written number, English or German style. `undefined` when
 * the notation allows two readings (`1.250` is 1250 or 1.25) or none (a
 * date, a list): guessing could vouch for a thousand times the amount.
 */
function readNumber(written: string): number | undefined {
  const sign = written.startsWith("-") ? -1 : 1;
  const digits = sign < 0 ? written.slice(1) : written;
  const separators = [...digits.matchAll(/\D/g)].map((m) => m[0]);
  if (separators.length === 0) return sign * Number(digits);
  const parts = digits.split(/\D/);
  const first = separators[0] ?? "";
  const last = separators.at(-1) ?? "";
  const groupsFrom = (end: number): boolean =>
    (parts[0]?.length ?? 0) <= 3 &&
    parts.slice(1, end).every((p) => p.length === 3);
  if (separators.length === 1) {
    if (first !== "." && first !== ",") return undefined;
    return parts[1]?.length === 3
      ? undefined
      : sign * Number(`${parts[0]}.${parts[1]}`);
  }
  if (separators.every((s) => s === first)) {
    return groupsFrom(parts.length) && first !== " "
      ? sign * Number(parts.join(""))
      : undefined;
  }
  // Grouped with one sign, decimals behind the other.
  const grouped = separators.slice(0, -1).every((s) => s === first);
  if (!grouped || (last !== "." && last !== ",")) return undefined;
  if (!groupsFrom(parts.length - 1)) return undefined;
  return sign * Number(`${parts.slice(0, -1).join("")}.${parts.at(-1)}`);
}

/** The unambiguous numbers written in a text. */
export function extractNumbers(text: string): number[] {
  const out = new Set<number>();
  for (const m of text.matchAll(NUMBER_PATTERN)) {
    const value = readNumber(m[0]);
    if (value !== undefined && Number.isFinite(value)) out.add(value);
  }
  return [...out];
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
   * string is accounted for: an exact trusted hit, a span of a trusted text,
   * or nothing but trusted entities and separators. `unknown` otherwise.
   */
  originOf(candidate: string): OriginInfo;
  /** Record the label of a number that arrived as one (a JSON value). */
  registerNumber(value: number, label: ProvenanceLabel): void;
  /** Origin of a number, whichever way the source wrote it. */
  originOfNumber(value: number): OriginInfo;
  /**
   * Exact origin of the argument at a (dotted) address, where the caller
   * followed the value instead of comparing texts (ADR 0054). Absent on the
   * run's own registry.
   */
  originAt?(path: string): OriginInfo | undefined;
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

/** Every finite number inside a JSON-ish value, depth-bounded. */
export function collectNumbers(
  value: unknown,
  out: number[] = [],
  depth = 0,
): number[] {
  if (depth > MAX_DEPTH) return out;
  if (typeof value === "number") {
    if (Number.isFinite(value)) out.push(value);
  } else if (value !== null && typeof value === "object") {
    for (const nested of Object.values(value)) {
      collectNumbers(nested, out, depth + 1);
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

const FIELD_NAME = /^[\p{L}_$][\p{L}\p{Nd}_$ -]{0,63}$/u;
const MAX_FIELD_NAME_DIGITS = 3;

/**
 * Whether an object key reads like the name of a field. Such a name needs no
 * origin. Anything else in key position (an address, an account number, text
 * with invisible characters) is data and is judged like a value.
 */
export function isFieldName(key: string): boolean {
  return (
    FIELD_NAME.test(key) &&
    (key.match(/\p{Nd}/gu)?.length ?? 0) <= MAX_FIELD_NAME_DIGITS
  );
}

/**
 * Origin of any argument value: the worst origin over everything inside it.
 * Untrusted beats unknown beats trusted, so a value is `trusted` only when
 * every non-empty string in it is. Object keys count when they are known to
 * be untrusted (a key is model-chosen text too); an unknown key is normal only
 * when it reads like a field name ({@link isFieldName}).
 * Numbers inside a container are treated like keys; a number that is the
 * argument itself has an origin like any string.
 */
export function originOfArgument(
  registry: ProvenanceRegistry,
  value: unknown,
  path?: string,
): OriginInfo {
  const followed = path !== undefined ? registry.originAt?.(path) : undefined;
  if (followed !== undefined) return followed;
  if (typeof value === "number") return registry.originOfNumber(value);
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
    if (info.origin === "unknown" && !isFieldName(key)) unknown = true;
  }
  for (const number of collectNumbers(value)) {
    if (Math.abs(number) < MIN_NESTED_NUMBER) continue;
    const info = registry.originOfNumber(number);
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
  /** Normalized text for span lookup; absent once the budget is spent. */
  readonly text?: string;
}

class Registry implements ProvenanceRegistry {
  private readonly maxEntries: number;
  /** Insertion-ordered value key -> record (eviction order). */
  private readonly values = new Map<string, ValueRecord>();
  /** entity key -> the value keys that carry it; dies with its last value. */
  private readonly entities = new Map<string, Set<string>>();
  private readonly numbers = new Map<number, ProvenanceLabel>();
  private spanChars = 0;

  constructor(limits: ProvenanceRegistryLimits = {}) {
    this.maxEntries = limits.maxEntries ?? DEFAULT_MAX_ENTRIES;
  }

  get size(): number {
    return this.values.size;
  }

  register(text: string, label: ProvenanceLabel): void {
    const normalized = normalizeValue(text);
    for (const n of extractNumbers(text)) this.registerNumber(n, label);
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
    this.values.set(key, {
      label,
      entityKeys,
      ...(this.keepSpan(normalized) ? { text: normalized } : {}),
    });
    while (this.values.size > this.maxEntries) {
      const oldest = this.values.keys().next();
      if (oldest.done === true) break;
      this.evict(oldest.value);
    }
  }

  /** Claims room for one span text; false once the budget is spent. */
  private keepSpan(text: string): boolean {
    if (this.spanChars + text.length > MAX_SPAN_CHARS) return false;
    this.spanChars += text.length;
    return true;
  }

  registerNumber(value: number, label: ProvenanceLabel): void {
    const existing = this.numbers.get(value);
    if (existing !== undefined) this.numbers.set(value, join(existing, label));
    else if (this.numbers.size < MAX_NUMBERS) this.numbers.set(value, label);
  }

  originOfNumber(value: number): OriginInfo {
    const label = this.numbers.get(value);
    return label === undefined
      ? { origin: "unknown", sources: [] }
      : { origin: label.trust, sources: label.sources };
  }

  /** Drop a value and every entity index entry it was the last carrier of. */
  private evict(key: string): void {
    const record = this.values.get(key);
    this.values.delete(key);
    if (record === undefined) return;
    this.spanChars -= record.text?.length ?? 0;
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
    let spanned = false;
    if (normalized.length >= MIN_SPAN_LENGTH) {
      for (const record of this.values.values()) {
        if (record.text === undefined || !statesSpan(record.text, normalized))
          continue;
        spanned = true;
        absorb(record.label);
      }
      // The same number written differently: "1250.5" for "1.250,50".
      const number = Number(normalized);
      if (String(number) === normalized) {
        const info = this.originOfNumber(number);
        if (info.origin === "trusted" && !untrusted) return info;
        if (info.origin === "untrusted") {
          absorb({ trust: "untrusted", sources: info.sources });
        }
      }
    }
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
      hit !== undefined ||
      spanned ||
      (everyEntityKnown && consistsOf(normalized, entities));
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
