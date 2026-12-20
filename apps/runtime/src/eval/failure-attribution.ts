// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Automatic failure attribution (`src/eval/failure-attribution.ts`, ADR 0079)
 *
 * Attributes one execution to exactly one failure class from a fixed taxonomy,
 * computed on demand from a recorded `DebugTrace` plus optional user feedback.
 * Pure module: no I/O, no clock, no LLM — same trace in, same attribution out,
 * always (pinned by the determinism test).
 *
 * The rule table is evaluated in priority order and the FIRST match wins; the
 * order is normative (ADR 0079 Decision 1) and may only change with the ADR
 * amended. Every attribution carries evidence (Belegpflicht, Decision 2): the
 * concrete signal, the node it was seen on where applicable, and a one-line
 * detail. If no rule's signals match, the class is `unknown` — never a hunch.
 *
 * Signal availability was verified against the trace in WS25-T02; the codes
 * below are literals on purpose (same convention as `bench-capture.ts`): a
 * renamed emitting code silently loses a signal, a stale one never matches.
 * All signals are metadata, so attribution also works under
 * `content_logging: "metadata-only"` — except the two reads explicitly marked
 * "full content logging" below, which degrade to no-match when the store
 * stripped tool payloads.
 */

import type { DebugNodeTrace, DebugTrace } from "../types/debug-trace.js";

/** The failure taxonomy of ADR 0079, in priority order. */
export const FAILURE_CLASSES = [
  "policy_block",
  "budget_exhausted",
  "tool_loop",
  "tool_error",
  "context_truncation",
  "model_failure",
  "hallucination",
  "retrieval_miss",
  "intent_mismatch",
  "unknown",
] as const;
export type FailureClass = (typeof FAILURE_CLASSES)[number];

/** One piece of evidence: what signal, on which node, with a short detail. */
export interface AttributionEvidence {
  /** Graph node the signal was seen on, when node-scoped. */
  nodeId?: string;
  /** The concrete signal: diagnostic code, trace field or feedback reason. */
  signal: string;
  /** One-line detail (ids, counts, scores — never message content). */
  detail: string;
}

/** The attribution result for one execution (ADR 0079 Decision 2). */
export interface ExecutionAttribution {
  class: FailureClass;
  /** Identifies the rule that fired, so the table can evolve safely. */
  ruleId: string;
  evidence: AttributionEvidence[];
}

/** The feedback slice attribution reads — join of `execution-feedback.ts`. */
export interface AttributionFeedback {
  rating?: "up" | "down";
  reasons: readonly string[];
}

/** Feedback reasons that never attribute (ADR 0079 Decision 1). */
const CONTEXT_ONLY_REASONS = ["too_long", "slow", "wrong_action"] as const;

// ---------------------------------------------------------------------------
// Signal reading (verified in WS25-T02)
// ---------------------------------------------------------------------------

/** One diagnostics-timeline entry with the node it belongs to. */
interface DiagnosticHit {
  nodeId: string;
  code: string;
  details?: Record<string, unknown>;
}

/** Every diagnostics entry of every node, in trace order. */
function allDiagnostics(trace: DebugTrace): DiagnosticHit[] {
  const out: DiagnosticHit[] = [];
  for (const node of trace.nodes) {
    for (const diagnostic of node.diagnostics ?? []) {
      out.push({
        nodeId: node.node_id,
        code: diagnostic.code,
        ...(diagnostic.details !== undefined
          ? { details: diagnostic.details }
          : {}),
      });
    }
  }
  return out;
}

function diagnosticsWithCodes(
  hits: readonly DiagnosticHit[],
  codes: readonly string[],
): DiagnosticHit[] {
  return hits.filter((hit) => codes.includes(hit.code));
}

function evidenceFromDiagnostics(
  hits: readonly DiagnosticHit[],
  limit = 5,
): AttributionEvidence[] {
  return hits.slice(0, limit).map((hit) => ({
    nodeId: hit.nodeId,
    signal: hit.code,
    detail:
      hit.details === undefined
        ? "diagnostic recorded on this node"
        : `details: ${JSON.stringify(hit.details).slice(0, 200)}`,
  }));
}

/**
 * Engine denial envelopes on tool results (full content logging only —
 * `stripToolCallContent` nulls `result` under metadata-only). The codes are
 * the fixed engine copy of `graph/message-mapping.ts`.
 */
const DENIAL_ENVELOPE_CODES = [
  "approval_denied",
  "approval_timeout",
  "policy_denied",
] as const;

interface DenialEnvelopeHit {
  nodeId: string;
  tool: string;
  code: (typeof DENIAL_ENVELOPE_CODES)[number];
}

function denialEnvelopes(nodes: readonly DebugNodeTrace[]): DenialEnvelopeHit[] {
  const out: DenialEnvelopeHit[] = [];
  for (const node of nodes) {
    for (const call of node.tool_calls ?? []) {
      if (call.result === null || typeof call.result !== "object") continue;
      const result = call.result as Record<string, unknown>;
      if (result.isError !== true) continue;
      const error = result.error;
      if (error === null || typeof error !== "object") continue;
      const code = (error as Record<string, unknown>).code;
      if (
        typeof code === "string" &&
        (DENIAL_ENVELOPE_CODES as readonly string[]).includes(code)
      ) {
        out.push({
          nodeId: node.node_id,
          tool: call.name,
          code: code as (typeof DENIAL_ENVELOPE_CODES)[number],
        });
      }
    }
  }
  return out;
}

/**
 * The same tool called at least `threshold` times with byte-identical
 * arguments. Calls whose arguments were stripped (metadata-only logs them as
 * `null`) are skipped — `null` would falsely match every other stripped call
 * of the same tool.
 */
function repeatedIdenticalCalls(
  nodes: readonly DebugNodeTrace[],
  threshold = 3,
): AttributionEvidence[] {
  const counts = new Map<string, { count: number; nodeId: string }>();
  for (const node of nodes) {
    for (const call of node.tool_calls ?? []) {
      if (call.arguments === null || call.arguments === undefined) continue;
      const key = `${call.name}\u0000${JSON.stringify(call.arguments)}`;
      const seen = counts.get(key);
      if (seen === undefined) {
        counts.set(key, { count: 1, nodeId: node.node_id });
      } else {
        seen.count += 1;
      }
    }
  }
  const out: AttributionEvidence[] = [];
  for (const [key, { count, nodeId }] of counts) {
    if (count < threshold) continue;
    out.push({
      nodeId,
      signal: "identical_tool_call_repeated",
      detail: `${key.slice(0, key.indexOf("\u0000"))} called ${count}x with identical arguments`,
    });
  }
  return out;
}

/** Retrieval tool call that came back with zero hits (full logging only). */
function retrievalWithoutHits(nodes: readonly DebugNodeTrace[]): AttributionEvidence[] {
  const out: AttributionEvidence[] = [];
  for (const node of nodes) {
    for (const call of node.tool_calls ?? []) {
      if (!call.name.startsWith("retrieval/")) continue;
      if (call.result === null || typeof call.result !== "object") continue;
      const result = call.result as Record<string, unknown>;
      const chunks = Array.isArray(result.chunks) ? result.chunks : undefined;
      const retrieved =
        typeof result.retrieved === "number" ? result.retrieved : undefined;
      const empty =
        retrieved === 0 || (chunks !== undefined && chunks.length === 0);
      if (empty && call.is_error !== true) {
        out.push({
          nodeId: node.node_id,
          signal: "retrieval_without_hits",
          detail: `${call.name} returned no chunks`,
        });
      }
    }
  }
  return out;
}

/** `answer_sources_check` entries that report unresolved citation markers. */
function unresolvedSourceMarkers(hits: readonly DiagnosticHit[]): DiagnosticHit[] {
  return hits.filter((hit) => {
    if (hit.code !== "answer_sources_check") return false;
    const unresolved = hit.details?.unresolved_markers;
    return Array.isArray(unresolved) && unresolved.length > 0;
  });
}

// ---------------------------------------------------------------------------
// Rule table (priority order = normative, ADR 0079 Decision 1)
// ---------------------------------------------------------------------------

interface RuleContext {
  trace: DebugTrace;
  diagnostics: DiagnosticHit[];
  feedbackReasons: ReadonlySet<string>;
}

interface AttributionRule {
  /** Stable identifier reported as `ruleId` when the rule fires. */
  ruleId: string;
  /** Evidence when the rule matches; `undefined` when it does not. */
  classify(ctx: RuleContext): AttributionEvidence[] | undefined;
}

/** Diagnostic-code sets per class (exact strings, WS25-T02 verified). */
const BUDGET_CODES = [
  "budget_exceeded",
  "harness_budget_limit",
  "transaction_budget_exceeded",
] as const;
const LOOP_CODES = ["tool_loop_blocked", "repetition_aborted"] as const;
const TOOL_ERROR_CODES = ["tool_execution_failed", "tool_result_error"] as const;
const CONTEXT_CODES = [
  "llm_output_length_limit",
  "context_truncated",
  "context_length_retry",
] as const;
const MODEL_FAILURE_CODES = [
  "empty_response",
  "structured_output_failed",
  "llm_provider_candidate_failed",
  "text_tool_call_unrecoverable",
] as const;

/**
 * The diagnostic codes each class is defined by — the same literals the rules
 * match on. Exported for the targeted bench cases of WS25-T08
 * (`bench capture --from-attribution`): a captured case asserts that none of
 * the codes defining the failure come back. Classes without codes
 * (`retrieval_miss`, `intent_mismatch`, `unknown`) carry no diagnostic
 * signature — their bench assertions come from tools or from nothing.
 */
export const CLASS_SIGNAL_CODES: Readonly<Partial<Record<FailureClass, readonly string[]>>> = {
  policy_block: ["tool_denied_by_policy"],
  budget_exhausted: BUDGET_CODES,
  tool_loop: LOOP_CODES,
  tool_error: TOOL_ERROR_CODES,
  context_truncation: CONTEXT_CODES,
  model_failure: MODEL_FAILURE_CODES,
  hallucination: ["citation_marker_out_of_range"],
};

/**
 * Which optimizer fields (WS-26 field search) can address each class — the
 * suggestion source for the ticket text (WS25-T09) and the input for
 * attribution-driven optimization (WS-26). Every key is an entry of
 * `OPTIMIZABLE_FIELDS` (`graph/field-search.ts`); a test pins that, so a
 * renamed knob fails loudly instead of suggesting a field the optimizer
 * would never touch. Classes without an entry are not knob problems — they
 * need a flow, prompt or policy change, and no field is invented for them.
 */
export const CLASS_OPTIMIZABLE_FIELDS: Readonly<Partial<Record<FailureClass, readonly string[]>>> = {
  tool_loop: ["toolLoopGuard.churnWarnAt", "toolLoopGuard.churnBlockAt", "maxToolSteps"],
  context_truncation: [
    "historyCompression.thresholdRatio",
    "toolResultBudget.perResultChars",
    "toolResultBudget.perTurnChars",
  ],
  retrieval_miss: ["topK"],
};

export const ATTRIBUTION_RULES: readonly AttributionRule[] = [
  {
    // 1. Human/policy denial. The outcome diagnostics carry
    // details.outcome; a plain approval denial without taint/argument policy
    // exists only as the tool-result envelope (full logging).
    ruleId: "policy_block/denial-signals",
    classify(ctx) {
      const evidence: AttributionEvidence[] = [];
      evidence.push(
        ...evidenceFromDiagnostics(
          diagnosticsWithCodes(ctx.diagnostics, ["tool_denied_by_policy"]),
        ),
      );
      evidence.push(
        ...evidenceFromDiagnostics(
          diagnosticsWithCodes(ctx.diagnostics, [
            "tainted_write_tool_approval",
            "argument_policy_decision",
          ]).filter(
            (hit) =>
              hit.details?.outcome === "denied" ||
              hit.details?.outcome === "no_gate",
          ),
        ),
      );
      for (const hit of denialEnvelopes(ctx.trace.nodes).slice(0, 5)) {
        evidence.push({
          nodeId: hit.nodeId,
          signal: hit.code,
          detail: `tool ${hit.tool} was denied by the approval/policy gate`,
        });
      }
      return evidence.length > 0 ? evidence : undefined;
    },
  },
  {
    // 2. An execution budget stopped the run.
    ruleId: "budget_exhausted/budget-diagnostics",
    classify(ctx) {
      const hits = diagnosticsWithCodes(ctx.diagnostics, BUDGET_CODES);
      return hits.length > 0 ? evidenceFromDiagnostics(hits) : undefined;
    },
  },
  {
    // 3. Loop before tool_error on purpose: the loop is the cause, the
    // failing call is its symptom.
    ruleId: "tool_loop/loop-signals",
    classify(ctx) {
      const evidence = evidenceFromDiagnostics(
        diagnosticsWithCodes(ctx.diagnostics, LOOP_CODES),
      );
      evidence.push(...repeatedIdenticalCalls(ctx.trace.nodes).slice(0, 5));
      return evidence.length > 0 ? evidence : undefined;
    },
  },
  {
    // 4. A tool call failed (not covered by the higher rules).
    ruleId: "tool_error/tool-diagnostics",
    classify(ctx) {
      const hits = diagnosticsWithCodes(ctx.diagnostics, TOOL_ERROR_CODES);
      return hits.length > 0 ? evidenceFromDiagnostics(hits) : undefined;
    },
  },
  {
    // 5. Context pressure. The history part needs the feedback combination
    // (compressed AND rejected incomplete) — compression alone is normal.
    ruleId: "context_truncation/context-signals",
    classify(ctx) {
      const evidence = evidenceFromDiagnostics(
        diagnosticsWithCodes(ctx.diagnostics, CONTEXT_CODES),
      );
      if (evidence.length > 0) return evidence;
      const summarized = diagnosticsWithCodes(ctx.diagnostics, [
        "history_summarized",
      ]);
      if (
        summarized.length > 0 &&
        ctx.feedbackReasons.has("incomplete")
      ) {
        return [
          ...evidenceFromDiagnostics(summarized, 1),
          {
            signal: "feedback:incomplete",
            detail: "history was compressed and the answer was rejected incomplete",
          },
        ];
      }
      return undefined;
    },
  },
  {
    // 6. The model/provider could not produce a usable answer.
    ruleId: "model_failure/model-diagnostics",
    classify(ctx) {
      const hits = diagnosticsWithCodes(ctx.diagnostics, MODEL_FAILURE_CODES);
      return hits.length > 0 ? evidenceFromDiagnostics(hits) : undefined;
    },
  },
  {
    // 7. Unsupported content. `passed` is the gate's own verdict — the
    // threshold itself is not part of the trace.
    ruleId: "hallucination/groundedness-and-citations",
    classify(ctx) {
      const evidence: AttributionEvidence[] = [];
      for (const node of ctx.trace.nodes) {
        if (node.groundedness?.passed === false) {
          evidence.push({
            nodeId: node.node_id,
            signal: "groundedness_failed",
            detail: `groundedness score ${node.groundedness.score}`,
          });
        }
      }
      evidence.push(
        ...evidenceFromDiagnostics(
          diagnosticsWithCodes(ctx.diagnostics, [
            "citation_marker_out_of_range",
          ]),
        ),
      );
      return evidence.length > 0 ? evidence : undefined;
    },
  },
  {
    // 8. Weak or missing retrieval, only with a content complaint and no
    // higher rule (guaranteed by first-match-wins).
    ruleId: "retrieval_miss/weak-retrieval-with-feedback",
    classify(ctx) {
      if (
        !ctx.feedbackReasons.has("wrong_data") &&
        !ctx.feedbackReasons.has("incomplete")
      ) {
        return undefined;
      }
      const evidence = evidenceFromDiagnostics(unresolvedSourceMarkers(ctx.diagnostics));
      evidence.push(...retrievalWithoutHits(ctx.trace.nodes).slice(0, 5));
      return evidence.length > 0 ? evidence : undefined;
    },
  },
  {
    // 9. Understanding complaint with nothing else (rules 1-8 already failed).
    ruleId: "intent_mismatch/feedback-only",
    classify(ctx) {
      const evidence: AttributionEvidence[] = [];
      for (const reason of ["not_understood", "wrong_language"] as const) {
        if (ctx.feedbackReasons.has(reason)) {
          evidence.push({
            signal: `feedback:${reason}`,
            detail: "user reported the answer did not match the request",
          });
        }
      }
      return evidence.length > 0 ? evidence : undefined;
    },
  },
];

// ---------------------------------------------------------------------------
// Entry point
// ---------------------------------------------------------------------------

/**
 * Attribute one execution to one failure class. Deterministic and pure:
 * the trace and the feedback are the only inputs. `feedback` is the joined
 * feedback row(s) for the execution (reason tags are what matter); pass
 * `undefined` when none exists.
 */
export function attributeExecution(
  trace: DebugTrace,
  feedback?: AttributionFeedback,
): ExecutionAttribution {
  const reasons = new Set(feedback?.reasons ?? []);
  const ctx: RuleContext = {
    trace,
    diagnostics: allDiagnostics(trace),
    feedbackReasons: reasons,
  };
  for (const rule of ATTRIBUTION_RULES) {
    const evidence = rule.classify(ctx);
    if (evidence !== undefined) {
      return {
        class: classOfRule(rule.ruleId),
        ruleId: rule.ruleId,
        evidence: [...evidence, ...contextEvidence(reasons)],
      };
    }
  }
  return {
    class: "unknown",
    ruleId: "unknown/no-signals",
    evidence: contextEvidence(reasons),
  };
}

/** The class is the prefix of the rule id — one source of truth. */
function classOfRule(ruleId: string): FailureClass {
  const prefix = ruleId.slice(0, ruleId.indexOf("/"));
  return (FAILURE_CLASSES as readonly string[]).includes(prefix)
    ? (prefix as FailureClass)
    : "unknown";
}

/**
 * `too_long` / `slow` / `wrong_action` never attribute (ADR 0079 Decision 1),
 * but they appear as context in the evidence list.
 */
function contextEvidence(
  reasons: ReadonlySet<string>,
): AttributionEvidence[] {
  const out: AttributionEvidence[] = [];
  for (const reason of CONTEXT_ONLY_REASONS) {
    if (reasons.has(reason)) {
      out.push({
        signal: `feedback:${reason}`,
        detail: "context only — never attributes a class",
      });
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Aggregation (WS25-T05)
// ---------------------------------------------------------------------------

/** One attributed execution — the unit the aggregate counts over. */
export interface AttributionRecord {
  executionId: string;
  flowId: string;
  attribution: ExecutionAttribution;
}

/** How often one class occurred in a group, with example executions. */
export interface ClassBreakdown {
  class: FailureClass;
  count: number;
  /** Share of the group's executions (0..1), rounded to four decimals. */
  share: number;
  /** Up to {@link MAX_EXAMPLE_EXECUTION_IDS} example ids, input order. */
  exampleExecutionIds: string[];
}

/** Per-node slice of a flow summary: where in the graph the class showed up. */
export interface NodeAttributionSummary {
  nodeId: string;
  /** Executions with at least one evidence entry on this node. */
  executions: number;
  classes: ClassBreakdown[];
}

/** Per-flow slice: class counts over executions plus the node breakdown. */
export interface FlowAttributionSummary {
  flowId: string;
  executions: number;
  classes: ClassBreakdown[];
  nodes: NodeAttributionSummary[];
}

/** Example ids per class and group — enough to open a trace, not a dump. */
export const MAX_EXAMPLE_EXECUTION_IDS = 5;

/**
 * Aggregate attributed executions per flow and, within a flow, per node.
 * Pure and deterministic: classes are ordered by count (descending), ties by
 * class name; flows and nodes by id. A node counts an execution once per
 * class even when several evidence entries name it; evidence without a node
 * (feedback-only) counts in the flow view only.
 */
export function aggregateAttributions(
  records: readonly AttributionRecord[],
): FlowAttributionSummary[] {
  const byFlow = new Map<string, AttributionRecord[]>();
  for (const record of records) {
    const list = byFlow.get(record.flowId);
    if (list === undefined) byFlow.set(record.flowId, [record]);
    else list.push(record);
  }
  const out: FlowAttributionSummary[] = [];
  for (const flowId of [...byFlow.keys()].sort()) {
    const flowRecords = byFlow.get(flowId) ?? [];
    const nodeRecords = new Map<string, AttributionRecord[]>();
    for (const record of flowRecords) {
      const nodeIds = new Set(
        record.attribution.evidence
          .map((e) => e.nodeId)
          .filter((id): id is string => id !== undefined),
      );
      for (const nodeId of nodeIds) {
        const list = nodeRecords.get(nodeId);
        if (list === undefined) nodeRecords.set(nodeId, [record]);
        else list.push(record);
      }
    }
    out.push({
      flowId,
      executions: flowRecords.length,
      classes: breakdown(flowRecords, (r) => [r.attribution.class], flowRecords.length),
      nodes: [...nodeRecords.keys()].sort().map((nodeId) => {
        const list = nodeRecords.get(nodeId) ?? [];
        return {
          nodeId,
          executions: list.length,
          // Each record contributes its single class once per node it has
          // evidence on — `breakdown` dedupes by execution id.
          classes: breakdown(list, (r) => [r.attribution.class], list.length),
        };
      }),
    });
  }
  return out;
}

/** Count `classesOf(record)` per record into an ordered breakdown. */
function breakdown(
  records: readonly AttributionRecord[],
  classesOf: (record: AttributionRecord) => FailureClass[],
  total: number,
): ClassBreakdown[] {
  const counts = new Map<FailureClass, Set<string>>();
  for (const record of records) {
    for (const klass of classesOf(record)) {
      const ids = counts.get(klass);
      if (ids === undefined) counts.set(klass, new Set([record.executionId]));
      else ids.add(record.executionId);
    }
  }
  return [...counts.entries()]
    .sort(
      (a, b) =>
        b[1].size - a[1].size || a[0].localeCompare(b[0]),
    )
    .map(([klass, ids]) => ({
      class: klass,
      count: ids.size,
      share: total > 0 ? Math.round((ids.size / total) * 10_000) / 10_000 : 0,
      exampleExecutionIds: [...ids].slice(0, MAX_EXAMPLE_EXECUTION_IDS),
    }));
}
