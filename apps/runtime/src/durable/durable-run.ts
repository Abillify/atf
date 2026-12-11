// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Durable runs (ADR 0056). An async job that is interrupted starts its flow
 * again; this journal makes the second attempt repeat the first one instead
 * of redoing it. Every model answer and tool result of the first attempt is
 * recorded under the hash of its input, so the new attempt gets the same
 * answers to the same questions, at no cost, until it reaches the point where
 * the first one stopped.
 *
 * Writes are at most once:
 *  - a recorded result is returned, the tool is not called;
 *  - a write that was started and has no result may have happened; that tool
 *    is not called again in this run;
 *  - a write the first attempt did not make, while one it did make has not
 *    come up, means the model now words things differently. It is told what
 *    already happened instead of doing it a second time.
 *
 * An approval that takes long does not hold the run: the run ends, and starts
 * again (the same way) when somebody has decided.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import { canonicalJson } from "@atf/canonical-json";
import type { DurableRunStore, JournalStep } from "./run-store.js";

const storage = new AsyncLocalStorage<DurableRun>();

/** The durable run this code executes in, if any. */
export function currentDurableRun(): DurableRun | undefined {
  return storage.getStore();
}

/** JSON that brings Date and Uint8Array back as what they were. */
export function encodeResult(value: unknown): string {
  return JSON.stringify(value, function (this: Record<string, unknown>, key, v: unknown) {
    const raw = this[key];
    if (raw instanceof Date) return { $date: raw.toISOString() };
    if (raw instanceof Uint8Array) return { $bytes: Buffer.from(raw).toString("base64") };
    return v;
  }) ?? "null";
}

export function decodeResult(text: string): unknown {
  return JSON.parse(text, (_key, v: unknown) => {
    if (v !== null && typeof v === "object" && Object.keys(v).length === 1) {
      const tagged = v as { $date?: unknown; $bytes?: unknown };
      if (typeof tagged.$date === "string") return new Date(tagged.$date);
      if (typeof tagged.$bytes === "string")
        return new Uint8Array(Buffer.from(tagged.$bytes, "base64"));
    }
    return v;
  });
}

export type WriteVerdict =
  | { kind: "run"; key: string }
  | { kind: "recorded"; result: unknown }
  /** Must not run; `message` tells the model why. */
  | { kind: "refused"; message: string };

export class DurableRun {
  /** Steps of earlier attempts, and whether this one has come across them. */
  private readonly prior = new Map<string, { step: JournalStep; seen: boolean }>();
  private readonly occurrences = new Map<string, number>();
  /** Set once the run gives up its place to wait for a person. */
  suspended = false;

  private constructor(
    readonly runId: string,
    readonly store: DurableRunStore,
    private readonly abort: () => void,
    prior: JournalStep[],
  ) {
    for (const step of prior) this.prior.set(step.key, { step, seen: false });
  }

  static async open(
    store: DurableRunStore,
    run: Parameters<DurableRunStore["open"]>[0],
    abort: () => void,
  ): Promise<DurableRun | undefined> {
    if (!(await store.open(run))) return undefined;
    return new DurableRun(run.runId, store, abort, await store.steps(run.runId));
  }

  execute<T>(fn: () => Promise<T>): Promise<T> {
    return storage.run(this, fn);
  }

  /** Ends this attempt; the run continues when its approvals are decided. */
  suspend(): void {
    this.suspended = true;
    this.abort();
  }

  /** The key of the next step with this input. */
  key(kind: "model" | "tool" | "approval", input: unknown): string {
    const hash = createHash("sha256")
      .update(canonicalJson(JSON.parse(encodeResult(input))))
      .digest("hex");
    const id = `${kind}:${hash}`;
    const n = this.occurrences.get(id) ?? 0;
    this.occurrences.set(id, n + 1);
    return `${id}:${n}`;
  }

  /** The recorded result of a step, if an earlier attempt finished it. */
  recorded(key: string): { result: unknown } | undefined {
    const prior = this.prior.get(key);
    if (prior?.step.result === undefined) return undefined;
    prior.seen = true;
    return { result: decodeResult(prior.step.result) };
  }

  async record(key: string, label: string, result: unknown): Promise<void> {
    await this.store.finishStep(this.runId, { key, label, result: encodeResult(result) });
  }

  /** Decides whether a call that changes something may run. */
  async beforeWrite(label: string, input: unknown): Promise<WriteVerdict> {
    const key = this.key("tool", input);
    const same = [...this.prior.values()].filter(
      (p) => p.step.label === label && p.step.key.startsWith("tool:"),
    );
    if (same.some((p) => p.step.result === undefined)) {
      return {
        kind: "refused",
        message:
          `This run was interrupted while "${label}" was running, so it may already have taken effect. ` +
          "It was NOT called again. Tell the user to check, and do not call it again.",
      };
    }
    const known = this.recorded(key);
    if (known !== undefined) return { kind: "recorded", result: known.result };
    const missed = same.filter((p) => !p.seen);
    if (missed.length > 0) {
      for (const p of missed) p.seen = true;
      return {
        kind: "refused",
        message:
          `Before an interruption, this run already called "${label}". The call was NOT made again. ` +
          `Results of the earlier calls: ${missed.map((p) => p.step.result).join("; ").slice(0, 4000)}. ` +
          "Continue from there. Call it again only for something those calls did not do.",
      };
    }
    // The intent is on record before the call leaves.
    if (!(await this.store.startStep(this.runId, { key, label }))) {
      return {
        kind: "refused",
        message: `Another attempt of this run is already calling "${label}". It was NOT called again.`,
      };
    }
    return { kind: "run", key };
  }
}
