// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Central alert dispatcher (`ALERT_SINKS`).
 *
 * Subsystems report operational events through {@link emitAlert}; the
 * dispatcher decides which sinks receive them. Without configured sinks
 * `emitAlert` returns immediately, so an unconfigured deployment pays nothing
 * and behaves exactly as before.
 *
 * Sinks: a generic JSON webhook, a Slack-compatible incoming webhook and e-mail
 * over SMTP (`smtp-client.ts`).
 *
 * Every event is deduplicated per sink by (event type, key) for a cooldown, so
 * a flapping provider produces one message, not a stream. Payloads never carry
 * prompt or answer content: emitters pass only identifiers and numbers, the
 * dispatcher drops fields whose name suggests content, keeps scalar values
 * only, bounds string length and runs everything through the log redaction of
 * `@atf/security-kit`.
 *
 * Delivery is fire-and-forget over the egress guard with a short timeout;
 * failures are logged and never reach the caller. E-mail is retried after a
 * temporary failure, because greylisting servers refuse the first attempt.
 */

import { redactLogFields, redactLogString } from "@atf/security-kit";
import type { Logger } from "../observability/logger.js";
import type {
  AlertEventType,
  AlertSeverity,
  AlertSinkConfig,
  EmailAlertSinkConfig,
  HttpAlertSinkConfig,
} from "./alert-types.js";
import { type MailMessage, PermanentSmtpError, sendMail } from "./smtp-client.js";
import { egressFetch } from "../security/egress.js";

const SEVERITY_RANK: Record<AlertSeverity, number> = { info: 0, warning: 1, critical: 2 };

export type { AlertEventType, AlertSeverity, AlertSinkConfig } from "./alert-types.js";

export interface AlertEvent {
  type: AlertEventType;
  severity: AlertSeverity;
  /** What the event is about (provider, flow, tenant…); with `type` it is the cooldown key. */
  key: string;
  /** One human-readable sentence without request content. */
  summary: string;
  fields?: Record<string, unknown>;
}

export const DEFAULT_ALERT_COOLDOWN_MS = 15 * 60 * 1000;

/** Field names that may hold request or answer content, or secrets. */
const CONTENT_KEY = /prompt|content|messages?\b|completion|answer|response|body|input|output|text|secret|token|password|authorization|credential/i;
const MAX_FIELD_CHARS = 200;
const MAX_SUMMARY_CHARS = 300;

/** Scalar, bounded, redacted; content-like keys dropped. */
export function sanitizeAlertFields(
  fields: Record<string, unknown> | undefined,
): Record<string, string | number | boolean> {
  const out: Record<string, string | number | boolean> = {};
  for (const [key, value] of Object.entries(fields ?? {})) {
    if (CONTENT_KEY.test(key)) continue;
    if (typeof value === "number" && Number.isFinite(value)) out[key] = value;
    else if (typeof value === "boolean") out[key] = value;
    else if (typeof value === "string") out[key] = value.slice(0, MAX_FIELD_CHARS);
  }
  return redactLogFields(out);
}

export interface PreparedAlert {
  type: AlertEventType;
  severity: AlertSeverity;
  key: string;
  summary: string;
  fields: Record<string, string | number | boolean>;
  at: string;
}

export function prepareAlert(event: AlertEvent, at: Date): PreparedAlert {
  return {
    type: event.type,
    severity: event.severity,
    key: redactLogString(event.key).slice(0, MAX_FIELD_CHARS),
    summary: redactLogString(event.summary).slice(0, MAX_SUMMARY_CHARS),
    fields: sanitizeAlertFields(event.fields),
    at: at.toISOString(),
  };
}

/** The mail for an e-mail sink: the summary, then one line per field. */
export function renderAlertMail(sink: EmailAlertSinkConfig, alert: PreparedAlert): MailMessage {
  const fields = Object.entries(alert.fields).map(([k, v]) => `${k}: ${String(v)}`);
  return {
    from: sink.from,
    to: sink.to,
    subject: `[ATF] ${alert.type}: ${alert.key}`,
    text: [
      alert.summary,
      "",
      ...fields,
      ...(fields.length > 0 ? [""] : []),
      `Severity: ${alert.severity}`,
      `Time: ${alert.at}`,
    ].join("\n"),
  };
}

/** The request body for a webhook or Slack sink. */
export function renderAlert(sink: HttpAlertSinkConfig, alert: PreparedAlert): unknown {
  if (sink.type === "slack") {
    const fields = Object.entries(alert.fields)
      .map(([k, v]) => `${k}: ${String(v)}`)
      .join(" · ");
    return {
      text: `*[${alert.severity}] ${alert.type}* — ${alert.summary}${fields !== "" ? `\n${fields}` : ""}`,
    };
  }
  return { source: "atf", ...alert };
}

export type AlertFetch = (
  url: string,
  init: { method: string; headers: Record<string, string>; body: string; signal: AbortSignal },
) => Promise<{ ok: boolean; status?: number }>;

export type AlertMailer = (
  sink: EmailAlertSinkConfig,
  message: MailMessage,
) => Promise<{ rejected: number }>;

/** Waits before the second and third attempt of an e-mail. */
const MAIL_RETRY_DELAYS_MS: readonly number[] = [60_000, 10 * 60_000];

export interface AlertDispatcherOptions {
  sinks: readonly AlertSinkConfig[];
  logger?: Pick<Logger, "warn"> | undefined;
  fetchFn?: AlertFetch;
  mailer?: AlertMailer;
  mailRetryDelaysMs?: readonly number[];
  clock?: () => number;
  timeoutMs?: number;
}

const MAX_TRACKED = 2_000;

export class AlertDispatcher {
  private readonly lastSent = new Map<string, number>();
  private readonly clock: () => number;
  private readonly fetchFn: AlertFetch;
  private readonly mailer: AlertMailer;

  constructor(private readonly options: AlertDispatcherOptions) {
    this.clock = options.clock ?? Date.now;
    this.mailer = options.mailer ?? sendMail;
    this.fetchFn =
      options.fetchFn ??
      ((url, init) => egressFetch(url, init) as unknown as Promise<{ ok: boolean; status?: number }>);
  }

  get active(): boolean {
    return this.options.sinks.length > 0;
  }

  /** Sends the event to every matching sink that is not cooling down. Never throws. */
  async dispatch(event: AlertEvent): Promise<void> {
    const now = this.clock();
    const alert = prepareAlert(event, new Date(now));
    const deliveries: Array<Promise<void>> = [];
    for (const [index, sink] of this.options.sinks.entries()) {
      if (sink.events !== undefined && !sink.events.includes(alert.type)) continue;
      if (SEVERITY_RANK[alert.severity] < SEVERITY_RANK[sink.minSeverity ?? "info"]) continue;
      const slot = `${index}\u0000${alert.type}\u0000${alert.key}`;
      const cooldown = sink.cooldownMs ?? DEFAULT_ALERT_COOLDOWN_MS;
      const last = this.lastSent.get(slot);
      if (last !== undefined && now - last < cooldown) continue;
      this.remember(slot, now);
      deliveries.push(this.deliver(sink, alert, slot));
    }
    await Promise.all(deliveries);
  }

  private remember(slot: string, at: number): void {
    this.lastSent.delete(slot);
    this.lastSent.set(slot, at);
    while (this.lastSent.size > MAX_TRACKED) {
      const oldest = this.lastSent.keys().next().value;
      if (oldest === undefined) break;
      this.lastSent.delete(oldest);
    }
  }

  private async deliver(sink: AlertSinkConfig, alert: PreparedAlert, slot: string): Promise<void> {
    try {
      if (sink.type === "email") {
        await this.deliverMail(sink, alert);
        return;
      }
      const response = await this.fetchFn(sink.url, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(renderAlert(sink, alert)),
        signal: AbortSignal.timeout(this.options.timeoutMs ?? 5_000),
      });
      if (!response.ok) throw new Error(`HTTP ${response.status ?? "error"}`);
    } catch (error) {
      // A failed delivery must not silence the next occurrence.
      this.lastSent.delete(slot);
      this.options.logger?.warn("Alert delivery failed", {
        sink: sink.name ?? sink.type,
        type: alert.type,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }

  private async deliverMail(sink: EmailAlertSinkConfig, alert: PreparedAlert): Promise<void> {
    const message = renderAlertMail(sink, alert);
    const delays = this.options.mailRetryDelaysMs ?? MAIL_RETRY_DELAYS_MS;
    for (let attempt = 0; ; attempt += 1) {
      try {
        const { rejected } = await this.mailer(sink, message);
        if (rejected > 0) {
          this.options.logger?.warn("Alert e-mail refused for some recipients", {
            sink: sink.name ?? sink.type,
            type: alert.type,
            rejected,
            recipients: sink.to.length,
          });
        }
        return;
      } catch (error) {
        const delay = delays[attempt];
        if (delay === undefined || error instanceof PermanentSmtpError) throw error;
        await new Promise<void>((resolve) => {
          setTimeout(resolve, delay).unref();
        });
      }
    }
  }
}

let current: AlertDispatcher | undefined;

/** Installs (or with `undefined` removes) the process-wide dispatcher. */
export function setAlertDispatcher(dispatcher: AlertDispatcher | undefined): void {
  current = dispatcher?.active ? dispatcher : undefined;
}

/** Reports an operational event. A no-op until a dispatcher with sinks is installed. */
export function emitAlert(event: AlertEvent): void {
  if (current === undefined) return;
  void current.dispatch(event);
}

/** Awaitable variant for tests. */
export function emitAlertAndWait(event: AlertEvent): Promise<void> {
  return current === undefined ? Promise.resolve() : current.dispatch(event);
}

/** Whether any sink is configured; lets emitters skip building an event. */
export function alertingActive(): boolean {
  return current !== undefined;
}
