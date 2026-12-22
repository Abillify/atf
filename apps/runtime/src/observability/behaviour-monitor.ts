// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Behavioural anomaly detection over the tool calls of a flow (ADR 0085).
 *
 * A flow's normal behaviour is learned from its own runs: which tool follows
 * which, and how much a run does. A run is scored while it happens, by the most
 * surprising single step and by the summed surprise of all steps, so an unusual
 * tool, an unusual order and an unusual amount of calls all count.
 *
 * The alarm threshold is a split-conformal quantile. Scores only grow during a
 * run, so for runs that behave like the learned ones the chance of ANY alarm in
 * a run is at most the configured rate. That is a statement about false alarms.
 * It does not say how many attacks are found: an attack that uses the usual
 * tools in the usual order is invisible here.
 *
 * A baseline is learned once per flow definition and then stays fixed. A
 * baseline that kept learning could be moved, a little at a time, by the very
 * behaviour it should report.
 */

import { existsSync, readFileSync } from "node:fs";
import { z } from "zod";
import type { NodeDiagnosticInput } from "../types/debug-trace.js";
import type { Logger } from "./logger.js";
import type { Metrics } from "./metrics.js";

export type BehaviourMode = "off" | "observe" | "approve";

/** Runs the transition model is built from; the others set the threshold. */
const TRAINING_RUNS = 50;
/** Calls recorded and scored per run, the same for learned and live runs. */
const MAX_RECORDED_CALLS = 500;
const MAX_FLOWS = 1000;
const START = "";
export const BEHAVIOUR_ANOMALY_COUNTER = "aiperator_behaviour_anomalies_total";

const BaselineFileSchema = z.object({
  format: z.literal("atf.behaviour-baseline/1"),
  flows: z.record(
    z.string(),
    z.object({
      flowDigest: z.string().min(1),
      runs: z.array(z.array(z.string().min(1)).max(MAX_RECORDED_CALLS)),
    }),
  ),
});
export type BehaviourBaselineFile = z.infer<typeof BaselineFileSchema>;

/** Runs needed before a flow is watched at this false-alarm rate. */
export function runsNeeded(rate: number): number {
  // Two scores share the rate; each needs a finite conformal quantile.
  return TRAINING_RUNS + Math.ceil(2 / rate) - 1;
}

interface Score {
  step: number;
  total: number;
}

class BehaviourModel {
  private readonly tools = new Map<string, number>();
  private readonly pairs = new Map<string, Map<string, number>>();
  private calls = 0;
  readonly limit: Score;

  constructor(runs: readonly (readonly string[])[], rate: number) {
    for (const run of runs.slice(0, TRAINING_RUNS)) {
      let previous = START;
      for (const tool of run) {
        const next = this.pairs.get(previous) ?? new Map<string, number>();
        next.set(tool, (next.get(tool) ?? 0) + 1);
        this.pairs.set(previous, next);
        this.tools.set(tool, (this.tools.get(tool) ?? 0) + 1);
        this.calls += 1;
        previous = tool;
      }
    }
    const scores = runs.slice(TRAINING_RUNS).map((run) => this.score(run));
    const rank = Math.ceil((scores.length + 1) * (1 - rate / 2));
    const quantile = (values: number[]) =>
      values.sort((a, b) => a - b)[rank - 1] ?? Number.POSITIVE_INFINITY;
    this.limit = {
      step: quantile(scores.map((score) => score.step)),
      total: quantile(scores.map((score) => score.total)),
    };
  }

  /** Bits of surprise of one step, backing off to how common the tool is. */
  surprise(previous: string, tool: string): number {
    const overall =
      ((this.tools.get(tool) ?? 0) + 0.5) /
      (this.calls + 0.5 * (this.tools.size + 1));
    const next = this.pairs.get(previous);
    const seen = next === undefined ? 0 : [...next.values()].reduce((a, b) => a + b, 0);
    return -Math.log2(((next?.get(tool) ?? 0) + overall) / (seen + 1));
  }

  knows(tool: string): boolean {
    return this.tools.has(tool);
  }

  private score(run: readonly string[]): Score {
    const score = { step: 0, total: 0 };
    let previous = START;
    for (const tool of run) {
      const bits = this.surprise(previous, tool);
      score.step = Math.max(score.step, bits);
      score.total += bits;
      previous = tool;
    }
    return score;
  }
}

export interface BehaviourFinding {
  toolRef: string;
  reason: "unknown_tool" | "unusual_step" | "unusual_amount";
}

/** The tool calls of one execution. */
export interface BehaviourRun {
  /** Call before the tool runs; reports a finding once per execution. */
  observe(toolRef: string, nodeId: string): void;
  finish(): void;
}

export interface BehaviourStatus {
  state: "learning" | "watching";
  runs: number;
  runsNeeded: number;
  anomalies: number;
}

interface FlowState {
  flowDigest: string;
  runs: string[][];
  model?: BehaviourModel;
  anomalies: number;
}

export class BehaviourMonitor {
  private readonly flows = new Map<string, FlowState>();

  constructor(
    readonly mode: Exclude<BehaviourMode, "off">,
    private readonly rate: number,
    private readonly deps: {
      metrics?: Pick<Metrics, "recordCounter">;
      logger?: Logger;
      baselines?: BehaviourBaselineFile;
    } = {},
  ) {
    if (!(rate > 0 && rate <= 0.5))
      throw new Error("BEHAVIOUR_FALSE_ALARM_RATE must be above 0 and at most 0.5");
    for (const [flowId, { flowDigest, runs }] of Object.entries(deps.baselines?.flows ?? {})) {
      const state: FlowState = { flowDigest, runs, anomalies: 0 };
      this.flows.set(flowId, state);
      this.arm(state);
    }
  }

  /** `onFinding` runs before the call that caused it is carried out. */
  begin(
    flowId: string,
    flowDigest: string,
    onFinding: (finding: BehaviourFinding, nodeId: string) => void,
  ): BehaviourRun {
    let state = this.flows.get(flowId);
    if (state === undefined || state.flowDigest !== flowDigest) {
      if (state?.model !== undefined)
        this.deps.logger?.warn("[behaviour] flow changed, its baseline is learned again", { flowId });
      if (state === undefined && this.flows.size >= MAX_FLOWS)
        return { observe: () => {}, finish: () => {} };
      state = { flowDigest, runs: [], anomalies: 0 };
      this.flows.set(flowId, state);
    }
    const own = state;
    const model = own.model;
    const calls: string[] = [];
    let previous = START;
    let total = 0;
    let reported = false;
    return {
      observe: (toolRef, nodeId) => {
        if (calls.length >= MAX_RECORDED_CALLS) return;
        calls.push(toolRef);
        if (model === undefined || reported) return;
        const bits = model.surprise(previous, toolRef);
        previous = toolRef;
        total += bits;
        const unusualStep = bits > model.limit.step;
        if (!unusualStep && total <= model.limit.total) return;
        reported = true;
        own.anomalies += 1;
        const finding: BehaviourFinding = {
          toolRef,
          reason: !unusualStep
            ? "unusual_amount"
            : model.knows(toolRef)
              ? "unusual_step"
              : "unknown_tool",
        };
        this.deps.metrics?.recordCounter(BEHAVIOUR_ANOMALY_COUNTER, {
          flow_id: flowId,
          reason: finding.reason,
        });
        this.deps.logger?.warn("[behaviour] unusual tool use", { flowId, ...finding });
        onFinding(finding, nodeId);
      },
      finish: () => {
        if (own.model !== undefined) return;
        own.runs.push(calls);
        this.arm(own);
      },
    };
  }

  status(): Record<string, BehaviourStatus> {
    return Object.fromEntries(
      [...this.flows].map(([flowId, state]) => [
        flowId,
        {
          state: state.model === undefined ? "learning" : "watching",
          runs: state.runs.length,
          runsNeeded: runsNeeded(this.rate),
          anomalies: state.anomalies,
        } satisfies BehaviourStatus,
      ]),
    );
  }

  /** The learned runs (tool names only), to review and keep over restarts. */
  baselines(): BehaviourBaselineFile {
    return {
      format: "atf.behaviour-baseline/1",
      flows: Object.fromEntries(
        [...this.flows].map(([flowId, { flowDigest, runs }]) => [flowId, { flowDigest, runs }]),
      ),
    };
  }

  private arm(state: FlowState): void {
    if (state.runs.length >= runsNeeded(this.rate))
      state.model = new BehaviourModel(state.runs, this.rate);
  }
}

export function behaviourDiagnostic(
  finding: BehaviourFinding,
  mode: BehaviourMode,
): NodeDiagnosticInput {
  const what = {
    unknown_tool: "uses a tool this flow has not used before",
    unusual_step: "calls a tool at an unusual point",
    unusual_amount: "makes unusually many or unusual calls",
  }[finding.reason];
  return {
    level: "warn",
    code: "behaviour_anomaly",
    message:
      `This run ${what} (${finding.toolRef}).` +
      (mode === "approve" ? " Write tools need approval from here on." : ""),
    details: { tool: finding.toolRef, reason: finding.reason },
  };
}

export function behaviourMonitorFromEnv(
  env: Record<string, string | undefined>,
  deps: { metrics?: Pick<Metrics, "recordCounter">; logger?: Logger },
): BehaviourMonitor | undefined {
  const mode = env.BEHAVIOUR_MONITOR?.trim() || "off";
  if (mode === "off") return undefined;
  if (mode !== "observe" && mode !== "approve")
    throw new Error("BEHAVIOUR_MONITOR must be off, observe or approve");
  const file = env.BEHAVIOUR_BASELINE_FILE?.trim();
  let baselines: BehaviourBaselineFile | undefined;
  if (file) {
    if (!existsSync(file)) throw new Error(`BEHAVIOUR_BASELINE_FILE not found: ${file}`);
    baselines = BaselineFileSchema.parse(JSON.parse(readFileSync(file, "utf8")));
  }
  return new BehaviourMonitor(
    mode,
    Number(env.BEHAVIOUR_FALSE_ALARM_RATE?.trim() || "0.02"),
    { ...deps, ...(baselines !== undefined ? { baselines } : {}) },
  );
}
