// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Classifier JSON/XML extraction and fallback
 * (`src/graph/exec-json.ts`)
 *
 * Split out of `exec-runtime.ts` (T12.3); re-exported from there, so existing
 * importers are unchanged. Pure functions only, no engine state.
 */

import type { FlowNode, } from "../types/flow.js";

// ---------------------------------------------------------------------------
// Classifier JSON extraction + fallback
// ---------------------------------------------------------------------------

export function extractJsonFromText(
  text: string,
): Record<string, unknown> | null {
  const trimmed = text.trim();

  // 1. ```json ... ``` block
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  if (fenced?.[1]) {
    try {
      return JSON.parse(fenced[1].trim()) as Record<string, unknown>;
    } catch {
      /* fall through */
    }
  }

  // 2. First balanced { ... } span
  const start = trimmed.indexOf("{");
  if (start !== -1) {
    let depth = 0;
    for (let i = start; i < trimmed.length; i++) {
      if (trimmed[i] === "{") depth++;
      else if (trimmed[i] === "}") {
        depth--;
        if (depth === 0) {
          try {
            return JSON.parse(trimmed.slice(start, i + 1)) as Record<
              string,
              unknown
            >;
          } catch {
            break;
          }
        }
      }
    }
  }

  // 3. Entire text
  try {
    return JSON.parse(trimmed) as Record<string, unknown>;
  } catch {
    return null;
  }
}

/**
 * Builds a safe fallback classification when the classifier LLM fails or returns
 * unparseable output. Reads `node.config.fallback` — an object that is used as
 * the classification, with `classifierSchema.classKey` providing the label.
 * Returns undefined when no fallback is configured (caller then errors).
 */
export function buildFallbackClassification(
  node: FlowNode,
  schema: { classKey: string },
): { classification: Record<string, unknown>; label: string } | undefined {
  const cfg = (node.config ?? {}) as { fallback?: unknown };
  const fb = cfg.fallback;
  if (fb === null || typeof fb !== "object") return undefined;
  const classification = fb as Record<string, unknown>;
  const rawLabel = classification[schema.classKey];
  const label =
    typeof rawLabel === "string" ? rawLabel : String(rawLabel ?? "");
  if (label.length === 0) return undefined;
  return { classification, label };
}

// ---------------------------------------------------------------------------
// Classifier XML extraction + schema hint
// ---------------------------------------------------------------------------

/**
 * Extracts a flat key-value object from XML text. Designed for the classifier
 * node's structured output when `config.responseFormat` is `"xml"`.
 *
 * Parsing strategy (in order):
 *   1. Strip any ```xml … ``` fenced code block wrapper.
 *   2. Find the first XML-like root element (`<response>…</response>` or any
 *      single root tag).
 *   3. Extract each direct child element as a key-value pair.
 *   4. Coerce values using the JSON schema's `properties` type hints:
 *      - `type: "boolean"` → `true` / `false`
 *      - `type: "number"` / `type: "integer"` → `parseFloat`
 *      - everything else → string (trimmed)
 *
 * Falls back to `extractJsonFromText` if the text looks like JSON (starts with
 * `{`) — models sometimes ignore the XML instruction and emit JSON anyway.
 */
export function extractXmlToJson(
  text: string,
  schema: Record<string, unknown>,
): Record<string, unknown> | null {
  let trimmed = text.trim();

  // Unwrap fenced code block if present (```xml ... ``` or ``` ... ```)
  const fenced = trimmed.match(/```(?:xml)?\s*([\s\S]*?)```/);
  if (fenced?.[1]) {
    trimmed = fenced[1].trim();
  }

  // Fallback: if the model emitted JSON despite being asked for XML, handle it.
  if (trimmed.startsWith("{")) {
    return extractJsonFromText(trimmed);
  }

  // Find root element content — accept any single root tag name.
  const rootMatch = trimmed.match(/^<(\w+)>([\s\S]*)<\/\1>\s*$/);
  const inner = rootMatch?.[2] ?? trimmed;

  // Extract child tags: <key>value</key>
  const tagPattern = /<(\w+)>([\s\S]*?)<\/\1>/g;
  const result: Record<string, unknown> = {};
  let found = false;

  // Resolve property types from the JSON schema for coercion.
  const properties =
    (schema.properties as Record<string, { type?: string }> | undefined) ?? {};

  for (const match of inner.matchAll(tagPattern)) {
    found = true;
    const [, key = "", rawTag = ""] = match;
    const rawValue = rawTag.trim();
    const propType = properties[key]?.type;

    if (propType === "boolean") {
      result[key] = rawValue.toLowerCase() === "true";
    } else if (propType === "number" || propType === "integer") {
      const num = parseFloat(rawValue);
      result[key] = Number.isFinite(num) ? num : rawValue;
    } else {
      result[key] = rawValue;
    }
  }

  return found ? result : null;
}

/**
 * Generates an XML schema hint prompt section from a JSON schema. The hint
 * instructs the model to respond with an XML document and provides a concrete
 * example showing the expected tag structure and allowed values.
 *
 * Example output:
 * ```
 * Respond with ONLY a valid XML document, no markdown, no explanation.
 * Use this exact structure:
 * <response>
 *   <category>OPTION_A|OPTION_B|OPTION_C</category>
 *   <needsDetail>true|false</needsDetail>
 * </response>
 * ```
 */
export function buildXmlSchemaHint(schema: Record<string, unknown>): string {
  const properties =
    (schema.properties as
      | Record<string, Record<string, unknown>>
      | undefined) ?? {};
  const required = (schema.required as string[] | undefined) ?? [];

  const lines: string[] = [];
  lines.push(
    "\nRespond with ONLY a valid XML document wrapped in <response> tags. No markdown, no explanation.",
  );
  lines.push("Use this exact structure:");
  lines.push("<response>");

  for (const [key, prop] of Object.entries(properties)) {
    const isRequired = required.includes(key);
    const type = prop.type as string | undefined;
    const enumValues = prop.enum as unknown[] | undefined;
    const desc = prop.description as string | undefined;

    let valueHint: string;
    if (enumValues !== undefined) {
      // Show allowed values separated by |
      valueHint = enumValues
        .map((v) => (v === "" ? "(empty string)" : String(v)))
        .join("|");
    } else if (type === "boolean") {
      valueHint = "true|false";
    } else if (type === "string") {
      valueHint = desc ? `string: ${desc}` : "string";
    } else {
      valueHint = type ?? "value";
    }

    const optionalMarker = isRequired ? "" : " (optional)";
    lines.push(`  <${key}>${valueHint}</${key}>${optionalMarker}`);
  }

  lines.push("</response>");
  return lines.join("\n");
}
