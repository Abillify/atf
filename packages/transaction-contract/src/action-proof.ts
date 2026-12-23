// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `atf.action-proof/1` (ADR 0082): what a Runtime states about ONE tool call,
 * carried as an optional claim of the signed transaction envelope.
 *
 * For every argument the claim holds a digest of the value and where the value
 * came from; for the flow it holds the verdict and digest of its
 * information-flow proof (ADR 0077). The Gate recomputes the digests over the
 * arguments it really received, so a statement about one value can never vouch
 * for another one.
 *
 * Issuer and verifier share this file: a digest computed two ways is a digest
 * that drifts.
 */

import { createHash } from "node:crypto";
import { canonicalJson } from "@atf/canonical-json";
import { z } from "zod";

export const ACTION_PROOF_SCHEMA_ID = "atf.action-proof/1" as const;
/** Arguments one proof can describe; a call with more is not provable. */
export const MAX_PROOF_ARGUMENTS = 128;
/** Hashed source references kept per argument. */
export const MAX_PROOF_SOURCES = 4;

const Sha256Hex = z.string().regex(/^[a-f0-9]{64}$/u);
const Digest = z.string().min(1).max(256);

/**
 * `platform`: the value was injected by the Runtime itself, not chosen by a
 * model. `unknown`: nobody vouches for it. `unknown` is never good enough
 * where `trusted` is asked for.
 */
export const ArgumentOriginSchema = z.enum([
  "trusted",
  "platform",
  "untrusted",
  "unknown",
]);
export type ArgumentOrigin = z.infer<typeof ArgumentOriginSchema>;

export const ActionProofArgumentSchema = z.object({
  name: z.string().max(256),
  digest: Sha256Hex,
  origin: ArgumentOriginSchema,
  /** SHA-256 of the source references, never the references themselves. */
  sources: z.array(Sha256Hex).max(MAX_PROOF_SOURCES).optional(),
});

export const InformationFlowAssertionSchema = z.object({
  flowId: z.string().min(1).max(256),
  flowDigest: Digest,
  /** Content digest of the flow's `atf.ifc-proof/1` document. */
  proofDigest: Digest,
  policyDigest: Digest,
  toolInventoryDigest: Digest,
  verdict: z.enum(["holds", "violated"]),
});
export type InformationFlowAssertion = z.infer<
  typeof InformationFlowAssertionSchema
>;

export const ActionProofSchema = z.object({
  schema: z.literal(ACTION_PROOF_SCHEMA_ID),
  arguments: z.array(ActionProofArgumentSchema).max(MAX_PROOF_ARGUMENTS),
  informationFlow: InformationFlowAssertionSchema.optional(),
});
export type ActionProof = z.infer<typeof ActionProofSchema>;

/**
 * Digest of one argument, bound to its invocation and name. Without the
 * invocation id, equal values would have equal digests in every token, and a
 * token log would show which calls share a recipient or an amount.
 */
export function actionArgumentDigest(
  invocationId: string,
  name: string,
  value: unknown,
): string {
  // The wire form decides: what JSON drops or rewrites never reaches the peer.
  const wire: unknown = JSON.parse(JSON.stringify([invocationId, name, value]));
  return createHash("sha256").update(canonicalJson(wire), "utf8").digest("hex");
}

/** What a verifier demands of a proof. */
export interface ActionProofRequirement {
  /** Arguments whose value must be `trusted` or `platform`; `*` means all. */
  trustedArguments: readonly string[];
  /**
   * Arguments the Runtime injects after it signed the token (`injectedParams`).
   * They may be missing from the proof; every other argument must be in it.
   */
  unprovenArguments: readonly string[];
  /** The flow needs an information-flow proof whose verdict is `holds`. */
  requireInformationFlow: boolean;
  /** When set, only these proof digests count, e.g. the ones CI reviewed. */
  acceptedProofDigests?: readonly string[];
}

export type ActionProofVerdict =
  | { ok: true }
  | {
      ok: false;
      code:
        | "ACTION_PROOF_REQUIRED"
        | "ACTION_PROOF_MISMATCH"
        | "ARGUMENT_ORIGIN_DENIED"
        | "INFORMATION_FLOW_DENIED";
      reason: string;
    };

/** Check a proof from a VERIFIED envelope against the call that arrived. */
export function verifyActionProof(
  proof: ActionProof | undefined,
  call: { invocationId: string; args: Readonly<Record<string, unknown>> },
  requirement: ActionProofRequirement,
): ActionProofVerdict {
  if (proof === undefined) {
    return {
      ok: false,
      code: "ACTION_PROOF_REQUIRED",
      reason: "the transaction token carries no action proof",
    };
  }
  const mismatch = (reason: string): ActionProofVerdict => ({
    ok: false,
    code: "ACTION_PROOF_MISMATCH",
    reason,
  });
  const received = new Map(
    Object.entries(call.args).filter(([, value]) => value !== undefined),
  );
  const proven = new Map<string, ArgumentOrigin>();
  for (const entry of proof.arguments) {
    if (proven.has(entry.name))
      return mismatch(`argument "${entry.name}" is described twice`);
    if (!received.has(entry.name))
      return mismatch(`argument "${entry.name}" was proven but not received`);
    if (
      actionArgumentDigest(
        call.invocationId,
        entry.name,
        received.get(entry.name),
      ) !== entry.digest
    )
      return mismatch(`argument "${entry.name}" is not the value that was proven`);
    proven.set(entry.name, entry.origin);
  }
  const all = requirement.trustedArguments.includes("*");
  for (const name of received.keys()) {
    const origin = proven.get(name);
    if (origin === undefined) {
      if (requirement.unprovenArguments.includes(name)) continue;
      return mismatch(`argument "${name}" is not covered by the proof`);
    }
    if (!all && !requirement.trustedArguments.includes(name)) continue;
    if (origin !== "trusted" && origin !== "platform")
      return {
        ok: false,
        code: "ARGUMENT_ORIGIN_DENIED",
        reason: `argument "${name}" is of ${origin} origin`,
      };
  }
  if (
    !requirement.requireInformationFlow &&
    requirement.acceptedProofDigests === undefined
  )
    return { ok: true };
  const flow = proof.informationFlow;
  const denied = (reason: string): ActionProofVerdict => ({
    ok: false,
    code: "INFORMATION_FLOW_DENIED",
    reason,
  });
  if (flow === undefined) return denied("no information-flow proof is attached");
  if (flow.verdict !== "holds")
    return denied(`the information-flow proof of flow "${flow.flowId}" is violated`);
  if (
    requirement.acceptedProofDigests !== undefined &&
    !requirement.acceptedProofDigests.includes(flow.proofDigest)
  )
    return denied(`the proof of flow "${flow.flowId}" is not an accepted one`);
  return { ok: true };
}
