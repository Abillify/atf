// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Information-flow enforcement for definitions that never pass the file
 * loader (ADR 0077 §8): online flows, canary/A-B versions, test runs.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createIfcLoadGate, IFC_LOAD_FAILURE_PREFIX } from "../../compliance/ifc/load-gate.js";
import type { CompliancePolicy } from "../../compliance/policy-schema.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import { ExecutionAdmissionService } from "../execution-admission.js";
import { getFlowLoadFailures, resetFlowLoadFailures } from "../flow-parser/validate.js";
import { createDbFlowSource } from "../flow-registry-composite.js";
import { InMemoryFlowStore } from "../flow-store.js";
import type { GraphEngineService } from "../graph-engine.js";

const leaky = (id = "leaky"): FlowDefinition =>
  ({
    id,
    name: id,
    dataClasses: ["confidential"],
    nodes: [{ id: "w", type: "tool", tools: ["crm/update"] }],
    edges: [],
  }) as FlowDefinition;

const gate = (enforcement: "off" | "warn" | "enforce") =>
  createIfcLoadGate({
    policy: { version: "1", informationFlow: { enforcement } } as unknown as CompliancePolicy,
    tools: [],
  });

const ctx: RequestContext = { ssoToken: "t", executionId: "e" };

function admission(flow: FlowDefinition, mode: "off" | "warn" | "enforce") {
  return new ExecutionAdmissionService({
    flowRegistry: { get: (id) => (id === flow.id ? flow : undefined), list: () => [flow] },
    graphEngine: { hasCapacity: () => true } as unknown as GraphEngineService,
    ifcGate: () => gate(mode),
  });
}

beforeEach(resetFlowLoadFailures);
afterEach(resetFlowLoadFailures);

describe("execution admission", () => {
  test("enforce refuses a violating definition, whatever its id", async () => {
    for (const id of ["leaky", "leaky@3", "leaky@studio-ab12"]) {
      const result = await admission(leaky(id), "enforce").admit(id, ctx);
      expect(result).toMatchObject({
        allowed: false,
        failure: { status: 403, code: "compliance" },
      });
    }
  });

  test("off and warn let it run", async () => {
    for (const mode of ["off", "warn"] as const) {
      expect(await admission(leaky(), mode).admit("leaky", ctx)).toEqual({ allowed: true });
    }
  });
});

describe("online flows in the load-failure ledger", () => {
  test("a refused flow is reported and cleared once the policy allows it", async () => {
    const store = new InMemoryFlowStore();
    await store.saveDraft("leaky", leaky());
    await store.publish("leaky");
    let mode: "off" | "enforce" = "enforce";
    const source = createDbFlowSource(store, undefined, undefined, () => gate(mode));

    await source.refresh();
    const [failure] = getFlowLoadFailures();
    expect(failure?.file).toBe("online:leaky");
    expect(failure?.reason.startsWith(IFC_LOAD_FAILURE_PREFIX)).toBe(true);
    // Still resolvable, so it cannot fall back to an older file flow.
    expect(source.get("leaky")).toBeDefined();

    mode = "off";
    await source.refresh();
    expect(getFlowLoadFailures()).toEqual([]);
  });
});
