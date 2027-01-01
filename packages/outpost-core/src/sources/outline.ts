// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Outline_Source (Outline wiki, API token).
 *
 * Every run lists all published pages of all collections, so a page that was
 * deleted, archived or unpublished is absent and follows Mirror_Delete. Offset
 * paging can skip a page when another one disappears meanwhile; a collection's
 * listing therefore has to be gap-free, else it is repeated and finally fails,
 * which keeps the run from deleting anything.
 *
 * Access: a collection the whole workspace can read gets the source's own
 * access list, which the configuration requires. A private collection gets the
 * groups it is shared with, translated through `aclGroupMap`; a group without
 * an entry does not count. Members added one by one and access granted on a
 * single page are not carried over. That only ever makes the list narrower. A
 * private collection without a mapped group is never uploaded, and copies from
 * earlier runs are removed (`access-revoked`), also with Mirror_Delete off.
 *
 * Files linked from a page are items of their own with the page's access list.
 * With `embedImages` the page's images travel inside the file as `data:`
 * images; Extract stores and describes them.
 */

import { Readable } from "node:stream";
import { Semaphore } from "../sync/concurrency.js";
import { isIncluded } from "./filter.js";
import {
  absoluteTarget,
  fileAttachments,
  imageIds,
  toPortableMarkdown,
} from "./outline-markdown.js";
import { SourceRejectedError } from "./types.js";
import type { SourceAdapter, SourceFetch, SourceItem } from "./types.js";

const PAGE_SIZE = 100;
const MAX_PARALLEL = 4;
const MAX_ATTEMPTS = 5;
const BACKOFF_BASE_MS = 500;
const MAX_RETRY_AFTER_MS = 120_000;
/** Listings of one collection before the run counts as incomplete. */
const MAX_LISTING_ATTEMPTS = 3;
/** One image; Search stores assets up to 20 MiB. */
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** All images of one page; the rest stay links. */
const MAX_IMAGES_BYTES = 40 * 1024 * 1024;
/** Part of every page marker: raise it when the produced text changes. */
const TEXT_REVISION = 1;

/** Formats Extract reads; other files stay a link in the page. */
const ATTACHMENT_EXTENSIONS = new Set([
  "pdf", "docx", "doc", "xlsx", "xls", "pptx", "vsdx", "bpmn", "html", "htm", "md", "markdown", "eml", "msg",
]);

export interface OutlineSourceOptions {
  id: string;
  /** Address of the wiki, e.g. `https://wiki.example.com`. */
  url: string;
  /** API token, read from `tokenFile` by the caller. */
  token: string;
  /** Carry over collection permissions. Without it only workspace-readable collections sync. */
  aclFromPermissions: boolean;
  /** Outline group name or id → ACL group name. */
  aclGroupMap?: Readonly<Record<string, string>>;
  /** Sync files linked from pages as documents. */
  attachments: boolean;
  /** Put the pages' images into the uploaded file. */
  embedImages: boolean;
  include?: readonly string[];
  exclude?: readonly string[];
}

export interface OutlineDeps {
  fetchImpl: SourceFetch;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
  logger?: { warn(fields: Record<string, unknown>): void };
}

interface OutlineCollection {
  id: string;
  name?: string;
  permission?: string | null;
  archivedAt?: string | null;
  deletedAt?: string | null;
}

interface OutlineDocument {
  id: string;
  url?: string;
  title?: string;
  text?: string;
  revision?: number;
  updatedAt?: string;
  publishedAt?: string | null;
  archivedAt?: string | null;
  deletedAt?: string | null;
  collectionId?: string | null;
  parentDocumentId?: string | null;
}

interface OutlinePage<T> {
  data?: T;
  pagination?: { total?: number };
}

type CollectionAccess =
  /** The workspace reads it: the source's own access list applies. */
  | { kind: "workspace" }
  | { kind: "groups"; groups: string[] }
  | { kind: "none" };

/** An answer worth another attempt: 429, 5xx. */
class RetryableStatusError extends Error {
  constructor(
    status: number,
    readonly retryAfterMs: number | undefined,
  ) {
    super(`outline request failed with ${status}`);
    this.name = "RetryableStatusError";
  }
}

/** A definite answer that will not change on a retry. */
class OutlineStatusError extends Error {
  constructor(
    what: string,
    readonly status: number,
  ) {
    super(`outline ${what} failed with ${status}`);
    this.name = "OutlineStatusError";
  }
}

const isLive = (doc: OutlineDocument): boolean =>
  doc.publishedAt !== null && (doc.archivedAt ?? null) === null && (doc.deletedAt ?? null) === null;

/** One segment of a display path; a slash in a title is not a folder. */
const segment = (title: string | undefined): string =>
  (title ?? "").replaceAll("/", "-").trim() || "Untitled";

/** Image type by signature; the declared type of an upload is not reliable. */
function imageMimeType(bytes: Buffer): string | undefined {
  if (bytes.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return "image/png";
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) return "image/jpeg";
  const head = bytes.subarray(0, 12).toString("latin1");
  if (head.startsWith("GIF8")) return "image/gif";
  if (head.startsWith("RIFF") && head.endsWith("WEBP")) return "image/webp";
  return undefined;
}

export function createOutlineSource(options: OutlineSourceOptions, deps: OutlineDeps): SourceAdapter {
  const now = deps.now ?? (() => Date.now());
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const throttle = new Semaphore(MAX_PARALLEL);
  const origin = new URL(options.url).origin;
  const authorization = `Bearer ${options.token}`;
  /** Listed file items → what to download. */
  const files = new Map<string, string>();
  /** Listed pages → the collection whose access list they were given. */
  const pageCollections = new Map<string, string>();

  function retryDelay(header: string | undefined): number | undefined {
    if (header === undefined || header.trim() === "") return undefined;
    const seconds = Number(header);
    const ms = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(header) - now();
    return Number.isFinite(ms) ? Math.min(Math.max(ms, 0), MAX_RETRY_AFTER_MS) : undefined;
  }

  /** One throttled request; 429, 5xx and network failures are repeated. */
  async function request<T>(
    what: string,
    url: string,
    init: { method: string; headers: Record<string, string>; body?: string },
    read: (response: Awaited<ReturnType<SourceFetch>>) => Promise<T>,
    signal: AbortSignal,
  ): Promise<T> {
    return throttle.run(async () => {
      for (let attempt = 1; ; attempt += 1) {
        if (Boolean(signal.aborted)) throw new Error("outline request aborted");
        try {
          const response = await deps.fetchImpl(url, { ...init, signal });
          if (response.status === 401) throw new SourceRejectedError("outline rejected the API token");
          if (response.status === 429 || response.status >= 500) {
            throw new RetryableStatusError(response.status, retryDelay(response.header?.("retry-after")));
          }
          if (!response.ok) throw new OutlineStatusError(what, response.status);
          return await read(response);
        } catch (error) {
          const final = error instanceof SourceRejectedError || error instanceof OutlineStatusError;
          if (final || attempt >= MAX_ATTEMPTS || Boolean(signal.aborted)) throw error;
          const wait = error instanceof RetryableStatusError ? error.retryAfterMs : undefined;
          await sleep(wait ?? BACKOFF_BASE_MS * 2 ** (attempt - 1));
        }
      }
    });
  }

  async function call<T>(method: string, body: Record<string, unknown>, signal: AbortSignal): Promise<OutlinePage<T>> {
    return request(
      method,
      `${origin}/api/${method}`,
      {
        method: "POST",
        headers: { authorization, "content-type": "application/json", accept: "application/json" },
        body: JSON.stringify(body),
      },
      async (response) => (await response.json()) as OutlinePage<T>,
      signal,
    );
  }

  /** The storage behind the redirect gets no token: fetch drops it across origins. */
  async function download(attachmentId: string, signal: AbortSignal): Promise<Buffer> {
    return request(
      "attachment download",
      `${origin}/api/attachments.redirect?id=${encodeURIComponent(attachmentId)}`,
      { method: "GET", headers: { authorization } },
      async (response) => Buffer.from(await response.arrayBuffer()),
      signal,
    );
  }

  /** Every page of an offset-paged list that answers with an array. */
  async function listAll<T>(
    method: string,
    body: Record<string, unknown>,
    signal: AbortSignal,
  ): Promise<{ rows: T[]; total: number | undefined }> {
    const rows: T[] = [];
    for (;;) {
      const page = await call<T[]>(method, { ...body, limit: PAGE_SIZE, offset: rows.length }, signal);
      if (!Array.isArray(page.data)) throw new Error(`outline ${method} returned no list`);
      rows.push(...page.data);
      if (page.data.length < PAGE_SIZE) return { rows, total: page.pagination?.total };
    }
  }

  /** The published pages of a collection, without a gap from offset paging. */
  async function documentsOf(collectionId: string, signal: AbortSignal): Promise<OutlineDocument[]> {
    const body = { collectionId, sort: "createdAt", direction: "ASC", statusFilter: ["published"] };
    for (let attempt = 1; attempt <= MAX_LISTING_ATTEMPTS; attempt += 1) {
      const { rows, total } = await listAll<OutlineDocument>("documents.list", body, signal);
      const unique = new Map(rows.map((doc) => [doc.id, doc]));
      if (unique.size !== rows.length || (total !== undefined && total !== rows.length)) continue;
      if (rows.length < PAGE_SIZE) return rows.filter(isLive);
      // More than one request: a page removed between two of them shifts the
      // rest and hides one. A second pass that agrees proves none was missed.
      const again = await listAll<OutlineDocument>("documents.list", body, signal);
      if (again.rows.length === rows.length && again.rows.every((doc) => unique.has(doc.id))) {
        return again.rows.filter(isLive);
      }
    }
    throw new Error("outline: the pages of a collection kept changing while they were listed");
  }

  async function accessOf(collection: OutlineCollection, signal: AbortSignal): Promise<CollectionAccess> {
    // Only the two known values open a collection to everyone; anything else is private.
    if (collection.permission === "read" || collection.permission === "read_write") return { kind: "workspace" };
    if (!options.aclFromPermissions) return { kind: "none" };
    const map = options.aclGroupMap ?? {};
    const groups = new Set<string>();
    for (let offset = 0; ; offset += PAGE_SIZE) {
      const page = await call<{ groups?: Array<{ id: string; name?: string }>; groupMemberships?: unknown[] }>(
        "collections.group_memberships",
        { id: collection.id, limit: PAGE_SIZE, offset },
        signal,
      );
      for (const group of page.data?.groups ?? []) {
        for (const key of [group.id, group.name]) {
          const mapped = key !== undefined && Object.hasOwn(map, key) ? map[key] : undefined;
          if (mapped !== undefined) groups.add(mapped);
        }
      }
      if ((page.data?.groupMemberships ?? []).length < PAGE_SIZE) break;
    }
    return groups.size > 0 ? { kind: "groups", groups: [...groups].sort() } : { kind: "none" };
  }

  function* itemsOf(
    collection: OutlineCollection,
    access: Exclude<CollectionAccess, { kind: "none" }>,
    documents: readonly OutlineDocument[],
  ): Generator<SourceItem> {
    const byId = new Map(documents.map((doc) => [doc.id, doc]));
    const collectionName = segment(collection.name);
    for (const doc of documents) {
      const text = doc.text ?? "";
      // A page without text only structures the tree; there is nothing to find.
      if (text.trim() === "") continue;
      const path = [segment(doc.title)];
      const visited = new Set([doc.id]);
      for (let parent = doc.parentDocumentId; parent; ) {
        const node = byId.get(parent);
        if (node === undefined || visited.has(node.id)) break;
        visited.add(node.id);
        path.unshift(segment(node.title));
        parent = node.parentDocumentId;
      }
      const displayPath = [collectionName, ...path].join("/");
      if (!isIncluded(displayPath, options.include, options.exclude)) continue;

      const link = absoluteTarget(doc.url ?? `/doc/${doc.id}`, origin);
      const common = {
        modified: new Date(doc.updatedAt ?? 0),
        link,
        tags: [collectionName],
        metadata: { collection_name: collectionName, path: displayPath },
        ...(access.kind === "groups" ? { acl: { allowedUsers: [], allowedGroups: access.groups } } : {}),
      };
      pageCollections.set(doc.id, collection.id);
      yield {
        ...common,
        quellId: doc.id,
        name: `${doc.id}.md`,
        title: segment(doc.title),
        size: Buffer.byteLength(text),
        mimeType: "text/markdown",
        marker: [TEXT_REVISION, doc.revision ?? 0, doc.updatedAt ?? "", options.embedImages ? "img" : ""].join(":"),
        ...(doc.revision !== undefined ? { version: String(doc.revision) } : {}),
        displayPath,
      };
      if (!options.attachments) continue;
      for (const file of fileAttachments(text, origin)) {
        const extension = /\.([A-Za-z0-9]+)$/.exec(file.name)?.[1]?.toLowerCase();
        if (extension === undefined || !ATTACHMENT_EXTENSIONS.has(extension)) continue;
        const quellId = `${doc.id}/${file.id}`;
        files.set(quellId, file.id);
        yield {
          ...common,
          quellId,
          name: file.name,
          title: file.name,
          size: 0,
          // An upload never changes; a new file gets a new id.
          marker: file.id,
          metadata: { ...common.metadata, attached_to: segment(doc.title) },
          displayPath: `${displayPath}/${segment(file.name)}`,
        };
      }
    }
  }

  async function* walk(signal: AbortSignal): AsyncGenerator<SourceItem> {
    const { rows: collections } = await listAll<OutlineCollection>("collections.list", {}, signal);
    for (const collection of collections) {
      if ((collection.archivedAt ?? null) !== null || (collection.deletedAt ?? null) !== null) continue;
      const access = await accessOf(collection, signal);
      const documents = await documentsOf(collection.id, signal);
      if (access.kind !== "none") {
        yield* itemsOf(collection, access, documents);
        continue;
      }
      deps.logger?.warn({
        event: "outline.collection_skipped_no_acl",
        sourceId: options.id,
        collectionId: collection.id,
        documents: documents.length,
        reason: options.aclFromPermissions ? "no_mapped_group" : "private_collection",
      });
      // Never uploaded with the source's wider list; a copy from before the
      // collection became private has to go, with its files.
      for (const item of itemsOf(collection, { kind: "workspace" }, documents)) {
        yield { ...item, removal: "access-revoked" };
      }
    }
  }

  /** The page's images as `data:` addresses, as far as they can be embedded. */
  async function embed(item: SourceItem, text: string, signal: AbortSignal): Promise<Map<string, string>> {
    const embedded = new Map<string, string>();
    let total = 0;
    for (const id of imageIds(text, origin)) {
      let reason: string;
      try {
        const bytes = await download(id, signal);
        const mimeType = imageMimeType(bytes);
        if (mimeType === undefined) reason = "unsupported_type";
        else if (bytes.length > MAX_IMAGE_BYTES || total + bytes.length > MAX_IMAGES_BYTES) reason = "too_large";
        else {
          total += bytes.length;
          embedded.set(id, `data:${mimeType};base64,${bytes.toString("base64")}`);
          continue;
        }
      } catch (error) {
        // A missing image must not keep the page out; an outage is retried.
        if (!(error instanceof OutlineStatusError)) throw error;
        reason = `status_${error.status}`;
      }
      deps.logger?.warn({
        event: "outline.image_not_embedded",
        sourceId: options.id,
        quellId: item.quellId,
        attachmentId: id,
        reason,
      });
    }
    return embedded;
  }

  return {
    list: (signal) => {
      files.clear();
      pageCollections.clear();
      return walk(signal);
    },
    async open(item, signal): Promise<Readable> {
      const fileId = files.get(item.quellId);
      if (fileId !== undefined) return Readable.from(await download(fileId, signal));

      const { data: doc } = await call<OutlineDocument>("documents.info", { id: item.quellId }, signal);
      if (doc === undefined) throw new Error("outline documents.info returned no document");
      // Moved or withdrawn since the listing: its access list may no longer fit.
      if (!isLive(doc) || doc.collectionId !== pageCollections.get(item.quellId)) {
        throw new Error("outline: the page moved or was withdrawn during the run; the next run picks it up");
      }
      const text = doc.text ?? "";
      const embedded = options.embedImages ? await embed(item, text, signal) : undefined;
      return Readable.from(Buffer.from(toPortableMarkdown(text, origin, embedded), "utf8"));
    },
  };
}
