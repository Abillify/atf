// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the canary file registrar (`src/autopilot/canary-registrar.ts`)
 * with AUTOPILOT_STATE_DIR: the flows directory can be mounted read-only in
 * production, so the registrar must write `canary.yaml` into the separate
 * writable state directory while still merging a policy that (still) lives in
 * the flows directory.
 */

import { describe, test, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse } from "yaml";
import { createCanaryFileRegistrar } from "../canary-registrar.js";
import { createCanaryManager } from "../../graph/canary.js";
import type { CanaryManager } from "../../graph/canary.js";

function tmp(prefix: string): string {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function register(
  registrar: ReturnType<typeof createCanaryFileRegistrar>,
  flowId: string,
  candidateVersion: number,
): Promise<void> {
  return registrar({
    flowId,
    candidateVersion,
    trafficPercent: 10,
    receiptId: "11111111-1111-4111-8111-111111111111",
  });
}

describe("canary file registrar — AUTOPILOT_STATE_DIR", () => {
  test("writes canary.yaml into the state dir, not the flows dir", async () => {
    const flowsDir = tmp("atf-reg-flows-");
    const stateDir = tmp("atf-reg-state-");
    try {
      const manager = createCanaryManager(flowsDir, undefined, undefined, stateDir);
      const registrar = createCanaryFileRegistrar(
        flowsDir,
        manager,
        undefined,
        stateDir,
      );
      await register(registrar, "abby", 3);

      const written = path.join(stateDir, "canary.yaml");
      expect(fs.existsSync(written)).toBe(true);
      expect(fs.existsSync(path.join(flowsDir, "canary.yaml"))).toBe(false);
      const doc = parse(fs.readFileSync(written, "utf-8")) as {
        deployments: { flow: string; candidate: string; receiptId: string }[];
      };
      expect(doc.deployments).toHaveLength(1);
      expect(doc.deployments[0]?.flow).toBe("abby");
      expect(doc.deployments[0]?.candidate).toBe("abby@3");
      expect(doc.deployments[0]?.receiptId).toBe(
        "11111111-1111-4111-8111-111111111111",
      );
      // The manager reloads from the state dir immediately.
      expect(manager.enabled).toBe(true);
      expect(manager.status().map((s) => s.candidate)).toEqual(["abby@3"]);
    } finally {
      fs.rmSync(flowsDir, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("merges an operator policy from the flows dir into the first write", async () => {
    const flowsDir = tmp("atf-reg-flows-");
    const stateDir = tmp("atf-reg-state-");
    try {
      fs.writeFileSync(
        path.join(flowsDir, "canary.json"),
        JSON.stringify({
          deployments: [
            { flow: "prod", candidate: "prod-v2", trafficPercent: 25 },
          ],
        }),
        "utf-8",
      );
      const manager = createCanaryManager(flowsDir, undefined, undefined, stateDir);
      const registrar = createCanaryFileRegistrar(
        flowsDir,
        manager,
        undefined,
        stateDir,
      );
      await register(registrar, "abby", 1);

      // The flows-dir file is untouched (it may be read-only); the state-dir
      // copy carries both the operator deployment and the new autopilot one.
      const flowsFile = path.join(flowsDir, "canary.json");
      const untouched = JSON.parse(fs.readFileSync(flowsFile, "utf-8")) as {
        deployments: unknown[];
      };
      expect(untouched.deployments).toHaveLength(1);

      const written = path.join(stateDir, "canary.json");
      expect(fs.existsSync(written)).toBe(true);
      const doc = JSON.parse(fs.readFileSync(written, "utf-8")) as {
        deployments: { flow: string }[];
      };
      expect(doc.deployments.map((d) => d.flow)).toEqual(["prod", "abby"]);
    } finally {
      fs.rmSync(flowsDir, { recursive: true, force: true });
      fs.rmSync(stateDir, { recursive: true, force: true });
    }
  });

  test("without a state dir the behaviour is unchanged (flows dir)", async () => {
    const flowsDir = tmp("atf-reg-flows-");
    try {
      const manager: CanaryManager = createCanaryManager(flowsDir);
      const registrar = createCanaryFileRegistrar(flowsDir, manager);
      await register(registrar, "abby", 2);
      expect(fs.existsSync(path.join(flowsDir, "canary.yaml"))).toBe(true);
      expect(manager.status().map((s) => s.candidate)).toEqual(["abby@2"]);
    } finally {
      fs.rmSync(flowsDir, { recursive: true, force: true });
    }
  });
});
