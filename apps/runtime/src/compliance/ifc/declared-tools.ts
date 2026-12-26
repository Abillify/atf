// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Checks `informationFlow.toolAnnotations` against what the server reports
 * when a tool is called (ADR 0077 §6). The declaration stands in for a listing
 * the runtime cannot do at startup, so a tool declared as a lookup that the
 * server no longer reports as one would leave the proof without a basis.
 */

import type { CompliancePolicy } from "../policy-schema.js";
import { isLookupAnnotations, type IfcToolInfo } from "./analyze.js";

export interface DeclaredToolMismatch {
  message: string;
  /** `enforce`: the call must not go out. */
  refuse: boolean;
}

/**
 * The mismatch for one call, or undefined when there is none. `reported` is
 * undefined when the server did not describe the tool. A server that is
 * stricter than declared is a mismatch; one that is more harmless is not.
 */
export function declaredToolMismatch(
  policy: CompliancePolicy | undefined,
  toolId: string,
  reported: IfcToolInfo["annotations"],
): DeclaredToolMismatch | undefined {
  const flow = policy?.informationFlow;
  if (flow === undefined || flow.enforcement === "off") return undefined;
  const declarations = flow.toolAnnotations ?? {};
  if (!Object.hasOwn(declarations, toolId)) return undefined;
  if (!isLookupAnnotations(declarations[toolId])) return undefined;
  if (isLookupAnnotations(reported)) return undefined;
  return {
    message:
      `Tool '${toolId}' is declared read-only in informationFlow.toolAnnotations, ` +
      "but its server does not report it as read-only.",
    refuse: flow.enforcement === "enforce",
  };
}
