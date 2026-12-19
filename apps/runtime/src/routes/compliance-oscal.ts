// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * OSCAL export routes (WS24-T12, ADR 0078 decision 5): machine-readable
 * compliance artifacts for a customer's GRC tooling.
 *
 *   GET /admin/compliance/oscal/component-definition
 *   GET /admin/compliance/oscal/assessment-results
 *
 * Both are Admin-scope (`flows:write`, same guard as the rest of
 * /admin/compliance) because the documents disclose the deployment's
 * mechanism configuration and live posture findings. They are served as
 * `application/oscal+json` — the media type OSCAL defines — with an
 * `X-OSCAL-Digest` header over the canonical form so a consumer can detect
 * that two fetches saw the same state.
 *
 * Documents are assembled by `compliance/oscal/export-context.ts`, the same
 * code path the `compliance oscal` CLI uses; the HTTP layer adds nothing but
 * auth and serialization. Detached Ed25519 signatures (WS24-T11) are a
 * file-export concept and intentionally not applied here: an HTTP response
 * is authenticated by transport + authn, and a signature over a document
 * whose posture is recomputed per request would sign a moving target.
 *
 * A configured customer mapping file that is missing or invalid fails the
 * request with 500 `oscal_export_error` — serving a document that silently
 * omits a framework the operator declared would misrepresent compliance.
 */

import type { Context, Hono } from "hono";

import { sha256Canonical } from "../receipts/receipt-builder.js";
import { canonicalizeForBundleHash } from "../observability/evidence-bundle.js";
import {
  exportAssessmentResults,
  exportComponentDefinition,
  type OscalExportFacts,
} from "../compliance/oscal/export-context.js";

export interface OscalExportRouteDeps extends OscalExportFacts {
  /** Operator guard of the compliance router; null = unauthorized. */
  guard: (ctx: Context) => Promise<unknown>;
}

/**
 * Register the OSCAL export routes on the compliance router. Called from
 * `createComplianceRouter`, so the route-reference generator discovers them
 * through the `register*` delegation.
 */
export function registerOscalExportRoutes(router: Hono, deps: OscalExportRouteDeps | undefined): void {
  if (deps === undefined) return;
  const { guard } = deps;

  const serve = async (
    ctx: Context,
    build: () => Record<string, unknown>,
  ): Promise<Response> => {
    if ((await guard(ctx)) === null) {
      return ctx.json(
        {
          error: {
            message: "Unauthorized — admin access required.",
            type: "authentication_error",
          },
        },
        401,
      );
    }
    let document: Record<string, unknown>;
    try {
      document = build();
    } catch (err) {
      return ctx.json(
        {
          error: {
            message: `OSCAL export failed: ${
              err instanceof Error ? err.message : String(err)
            }`,
            type: "oscal_export_error",
          },
        },
        500,
      );
    }
    return new Response(JSON.stringify(document, null, 2), {
      status: 200,
      headers: {
        "Content-Type": "application/oscal+json",
        "X-OSCAL-Digest": sha256Canonical(
          canonicalizeForBundleHash(document),
        ),
      },
    });
  };

  router.get("/admin/compliance/oscal/component-definition", (ctx) =>
    serve(ctx, () => exportComponentDefinition(deps)),
  );
  router.get("/admin/compliance/oscal/assessment-results", (ctx) =>
    serve(ctx, () => exportAssessmentResults(deps)),
  );
}
