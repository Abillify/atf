// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * AI bill of materials endpoint (ADR-0069):
 * `GET /admin/flows/:id/aibom` serves the CycloneDX 1.6 AI-BOM of the flow
 * revision the runtime currently executes (published > draft > file). The
 * document is signed with the Ed25519 evidence key when one is configured;
 * the stable content digest (signature- and timestamp-independent, ADR-0069
 * decision 6) is returned in `X-AIBOM-Digest` so the body stays a pure
 * CycloneDX document.
 */

import {
  aibomContentDigest,
  aibomSerialNumberFromDigest,
  buildFlowAibom,
  extractPromptOriginsFromSource,
  signFlowAibom,
} from "../compliance/aibom.js";
import { computeFlowDigest } from "../graph/flow-revision.js";
import { COMPLIANCE_NONE_MARKER, sha256Canonical } from "../receipts/receipt-builder.js";
import type { Hono } from "hono";
import type { FlowsContext } from "./flows-context.js";

export function registerFlowAibomRoutes(router: Hono, fc: FlowsContext): void {
  // -------------------------------------------------------------------------
  // GET /admin/flows/:id/aibom — signed CycloneDX 1.6 AI-BOM of the current
  // flow revision (ADR-0069). Admin scope, mirroring the other /admin routes
  // (compliance.ts guards them with the admin-level permission `flows:write`).
  // -------------------------------------------------------------------------
  router.get("/admin/flows/:id/aibom", async (ctx) => {
    if (!(await fc.guard(ctx, "flows:write"))) return fc.unauthorized(ctx);
    const id = ctx.req.param("id");
    const record = fc.store === undefined ? undefined : await fc.store.get(id);
    const flow = record?.published ?? record?.draft ?? fc.fileRegistry.get(id);
    if (flow === undefined) {
      return ctx.json(
        {
          error: {
            message: `Flow '${id}' was not found.`,
            type: "not_found_error",
          },
        },
        404,
      );
    }
    // Prompt file origins come from the SOURCE form (includes unresolved
    // there); online-store definitions are already expanded, so their prompts
    // stay `unresolved` — an honest gap, never a wrong path (ADR-0069 D2).
    const sourceDef = fc.fileRegistry.getSource?.(id)?.definition;
    const promptPaths =
      sourceDef === undefined ? undefined : extractPromptOriginsFromSource(sourceDef);
    const policy = fc.getCompliancePolicy?.();
    const flowDigest = computeFlowDigest(flow);
    // The approver-rule identity comes from the approver-rule effective resolution:
    // the same view `GET /monitoring/approval-rules` judges and
    // the receipt binding digests, so all three agree per configuration.
    // Without a provider it stays `unresolved` — an honest gap, never a
    // guess. Tool-authz/guardrail digests and the last release receipt are
    // still CLI-only (`flows aibom` reads them from the flows directory).
    const approverRules = fc.getApproverRuleIdentity?.();
    const doc = buildFlowAibom({
      flow,
      timestamp: new Date().toISOString(),
      // Derived from the same digest the document carries, so re-generating
      // the AI-BOM of a revision yields the same serial number.
      serialNumber: aibomSerialNumberFromDigest(flowDigest),
      ...(promptPaths !== undefined ? { promptPaths } : {}),
      ...(fc.appConfig?.embeddingModel !== undefined
        ? {
            embedding: {
              model: fc.appConfig.embeddingModel.model,
              ...(fc.appConfig.embeddingExpectedDimension !== undefined
                ? { dimension: fc.appConfig.embeddingExpectedDimension }
                : {}),
            },
          }
        : {}),
      policies: {
        compliance: policy === undefined ? COMPLIANCE_NONE_MARKER : sha256Canonical(policy),
        ...(approverRules !== undefined ? { approverRules } : {}),
      },
    });
    const signed =
      fc.evidenceKey !== undefined
        ? signFlowAibom(doc, fc.evidenceKey, fc.evidencePqKey)
        : doc;
    return ctx.json(signed, 200, {
      "X-AIBOM-Digest": aibomContentDigest(signed),
    });
  });
}
