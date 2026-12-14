// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Minimal YAML-subset parser (`src/yaml.ts`)
 *
 * The deployment manifest needs a small, predictable slice of YAML — nested
 * maps, scalars, block sequences (including sequences of maps) and flow
 * maps/lists on one line — and nothing else. ADR 0065 decided against a YAML
 * dependency at the workspace root: the manifest is machine-generated input,
 * so the parser's limits are a feature. Anything outside the subset (anchors,
 * aliases, multi-line scalars, tags, tabs in indentation) fails with a clear
 * error naming the line, instead of parsing wrongly.
 *
 * Supported:
 *   - block mappings with consistent indentation (spaces only);
 *   - block sequences (`- item`), including `- key: value` starting a map
 *     whose further keys align under the first;
 *   - flow collections on a single line: `{a: 1, b: [x, y]}`;
 *   - single- and double-quoted scalars (double quotes honour `\\` escapes,
 *     single quotes honour `''`);
 *   - plain scalars: `true`/`false`/`null`/`~` (case-insensitive), integers
 *     and decimals, everything else a string;
 *   - `#` comments (whole line, or after whitespace outside quotes).
 *
 * Deterministic by construction: same input, same object, no randomness.
 */

export type YamlValue =
  | string
  | number
  | boolean
  | null
  | YamlValue[]
  | { [key: string]: YamlValue };

/** A parse failure that always names the offending line (1-based). */
export class YamlError extends Error {
  constructor(
    message: string,
    readonly line: number,
  ) {
    super(`line ${line}: ${message}`);
    this.name = "YamlError";
  }
}

interface Line {
  /** Number of leading spaces. */
  indent: number;
  /** Content after the indentation, comments stripped, right-trimmed. */
  text: string;
  /** 1-based line number for error messages. */
  number: number;
}

/**
 * Strip a `#` comment from a line: only when `#` starts the line or follows
 * whitespace, and only outside quotes. Returns the content and whether the
 * line opened an unterminated quote (which the subset does not support).
 */
function stripComment(text: string): { content: string; quoteOpen: boolean } {
  let content = "";
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      content += ch;
      if (ch === "\\") {
        // Keep the escaped character verbatim; it can never close the quote.
        i++;
        if (i < text.length) content += text[i];
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      content += ch;
      continue;
    }
    if (ch === "#" && (i === 0 || /\s/.test(text[i - 1] ?? " "))) {
      return { content: content.trimEnd(), quoteOpen: false };
    }
    content += ch;
  }
  return { content: content.trimEnd(), quoteOpen: quote !== null };
}

function toLines(source: string): Line[] {
  const lines: Line[] = [];
  const raw = source.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const text = raw[i] ?? "";
    const leading = text.slice(0, text.length - text.trimStart().length);
    if (leading.includes("\t")) {
      throw new YamlError("tab in indentation — use spaces", i + 1);
    }
    if (text.trim() === "") continue;
    const { content, quoteOpen } = stripComment(text.trimStart());
    if (quoteOpen) {
      throw new YamlError("unterminated quoted scalar", i + 1);
    }
    if (content === "") continue;
    lines.push({ indent: leading.length, text: content, number: i + 1 });
  }
  return lines;
}

/** Try to split a mapping line at the first `: ` or trailing `:`; null if not a mapping. */
function trySplitKey(text: string): { key: string; value: string } | null {
  let quote: string | null = null;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i] ?? "";
    if (quote) {
      if (ch === "\\") i++;
      else if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ":" && (i === text.length - 1 || text[i + 1] === " ")) {
      const key = text.slice(0, i).trim();
      const value = text.slice(i + 1).trim();
      return { key, value };
    }
  }
  return null;
}

/** Split a mapping line into key and raw value at the first `: ` or trailing `:`. */
function splitKey(text: string, line: number): { key: string; value: string } {
  const split = trySplitKey(text);
  if (!split) throw new YamlError(`expected "key: value", got "${text}"`, line);
  if (split.key === "") throw new YamlError("empty mapping key", line);
  return { key: unquoteKey(split.key, line), value: split.value };
}

function unquoteKey(key: string, line: number): string {
  if (key.startsWith('"') || key.startsWith("'")) {
    const parsed = parseQuoted(key, line);
    if (typeof parsed !== "string") throw new YamlError("mapping key must be a string", line);
    return parsed;
  }
  return key;
}

function parseQuoted(text: string, line: number): string {
  const quote = text[0] ?? "";
  if ((quote !== '"' && quote !== "'") || !text.endsWith(quote) || text.length < 2) {
    throw new YamlError(`malformed quoted scalar "${text}"`, line);
  }
  const inner = text.slice(1, -1);
  if (quote === "'") {
    // Single quotes only escape by doubling: '' inside the scalar is one quote.
    let out = "";
    for (let i = 0; i < inner.length; i++) {
      const ch = inner[i] ?? "";
      if (ch !== "'") {
        out += ch;
        continue;
      }
      if (inner[i + 1] === "'") {
        out += "'";
        i++;
        continue;
      }
      throw new YamlError(`malformed single-quoted scalar "${text}"`, line);
    }
    return out;
  }
  let out = "";
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i] ?? "";
    if (ch !== "\\") {
      out += ch;
      continue;
    }
    i++;
    const esc = inner[i] ?? "";
    switch (esc) {
      case "n":
        out += "\n";
        break;
      case "t":
        out += "\t";
        break;
      case '"':
        out += '"';
        break;
      case "\\":
        out += "\\";
        break;
      default:
        throw new YamlError(`unsupported escape "\\${esc}"`, line);
    }
  }
  return out;
}

const NUMBER_RE = /^-?\d+(\.\d+)?$/;

/** Parse a plain (unquoted, non-flow) scalar. */
function parsePlainScalar(text: string): string | number | boolean | null {
  const lower = text.toLowerCase();
  if (lower === "true") return true;
  if (lower === "false") return false;
  if (lower === "null" || lower === "~") return null;
  if (NUMBER_RE.test(text)) return Number(text);
  return text;
}

// ---------------------------------------------------------------------------
// Flow collections ({a: 1, b: [x]}) — single-line recursive descent
// ---------------------------------------------------------------------------

class FlowReader {
  private pos = 0;
  constructor(
    private readonly s: string,
    private readonly line: number,
  ) {}

  parse(): YamlValue {
    this.skipSpaces();
    const value = this.parseNode();
    this.skipSpaces();
    if (this.pos < this.s.length) {
      throw new YamlError(`unexpected "${this.s[this.pos]}" in flow value`, this.line);
    }
    return value;
  }

  private skipSpaces(): void {
    while (this.pos < this.s.length && /\s/.test(this.s[this.pos] ?? "")) this.pos++;
  }

  private parseNode(): YamlValue {
    this.skipSpaces();
    const ch = this.s[this.pos];
    if (ch === "{") return this.parseMap();
    if (ch === "[") return this.parseSeq();
    return this.parseScalar();
  }

  private parseMap(): { [key: string]: YamlValue } {
    this.pos++; // consume '{'
    const out: { [key: string]: YamlValue } = {};
    this.skipSpaces();
    if (this.s[this.pos] === "}") {
      this.pos++;
      return out;
    }
    for (;;) {
      this.skipSpaces();
      const key = this.parseFlowKey();
      this.skipSpaces();
      if (this.s[this.pos] === ":") {
        this.pos++;
        out[key] = this.parseNode();
      } else {
        out[key] = null;
      }
      this.skipSpaces();
      const next = this.s[this.pos];
      if (next === ",") {
        this.pos++;
        continue;
      }
      if (next === "}") {
        this.pos++;
        return out;
      }
      throw new YamlError(`expected "," or "}}" in flow map, got "${next ?? "end of line"}"`, this.line);
    }
  }

  private parseSeq(): YamlValue[] {
    this.pos++; // consume '['
    const out: YamlValue[] = [];
    this.skipSpaces();
    if (this.s[this.pos] === "]") {
      this.pos++;
      return out;
    }
    for (;;) {
      out.push(this.parseNode());
      this.skipSpaces();
      const next = this.s[this.pos];
      if (next === ",") {
        this.pos++;
        continue;
      }
      if (next === "]") {
        this.pos++;
        return out;
      }
      throw new YamlError(`expected "," or "]" in flow list, got "${next ?? "end of line"}"`, this.line);
    }
  }

  /** A flow key is a scalar terminated by `:`; a flow scalar by `,` `}` `]`. */
  private parseFlowKey(): string {
    const raw = this.readUntil([":", ",", "}", "]"]);
    const value = this.scalarFromRaw(raw);
    if (typeof value !== "string") {
      throw new YamlError(`flow map key must be a string, got ${raw}`, this.line);
    }
    return value;
  }

  private parseScalar(): string | number | boolean | null {
    return this.scalarFromRaw(this.readUntil([",", "}", "]"]));
  }

  private readUntil(terminators: string[]): string {
    const start = this.pos;
    let quote: string | null = null;
    while (this.pos < this.s.length) {
      const ch = this.s[this.pos] ?? "";
      if (quote) {
        if (ch === "\\") this.pos++;
        else if (ch === quote) quote = null;
        this.pos++;
        continue;
      }
      if (ch === '"' || ch === "'") {
        quote = ch;
        this.pos++;
        continue;
      }
      if (terminators.includes(ch)) break;
      this.pos++;
    }
    const raw = this.s.slice(start, this.pos).trim();
    if (raw === "") throw new YamlError("empty scalar in flow collection", this.line);
    return raw;
  }

  private scalarFromRaw(raw: string): string | number | boolean | null {
    if (raw.startsWith('"') || raw.startsWith("'")) return parseQuoted(raw, this.line);
    if (/[{[]/.test(raw[0] ?? "")) {
      throw new YamlError(`unexpected "${raw[0]}" inside flow scalar "${raw}"`, this.line);
    }
    return parsePlainScalar(raw);
  }
}

function parseValueText(text: string, line: number): YamlValue {
  if (text.startsWith("{") || text.startsWith("[")) {
    return new FlowReader(text, line).parse();
  }
  if (text.startsWith('"') || text.startsWith("'")) return parseQuoted(text, line);
  if (text.includes(": ")) {
    // A plain scalar containing ": " would be a mapping in YAML; the subset
    // rejects it rather than guessing — quote the value instead.
    throw new YamlError(
      `plain scalar contains ": " — quote it or use a nested mapping: "${text}"`,
      line,
    );
  }
  return parsePlainScalar(text);
}

// ---------------------------------------------------------------------------
// Block structure
// ---------------------------------------------------------------------------

function isDash(text: string): boolean {
  return text === "-" || text.startsWith("- ");
}

class BlockParser {
  private i = 0;
  constructor(private readonly lines: Line[]) {}

  parse(): YamlValue {
    if (this.lines.length === 0) return null;
    const first = this.lines[0] as Line;
    const value = this.parseBlock(first.indent);
    if (this.i < this.lines.length) {
      const bad = this.lines[this.i] as Line;
      throw new YamlError(
        `unexpected indentation ${bad.indent} — blocks must align consistently`,
        bad.number,
      );
    }
    return value;
  }

  private parseBlock(indent: number): YamlValue {
    const line = this.lines[this.i] as Line;
    if (line.indent < indent) {
      throw new YamlError("expected a deeper block", line.number);
    }
    return isDash(line.text) ? this.parseSeq(indent) : this.parseMap(indent);
  }

  private parseSeq(indent: number): YamlValue[] {
    const items: YamlValue[] = [];
    while (this.i < this.lines.length) {
      const line = this.lines[this.i] as Line;
      if (line.indent !== indent || !isDash(line.text)) break;
      const afterDash = line.text.slice(1);
      const gap = afterDash.length - afterDash.trimStart().length;
      const content = afterDash.trimStart();
      if (content === "") {
        this.i++;
        const next = this.lines[this.i];
        if (next && next.indent > indent) {
          items.push(this.parseBlock(next.indent));
        } else {
          items.push(null);
        }
        continue;
      }
      // A scalar entry (`- a`, `- 3`) is not a mapping — take it as-is.
      if (!trySplitKey(content)) {
        this.i++;
        items.push(parseValueText(content, line.number));
        continue;
      }
      // Rewrite the dash line into a plain line at the content column so a
      // `- key: value` entry becomes a mapping whose further keys align.
      const entryIndent = indent + 1 + gap;
      this.lines[this.i] = { indent: entryIndent, text: content, number: line.number };
      items.push(this.parseBlock(entryIndent));
    }
    return items;
  }

  private parseMap(indent: number): { [key: string]: YamlValue } {
    const out: { [key: string]: YamlValue } = {};
    while (this.i < this.lines.length) {
      const line = this.lines[this.i] as Line;
      if (line.indent < indent) break;
      if (line.indent > indent) {
        throw new YamlError(`unexpected indentation ${line.indent}`, line.number);
      }
      if (isDash(line.text)) break;
      const { key, value } = splitKey(line.text, line.number);
      if (Object.hasOwn(out, key)) {
        throw new YamlError(`duplicate key "${key}"`, line.number);
      }
      if (value === "") {
        this.i++;
        const next = this.lines[this.i];
        if (next && next.indent > indent && !isDash(next.text)) {
          out[key] = this.parseBlock(next.indent);
        } else if (next && next.indent > indent) {
          out[key] = this.parseSeq(next.indent);
        } else if (next && next.indent === indent && isDash(next.text)) {
          // YAML allows a block sequence at the same indentation as its key.
          out[key] = this.parseSeq(indent);
        } else {
          out[key] = null;
        }
        continue;
      }
      out[key] = parseValueText(value, line.number);
      this.i++;
    }
    return out;
  }
}

/**
 * Parse a document in the YAML subset described at the top of this file.
 * Throws `YamlError` (with the line number) for anything outside the subset.
 */
export function parseYamlSubset(source: string): YamlValue {
  return new BlockParser(toLines(source)).parse();
}
