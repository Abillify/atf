// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Alerting rule: a framework control that falls to not-satisfied
 * (ADR 0078 decision 7, WS24-T15).
 *
 * The posture monitor's control-status observer (WS24-T14) reports every
 * finding-status transition through its `onChange` seam; this rule turns the
 * one direction that matters operationally — a control FALLING to
 * not-satisfied — into a `control_not_satisfied` event on the central
 * `ALERT_SINKS` dispatcher. Recovery is deliberately silent: the gauge
 * `atf_compliance_control_status` and the audit trail already show it, and a
 * sink that wants recoveries can watch the metric.
 *
 * The cooldown key is `framework:control`, so a flapping control produces one
 * message per cooldown window (dispatcher default 15 minutes), not a stream.
 * Like every emitter, this stays a no-op while no dispatcher with sinks is
 * installed; the event carries identifiers only, never control text.
 *
 * The parameter is a structural subset of `ControlStatusChange` so the
 * alerting module keeps its dependency direction (subsystems import
 * alerting, never the other way) — same pattern as `PendingLike` in
 * approval-backlog-watcher.ts.
 */

import { alertingActive, emitAlert } from "./alert-dispatcher.js";

/** The one transition direction this rule reacts to. */
const NOT_SATISFIED = "not-satisfied";

export interface ControlStatusLike {
  framework: string;
  control: string;
  from: string;
  to: string;
}

/**
 * Emit one `control_not_satisfied` alert when a control fell to
 * not-satisfied. Other transitions are ignored. Never throws.
 */
export function alertControlNotSatisfied(change: ControlStatusLike): void {
  if (change.to !== NOT_SATISFIED) return;
  if (!alertingActive()) return;
  emitAlert({
    type: "control_not_satisfied",
    severity: "warning",
    key: `${change.framework}:${change.control}`,
    summary: `Control ${change.control} (${change.framework}) fell from ${change.from} to ${change.to}.`,
    fields: {
      framework: change.framework,
      control: change.control,
      from: change.from,
      to: change.to,
    },
  });
}
