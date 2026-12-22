// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Answers with an error bound (ADR 0083): conformal risk control for the
 * abstention gate.
 *
 * Given n answers with a known verdict (right or wrong), `calibrate` picks the
 * lowest score threshold for which
 *
 *     P(the next answer is delivered AND wrong) <= alpha
 *
 * holds (Angelopoulos et al., "Conformal Risk Control"). The only assumption is
 * exchangeability: the next answer comes from the same source as the calibration
 * answers — same flows, same documents, same verifier. The bound is an average
 * over calibration sets and answers. It says nothing about ONE answer, and it is
 * not P(wrong | delivered).
 */

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { canonicalJson } from "@atf/canonical-json";
import { z } from "zod";
import type { ReceiptGroundingBound } from "../../receipts/types.js";
import type { GroundednessClaimsDetail } from "../groundedness.js";

export const GROUNDING_CALIBRATION_SCHEMA_ID = "atf.grounding-calibration/1";

/** One answer whose truth somebody established. */
export interface LabelledAnswer {
  /** Share of supported claims, as the gate computes it. */
  score: number;
  correct: boolean;
}

const Sha256 = z.string().regex(/^sha256:[a-f0-9]{64}$/u);

export const GroundingCalibrationSchema = z
  .object({
    schema: z.literal(GROUNDING_CALIBRATION_SCHEMA_ID),
    method: z.literal("conformal-risk-control"),
    /** Upper bound on P(delivered and wrong). */
    alpha: z.number().gt(0).lt(1),
    /** An answer is delivered only when its score is ABOVE this value. */
    threshold: z.number().min(-1).lt(1),
    answers: z.number().int().positive(),
    wrong_answers: z.number().int().nonnegative(),
    /** What produced the scores; another verifier has another score scale. */
    verifier: z.object({ kind: z.string().min(1), model: z.string() }).strict(),
    decomposer: z.string().min(1),
    /** Flows the answers came from; absent = every flow of the deployment. */
    flows: z.array(z.string().min(1)).min(1).optional(),
    /** Digest of the labelled answers, so the calibration can be repeated. */
    dataset_digest: Sha256,
    created_at: z.iso.datetime(),
    valid_until: z.iso.datetime(),
  })
  .strict();
export type GroundingCalibration = z.infer<typeof GroundingCalibrationSchema>;

export class CalibrationError extends Error {
  override readonly name = "CalibrationError";
}

/**
 * The conformal threshold. With k wrong answers delivered out of n, the bound
 * needs (k + 1) / (n + 1) <= alpha, so at most `allowed` wrong answers may
 * score above the threshold. `-1` means every answer may be delivered.
 */
export function conformalRiskThreshold(
  answers: readonly LabelledAnswer[],
  alpha: number,
): number {
  if (!(alpha > 0 && alpha < 1))
    throw new CalibrationError(`alpha must be between 0 and 1, got ${alpha}`);
  if (answers.some((a) => !(a.score >= 0 && a.score <= 1)))
    throw new CalibrationError("every score must be between 0 and 1");
  // The tolerance absorbs binary rounding: 0.1 * 30 is 3.0000000000000004.
  const allowed = Math.floor(alpha * (answers.length + 1) + 1e-9) - 1;
  if (allowed < 0) {
    throw new CalibrationError(
      `alpha ${alpha} needs at least ${Math.ceil(1 / alpha - 1e-9) - 1} labelled answers, got ${answers.length}`,
    );
  }
  const wrong = answers
    .filter((a) => !a.correct)
    .map((a) => a.score)
    .sort((a, b) => b - a);
  return wrong[allowed] ?? -1;
}

/** Digest over the labelled answers, independent of their order. */
export function datasetDigest(answers: readonly LabelledAnswer[]): string {
  const rows = answers.map((a) => canonicalJson([a.score, a.correct])).sort();
  return `sha256:${createHash("sha256").update(rows.join("\n"), "utf8").digest("hex")}`;
}

export function calibrate(
  answers: readonly LabelledAnswer[],
  options: {
    alpha: number;
    verifier: { kind: string; model: string };
    decomposer: string;
    flows?: string[];
    now: Date;
    validDays: number;
  },
): GroundingCalibration {
  const threshold = conformalRiskThreshold(answers, options.alpha);
  if (!answers.some((a) => a.score > threshold)) {
    throw new CalibrationError(
      `alpha ${options.alpha} is out of reach: no calibration answer would be delivered. ` +
        "The score does not separate right from wrong answers well enough.",
    );
  }
  return GroundingCalibrationSchema.parse({
    schema: GROUNDING_CALIBRATION_SCHEMA_ID,
    method: "conformal-risk-control",
    alpha: options.alpha,
    threshold,
    answers: answers.length,
    wrong_answers: answers.filter((a) => !a.correct).length,
    verifier: options.verifier,
    decomposer: options.decomposer,
    ...(options.flows !== undefined ? { flows: options.flows } : {}),
    dataset_digest: datasetDigest(answers),
    created_at: options.now.toISOString(),
    valid_until: new Date(
      options.now.getTime() + options.validDays * 86_400_000,
    ).toISOString(),
  });
}

export function calibrationDigest(calibration: GroundingCalibration): string {
  return `sha256:${createHash("sha256").update(canonicalJson(calibration), "utf8").digest("hex")}`;
}

/** Read a calibration file; throws with the reason when it is not one. */
export function loadGroundingCalibration(path: string): GroundingCalibration {
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(path, "utf8"));
  } catch (cause) {
    throw new CalibrationError(
      `GROUNDEDNESS_CALIBRATION_FILE could not be read: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  const parsed = GroundingCalibrationSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    throw new CalibrationError(
      `GROUNDEDNESS_CALIBRATION_FILE is not a ${GROUNDING_CALIBRATION_SCHEMA_ID} document: ` +
        `${issue?.path.join(".") ?? ""} ${issue?.message ?? ""}`.trim(),
    );
  }
  return parsed.data;
}

/** The calibration as the gate applies it to one answer. */
export interface CalibratedBound {
  /** Whether the score is good enough to deliver the answer. */
  delivers(score: number): boolean;
  /**
   * The bound for the receipt, or undefined when it does not cover this
   * answer: expired, another flow, another verifier, or an answer the verifier
   * could not fully assess. No statement is better than a wrong one.
   */
  statementFor(
    detail: Omit<GroundednessClaimsDetail, "grounding">,
    flowId?: string,
  ): ReceiptGroundingBound | undefined;
}

export function createCalibratedBound(
  calibration: GroundingCalibration,
  now: () => number = Date.now,
): CalibratedBound {
  const validUntil = Date.parse(calibration.valid_until);
  const statement: ReceiptGroundingBound = {
    method: calibration.method,
    claim: "delivered_and_wrong",
    alpha: calibration.alpha,
    threshold: calibration.threshold,
    calibration_answers: calibration.answers,
    calibration_digest: calibrationDigest(calibration),
    valid_until: calibration.valid_until,
  };
  return {
    delivers: (score) => score > calibration.threshold,
    statementFor({ set, decomposition }, flowId) {
      const covered =
        now() < validUntil &&
        (calibration.flows === undefined ||
          (flowId !== undefined && calibration.flows.includes(flowId))) &&
        set.verifier.kind === calibration.verifier.kind &&
        set.verifier.model === calibration.verifier.model &&
        decomposition.decomposer === calibration.decomposer &&
        !set.no_evidence &&
        set.errored === 0;
      return covered ? { ...statement } : undefined;
    },
  };
}
