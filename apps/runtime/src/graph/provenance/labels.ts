// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Value-level provenance labels (ADR-0047).
 *
 * The execution taint (ADR-0032, `graph/execution-taint.ts`) answers "did
 * anything untrusted take part in this run" — one boolean for the whole
 * execution. This module is the finer layer beneath it: a label per VALUE,
 * so a policy can ask "did THIS argument come from the user or from a
 * retrieved document". The taint is unchanged and stays the coarse tripwire;
 * where both controls apply, the stricter outcome wins.
 *
 * The label lattice is deliberately two-valued (`trusted` < `untrusted`,
 * `join` = max): a deployment that needs more grades models them in `sources`,
 * because the decision at a tool boundary is binary — this value did or did
 * not touch untrusted content.
 */

/** Trust class of a value. `untrusted` is the join-top of the lattice. */
export type TrustClass = "trusted" | "untrusted";

/**
 * Provenance of one value: its trust class and the source refs that produced
 * it (`retrieval/<collection>`, `<server>/<tool>`, `user`, `system`,
 * `quarantine/<nodeId>`). `sources` is capped at construction; a truncated
 * list still carries the trust class, which is what policies act on.
 */
export interface ProvenanceLabel {
  readonly trust: TrustClass;
  readonly sources: readonly string[];
}

/** How many distinct source refs one label keeps before dropping extras. */
export const MAX_LABEL_SOURCES = 8;

/** The label of content the operator declares as a trust root (user, system). */
export const TRUSTED_LABEL: ProvenanceLabel = Object.freeze({
  trust: "trusted",
  sources: Object.freeze([]) as readonly string[],
});

/** Build a label, capping the source list. An empty trusted source list is fine. */
export function labelFor(
  trust: TrustClass,
  sources: readonly string[] = [],
): ProvenanceLabel {
  const distinct: string[] = [];
  for (const s of sources) {
    if (distinct.length >= MAX_LABEL_SOURCES) break;
    if (!distinct.includes(s)) distinct.push(s);
  }
  return { trust, sources: distinct };
}

/**
 * Lattice join: `untrusted` wins, sources merge (capped). Composing any tool
 * result, retrieved chunk or model output out of labeled parts uses this, so
 * one untrusted ingredient makes the product untrusted.
 */
export function join(a: ProvenanceLabel, b: ProvenanceLabel): ProvenanceLabel {
  if (a.trust === "untrusted" || b.trust === "untrusted") {
    return labelFor("untrusted", [...a.sources, ...b.sources]);
  }
  return labelFor("trusted", [...a.sources, ...b.sources]);
}

/** A value paired with its provenance label. */
export interface LabeledValue<T> {
  readonly value: T;
  readonly label: ProvenanceLabel;
}

export function labeled<T>(
  value: T,
  label: ProvenanceLabel,
): LabeledValue<T> {
  return { value, label };
}
