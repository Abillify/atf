// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * IFC proof types (ADR 0077, WS23-T15) — mirrored from the runtime's
 * `atf.ifc-proof/1` document (`GET /admin/flows/:id/ifc-proof`).
 * Deliberately standalone: the Control app never imports from the runtime
 * package, so the wire format is restated here (same convention as
 * `types/posture.ts`).
 */

/** Data classes a flow may carry (runtime `types/flow.ts` DATA_CLASSES). */
export const IFC_DATA_CLASSES = [
  "public",
  "internal",
  "confidential",
  "personal",
  "sensitive",
  "financial",
  "legal",
  "health",
] as const;

export type IfcDataClass = (typeof IFC_DATA_CLASSES)[number];

/** Where information may leave the flow (ADR 0077 §Model, sinks). */
export type IfcSinkKind =
  | "tool"
  | "provider"
  | "memory"
  | "external-agent"
  | "callback";

export type IfcSinkStatus = "allowed" | "declassified" | "violated";

/** One sink of the proof: which classes may reach it and why it is (not) ok. */
export interface IfcProofSinkEntry {
  nodeId: string;
  sink: { kind: IfcSinkKind; ref: string };
  /** Forbidden classes that may reach this sink (sorted). */
  reachingClasses: IfcDataClass[];
  status: IfcSinkStatus;
  /** Set when `status === "declassified"`. */
  declassifiedBy?: { kind: "approval" | "pii-vault" | "user-memory"; ref: string };
  /**
   * Shortest witness path from a source carrying a reaching class to this
   * sink, e.g. `["input", "node:retrieve", "edge:retrieve->answer",
   * "node:answer", "tool:crm/update"]`.
   */
  witness?: string[];
}

/** The signed `atf.ifc-proof/1` document as served by the runtime. */
export interface IfcProof {
  schema: "atf.ifc-proof/1";
  flowId: string;
  flowDigest: string;
  policyDigest: string;
  toolInventoryDigest: string;
  forbiddenClasses: IfcDataClass[];
  verdict: "holds" | "violated";
  sinks: IfcProofSinkEntry[];
  assumptions: string[];
  runtimePreconditions: string[];
  createdAt: string;
  signature?: { alg: "EdDSA"; kid: string; sig: string };
}
