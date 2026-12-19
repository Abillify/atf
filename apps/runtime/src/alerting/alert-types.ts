// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Types and the `ALERT_SINKS` schema, kept free of runtime dependencies so the
 * configuration schema can import them without a cycle.
 */

import { z } from "zod";

export const ALERT_EVENT_TYPES = [
  "budget_threshold",
  "provider_unavailable",
  "queue_congested",
  "slo_breach",
  "approval_backlog",
  "erasure_failed",
  "compliance_policy_invalid",
  "control_not_satisfied",
] as const;
export type AlertEventType = (typeof ALERT_EVENT_TYPES)[number];

export type AlertSeverity = "info" | "warning" | "critical";

const SinkSchema = z.object({
  type: z.enum(["webhook", "slack"]),
  url: z.string().url(),
  name: z.string().min(1).max(64).optional(),
  events: z.array(z.enum(ALERT_EVENT_TYPES)).min(1).optional(),
  minSeverity: z.enum(["info", "warning", "critical"]).optional(),
  cooldownMs: z.number().int().min(0).max(7 * 24 * 60 * 60 * 1000).optional(),
});
export const AlertSinksSchema = z.array(SinkSchema).max(16);
export type AlertSinkConfig = z.infer<typeof SinkSchema>;
