// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Strict, runtime-local serialization for response-cache keys.
 *
 * `@atf/canonical-json` deliberately accepts JSON-safe values only. AI SDK
 * messages, however, can also contain URLs, binary data and provider-specific
 * references. Those values must never be silently stringified into a colliding
 * key. This module therefore fails closed: callers receive `undefined` and
 * disable caching for the request.
 */

import crypto from "node:crypto";

/**
 * Reads the own properties of a plain object without invoking getters. Hidden,
 * symbol-keyed and accessor properties are outside the cache-key domain.
 */
function plainObjectEntries(
  value: unknown,
): Array<[string, unknown]> | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return undefined;
  }
  const prototype = Object.getPrototypeOf(value) as object | null;
  if (prototype !== Object.prototype && prototype !== null) return undefined;

  const entries: Array<[string, unknown]> = [];
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return undefined;
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      return undefined;
    }
    entries.push([key, descriptor.value]);
  }
  return entries;
}

/**
 * Returns the values of a dense, ordinary array without invoking iterators or
 * getters. Holes, hidden properties, symbols and additional properties are
 * outside the cache-key domain.
 */
function denseArrayValues(value: unknown): unknown[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const length = value.length;
  if (!Number.isInteger(length) || length < 0) return undefined;

  const indexedKeys = new Set<string>();
  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== "string") return undefined;
    if (key === "length") continue;
    const index = Number(key);
    if (
      !Number.isInteger(index) ||
      index < 0 ||
      index >= length ||
      String(index) !== key ||
      indexedKeys.has(key)
    ) {
      return undefined;
    }
    indexedKeys.add(key);
  }
  if (indexedKeys.size !== length) return undefined;

  const values: unknown[] = [];
  for (let index = 0; index < length; index++) {
    const key = String(index);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (
      descriptor === undefined ||
      !descriptor.enumerable ||
      !("value" in descriptor)
    ) {
      return undefined;
    }
    values.push(descriptor.value);
  }
  return values;
}

/**
 * Canonical JSON for the deliberately small, JSON-safe domain used by cache
 * keys. Object keys are sorted, array order is retained, and no value is
 * coerced. In particular, `undefined`, non-finite numbers, class instances,
 * URLs, binary values and cycles are rejected rather than normalized away.
 */
export function serializeCacheValue(value: unknown): string | undefined {
  const active = new Set<object>();

  const encode = (current: unknown): string | undefined => {
    if (current === null) return "null";
    switch (typeof current) {
      case "string":
        return JSON.stringify(current);
      case "boolean":
        return current ? "true" : "false";
      case "number":
        if (!Number.isFinite(current)) return undefined;
        return Object.is(current, -0) ? "-0" : JSON.stringify(current);
      case "object":
        break;
      default:
        // undefined, bigint, function and symbol have no lossless JSON
        // representation in this key domain.
        return undefined;
    }

    if (current === null || typeof current !== "object") return undefined;
    if (active.has(current)) return undefined;
    if (Array.isArray(current)) {
      const values = denseArrayValues(current);
      if (values === undefined) return undefined;
      active.add(current);
      try {
        const items: string[] = [];
        for (const value of values) {
          const encoded = encode(value);
          if (encoded === undefined) return undefined;
          items.push(encoded);
        }
        return `[${items.join(",")}]`;
      } finally {
        active.delete(current);
      }
    }

    const entries = plainObjectEntries(current);
    if (entries === undefined) {
      // URL, Date, Buffer, typed arrays, ArrayBuffer, Map, Set, symbol-keyed
      // objects, hidden/accessor properties and provider class instances are
      // outside the supported domain.
      return undefined;
    }

    active.add(current);
    try {
      const members: string[] = [];
      for (const [key, member] of [...entries].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        const encoded = encode(member);
        if (encoded === undefined) return undefined;
        members.push(`${JSON.stringify(key)}:${encoded}`);
      }
      return `{${members.join(",")}}`;
    } finally {
      active.delete(current);
    }
  };

  try {
    return encode(value);
  } catch {
    // Proxies and getters can throw while their properties are inspected.
    // Such values are outside the cache-key domain and must disable caching.
    return undefined;
  }
}

/** SHA-256 of a strictly serialized value, or undefined when unsupported. */
export function hashCacheValue(value: unknown): string | undefined {
  const serialized = serializeCacheValue(value);
  if (serialized === undefined) return undefined;
  return crypto.createHash("sha256").update(serialized).digest("hex");
}

/** Strict equality for two values in the cache-key domain. */
export function cacheValuesEqual(a: unknown, b: unknown): boolean {
  const left = serializeCacheValue(a);
  const right = serializeCacheValue(b);
  return left !== undefined && left === right;
}

interface PlainTextMessage {
  role: "system" | "user" | "assistant" | "tool";
  parts: string[];
  structured: boolean;
}

const CACHE_TEXT_ROLES = new Set(["system", "user", "assistant", "tool"]);
const SEMANTIC_PARTS_TAG = "[text-parts]";
const SEMANTIC_STRING_TAG = "[text-string]";

/**
 * Accepts only the deliberately small message shape used by the caches:
 * `{role, content}` with string content or plain `{type: "text", text}` parts.
 * Extra message/part fields are rejected instead of being silently omitted
 * from a semantic key. This also keeps multimodal and provider-specific
 * messages out of both caches.
 */
function plainTextMessage(message: unknown): PlainTextMessage | undefined {
  const messageEntries = plainObjectEntries(message);
  if (messageEntries === undefined) return undefined;
  const messageRecord = Object.fromEntries(messageEntries);
  const keys = Object.keys(messageRecord);
  if (keys.some((key) => key !== "role" && key !== "content")) return undefined;
  if (
    !Object.hasOwn(messageRecord, "role") ||
    !Object.hasOwn(messageRecord, "content") ||
    typeof messageRecord.role !== "string" ||
    !CACHE_TEXT_ROLES.has(messageRecord.role)
  ) {
    return undefined;
  }

  const content = messageRecord.content;
  if (typeof content === "string") {
    return {
      role: messageRecord.role as PlainTextMessage["role"],
      parts: [content],
      structured: false,
    };
  }
  const contentValues = denseArrayValues(content);
  if (contentValues === undefined) return undefined;

  const parts: string[] = [];
  for (const rawPart of contentValues) {
    const partEntries = plainObjectEntries(rawPart);
    if (partEntries === undefined) return undefined;
    const part = Object.fromEntries(partEntries);
    const partKeys = Object.keys(part);
    if (partKeys.some((key) => key !== "type" && key !== "text")) {
      return undefined;
    }
    if (part.type !== "text" || typeof part.text !== "string") {
      return undefined;
    }
    parts.push(part.text);
  }
  return {
    role: messageRecord.role as PlainTextMessage["role"],
    parts,
    structured: true,
  };
}

/** True when every message is unambiguously textual and cache-safe. */
export function cacheableTextMessages(messages: unknown): boolean {
  try {
    const values = denseArrayValues(messages);
    if (values === undefined) return false;
    return values.every((message) => plainTextMessage(message) !== undefined);
  } catch {
    return false;
  }
}

/**
 * Text representation used only for semantic-cache embedding. Unlike the
 * monitoring-oriented `coreMessagesToText`, this returns undefined as soon as
 * a message contains anything other than plain text parts or carries extra
 * metadata that would not be represented by the embedding text.
 */
export function semanticTextForCache(message: unknown): string | undefined {
  try {
    const parsed = plainTextMessage(message);
    if (parsed === undefined) return undefined;

    // Keep the common string form readable for existing embedders. Structured
    // text parts use a tagged, JSON-encoded form so part boundaries cannot
    // collide with concatenated text. String forms that could collide with a
    // tag are escaped as well; the mapping is therefore injective for every
    // accepted message shape.
    if (!parsed.structured) {
      const content = parsed.parts[0] ?? "";
      if (
        content.startsWith(`${SEMANTIC_PARTS_TAG} `) ||
        content.startsWith(`${SEMANTIC_STRING_TAG} `)
      ) {
        return `${parsed.role}: ${SEMANTIC_STRING_TAG} ${JSON.stringify(content)}`;
      }
      return `${parsed.role}: ${content}`;
    }
    return `${parsed.role}: ${SEMANTIC_PARTS_TAG} ${JSON.stringify(parsed.parts)}`;
  } catch {
    return undefined;
  }
}
