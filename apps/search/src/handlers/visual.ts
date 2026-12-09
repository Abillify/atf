// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * handlers/visual.ts — experimental visual page retrieval (T8.3, ADR 0050).
 *
 *   POST /v2/visual/pages    index one page image (write)
 *   POST /v2/visual/search   late-interaction search over indexed pages (read)
 *   DELETE /v2/visual/documents/:ref   remove a document's pages (write)
 *
 * Mounted only when VISUAL_EMBED_URL is set. Sits behind the same auth,
 * scope, tenant and collection-ACL chain as /ingest; pages are scoped by
 * tenant and collection, with no per-row ACL.
 */

import type { RequestHandler } from "express";
import { accessScopeForRequest } from "../access-scope.js";
import type { VisualEmbedClient } from "../visual/visual-embed-client.js";
import { searchVisualPages, type VisualStore } from "../visual/visual-store.js";

export interface VisualHandlerDeps {
  store: VisualStore;
  embed: VisualEmbedClient;
  candidates: number;
}

const MAX_LIMIT = 100;
const MAX_QUERY_CHARS = 2000;
const MAX_IMAGE_BASE64 = 25_000_000;
const MIME = /^image\/(png|jpeg|webp)$/;

function collectionOf(res: Parameters<RequestHandler>[1]): string {
  return String((res.locals as { resolvedCollection?: string }).resolvedCollection ?? "documents");
}

export function createVisualHandlers(deps: VisualHandlerDeps): {
  indexPage: RequestHandler;
  search: RequestHandler;
  deleteDocument: RequestHandler;
} {
  const indexPage: RequestHandler = async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const reference = body["reference"];
      const page = body["page"];
      const image = body["image_base64"];
      const mime = body["mime_type"];
      if (typeof reference !== "string" || reference.length === 0 || reference.length > 512) {
        res.status(400).json({ error: "reference must be a non-empty string" });
        return;
      }
      if (typeof page !== "number" || !Number.isInteger(page) || page < 0 || page > 100_000) {
        res.status(400).json({ error: "page must be a non-negative integer" });
        return;
      }
      if (typeof image !== "string" || image.length === 0 || image.length > MAX_IMAGE_BASE64) {
        res.status(400).json({ error: "image_base64 is required" });
        return;
      }
      if (typeof mime !== "string" || !MIME.test(mime)) {
        res.status(400).json({ error: "mime_type must be image/png, image/jpeg or image/webp" });
        return;
      }
      const bytes = Buffer.from(image, "base64");
      if (bytes.length === 0) {
        res.status(400).json({ error: "image_base64 is not valid base64" });
        return;
      }
      const emb = await deps.embed.embedPage(bytes, mime);
      if (!emb.ok) {
        res.status(502).json({ error: emb.error.message, code: emb.error.code });
        return;
      }
      await deps.store.upsertPage(
        {
          tenantId: accessScopeForRequest(req).tenantId ?? "",
          collection: collectionOf(res),
          reference,
          page,
        },
        emb.result.patches,
      );
      res.status(200).json({ status: "ok", reference, page, patches: emb.result.patches.length });
    } catch (err) {
      next(err);
    }
  };

  const search: RequestHandler = async (req, res, next) => {
    try {
      const body = (req.body ?? {}) as Record<string, unknown>;
      const query = body["query"];
      const rawLimit = body["limit"] ?? 10;
      if (typeof query !== "string" || query.trim().length === 0 || query.length > MAX_QUERY_CHARS) {
        res.status(400).json({ error: "query must be a non-empty string" });
        return;
      }
      if (typeof rawLimit !== "number" || !Number.isInteger(rawLimit) || rawLimit < 1 || rawLimit > MAX_LIMIT) {
        res.status(400).json({ error: `limit must be an integer between 1 and ${MAX_LIMIT}` });
        return;
      }
      const result = await searchVisualPages(deps, {
        tenantId: accessScopeForRequest(req).tenantId ?? "",
        collection: collectionOf(res),
        query,
        limit: rawLimit,
        candidates: deps.candidates,
      });
      if (!result.ok) {
        res.status(502).json({ error: result.error.message, code: result.error.code });
        return;
      }
      res.status(200).json({ results: result.hits, candidates: result.candidates });
    } catch (err) {
      next(err);
    }
  };

  const deleteDocument: RequestHandler = async (req, res, next) => {
    try {
      const reference = req.params["ref"];
      if (typeof reference !== "string" || reference.length === 0) {
        res.status(400).json({ error: "reference is required" });
        return;
      }
      const deleted = await deps.store.deleteDocument(
        accessScopeForRequest(req).tenantId ?? "",
        collectionOf(res),
        reference,
      );
      res.status(200).json({ status: "ok", deleted });
    } catch (err) {
      next(err);
    }
  };

  return { indexPage, search, deleteDocument };
}
