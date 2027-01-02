// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Outline's Markdown → Markdown that stands on its own outside the wiki.
 *
 * Outline stores root-relative links (`/doc/…`, `/api/attachments.redirect?id=…`),
 * mentions with a `mention://` target, `:::info` notices and lone backslashes
 * for empty lines. None of them mean anything to a reader of a search hit, so
 * links become absolute, mentions become text or a link, and the markers go.
 * Code, fenced or inline, is never touched, except for invisible control
 * characters: Extract refuses a whole page over a single one.
 */

/** An uploaded file a page refers to. */
export interface OutlineAttachment {
  id: string;
  /** File name as the page shows it, without Outline's size suffix. */
  name: string;
}

const UUID = "[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}";
const ATTACHMENT_PATH = new RegExp(`^/api/attachments\\.redirect\\?id=(${UUID})$`);
const MENTION = new RegExp(`^mention://[^/]+/(\\w+)/(${UUID})$`);
/** `[text](target "title")` or the image form; no nested brackets. */
const LINK = /(!?)\[([^\]\n]{0,2000})\]\(<?([^()\s<>]{1,4000})>?(?:[ \t]+"[^"\n]{0,500}")?\)/g;
const NOTICE = /^ {0,3}:{3,}[ \t]*\w*[ \t]*$/;
const TOGGLE = /^ {0,3}\+{3,}[ \t]*/;

/** The attachment id of a link target inside this wiki, if it is one. */
export function attachmentIdOf(target: string, origin: string): string | undefined {
  const path = target.startsWith(`${origin}/`) ? target.slice(origin.length) : target;
  return ATTACHMENT_PATH.exec(path)?.[1]?.toLowerCase();
}

/** A root-relative target as an absolute address; anything else unchanged. */
export function absoluteTarget(target: string, origin: string): string {
  return target.startsWith("/") && !target.startsWith("//") ? origin + target : target;
}

/** Apply `line` to every line outside fenced code. */
function mapProse(text: string, line: (value: string) => string): string {
  let fence: string | undefined;
  return text
    .split("\n")
    .map((value) => {
      const marker = /^ {0,3}(`{3,}|~{3,})/.exec(value)?.[1];
      if (fence !== undefined) {
        if (marker?.startsWith(fence) && /^[ \t]*[`~]+[ \t]*$/.test(value)) fence = undefined;
        return value;
      }
      if (marker !== undefined) {
        fence = marker;
        return value;
      }
      return line(value);
    })
    .join("\n");
}

/** Apply `prose` to the parts of a line outside inline code. */
function outsideInlineCode(line: string, prose: (value: string) => string): string {
  if (!line.includes("`")) return prose(line);
  // Split at code spans of one or two backticks; the odd parts are code.
  return line
    .split(/(``[^`]+``|`[^`]+`)/)
    .map((part, i) => (i % 2 === 1 ? part : prose(part)))
    .join("");
}

/** Rewrite every link and image of the prose; `null` keeps the original text. */
function mapLinks(
  text: string,
  rewrite: (link: { image: boolean; label: string; target: string }) => string | null,
): string {
  return mapProse(text, (line) =>
    outsideInlineCode(line, (part) =>
      part.replace(LINK, (whole, bang: string, label: string, target: string) =>
        rewrite({ image: bang === "!", label, target }) ?? whole,
      ),
    ),
  );
}

/**
 * Text without the control characters Extract refuses. They reach a page by
 * pasting; Word writes a manual line break as a vertical tab, which becomes a
 * space because a line break would split a heading or a table row.
 */
function withoutControls(text: string): string {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: control characters are what this removes
  return text.replace(/\x0b/g, " ").replace(/[\x00-\x08\x0e-\x1f]/g, "");
}

/** Ids of the wiki-hosted images of a page, in order, each once. */
export function imageIds(text: string, origin: string): string[] {
  const ids = new Set<string>();
  mapLinks(text, ({ image, target }) => {
    const id = image ? attachmentIdOf(target, origin) : undefined;
    if (id !== undefined) ids.add(id);
    return null;
  });
  return [...ids];
}

/** The files a page links to (not its images), each once. */
export function fileAttachments(text: string, origin: string): OutlineAttachment[] {
  const files = new Map<string, OutlineAttachment>();
  mapLinks(text, ({ image, label, target }) => {
    const id = image ? undefined : attachmentIdOf(target, origin);
    if (id !== undefined && !files.has(id)) {
      // Outline writes the size in bytes behind the name: `[plan.pdf 48945]`.
      const name = label.replace(/[ \t]+\d+$/, "").replace(/\\(.)/g, "$1").trim();
      if (name !== "") files.set(id, { id, name });
    }
    return null;
  });
  return [...files.values()];
}

/**
 * The page's text as it is uploaded. `embedded` maps an attachment id to the
 * `data:` address that replaces it; an image without one keeps an absolute link.
 */
export function toPortableMarkdown(
  text: string,
  origin: string,
  embedded: ReadonlyMap<string, string> = new Map(),
): string {
  const linked = mapLinks(withoutControls(text), ({ image, label, target }) => {
    const mention = MENTION.exec(target);
    if (mention !== null) {
      return mention[1] === "document" ? `[${label}](${origin}/doc/${mention[2]})` : label;
    }
    const id = attachmentIdOf(target, origin);
    if (image) {
      const data = id !== undefined ? embedded.get(id) : undefined;
      // Outline keeps size and alignment in the title; both are dropped.
      return `![${label}](${data ?? absoluteTarget(target, origin)})`;
    }
    const absolute = absoluteTarget(target, origin);
    return absolute === target ? null : `[${label}](${absolute})`;
  });
  return mapProse(linked, (line) => {
    if (/^[ \t]*\\[ \t]*$/.test(line) || NOTICE.test(line)) return "";
    return line.replace(TOGGLE, "");
  });
}
