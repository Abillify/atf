// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The `atf.ifc-proof/1` document (ADR 0077 §7): TypeScript type and runtime
 * schema. The analysis that fills it lives in `analyze.ts`, signing in
 * `sign.ts`.
 */

import { z } from "zod";

import type { EvidenceSignature } from "../../observability/evidence-key-pq.js";
import { DATA_CLASSES, type DataClass } from "../../types/flow.js";
import type { IfcSink } from "./graph.js";

export const IFC_PROOF_SCHEMA_ID = "atf.ifc-proof/1";

export type IfcSinkStatus = "allowed" | "declassified" | "violated";

export interface IfcProofSinkEntry {
  nodeId: string;
  sink: IfcSink;
  /** Forbidden classes that may reach this sink (sorted). */
  reachingClasses: DataClass[];
  status: IfcSinkStatus;
  /** Set when `status === "declassified"`. */
  declassifiedBy?: { kind: "approval" | "pii-vault" | "user-memory"; ref: string };
  /**
   * Shortest witness path from a source carrying a reaching class to this
   * sink, e.g. `["input", "node:retrieve", "edge:retrieve->answer",
   * "node:answer", "tool:crm/update"]`. Edges leaving the synthetic input
   * node are not labelled.
   */
  witness?: string[];
}

export interface IfcProof {
  schema: typeof IFC_PROOF_SCHEMA_ID;
  flowId: string;
  /** `computeFlowDigest` of the analysed flow definition. */
  flowDigest: string;
  /** `sha256:` over the canonical compliance policy (or `null`). */
  policyDigest: string;
  /** `sha256:` over the canonical tool-inventory snapshot. */
  toolInventoryDigest: string;
  forbiddenClasses: DataClass[];
  verdict: "holds" | "violated";
  sinks: IfcProofSinkEntry[];
  assumptions: string[];
  runtimePreconditions: string[];
  createdAt: string;
  signature?: { alg: "EdDSA"; kid: string; sig: string };
  /**
   * Hybrid envelope (ADR 0080, WS27-T08): present only when the proof was
   * signed with an ML-DSA-65 companion key. EdDSA entry first, ML-DSA-65
   * second, both over the same canonical bytes the `signature` member
   * covers. Never part of the signing bytes or the content digest.
   */
  signatures?: EvidenceSignature[];
}

/**
 * Runtime schema for `atf.ifc-proof/1` documents (WS23-T09): mirrors the
 * TypeScript type above so an offline verifier (`scripts/atf-verify.ts
 * --ifc-proof`) can reject a document that parses but is not a genuine
 * proof, same gate as `PolicyProofSchema` / `FlowAibomSchema`. Structural
 * only — the analysis invariants (verdict vs. sink statuses) are the
 * analyzer's job and are re-checked by the verifier separately.
 */
export const IfcProofSchema = z
  .object({
    schema: z.literal(IFC_PROOF_SCHEMA_ID),
    flowId: z.string().min(1),
    flowDigest: z.string().min(1),
    policyDigest: z.string().min(1),
    toolInventoryDigest: z.string().min(1),
    forbiddenClasses: z.array(z.enum(DATA_CLASSES)),
    verdict: z.enum(["holds", "violated"]),
    sinks: z.array(
      z
        .object({
          nodeId: z.string().min(1),
          sink: z
            .object({
              kind: z.enum([
                "tool",
                "provider",
                "memory",
                "external-agent",
                "callback",
              ]),
              ref: z.string().min(1),
            })
            .strict(),
          reachingClasses: z.array(z.enum(DATA_CLASSES)),
          status: z.enum(["allowed", "declassified", "violated"]),
          declassifiedBy: z
            .object({
              kind: z.enum(["approval", "pii-vault", "user-memory"]),
              ref: z.string().min(1),
            })
            .strict()
            .optional(),
          witness: z.array(z.string()).optional(),
        })
        .strict(),
    ),
    assumptions: z.array(z.string()),
    runtimePreconditions: z.array(z.string()),
    createdAt: z.string().min(1),
    signature: z
      .object({
        alg: z.literal("EdDSA"),
        kid: z.string().min(1),
        sig: z.string().min(1),
      })
      .strict()
      .optional(),
    // Hybrid envelope (ADR 0080): free alg strings so a future third
    // algorithm does not break this gate (verification rule 5).
    signatures: z
      .array(
        z
          .object({
            alg: z.string().min(1),
            kid: z.string().min(1),
            sig: z.string().min(1),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict();
