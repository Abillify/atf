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
  "optimizer_recommendation",
] as const;
export type AlertEventType = (typeof ALERT_EVENT_TYPES)[number];

export type AlertSeverity = "info" | "warning" | "critical";

const COMMON = {
  name: z.string().min(1).max(64).optional(),
  events: z.array(z.enum(ALERT_EVENT_TYPES)).min(1).optional(),
  minSeverity: z.enum(["info", "warning", "critical"]).optional(),
  cooldownMs: z.number().int().min(0).max(7 * 24 * 60 * 60 * 1000).optional(),
};

/**
 * A bare address. The narrow character set also keeps line breaks and angle
 * brackets out of the SMTP commands and headers it is written into.
 */
const MailAddress = z
  .string()
  .max(254)
  .regex(/^[A-Za-z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Za-z0-9.-]+$/, "must be a plain e-mail address");

const HttpSinkSchema = z.object({
  type: z.enum(["webhook", "slack"]),
  url: z.string().url(),
  ...COMMON,
});

const EmailSinkSchema = z
  .object({
    type: z.literal("email"),
    /** `smtps://user:password@host:465` or `smtp://user:password@host:587` (STARTTLS). */
    url: z
      .string()
      .url()
      .regex(/^smtps?:\/\/[^/?#]+\/?$/i, "must be smtp://host[:port] or smtps://host[:port]"),
    from: MailAddress,
    to: z.array(MailAddress).min(1).max(20),
    /** Send unencrypted if the server offers no STARTTLS. Not possible with a login. */
    allowPlaintext: z.boolean().optional(),
    ...COMMON,
  })
  .refine((sink) => sink.allowPlaintext !== true || !sink.url.includes("@"), {
    message: "allowPlaintext cannot be combined with a login",
    path: ["allowPlaintext"],
  });

const SinkSchema = z.union([HttpSinkSchema, EmailSinkSchema]);
export const AlertSinksSchema = z.array(SinkSchema).max(16);
export type AlertSinkConfig = z.infer<typeof SinkSchema>;
export type HttpAlertSinkConfig = z.infer<typeof HttpSinkSchema>;
export type EmailAlertSinkConfig = z.infer<typeof EmailSinkSchema>;
