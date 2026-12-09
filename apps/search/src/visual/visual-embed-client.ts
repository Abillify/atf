// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Client for an external visual embedding service (T8.3, ADR 0050), a ColPali
 * family model that embeds page images into patch vectors and queries into
 * token vectors. No such service exists in the deployments yet (decision D3),
 * so the wire format below is ours to define; the tests run against a mock.
 *
 *   POST {url}/embed/page   { image_base64, mime_type }
 *        -> { patches: number[][] }          one row per image patch
 *   POST {url}/embed/query  { text }
 *        -> { tokens: number[][] }           one row per query token
 *
 * All rows have the same length (`VISUAL_EMBED_DIM`). Rows are expected L2
 * normalised; the client does not renormalise them.
 */

import { trimTrailingSlashes } from "@atf/security-kit";
import type pino from "pino";
import { injectTraceHeaders } from "../trace-context.js";

export interface VisualEmbedClient {
  embedPage(image: Buffer, mimeType: string): Promise<VisualEmbedResult<{ patches: number[][] }>>;
  embedQuery(text: string): Promise<VisualEmbedResult<{ tokens: number[][] }>>;
}

export type VisualEmbedResult<T> =
  | { ok: true; result: T }
  | { ok: false; error: { code: "VISUAL_EMBED_UNREACHABLE" | "VISUAL_EMBED_HTTP_ERROR" | "VISUAL_EMBED_INVALID_RESPONSE"; message: string } };

export interface VisualEmbedClientConfig {
  url: string;
  dim: number;
  token?: string | null;
  timeoutMs?: number;
  /** Largest number of patch / token rows accepted from the service. */
  maxRows?: number;
  logger: pino.Logger;
}

function validRows(value: unknown, dim: number, maxRows: number): value is number[][] {
  if (!Array.isArray(value) || value.length === 0 || value.length > maxRows) return false;
  return value.every(
    (row) =>
      Array.isArray(row) &&
      row.length === dim &&
      row.every((x) => typeof x === "number" && Number.isFinite(x)),
  );
}

export function createVisualEmbedClient(config: VisualEmbedClientConfig): VisualEmbedClient {
  const { dim, logger, timeoutMs = 60_000, maxRows = 4096 } = config;
  const base = trimTrailingSlashes(config.url);

  async function call(
    path: string,
    body: unknown,
  ): Promise<VisualEmbedResult<Record<string, unknown>>> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (config.token) headers["authorization"] = `Bearer ${config.token}`;
      injectTraceHeaders(headers);
      const res = await fetch(`${base}${path}`, {
        method: "POST",
        headers,
        body: JSON.stringify(body),
        signal: controller.signal,
      });
      if (!res.ok) {
        return {
          ok: false,
          error: { code: "VISUAL_EMBED_HTTP_ERROR", message: `Visual embedding service answered HTTP ${res.status}` },
        };
      }
      return { ok: true, result: (await res.json()) as Record<string, unknown> };
    } catch (err) {
      logger.warn({ err }, "Visual embedding service unreachable");
      return {
        ok: false,
        error: { code: "VISUAL_EMBED_UNREACHABLE", message: "Visual embedding service is unreachable" },
      };
    } finally {
      clearTimeout(timer);
    }
  }

  const invalid = (what: string): VisualEmbedResult<never> => ({
    ok: false,
    error: {
      code: "VISUAL_EMBED_INVALID_RESPONSE",
      message: `Visual embedding service returned ${what} that does not match dimension ${dim}`,
    },
  });

  return {
    async embedPage(image, mimeType) {
      const res = await call("/embed/page", {
        image_base64: image.toString("base64"),
        mime_type: mimeType,
      });
      if (!res.ok) return res;
      if (!validRows(res.result["patches"], dim, maxRows)) return invalid("patches");
      return { ok: true, result: { patches: res.result["patches"] } };
    },
    async embedQuery(text) {
      const res = await call("/embed/query", { text });
      if (!res.ok) return res;
      if (!validRows(res.result["tokens"], dim, maxRows)) return invalid("tokens");
      return { ok: true, result: { tokens: res.result["tokens"] } };
    },
  };
}
