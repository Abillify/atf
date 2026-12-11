// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Deterministic repair of hallucinated tool names (task: bench drift 2026-12).
 *
 * Observed failure: the model emits a tool call whose SUFFIX is correct but
 * whose PREFIX is garbled (`crmx__get_record` instead of
 * `crm__get_record`). The AI SDK then throws `NoSuchToolError`; without
 * a `repairToolCall` hook the call becomes an invalid tool-call part, which is
 * never executed and never answered — the step ends in
 * `AI_MissingToolResultsError`, the whole attempt is retried, and the model
 * repeats the same typo until the candidate chain is exhausted
 * ("Werkzeuge nicht verfügbar").
 *
 * A name repair is safe here because it is purely syntactic: the tool set is
 * engine-owned, the repair only ever rewrites the NAME to an existing
 * candidate, and the arguments are replayed through the target tool's input
 * schema by the SDK (`doParseToolCall` on the repaired call). Ambiguous
 * matches (several candidates share the suffix) are NOT repaired — the
 * original error surfaces instead, keeping the old behaviour.
 */

/** Lowercase and drop everything that is not a letter or digit. */
export function normalizeToolName(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/**
 * Part after the LAST namespace separator (`__`, `:` or `/`). Names without a
 * separator return themselves.
 */
function toolNameSuffix(name: string): string {
  const idx = Math.max(
    name.lastIndexOf("__"),
    name.lastIndexOf(":"),
    name.lastIndexOf("/"),
  );
  return idx >= 0 ? name.slice(idx + 1) : name;
}

/**
 * Levenshtein distance, capped: returns `max + 1` as soon as the distance is
 * known to exceed `max` (keeps the fuzzy pass cheap on large tool sets).
 */
function levenshteinCapped(a: string, b: string, max: number): number {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const curr = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      const v = Math.min(prev[j] + 1, curr[j - 1] + 1, prev[j - 1] + cost);
      curr.push(v);
      if (v < rowMin) rowMin = v;
    }
    if (rowMin > max) return max + 1;
    prev = curr;
  }
  return prev[b.length] ?? max + 1;
}

/** Maximum edit distance the fuzzy pass accepts (normalised names). */
const FUZZY_MAX_DISTANCE = 2;

/**
 * Returns the single candidate the hallucinated name unambiguously refers to,
 * or `undefined` when no unique repair exists.
 *
 * Strategy (first unique hit wins):
 *  1. exact match (defensive — the SDK only calls repair on unknown names);
 *  2. normalised full-name match (case/punctuation-insensitive);
 *  3. normalised suffix match after the last namespace separator — the
 *     observed drift keeps the suffix (`get_record`) and garbles the prefix
 *     (`crmx` vs `crm`), and dropping the prefix entirely
 *     (`get_record`) resolves through the same rule.
 *  4. fuzzy full-name match (edit distance ≤ 2 on the normalised names) —
 *     covers typos inside the suffix (`get_recrod`).
 *
 * Every step requires EXACTLY ONE candidate; ambiguity returns undefined.
 */
export function repairToolName(
  hallucinated: string,
  candidates: readonly string[],
): string | undefined {
  if (hallucinated === "" || candidates.length === 0) return undefined;
  if (candidates.includes(hallucinated)) return hallucinated;

  const norm = normalizeToolName(hallucinated);
  if (norm !== "") {
    const matches = candidates.filter((c) => normalizeToolName(c) === norm);
    if (matches.length === 1) return matches[0];
  }

  const suffix = normalizeToolName(toolNameSuffix(hallucinated));
  if (suffix !== "") {
    const matches = candidates.filter(
      (c) => normalizeToolName(toolNameSuffix(c)) === suffix,
    );
    if (matches.length === 1) return matches[0];
  }

  if (norm !== "") {
    const matches = candidates.filter(
      (c) =>
        levenshteinCapped(norm, normalizeToolName(c), FUZZY_MAX_DISTANCE) <=
        FUZZY_MAX_DISTANCE,
    );
    if (matches.length === 1) return matches[0];
  }

  return undefined;
}
