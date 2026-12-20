// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * IFC load gate wired into the flow parser (WS23-T12, ADR 0077 §8).
 *
 * Pins the loader behaviour, not the analysis (that is ifc-load-gate.test.ts):
 * `enforce` refuses a violating flow before registration and records it in the
 * load-failure ledger like any other load error; `warn` registers it; a gate
 * without an inventory registers silently and `reloadFlows()` re-checks once
 * the deployment facts arrive. All flows are synthetic (`acme`, `crm`).
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createFlowParserService } from "../flow-parser.js";
import {
  getFlowLoadFailures,
  resetFlowLoadFailures,
} from "../flow-parser/validate.js";
import { createIfcLoadGate, type IfcLoadGate } from "../../compliance/ifc/load-gate.js";
import type { IfcToolInfo } from "../../compliance/ifc/analyze.js";
import type { CompliancePolicy } from "../../compliance/policy-schema.js";

let dir: string;

const EGRESS_INVENTORY: IfcToolInfo[] = [
  { id: "crm/update", annotations: { readOnlyHint: false } },
];

/** personal data reaches the non-read-only tool crm/update without approval. */
const violatingFlow = (id: string) =>
  JSON.stringify({
    id,
    name: id,
    dataClasses: ["personal"],
    nodes: [
      {
        id: "answer",
        type: "llm",
        llm: { provider: "ollama", model: "local" },
        tools: ["crm/update"],
      },
    ],
    edges: [],
  });

/** Only public data → the same tool call is clean. */
const cleanFlow = (id: string) =>
  JSON.stringify({
    id,
    name: id,
    dataClasses: ["public"],
    nodes: [
      {
        id: "answer",
        type: "llm",
        llm: { provider: "ollama", model: "local" },
        tools: ["crm/update"],
      },
    ],
    edges: [],
  });

function gate(
  enforcement: "off" | "warn" | "enforce",
  tools: IfcToolInfo[] = EGRESS_INVENTORY,
): IfcLoadGate {
  return createIfcLoadGate({
    policy: { informationFlow: { enforcement } } as CompliancePolicy,
    tools,
  });
}

/** Gate built while the tool inventory has not been loaded yet. */
function gateWithoutInventory(enforcement: "off" | "warn" | "enforce"): IfcLoadGate {
  return createIfcLoadGate({
    policy: { informationFlow: { enforcement } } as CompliancePolicy,
  });
}

beforeEach(() => {
  resetFlowLoadFailures();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-ifc-"));
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
  resetFlowLoadFailures();
});

describe("IFC gate in the flow load pipeline", () => {
  test("enforce: the violating flow is not registered and lands in the ledger", async () => {
    fs.writeFileSync(path.join(dir, "leaky.json"), violatingFlow("leaky"));
    fs.writeFileSync(path.join(dir, "ok.json"), cleanFlow("ok"));
    const service = createFlowParserService(dir, { ifcGate: () => gate("enforce") });
    await service.start();
    await service.stop();
    expect(service.getRegistry().get("leaky")).toBeUndefined();
    expect(service.getRegistry().get("ok")).toBeDefined();
    const failures = getFlowLoadFailures();
    expect(failures.map((f) => f.file)).toEqual(["leaky.json"]);
    expect(failures[0]?.reason).toContain("IFC (ADR 0077)");
    expect(failures[0]?.reason).toContain("information-flow violation");
  });

  test("warn: the violating flow is registered and the ledger stays empty", async () => {
    fs.writeFileSync(path.join(dir, "leaky.json"), violatingFlow("leaky"));
    const service = createFlowParserService(dir, { ifcGate: () => gate("warn") });
    await service.start();
    await service.stop();
    expect(service.getRegistry().get("leaky")).toBeDefined();
    expect(getFlowLoadFailures()).toEqual([]);
  });

  test("no gate / mode off: flows load as before", async () => {
    fs.writeFileSync(path.join(dir, "leaky.json"), violatingFlow("leaky"));
    for (const options of [undefined, { ifcGate: () => gate("off") }]) {
      resetFlowLoadFailures();
      const service = createFlowParserService(dir, options);
      await service.start();
      await service.stop();
      expect(service.getRegistry().get("leaky")).toBeDefined();
      expect(getFlowLoadFailures()).toEqual([]);
    }
  });

  test("gate without an inventory yet: flow registers, reloadFlows() re-checks", async () => {
    fs.writeFileSync(path.join(dir, "leaky.json"), violatingFlow("leaky"));
    let current: IfcLoadGate = gateWithoutInventory("enforce");
    const service = createFlowParserService(dir, { ifcGate: () => current });
    await service.start();
    // Inventory absent → skipped, flow served (fail-open on availability).
    expect(service.getRegistry().get("leaky")).toBeDefined();
    expect(getFlowLoadFailures()).toEqual([]);
    // The MCP inventory arrives → the deferred pass re-checks every flow.
    current = gate("enforce");
    await service.reloadFlows();
    expect(service.getRegistry().get("leaky")).toBeUndefined();
    const failures = getFlowLoadFailures();
    expect(failures.map((f) => f.file)).toEqual(["leaky.json"]);
    await service.stop();
  });

  test("reloadFlows() after a policy tightening un-registers the flow", async () => {
    fs.writeFileSync(path.join(dir, "leaky.json"), violatingFlow("leaky"));
    let enforcement: "warn" | "enforce" = "warn";
    const service = createFlowParserService(dir, {
      ifcGate: () => gate(enforcement),
    });
    await service.start();
    expect(service.getRegistry().get("leaky")).toBeDefined();
    enforcement = "enforce";
    await service.reloadFlows();
    expect(service.getRegistry().get("leaky")).toBeUndefined();
    expect(getFlowLoadFailures().map((f) => f.file)).toEqual(["leaky.json"]);
    await service.stop();
  });

  test("a fixed flow clears its IFC ledger entry on reload", async () => {
    fs.writeFileSync(path.join(dir, "leaky.json"), violatingFlow("leaky"));
    const service = createFlowParserService(dir, { ifcGate: () => gate("enforce") });
    await service.start();
    expect(getFlowLoadFailures()).toHaveLength(1);
    fs.writeFileSync(path.join(dir, "leaky.json"), cleanFlow("leaky"));
    await service.reloadFlows();
    expect(service.getRegistry().get("leaky")).toBeDefined();
    expect(getFlowLoadFailures()).toEqual([]);
    await service.stop();
  });
});
