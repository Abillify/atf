// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Ids of flow definitions that are not the live one
 * (`src/graph/versioned-flow-id.ts`).
 *
 * `<flow>@<version>` names a stored version (canary candidate, A/B variant);
 * `<flow>@variant/<label>` and `<flow>@scope/<hash>` name what the optimizer
 * evaluates. They need ids of their own so that graph cache, monitoring and
 * statistics keep them apart. Policies, however, are written for the flow:
 * {@link policyFlowId} maps the id back wherever a rule is matched.
 */

/** The id a stored version of a flow runs under. */
export function versionedFlowId(flow: string, version: number): string {
  return `${flow}@${version}`;
}

/** Splits `<flow>@<version>`; undefined for every other id. */
export function parseVersionedFlowId(
  id: string,
): { flow: string; version: number } | undefined {
  const match = /^(.+)@([1-9]\d{0,9})$/.exec(id);
  if (match?.[1] === undefined) return undefined;
  return { flow: match[1], version: Number(match[2]) };
}

/** The flow id that access, compliance and limit rules are written for. */
export function policyFlowId(id: string): string {
  return id.replace(/@(?:[1-9]\d{0,9}|variant\/.+|scope\/.+)$/, "");
}
