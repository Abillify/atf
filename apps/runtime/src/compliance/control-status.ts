// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Per-control status change detection (ADR 0078 decision 7, WS24-T14).
 *
 * The posture monitor (WS24-T13) recomputes the posture report on a cadence;
 * this module turns each report into the two observables the plan asks for:
 *
 * - one audit-log entry `compliance.control_status_changed` per control whose
 *   finding status CHANGED between two rounds (details: framework, control,
 *   old and new status) — never on unchanged rounds, so the hash-chained log
 *   stays a transition history, not a heartbeat;
 * - the current per-control status for the `atf_compliance_control_status`
 *   gauge (1 = satisfied, 0 = not-satisfied), read on render.
 *
 * The per-control status is the SAME derivation the OSCAL assessment-results
 * export uses (`deriveFindingStatus`): all assigned posture checks ok →
 * satisfied; any fail or weakened (warn) or missing → not-satisfied; no
 * assignment → not-applicable. One truth, two consumers.
 *
 * The first observed round is the baseline and emits nothing: there is no
 * previous state to have changed from. Controls that appear or disappear
 * between rounds (a customer mapping file added or removed on hot-reload)
 * update the tracked map silently — a control without a previous status has
 * not "changed".
 */

import type { AuditLog } from "../observability/audit-log.js";
import type { PostureCheck, PostureReport } from "./posture.js";
import { deriveFindingStatus, type FindingStatus } from "./oscal/assessment-results.js";
import type { OscalFrameworkSource } from "./oscal/component-definition.js";

/** Audit action emitted once per control whose finding status changed. */
export const CONTROL_STATUS_CHANGED_ACTION = "compliance.control_status_changed";

/** Name of the per-control status gauge (1 = satisfied, 0 = not-satisfied). */
export const CONTROL_STATUS_METRIC = "atf_compliance_control_status";

/** Actor of the change events: the background monitor, not a request actor. */
export const CONTROL_STATUS_ACTOR = "posture-monitor";

/** One observed transition of a single control. */
export interface ControlStatusChange {
  framework: string;
  control: string;
  from: FindingStatus;
  to: FindingStatus;
}

/** One entry of the gauge series (not-applicable controls carry no series). */
export interface ControlStatusSeries {
  framework: string;
  control: string;
  satisfied: boolean;
}

function statusKey(framework: string, control: string): string {
  // \u0000 cannot appear in framework ids or control ids (both are tokens or
  // token-space words), so the key is unambiguous.
  return `${framework}\u0000${control}`;
}

/**
 * Derive the finding status of every control of every framework source from
 * one posture report. Pure; exported for tests.
 */
export function controlStatuses(
  report: PostureReport,
  sources: readonly OscalFrameworkSource[],
): Map<string, FindingStatus> {
  const checksById = new Map<string, PostureCheck>();
  for (const check of report.checks) checksById.set(check.id, check);
  const statuses = new Map<string, FindingStatus>();
  for (const source of sources) {
    for (const requirement of source.requirements) {
      statuses.set(
        statusKey(source.framework, requirement.control_id),
        deriveFindingStatus(
          requirement.control_id,
          requirement.posture_checks,
          checksById,
        ).status,
      );
    }
  }
  return statuses;
}

/**
 * Tracks the per-control finding status across posture rounds and reports
 * transitions. Not thread-safe by design — one runtime process, one monitor.
 */
export class ControlStatusTracker {
  private last: Map<string, FindingStatus> | undefined;

  /**
   * Observe one round: returns the transitions since the previous round and
   * stores the new state. The first round is the baseline (no transitions).
   * A control present in both rounds with a different status is one change;
   * appearing/disappearing controls update the map without an event.
   */
  observe(
    report: PostureReport,
    sources: readonly OscalFrameworkSource[],
  ): ControlStatusChange[] {
    const current = controlStatuses(report, sources);
    const changes: ControlStatusChange[] = [];
    if (this.last !== undefined) {
      for (const [key, to] of current) {
        const from = this.last.get(key);
        if (from === undefined || from === to) continue;
        const [framework = "", control = ""] = key.split("\u0000");
        changes.push({ framework, control, from, to });
      }
    }
    this.last = current;
    return changes;
  }

  /**
   * Current gauge series: applicable controls only (not-applicable carries no
   * series — absence is the signal, and the catalog's not-applicable controls
   * would otherwise dominate the output). Empty before the first round.
   */
  series(): ControlStatusSeries[] {
    if (this.last === undefined) return [];
    const out: ControlStatusSeries[] = [];
    for (const [key, status] of this.last) {
      if (status === "not-applicable") continue;
      const [framework = "", control = ""] = key.split("\u0000");
      out.push({ framework, control, satisfied: status === "satisfied" });
    }
    return out;
  }
}

export interface ControlStatusObserverOptions {
  /** Tracker holding the previous round; create one per runtime process. */
  tracker: ControlStatusTracker;
  /** Framework sources (catalogs + customer mappings). May throw — the error
   * reaches the posture monitor's onError, the next round retries. */
  sources: () => readonly OscalFrameworkSource[];
  /** Audit log receiving one entry per transition. Absent → no events. */
  auditLog?: AuditLog;
  /** Additional sink per transition (alerting hook, tests). */
  onChange?: (change: ControlStatusChange) => void;
}

/**
 * Observe one posture round: derive per-control statuses, emit one audit
 * entry per transition, forward transitions to `onChange`. Returns the
 * transitions (tests, alerting).
 */
export function observeControlStatuses(
  report: PostureReport,
  options: ControlStatusObserverOptions,
): ControlStatusChange[] {
  const changes = options.tracker.observe(report, options.sources());
  for (const change of changes) {
    options.auditLog?.record({
      actor: CONTROL_STATUS_ACTOR,
      action: CONTROL_STATUS_CHANGED_ACTION,
      target: `${change.framework}:${change.control}`,
      outcome: "success",
      details: {
        framework: change.framework,
        control: change.control,
        from: change.from,
        to: change.to,
        score: report.score,
      },
    });
    options.onChange?.(change);
  }
  return changes;
}
