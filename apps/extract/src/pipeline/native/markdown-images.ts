// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * pipeline/native/markdown-images.ts
 *
 * Takes the images a Markdown file carries in itself (`data:image/…;base64,…`)
 * out of the text and leaves a figure placeholder where each one stood. Both
 * forms are read: inline `![alt](data:…)` and the reference form `![alt][id]`
 * with `[id]: <data:…>`, which word processors export.
 *
 * The encoded bytes never stay in the text, whatever becomes of the image: they
 * would be indexed as words. Images in code blocks are left as written.
 */

/** Images read from one file; the rest keep their alt text only. */
export const MAX_EMBEDDED_IMAGES = 300;
/** One image, decoded. Search stores assets up to 20 MiB. */
export const MAX_EMBEDDED_IMAGE_BYTES = 20 * 1024 * 1024;

/** An image found in the file, in reading order. */
export interface EmbeddedImage {
  /** The id its placeholder carries. */
  placeholder: string;
  alt: string;
  buffer: Uint8Array;
  mimeType: string;
}

/** The start of an inline image; the payload is found by search, not by regex. */
const INLINE = /!\[([^\]\n]{0,2000})\]\(<?data:([^,)\s]{0,200}),/gi;
const REFERENCE = /!\[([^\]\n]{0,2000})\]\[([^\]\n]{0,200})\]/g;
const DEFINITION = /^ {0,3}\[([^\]\n]{1,200})\]:[ \t]*<?data:([^,\s]{0,200}),/i;

interface Payload {
  buffer: Uint8Array;
  mimeType: string;
}

/** The type by signature; what the address declares is not trusted. */
function imageMimeType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const head = bytes.subarray(0, 12).toString("latin1");
  if (head.startsWith("GIF8")) return "image/gif";
  if (head.startsWith("RIFF") && head.endsWith("WEBP")) return "image/webp";
  return undefined;
}

function decode(header: string, encoded: string): Payload | undefined {
  if (!/;base64$/i.test(header) || encoded.length > MAX_EMBEDDED_IMAGE_BYTES * 1.4) return undefined;
  const bytes = Buffer.from(encoded, "base64");
  const mimeType = imageMimeType(bytes);
  if (mimeType === undefined || bytes.length > MAX_EMBEDDED_IMAGE_BYTES) return undefined;
  return { buffer: new Uint8Array(bytes), mimeType };
}

/** Line by line with the fence state: `code` lines are never interpreted. */
function* proseLines(text: string): Generator<{ line: string; code: boolean }> {
  let fence: string | undefined;
  for (const line of text.split("\n")) {
    const marker = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (fence !== undefined) {
      if (marker?.startsWith(fence) && /^[ \t]*[`~]+[ \t]*$/.test(line)) fence = undefined;
      yield { line, code: true };
    } else {
      if (marker !== undefined) fence = marker;
      yield { line, code: marker !== undefined };
    }
  }
}

export function extractEmbeddedImages(source: string): { text: string; images: EmbeddedImage[]; skipped: number } {
  if (!/data:/i.test(source)) return { text: source, images: [], skipped: 0 };
  // A word the file does not contain, so no written text reads as a placeholder.
  let token = "embedded";
  while (source.includes(`figure_${token}`)) token += "x";

  const definitions = new Map<string, Payload | null>();
  for (const { line, code } of proseLines(source)) {
    const match = code ? null : DEFINITION.exec(line);
    if (match === null) continue;
    const encoded = /^[^>\s"]*/.exec(line.slice(match[0].length))?.[0] ?? "";
    definitions.set((match[1] ?? "").trim().toLowerCase(), decode(match[2] ?? "", encoded) ?? null);
  }

  const images: EmbeddedImage[] = [];
  let skipped = 0;
  /** Registers an image; the placeholder, or the alt text when it is unusable. */
  const take = (alt: string, payload: Payload | null | undefined): { id?: string; alt: string } => {
    if (!payload || images.length >= MAX_EMBEDDED_IMAGES) {
      skipped += 1;
      return { alt };
    }
    const placeholder = `${token}${images.length + 1}`;
    images.push({ placeholder, alt: alt.trim(), ...payload });
    return { id: placeholder, alt };
  };

  const out: string[] = [];
  /** Figures of a table, put behind it: inside they would cut it apart. */
  let afterTable: string[] = [];
  let htmlTable = false;
  const flush = (): void => {
    for (const id of afterTable) out.push("", `![figure_${id}]`, "");
    afterTable = [];
  };
  for (const { line, code } of proseLines(source)) {
    if (!code && DEFINITION.test(line)) continue;
    const pipeRow = !code && /^[ \t]*\|/.test(line);
    const inTable = pipeRow || htmlTable || (!code && /<table\b/i.test(line));
    if (!inTable) flush();
    if (code) {
      out.push(line);
      continue;
    }
    // In a heading, a list item or a quote the figure follows the line.
    const keepLine = inTable || /^[ \t]*(?:#{1,6}[ \t]|[-*+•][ \t]|\d{1,3}[.)][ \t]|>)/.test(line);
    const own: string[] = [];
    const place = (image: { id?: string; alt: string }): string => {
      if (image.id === undefined) return image.alt;
      if (!keepLine) return `![figure_${image.id}]`;
      own.push(image.id);
      return image.alt;
    };
    let rest = "";
    let cursor = 0;
    INLINE.lastIndex = 0;
    for (let match = INLINE.exec(line); match !== null; match = INLINE.exec(line)) {
      const start = match.index + match[0].length;
      const end = line.indexOf(")", start);
      if (end < 0) {
        // Never closed: cut the payload, keep what was written before it.
        rest += line.slice(cursor, match.index) + place(take(match[1] ?? "", undefined));
        cursor = line.length;
        break;
      }
      const encoded = /^[^>\s"]*/.exec(line.slice(start, end))?.[0] ?? "";
      rest += line.slice(cursor, match.index) + place(take(match[1] ?? "", decode(match[2] ?? "", encoded)));
      cursor = end + 1;
      INLINE.lastIndex = cursor;
    }
    rest += line.slice(cursor);
    if (definitions.size > 0) {
      rest = rest.replace(REFERENCE, (whole, alt: string, id: string) => {
        const payload = definitions.get((id.trim() || alt.trim()).toLowerCase());
        return payload === undefined ? whole : place(take(alt, payload));
      });
    }
    out.push(rest);
    if (/<table\b/i.test(line)) htmlTable = true;
    if (/<\/table>/i.test(line)) htmlTable = false;
    if (inTable) afterTable.push(...own);
    else for (const id of own) out.push(`![figure_${id}]`);
  }
  flush();
  return { text: out.join("\n"), images, skipped };
}
