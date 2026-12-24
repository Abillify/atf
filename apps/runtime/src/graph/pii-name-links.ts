// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Which names mean the same person (`src/graph/pii-name-links.ts`, ADR 0036)
 *
 * With the vault on, "Müller" in a question and "Hans Müller" in a list are two
 * unrelated placeholders, and the model cannot find the one in the other. The
 * Runtime knows both values, so it compares them here and tells the model only
 * which placeholders belong together. No part of a name leaves the Runtime.
 *
 * This says "may be the same person", never "is": several people can share a
 * name, and then all of them are listed and the user has to choose.
 */

/** A name and the placeholder that stands for it. */
export interface NamedPlaceholder {
  value: string;
  placeholder: string;
}

/** The names of a question, and for each the names it may stand for. */
export interface NameLink {
  asked: string;
  found: string[];
}

/** More matches than this for one name do not help the model to choose. */
const MAX_FOUND = 20;
const MAX_LINKS = 20;

const FOLD: Record<string, string> = { ä: "ae", ö: "oe", ü: "ue", ß: "ss", ø: "o", æ: "ae", ł: "l" };

/** The words of a name, without case, accents, order or initials. */
export function nameWords(name: string): ReadonlySet<string> {
  const folded = name
    .normalize("NFC")
    .toLowerCase()
    .replace(/[äöüßøæł]/g, (c) => FOLD[c] ?? c)
    .normalize("NFD")
    .replace(/\p{M}/gu, "");
  return new Set(folded.split(/[^\p{L}\p{N}]+/u).filter((word) => word.length > 1));
}

function contains(all: ReadonlySet<string>, part: ReadonlySet<string>): boolean {
  if (part.size === 0) return false;
  for (const word of part) if (!all.has(word)) return false;
  return true;
}

/** Links each asked name to the found names that contain it or that it contains. */
export function linkNames(
  asked: readonly NamedPlaceholder[],
  found: readonly NamedPlaceholder[],
): NameLink[] {
  const candidates = found.map((entry) => ({ ...entry, words: nameWords(entry.value) }));
  const links: NameLink[] = [];
  for (const { value, placeholder } of asked) {
    const words = nameWords(value);
    const matches = candidates
      .filter((c) => c.placeholder !== placeholder && (contains(c.words, words) || contains(words, c.words)))
      .map((c) => c.placeholder);
    if (matches.length > 0 && matches.length <= MAX_FOUND) {
      links.push({ asked: placeholder, found: matches });
    }
    if (links.length === MAX_LINKS) break;
  }
  return links;
}

/** What the model reads about the links, or `undefined` when there are none. */
export function nameLinkNote(links: readonly NameLink[]): string | undefined {
  if (links.length === 0) return undefined;
  return [
    "[Privacy placeholders] Names above that may be the same person as a name in the conversation:",
    ...links.map(({ asked, found }) =>
      found.length === 1
        ? `- ${asked} matches ${found[0]}`
        : `- ${asked} matches ${found.length} people: ${found.join(", ")}. Ask the user which one is meant.`,
    ),
  ].join("\n");
}
