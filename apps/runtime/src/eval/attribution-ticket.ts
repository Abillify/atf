// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Attribution ticket (ADR 0079, WS25-T09): render the failure-attribution
 * view as a Markdown work item — class, frequency, affected nodes, evidence,
 * execution ids and the WS-26 optimizer suggestion — so a failure window
 * becomes something a developer can pick up without opening a single trace.
 *
 * Privacy by construction: the input is the attribution view (ids, classes,
 * evidence), never traces. Message content cannot reach a ticket because it
 * is never read here. As a second line of defence the rendered text is
 * scanned with the deterministic PII detectors before it is returned —
 * engine diagnostics occasionally quote tool output, and a ticket that
 * carried personal data would leak it into a ticket system. A hit refuses
 * the render (fail closed), it is never redacted into silence.
 *
 * There is deliberately NO integration with GitHub, Jira or any other
 * ticket system: this module writes text, the operator decides where it
 * goes. Pure — no I/O, no network. No `any` at module boundaries.
 */

import { findPiiMatches, type PiiType } from "../graph/output-guardrails.js";
import {
  CLASS_OPTIMIZABLE_FIELDS,
  type AttributionEvidence,
  type FailureClass,
} from "./failure-attribution.js";

/** One attributed execution as the ticket sees it — ids and evidence only. */
export interface TicketExecution {
  executionId: string;
  class: FailureClass;
  /** The rule that fired, listed per class for traceability. */
  ruleId: string;
  evidence: AttributionEvidence[];
}

export interface AttributionTicketInput {
  flowId: string;
  executions: readonly TicketExecution[];
  /** Restrict the ticket to one class; default: every class present. */
  onlyClass?: FailureClass;
  /** Traces scanned in the window — context line, not a counted number. */
  tracesScanned?: number;
  /** Window start (ISO string) — context line. */
  since?: string;
  /** Timestamp stamped into the ticket; injectable for deterministic tests. */
  generatedAt?: string;
}

/**
 * The regex-checkable PII types (ADR-0015: `person`/`location`/`organization`
 * have no deterministic detector and would silently match nothing here).
 */
const TICKET_PII_TYPES: readonly PiiType[] = [
  "secret",
  "email",
  "iban",
  "euVatId",
  "deTaxId",
  "deSocialId",
  "creditCard",
  "ssn",
  "ipv4",
  "phone",
];

/** Evidence bullets per class — a ticket points at traces, it is not one. */
const MAX_EVIDENCE_LINES = 10;
/** Execution ids listed per class before "+N more". */
const MAX_TICKET_EXECUTION_IDS = 20;

/**
 * Render the Markdown ticket. Classes are ordered by frequency (desc), ties
 * by name; nodes by affected-execution count (desc), ties by id. Throws when
 * the rendered text contains deterministic PII — the operator then reviews
 * the evidence manually instead of shipping a leaking ticket.
 */
export function renderAttributionTicket(input: AttributionTicketInput): string {
  const rows =
    input.onlyClass === undefined
      ? [...input.executions]
      : input.executions.filter((r) => r.class === input.onlyClass);

  const lines: string[] = [];
  lines.push(`# Failure attribution: ${input.flowId}`);
  lines.push("");
  const meta: string[] = [`Generated: ${input.generatedAt ?? new Date().toISOString()}`];
  if (input.tracesScanned !== undefined) meta.push(`Traces scanned: ${input.tracesScanned}`);
  if (input.since !== undefined) meta.push(`Since: ${input.since}`);
  lines.push(meta.join(" · "));
  lines.push("");

  if (rows.length === 0) {
    lines.push("No attributed failures in the current debug-trace window.");
    lines.push("");
  } else {
    const byClass = new Map<FailureClass, TicketExecution[]>();
    for (const row of rows) {
      const list = byClass.get(row.class);
      if (list === undefined) byClass.set(row.class, [row]);
      else list.push(row);
    }
    const ordered = [...byClass.entries()].sort(
      (a, b) => b[1].length - a[1].length || a[0].localeCompare(b[0]),
    );
    for (const [klass, list] of ordered) lines.push(...classSection(klass, list, rows.length));
  }

  lines.push("---");
  lines.push("");
  lines.push(
    "Generated from trace metadata only (ADR 0079): classes, counts, nodes, signals and " +
      "execution ids — never message content.",
  );
  lines.push("");

  const text = lines.join("\n");
  const matches = findPiiMatches(text, TICKET_PII_TYPES);
  if (matches.length > 0) {
    const kinds = [...new Set(matches.map((m) => m.type))].sort();
    throw new Error(
      `the rendered ticket contains personal data (${kinds.join(", ")}). A diagnostic ` +
        "detail in the attribution window carries it — review the evidence manually.",
    );
  }
  return text;
}

/** One `## <class>` section: frequency, nodes, evidence, ids, suggestion. */
function classSection(
  klass: FailureClass,
  list: readonly TicketExecution[],
  total: number,
): string[] {
  const lines: string[] = [];
  const share = Math.round((list.length / total) * 100);
  lines.push(
    `## ${klass} — ${list.length} execution${list.length === 1 ? "" : "s"} (${share}% of candidates)`,
  );
  lines.push("");

  const rules = [...new Set(list.map((r) => r.ruleId))].sort();
  lines.push(`Rules: ${rules.map((r) => `\`${r}\``).join(", ")}`);
  lines.push("");

  // A node counts an execution once, however many evidence entries name it.
  const nodeCounts = new Map<string, Set<string>>();
  for (const row of list) {
    for (const ev of row.evidence) {
      if (ev.nodeId === undefined) continue;
      const ids = nodeCounts.get(ev.nodeId) ?? new Set<string>();
      ids.add(row.executionId);
      nodeCounts.set(ev.nodeId, ids);
    }
  }
  const nodes = [...nodeCounts.entries()].sort(
    (a, b) => b[1].size - a[1].size || a[0].localeCompare(b[0]),
  );
  lines.push(
    nodes.length === 0
      ? "Affected nodes: none reported (feedback-only attribution)."
      : `Affected nodes: ${nodes.map(([id, ids]) => `\`${id}\` (${ids.size})`).join(", ")}`,
  );
  lines.push("");

  lines.push("Evidence:");
  const bullets: string[] = [];
  for (const row of list) {
    for (const ev of row.evidence) {
      bullets.push(
        `- \`${ev.signal}\`${ev.nodeId !== undefined ? ` on node \`${ev.nodeId}\`` : ""} — ` +
          `${ev.detail} _(execution ${row.executionId})_`,
      );
    }
  }
  for (const bullet of bullets.slice(0, MAX_EVIDENCE_LINES)) lines.push(bullet);
  if (bullets.length > MAX_EVIDENCE_LINES) {
    lines.push(`- _(+${bullets.length - MAX_EVIDENCE_LINES} more)_`);
  }
  lines.push("");

  const ids = [...new Set(list.map((r) => r.executionId))];
  const shown = ids.slice(0, MAX_TICKET_EXECUTION_IDS).map((id) => `\`${id}\``).join(", ");
  const more = ids.length > MAX_TICKET_EXECUTION_IDS ? ` _(+${ids.length - MAX_TICKET_EXECUTION_IDS} more)_` : "";
  lines.push(`Execution ids: ${shown}${more}`);
  lines.push("");

  const fields = CLASS_OPTIMIZABLE_FIELDS[klass];
  lines.push(
    fields !== undefined && fields.length > 0
      ? `Suggestion (WS-26 field search): tune ${fields.map((f) => `\`${f}\``).join(", ")} on the affected nodes.`
      : "Suggestion: no optimizer field addresses this class — the fix is a flow, prompt or policy change.",
  );
  lines.push("");
  return lines;
}
