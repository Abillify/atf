// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Calibrate the abstention gate on labelled answers (ADR 0083).
 *
 *   bun run eval:grounding-calibration --answers labelled.jsonl --alpha 0.05 \
 *     --out grounding-calibration.json [--decomposer deterministic] \
 *     [--flows support,hr] [--valid-days 90]
 *
 * One JSON object per line: `{"grounding": <the receipt's grounding field>,
 * "correct": true|false}`. The score and the verifier come from the receipt, so
 * they are the ones the gate really used; `correct` is a person's judgement.
 * Exit codes: 0 written, 1 the bound cannot be reached, 64 wrong usage or input.
 */

import { readFileSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { z } from "zod";
import {
  calibrate,
  CalibrationError,
  conformalRiskThreshold,
  type LabelledAnswer,
} from "../graph/claims/calibration.js";

const RowSchema = z.object({
  correct: z.boolean(),
  grounding: z.object({
    verifier: z.object({ kind: z.string(), model: z.string() }),
    supported_ratio: z.number().min(0).max(1),
    claims: z.array(z.object({ verdict: z.string() })),
  }),
});

export interface ParsedAnswers {
  answers: LabelledAnswer[];
  verifier: { kind: string; model: string };
  /** Rows the verifier had nothing to judge on; the bound excludes them. */
  unassessed: number;
}

export function parseLabelledAnswers(jsonl: string): ParsedAnswers {
  const answers: LabelledAnswer[] = [];
  let verifier: ParsedAnswers["verifier"] | undefined;
  let unassessed = 0;
  for (const [index, line] of jsonl.split("\n").entries()) {
    if (line.trim() === "") continue;
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      throw new CalibrationError(`line ${index + 1} is not JSON`);
    }
    const row = RowSchema.safeParse(raw);
    if (!row.success)
      throw new CalibrationError(`line ${index + 1}: ${row.error.issues[0]?.message ?? "invalid"}`);
    const { grounding, correct } = row.data;
    verifier ??= grounding.verifier;
    if (
      verifier.kind !== grounding.verifier.kind ||
      verifier.model !== grounding.verifier.model
    )
      throw new CalibrationError(
        `line ${index + 1}: verifier differs from the first line; scores of two verifiers do not mix`,
      );
    // Ratio 1 without a supported claim: nothing could be assessed.
    if (
      grounding.supported_ratio === 1 &&
      !grounding.claims.some((c) => c.verdict === "supported")
    ) {
      unassessed += 1;
      continue;
    }
    answers.push({ score: grounding.supported_ratio, correct });
  }
  if (verifier === undefined) throw new CalibrationError("no labelled answers");
  return { answers, verifier, unassessed };
}

/**
 * Calibrate on one random half, measure on the other, many times: the mean
 * share of delivered wrong answers should stay at or below alpha.
 */
export function splitCheck(
  answers: readonly LabelledAnswer[],
  alpha: number,
  rounds = 500,
  random: () => number = Math.random,
): { deliveredWrong: number; delivered: number } | undefined {
  const half = Math.floor(answers.length / 2);
  let deliveredWrong = 0;
  let delivered = 0;
  for (let round = 0; round < rounds; round++) {
    const order = [...answers];
    for (let i = order.length - 1; i > 0; i--) {
      const j = Math.floor(random() * (i + 1));
      [order[i], order[j]] = [order[j] as LabelledAnswer, order[i] as LabelledAnswer];
    }
    let threshold: number;
    try {
      threshold = conformalRiskThreshold(order.slice(0, half), alpha);
    } catch {
      return undefined;
    }
    const rest = order.slice(half);
    const out = rest.filter((a) => a.score > threshold);
    delivered += out.length / rest.length;
    deliveredWrong += out.filter((a) => !a.correct).length / rest.length;
  }
  return { deliveredWrong: deliveredWrong / rounds, delivered: delivered / rounds };
}

function main(): number {
  const { values } = parseArgs({
    options: {
      answers: { type: "string" },
      alpha: { type: "string" },
      out: { type: "string" },
      decomposer: { type: "string", default: "deterministic" },
      flows: { type: "string" },
      "valid-days": { type: "string", default: "90" },
    },
  });
  const alpha = Number(values.alpha);
  const validDays = Number(values["valid-days"]);
  if (
    values.answers === undefined ||
    values.out === undefined ||
    !(alpha > 0 && alpha < 1) ||
    !(validDays > 0)
  ) {
    console.error(
      "usage: eval:grounding-calibration --answers <jsonl> --alpha <0..1> --out <json> " +
        "[--decomposer <name>] [--flows a,b] [--valid-days 90]",
    );
    return 64;
  }
  let parsed: ParsedAnswers;
  try {
    parsed = parseLabelledAnswers(readFileSync(values.answers, "utf8"));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    return 64;
  }
  const { answers, verifier, unassessed } = parsed;
  const flows = values.flows?.split(",").map((f) => f.trim()).filter(Boolean);
  try {
    const calibration = calibrate(answers, {
      alpha,
      verifier,
      decomposer: values.decomposer,
      ...(flows !== undefined && flows.length > 0 ? { flows } : {}),
      now: new Date(),
      validDays,
    });
    writeFileSync(values.out, `${JSON.stringify(calibration, null, 2)}\n`);
    const delivered = answers.filter((a) => a.score > calibration.threshold);
    console.log(
      `${answers.length} answers (${calibration.wrong_answers} wrong, ${unassessed} not assessable and left out)\n` +
        `deliver above score ${calibration.threshold}: ${delivered.length} of ${answers.length} delivered, ` +
        `${delivered.filter((a) => !a.correct).length} of them wrong`,
    );
    const check = splitCheck(answers, alpha);
    console.log(
      check === undefined
        ? "split check: too few answers for a half split at this alpha"
        : `split check: delivered and wrong ${(check.deliveredWrong * 100).toFixed(2)} % on average ` +
            `(bound ${(alpha * 100).toFixed(2)} %), delivered ${(check.delivered * 100).toFixed(1)} %`,
    );
    return 0;
  } catch (error) {
    if (!(error instanceof CalibrationError)) throw error;
    console.error(error.message);
    return 1;
  }
}

if (import.meta.main) process.exit(main());
