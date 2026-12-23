// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Governance posture route (`src/routes/posture.ts`)
 *
 * GET /monitoring/posture — which governance controls are ACTIVE right now
 * (see compliance/posture.ts). Operator-plane, gated by `monitoring:read`,
 * same monitoring authentication as the other `/monitoring/*` routes.
 *
 * No `any` at module boundaries.
 */

import { Hono } from "hono";
import type { Context } from "hono";
import type { AppConfig } from "../config/schema.js";
import type { ToolAuthzState } from "../graph/tool-authz-loader.js";
import {
  buildPostureReport,
  formatPostureReportAsTable,
} from "../compliance/posture.js";
import {
  createOperatorAuthorizer,
  type OperatorAuthorizer,
} from "../middleware/operator-rbac.js";

export interface PostureRouterDeps {
  config: AppConfig;
  authRequired?: boolean;
  operatorAuth?: OperatorAuthorizer;
  /** Whether a valid compliance-policy.yaml is loaded (runtime fact). */
  policyLoaded?: () => boolean;
  /** What the loaded tool-authz.json amounts to; absent = not reported. */
  toolAuthz?: () => ToolAuthzState;
  /** Number of flow files that failed to load at startup (runtime fact). */
  flowLoadFailures?: () => number;
  /**
   * Latest peer version check state (ADR 0066). Present only when peers are
   * configured; the `peer_versions` posture check is reported only then.
   */
  peerVersions?: () => { status: "ok" | "warn" | "fail"; details: readonly string[] };
  /**
   * Latest peer posture probe state. Present only when posture
   * peers are configured; the `peer_posture` check is reported only then.
   */
  peerPosture?: () => { status: "ok" | "warn" | "fail"; details: readonly string[] };
  /**
   * Latest approver-rule scan result. Absent = no scan has
   * run; then the `approver_rules` posture check is not reported.
   */
  approverRules?: () =>
    | { fatalCount: number; warningCount: number; details: readonly string[] }
    | undefined;
  /**
   * Current IFC enforcement facts (ADR 0077, WS23-T13). Absent = not wired;
   * then the `information_flow` posture check is not reported.
   */
  informationFlow?: () => { mode: "off" | "warn" | "enforce"; refusalCount: number };
}

export function createPostureRouter(deps: PostureRouterDeps): Hono {
  const app = new Hono();
  const authRequired = deps.authRequired ?? false;
  const operatorAuth =
    deps.operatorAuth ?? createOperatorAuthorizer({ authRequired });

  app.get("/monitoring/posture", async (ctx: Context) => {
    const r = await operatorAuth.authorize(
      ctx.req.header("Authorization"),
      ctx.req.query("token"),
      "monitoring:read",
    );
    if (!r.ok) {
      return ctx.json({ error: { message: "Unauthorized posture access." } }, 401);
    }
    const approverRules = deps.approverRules?.();
    const informationFlow = deps.informationFlow?.();
    const report = buildPostureReport(deps.config, {
      compliancePolicyLoaded: deps.policyLoaded?.() ?? false,
      flowLoadFailures: deps.flowLoadFailures?.() ?? 0,
      ...(deps.toolAuthz !== undefined ? { toolAuthz: deps.toolAuthz() } : {}),
      ...(deps.peerVersions !== undefined
        ? { peerVersions: deps.peerVersions() }
        : {}),
      ...(deps.peerPosture !== undefined
        ? { peerPosture: deps.peerPosture() }
        : {}),
      ...(approverRules !== undefined ? { approverRules } : {}),
      ...(informationFlow !== undefined ? { informationFlow } : {}),
    });
    if (ctx.req.query("format") === "table") {
      return ctx.text(formatPostureReportAsTable(report));
    }
    return ctx.json(report);
  });

  return app;
}
