// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Builds the `atf.action-proof/1` claim for one tool call (ADR 0082).
 *
 * Opt-in through `AGENT_TRANSACTION_ACTION_PROOF`: it opens the value registry
 * for every run and adds a claim to every token. The Runtime only states what
 * it knows. Whether that is enough is the Gate's decision, so an argument
 * nobody vouches for is stated as `unknown` instead of holding the call back.
 */

import { createHash } from "node:crypto";
import {
  ACTION_PROOF_SCHEMA_ID,
  actionArgumentDigest,
  MAX_PROOF_ARGUMENTS,
  MAX_PROOF_SOURCES,
  type ActionProof,
  type InformationFlowAssertion,
} from "@atf/transaction-contract";
import {
  originOfArgument,
  type ProvenanceRegistry,
} from "../graph/provenance/registry.js";
import { nfcNormalizeDeep } from "../mcp/wrapper/client-support.js";

/** What a tool boundary needs to state a proof. */
export interface ActionProofSource {
  registry?: ProvenanceRegistry;
  /** The information-flow verdict on the running flow; absent when unknown. */
  informationFlow?: () => InformationFlowAssertion | undefined;
}

export function actionProofEnabled(
  env: Record<string, string | undefined> = process.env,
): boolean {
  return ["1", "true"].includes(
    (env.AGENT_TRANSACTION_ACTION_PROOF ?? "").trim().toLowerCase(),
  );
}

/** The source for one run, or undefined while the feature is off. */
export function actionProofSource(
  runtime: {
    provenance?: ProvenanceRegistry;
    informationFlow?: () => InformationFlowAssertion | undefined;
  },
  env?: Record<string, string | undefined>,
): ActionProofSource | undefined {
  if (!actionProofEnabled(env)) return undefined;
  return {
    ...(runtime.provenance !== undefined ? { registry: runtime.provenance } : {}),
    ...(runtime.informationFlow !== undefined
      ? { informationFlow: runtime.informationFlow }
      : {}),
  };
}

/**
 * The proof for one call. `judged` are the arguments the policies saw (PII
 * placeholders still in place): that is the form the registry knows. `wire` are
 * the arguments that leave: that is the form the Gate recomputes. An argument
 * only `wire` has was added by the platform.
 */
export function buildActionProof(
  source: ActionProofSource | undefined,
  call: {
    invocationId: string;
    judged: Readonly<Record<string, unknown>>;
    wire: Readonly<Record<string, unknown>>;
  },
): ActionProof | undefined {
  if (source === undefined) return undefined;
  // The MCP client normalizes to NFC before it sends (`nfcNormalizeDeep`).
  const wire = nfcNormalizeDeep(call.wire) as Record<string, unknown>;
  const entries = Object.entries(wire).filter(([, value]) => value !== undefined);
  // Too many to describe. An incomplete proof would read as tampering.
  if (entries.length > MAX_PROOF_ARGUMENTS) return undefined;
  const judged = new Map(
    Object.entries(call.judged).map(([name, value]) => [name.normalize("NFC"), value]),
  );
  const informationFlow = source.informationFlow?.();
  return {
    schema: ACTION_PROOF_SCHEMA_ID,
    arguments: entries.map(([name, value]) => {
      const digest = actionArgumentDigest(call.invocationId, name, value);
      if (!judged.has(name)) return { name, digest, origin: "platform" as const };
      const info =
        source.registry === undefined
          ? { origin: "unknown" as const, sources: [] }
          : originOfArgument(source.registry, judged.get(name), name);
      const sources = info.sources
        .slice(0, MAX_PROOF_SOURCES)
        .map((ref) => createHash("sha256").update(ref, "utf8").digest("hex"));
      return {
        name,
        digest,
        origin: info.origin,
        ...(sources.length > 0 ? { sources } : {}),
      };
    }),
    ...(informationFlow !== undefined ? { informationFlow } : {}),
  };
}
