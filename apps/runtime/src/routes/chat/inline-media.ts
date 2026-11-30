// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Inline locally uploaded images before provider dispatch.
 *
 * `POST /v1/assistants/:id/uploads` answers with a *relative* capability URL
 * (`/v1/media/<id>.<ext>`), and chat clients send exactly that URL back as an
 * `image_url` part. A provider (or the LiteLLM gateway in front of it) cannot
 * resolve a relative URL and rejects the whole request with
 * `Failed to load image … Invalid url.` (E2E 2026-11-30, N-10). Even an
 * absolute `MEDIA_BASE_URL` link only works when the provider can reach this
 * instance, and the media store is per-process anyway — so the bytes are
 * embedded as a data URL here, where the store is guaranteed to be local.
 *
 * Images whose id is no longer in the store (TTL expired, other replica) are
 * replaced by a short text note: forwarding the dead link would fail the turn.
 */
import type { MediaStore } from "../../graph/media-store.js";

const LOCAL_MEDIA_PATH = /^\/v1\/media\/([A-Za-z0-9-]{8,64})(?:\.[A-Za-z0-9]{1,8})?(?:[?#].*)?$/u;

/** Returns the media-store id when `url` points at this instance's media route. */
export function localMediaId(url: string, mediaBaseUrl?: string): string | undefined {
  let path = url.trim();
  if (mediaBaseUrl !== undefined && mediaBaseUrl.trim() !== "") {
    const base = mediaBaseUrl.trim().replace(/\/+$/u, "");
    if (path.startsWith(`${base}/`)) path = path.slice(base.length);
  }
  return LOCAL_MEDIA_PATH.exec(path)?.[1];
}

function toBase64(bytes: Uint8Array): string {
  return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
}

export interface InlineMediaResult {
  inlined: number;
  missing: number;
}

/** Rewrites `image_url` parts in place. Never throws. */
export function inlineLocalMediaUrls(
  messages: unknown[],
  store: MediaStore | undefined,
  mediaBaseUrl?: string,
): InlineMediaResult {
  const result: InlineMediaResult = { inlined: 0, missing: 0 };
  if (store === undefined) return result;
  for (const message of messages) {
    if (message === null || typeof message !== "object") continue;
    const content = (message as { content?: unknown }).content;
    if (!Array.isArray(content)) continue;
    for (let i = 0; i < content.length; i++) {
      const part = content[i] as { type?: unknown; image_url?: unknown } | null;
      if (part === null || typeof part !== "object" || part.type !== "image_url") continue;
      const imageUrl = part.image_url as { url?: unknown } | string | undefined;
      const url = typeof imageUrl === "string" ? imageUrl : typeof imageUrl?.url === "string" ? imageUrl.url : undefined;
      if (url === undefined) continue;
      const id = localMediaId(url, mediaBaseUrl);
      if (id === undefined) continue;
      const media = store.get(id);
      if (media === undefined) {
        content[i] = { type: "text", text: "[Bild nicht mehr verfügbar / image no longer available]" };
        result.missing += 1;
        continue;
      }
      const dataUrl = `data:${media.mediaType};base64,${toBase64(media.data)}`;
      content[i] =
        typeof imageUrl === "string"
          ? { ...part, image_url: dataUrl }
          : { ...part, image_url: { ...(imageUrl as object), url: dataUrl } };
      result.inlined += 1;
    }
  }
  return result;
}
