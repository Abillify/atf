// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Header and job-body construction (requirements 1.8, 8.1, 8.3, 8.4, 8.5).
 *
 * `buildIngestHeaders` produces the `X-…` headers for `POST /v1/ingest`;
 * `toJobRequest` maps the SAME values onto the `jobRequestSchema` body of
 * `POST /v2/jobs` (the resumable path, 8.5). Non-ASCII values use the
 * `base64:` convention that Extract's `readHeader`/`readListHeader`
 * (`header-utils.ts`) decodes — the very encoder Search uses via
 * `encodeHeaderValue` from `@atf/extract-contract/v1`, so a header written
 * here round-trips through Extract unchanged (Property 20).
 */

import { createHash } from "node:crypto";
import { encodeHeaderValue } from "@atf/extract-contract/v1";
import type { JobRequest } from "@atf/extract-contract/v2";
import { effectiveCollection } from "../config/validate.js";
import type { OutpostConfig, SourceConfig } from "../config/schema.js";
import { deriveReference } from "./reference.js";
import type { SourceItem } from "../sources/types.js";

/** `jobRequestSchema` caps title/filename at 500 and link at 2000 characters. */
const MAX_TITLE_LENGTH = 500;
const MAX_LINK_LENGTH = 2000;
/** `jobRequestSchema`: at most 100 tags of 200 characters, version up to 200. */
const MAX_TAGS = 100;
const MAX_TAG_LENGTH = 200;
const MAX_VERSION_LENGTH = 200;

/**
 * Normalize a comma-list value the way Extract's `readListHeader` reads it
 * (trim each entry, drop empties) — so the decoded header equals what was
 * sent and the round-trip is stable.
 */
function normalizeList(values: readonly string[] | undefined): string[] {
  return (values ?? []).map((value) => value.trim()).filter((value) => value !== "");
}

function truncate(value: string, max: number): string {
  return value.length > max ? value.slice(0, max) : value;
}

/** The document attributes of one item as they go to Extract. */
export interface EffectiveAttributes {
  title: string;
  tags: string[];
  metadata: Record<string, string>;
  version?: string;
}

/** An adapter's tag; a comma would split it in the `X-Tags` list header. */
function itemTag(tag: string): string {
  return truncate(tag.replace(/[\s,]+/g, " ").trim(), MAX_TAG_LENGTH).trim();
}

/**
 * The effective attributes of one item: the adapter's title, else the file
 * name; the source's tags followed by the item's own; the source's metadata
 * overlaid by the item's; the item's version when it has one.
 */
export function effectiveAttributes(item: SourceItem, src: SourceConfig): EffectiveAttributes {
  const tags = normalizeList(src.tags);
  if (item.tags !== undefined) {
    for (const tag of normalizeList(item.tags.map(itemTag))) {
      if (tags.length < MAX_TAGS && !tags.includes(tag)) tags.push(tag);
    }
  }
  const title = item.title?.trim() ?? "";
  const version = truncate(item.version?.trim() ?? "", MAX_VERSION_LENGTH).trim();
  return {
    title: truncate(title !== "" ? title : item.name, MAX_TITLE_LENGTH),
    tags,
    metadata: { ...src.metadata, ...item.metadata },
    ...(version !== "" ? { version } : {}),
  };
}

/**
 * Digest of the attributes the ADAPTER supplied, or `undefined` when it
 * supplied none. Stored in the Sync_State so that a page whose tags or title
 * changed without its text is sent again. The link counts only next to one of
 * the other attributes: on its own it yields no digest, so adapters that
 * supply just a link behave as before. The source's configured tags and
 * metadata are left out on purpose: editing them must not re-extract a whole
 * source. Key and tag order do not matter.
 */
export function itemAttributesDigest(item: SourceItem): string | undefined {
  const { title, tags, metadata, version, link } = item;
  if (title === undefined && tags === undefined && metadata === undefined && version === undefined) {
    return undefined;
  }
  const byKey = ([a]: [string, string], [b]: [string, string]): number => (a < b ? -1 : a > b ? 1 : 0);
  return createHash("sha256")
    .update(
      JSON.stringify([
        title ?? null,
        [...(tags ?? [])].sort(),
        Object.entries(metadata ?? {}).sort(byKey),
        version ?? null,
        link ?? null,
      ]),
    )
    .digest("hex");
}

/** How one upload differs from the source's defaults. */
export interface UploadOptions {
  /**
   * Overrides the source's duplicate detection. `off` re-sends a document whose
   * attributes changed: with unchanged content, detection would find the copy
   * indexed earlier and skip the upload, attributes included.
   */
  dedup?: "off";
}

/** An access list as it goes to Extract — normalized, non-empty entries. */
export interface EffectiveAcl {
  allowedUsers: string[];
  allowedGroups: string[];
}

/**
 * The effective ACL of one item: an adapter-supplied `item.acl` wins over
 * the source's nested `acl`, which wins over the legacy flat
 * `allowedUsers`/`allowedGroups`. `undefined` means "no access list" — no
 * headers are sent and Extract applies its own defaults. An explicitly
 * empty list (e.g. `item.acl` with no entries) also yields `undefined`
 * WITHOUT falling through to the lower-precedence source lists.
 */
export function effectiveAcl(
  item: SourceItem,
  src: SourceConfig,
): EffectiveAcl | undefined {
  const pick = (
    users: readonly string[] | undefined,
    groups: readonly string[] | undefined,
  ): EffectiveAcl | undefined => {
    const allowedUsers = normalizeList(users);
    const allowedGroups = normalizeList(groups);
    if (allowedUsers.length === 0 && allowedGroups.length === 0) return undefined;
    return { allowedUsers, allowedGroups };
  };
  if (item.acl !== undefined) return pick(item.acl.allowedUsers, item.acl.allowedGroups);
  if (src.acl !== undefined) return pick(src.acl.users, src.acl.groups);
  return pick(src.allowedUsers, src.allowedGroups);
}

/**
 * Deterministic digest of an effective ACL — stored in the Sync_State so an
 * ACL change on an otherwise unchanged document triggers a re-upload. The
 * encoding is order-sensitive (Extract preserves list order) and covers both
 * lists in one string. `undefined` for "no ACL"; a missing state field means
 * "unknown (pre-ACL state)" and never forces a re-upload by itself.
 */
export function aclDigest(acl: EffectiveAcl | undefined): string | undefined {
  if (acl === undefined) return undefined;
  return createHash("sha256")
    .update(`users=${acl.allowedUsers.join("\n")}\ngroups=${acl.allowedGroups.join("\n")}`)
    .digest("hex");
}

/** Convenience: the digest of the effective ACL of one item. */
export function effectiveAclDigest(item: SourceItem, src: SourceConfig): string | undefined {
  return aclDigest(effectiveAcl(item, src));
}

/** The provenance label `"<type>:<sourceId>"` sent as `X-Source` (8.1). */
export function sourceLabel(src: SourceConfig): string {
  return `${src.type}:${src.id}`;
}

/**
 * RFC 3339 in UTC with a `Z` offset — the form Extract accepts in
 * `X-Source-Modified` and `sourceModifiedAt`.
 */
export function rfc3339Utc(date: Date): string {
  return date.toISOString();
}

/**
 * Headers for `POST /v1/ingest` (8.1, 8.3, 8.4). Always present:
 * `X-Reference`, `X-Collection` (effective per source, 1.8),
 * `X-Source-Modified` (RFC 3339 UTC), `X-Dedup` (per source, default
 * `auto`), `X-Title`, `X-Source`. Optional — only when configured / provided by
 * the item: `X-Tags`, `X-Metadata` (JSON), `X-Version`, `X-Allowed-Users`,
 * `X-Allowed-Groups`, `X-Link`.
 */
export function buildIngestHeaders(
  item: SourceItem,
  src: SourceConfig,
  cfg: OutpostConfig,
  options: UploadOptions = {},
): Record<string, string> {
  const { title, tags, metadata, version } = effectiveAttributes(item, src);
  const headers: Record<string, string> = {
    "x-reference": encodeHeaderValue(deriveReference(src.id, item.quellId)),
    "x-collection": effectiveCollection(src, cfg),
    "x-source-modified": rfc3339Utc(item.modified),
    "x-dedup": options.dedup ?? src.dedup ?? "auto",
    "x-title": encodeHeaderValue(title),
    "x-source": encodeHeaderValue(sourceLabel(src)),
  };
  if (version !== undefined) headers["x-version"] = encodeHeaderValue(version);
  if (tags.length > 0) headers["x-tags"] = encodeHeaderValue(tags.join(","));
  if (Object.keys(metadata).length > 0) {
    headers["x-metadata"] = encodeHeaderValue(JSON.stringify(metadata));
  }
  const acl = effectiveAcl(item, src);
  if (acl !== undefined) {
    if (acl.allowedUsers.length > 0) {
      headers["x-allowed-users"] = encodeHeaderValue(acl.allowedUsers.join(","));
    }
    if (acl.allowedGroups.length > 0) {
      headers["x-allowed-groups"] = encodeHeaderValue(acl.allowedGroups.join(","));
    }
  }
  if (item.link !== undefined && item.link !== "") {
    headers["x-link"] = encodeHeaderValue(truncate(item.link, MAX_LINK_LENGTH));
  }
  return headers;
}

/**
 * The `POST /v2/jobs` body for an already-uploaded source (8.5): the same
 * values as the ingest headers, with `sourceSha256` addressing the upload.
 * Validated by the caller against `jobRequestSchema` (`createJob` does).
 */
export function toJobRequest(
  item: SourceItem,
  src: SourceConfig,
  cfg: OutpostConfig,
  sha256: string,
  options: UploadOptions = {},
): JobRequest {
  const { title, tags, metadata, version } = effectiveAttributes(item, src);
  const acl = effectiveAcl(item, src);
  const request: JobRequest = {
    reference: deriveReference(src.id, item.quellId),
    sourceSha256: sha256,
    filename: truncate(item.name, MAX_TITLE_LENGTH),
    collection: effectiveCollection(src, cfg),
    sourceModifiedAt: rfc3339Utc(item.modified),
    dedup: options.dedup ?? src.dedup ?? "auto",
    title,
    sourceLabel: sourceLabel(src),
  };
  if (tags.length > 0) request.tags = tags;
  if (Object.keys(metadata).length > 0) request.metadata = metadata;
  if (version !== undefined) request.version = version;
  if (acl !== undefined) {
    if (acl.allowedUsers.length > 0) request.allowedUsers = [...acl.allowedUsers];
    if (acl.allowedGroups.length > 0) request.allowedGroups = [...acl.allowedGroups];
  }
  if (item.link !== undefined && item.link !== "") {
    request.link = truncate(item.link, MAX_LINK_LENGTH);
  }
  return request;
}
