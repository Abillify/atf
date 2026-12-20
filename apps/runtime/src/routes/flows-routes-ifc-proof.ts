// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * IFC proof endpoint (ADR 0077, WS23-T14):
 * `GET /admin/flows/:id/ifc-proof` serves the static information-flow proof
 * for the flow revision the runtime currently executes (published > draft >
 * file), computed with the SAME live facts the load gate uses
 * (`proveFlowFromContext`) — policy, tool inventory, approval patterns,
 * PII-vault and provider configuration — so the served proof and the
 * load-time verdict cannot drift. Signed with the Ed25519 evidence key when
 * one is configured; the stable content digest (signature- and
 * timestamp-independent, mirrors `X-AIBOM-Digest`) is returned in
 * `X-IFC-Proof-Digest`.
 */

import type { Hono } from "hono";
import { IfcProofSchema } from "../compliance/ifc/analyze.js";
import { proveFlowFromContext } from "../compliance/ifc/load-gate.js";
import { ifcProofContentDigest, signIfcProof } from "../compliance/ifc/sign.js";
import { computeFlowDigest } from "../graph/flow-revision.js";
import type { FlowDefinition } from "../types/flow.js";
import type { FlowsContext } from "./flows-context.js";

export function registerFlowIfcProofRoutes(router: Hono, fc: FlowsContext): void {
  // -------------------------------------------------------------------------
  // GET /admin/flows/:id/ifc-proof — signed atf.ifc-proof/1 document for the
  // current flow revision (ADR 0077). Admin scope, mirroring
  // `GET /admin/flows/:id/aibom` (same `flows:write` guard).
  // -------------------------------------------------------------------------
  router.get("/admin/flows/:id/ifc-proof", async (ctx) => {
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
    // The proof needs the live facts (policy, tool inventory, …). Absent =
    // the bootstrap has not wired them or the inventory has not loaded yet —
    // 501 rather than a proof computed against a guessed inventory.
    const facts = fc.getIfcFacts?.();
    if (facts === undefined || facts.tools === undefined) {
      return ctx.json(
        {
          error: {
            message:
              "Information-flow facts (tool inventory) are not available yet — " +
              "the proof needs the loaded MCP tool inventory.",
            type: "not_implemented_error",
          },
        },
        501,
      );
    }
    // Online flows are stored in source form. The analysis needs what runs, so
    // model shortcuts and includes are expanded first; the digest stays the one
    // of the stored revision, which the AI-BOM and release receipts name too.
    const proof = {
      ...proveFlowFromContext(facts, fc.expandForValidation(flow) as FlowDefinition),
      flowDigest: computeFlowDigest(flow),
    };
    // Defensive: the analysis output must satisfy the published schema.
    const parsed = IfcProofSchema.safeParse(proof);
    if (!parsed.success) {
      return ctx.json(
        {
          error: {
            message: "The generated proof failed schema validation.",
            type: "internal_error",
          },
        },
        500,
      );
    }
    const signed =
      fc.evidenceKey !== undefined
        ? signIfcProof(proof, fc.evidenceKey, fc.evidencePqKey)
        : proof;
    return ctx.json(signed, 200, {
      "X-IFC-Proof-Digest": ifcProofContentDigest(signed),
    });
  });
}
