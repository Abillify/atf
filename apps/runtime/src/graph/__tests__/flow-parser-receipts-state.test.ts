// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Regression tests for AUTOPILOT_STATE_DIR in the flows watcher
 * (`src/flow-parser/loader.ts`):
 *
 *  - Files under `<flowsDir>/receipts/` (signed release receipts written
 *    when no state dir is configured) are evidence documents, never flows —
 *    mirroring the `bench/` skip.
 *  - With a state dir outside the (possibly read-only) flows directory, the
 *    watcher follows it: a `canary.yaml` the registrar writes there triggers
 *    `onCanaryChange` like one written into the flows directory, and nothing
 *    under the state dir is ever loaded as a flow.
 */

import { describe, test, expect, beforeEach, afterEach } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { createFlowParserService } from "../flow-parser.js";
import { getFlowLoadFailures, resetFlowLoadFailures } from "../flow-parser/validate.js";

let tmpDirs: string[] = [];

beforeEach(() => {
  resetFlowLoadFailures();
});

afterEach(() => {
  for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
  tmpDirs = [];
  resetFlowLoadFailures();
});

function tmp(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tmpDirs.push(dir);
  return dir;
}

// chokidar scans the directory asynchronously after start(); a change made
// before that scan finished is invisible to it (no "ready" hook is exposed).
const settle = () => new Promise((r) => setTimeout(r, 1000));

const RECEIPT_JSON = JSON.stringify({
  schema: "atf.release-receipt/1",
  receiptId: "11111111-1111-4111-8111-111111111111",
  flowId: "demo",
  flowVersion: "1.2.0",
});

const CANARY_YAML = `deployments:
  - flow: demo
    candidate: demo@2
    trafficPercent: 10
`;

describe("flow-parser receipts directory", () => {
  test("receipts under flowsDir/receipts are never loaded as flows", async () => {
    const flowsDir = tmp("flowparser-receipts-");
    fs.mkdirSync(path.join(flowsDir, "receipts"));
    fs.writeFileSync(
      path.join(flowsDir, "demo.json"),
      JSON.stringify({
        id: "demo",
        name: "Demo",
        nodes: [{ id: "n", type: "llm" }],
        edges: [],
      }),
    );
    fs.writeFileSync(
      path.join(flowsDir, "receipts", "demo@2.release-receipt.json"),
      RECEIPT_JSON,
    );

    const service = createFlowParserService(flowsDir);
    await service.start();
    try {
      const registry = service.getRegistry();
      await settle();
      expect(registry.list().map((f) => f.id)).toEqual(["demo"]);
      expect(getFlowLoadFailures()).toEqual([]);

      // A receipt written after startup (the gate's hot path) must not be
      // picked up as a flow either.
      fs.writeFileSync(
        path.join(flowsDir, "receipts", "demo@3.release-receipt.json"),
        RECEIPT_JSON,
      );
      await settle();
      expect(registry.list().map((f) => f.id)).toEqual(["demo"]);
      expect(getFlowLoadFailures()).toEqual([]);
    } finally {
      await service.stop();
    }
  }, 15_000);
});

describe("flow-parser autopilot state directory", () => {
  test("canary.yaml in the state dir hot-reloads; nothing there becomes a flow", async () => {
    const flowsDir = tmp("flowparser-state-flows-");
    const stateDir = tmp("flowparser-state-");
    fs.writeFileSync(
      path.join(flowsDir, "demo.json"),
      JSON.stringify({
        id: "demo",
        name: "Demo",
        nodes: [{ id: "n", type: "llm" }],
        edges: [],
      }),
    );

    let canaryChanges = 0;
    const service = createFlowParserService(flowsDir, {
      autopilotStateDir: stateDir,
      onCanaryChange: () => {
        canaryChanges += 1;
      },
    });
    await service.start();
    try {
      const registry = service.getRegistry();
      await settle();
      expect(registry.list().map((f) => f.id)).toEqual(["demo"]);
      expect(canaryChanges).toBe(0);

      // The registrar's atomic write (tmp + rename) lands in the state dir:
      // the watcher must fire onCanaryChange, not load anything as a flow.
      const target = path.join(stateDir, "canary.yaml");
      fs.writeFileSync(`${target}.tmp-autopilot`, CANARY_YAML);
      fs.renameSync(`${target}.tmp-autopilot`, target);
      await settle();
      expect(canaryChanges).toBeGreaterThanOrEqual(1);
      expect(registry.list().map((f) => f.id)).toEqual(["demo"]);
      expect(getFlowLoadFailures()).toEqual([]);

      // Receipts in the state dir are skipped — no canary reload, no flow.
      fs.mkdirSync(path.join(stateDir, "receipts"), { recursive: true });
      const before = canaryChanges;
      fs.writeFileSync(
        path.join(stateDir, "receipts", "demo@2.release-receipt.json"),
        RECEIPT_JSON,
      );
      await settle();
      expect(canaryChanges).toBe(before);
      expect(registry.list().map((f) => f.id)).toEqual(["demo"]);
      expect(getFlowLoadFailures()).toEqual([]);
    } finally {
      await service.stop();
    }
  }, 20_000);
});
