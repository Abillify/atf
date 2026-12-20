// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Canary Registrar (`src/autopilot/canary-registrar.ts`)
 *
 * When a candidate passed the release gate (`candidate-release.ts`), this module
 * writes (or updates) the runtime canary policy so that the existing
 * `CanaryManager` picks it up on the next hot-reload without a server restart.
 *
 * Strategy:
 *   - Uses the in-memory CanaryManager's `reload()` hook directly (fast path).
 *   - Additionally writes/updates the `canary.yaml` file in FLOWS_DIR so the
 *     policy survives restarts and is visible in version control.
 *
 * No `any` at module boundaries.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import { stringify as stringifyYaml } from "yaml";
import type { CanaryManager } from "../graph/canary.js";
import type { Logger } from "../observability/logger.js";
import { versionedFlowId } from "../graph/versioned-flow-id.js";
import { parseFlowFile, resolveConfigFile } from "../util/parse-flow-file.js";

/**
 * Registers a candidate version as a canary deployment so that a share of the
 * live traffic goes to it. Only called after the release gate passed.
 */
export type CanaryRegistrar = (opts: {
  flowId: string;
  candidateVersion: number;
  trafficPercent: number;
  /** Id of the signed release receipt gating this registration. */
  receiptId: string;
}) => Promise<void>;

interface CanaryFileEntry {
  flow: string;
  candidate: string;
  trafficPercent: number;
  minSamples?: number;
  maxErrorRateDelta?: number;
  minScoreDelta?: number;
  autoRollback?: boolean;
  /** Id of the signed release receipt gating this candidate (ADR 0012, amendment). */
  receiptId?: string;
}

interface CanaryFile {
  deployments: CanaryFileEntry[];
}

/**
 * Builds a {@link CanaryRegistrar} that:
 *   1. Resolves the candidate flow id as `<flowId>@<version>` (the versioned
 *      id scheme used by the A/B / versioned registry overlay).
 *   2. Upserts the canary entry in the canary config of the flows directory
 *      (`canary.yaml` unless another format already exists). A file that
 *      cannot be read is an error, never a reason to start over: it holds the
 *      operator's other deployments.
 *   3. Calls `canaryManager.reload()` so the change takes effect immediately
 *      without a file-watcher delay.
 */
export function createCanaryFileRegistrar(
  flowsDir: string,
  canaryManager: CanaryManager,
  logger?: Logger,
): CanaryRegistrar {
  return async ({ flowId, candidateVersion, trafficPercent, receiptId }) => {
    const candidateId = versionedFlowId(flowId, candidateVersion);
    const existingFile = resolveConfigFile(flowsDir, "canary");
    const filePath = existingFile ?? path.join(flowsDir, "canary.yaml");

    let policy: CanaryFile = { deployments: [] };
    if (existingFile !== null) {
      const parsed = parseFlowFile(existingFile) as Partial<CanaryFile> | null;
      if (!Array.isArray(parsed?.deployments)) {
        throw new Error(`${existingFile} has no "deployments" list — not overwriting it`);
      }
      policy = { ...parsed, deployments: parsed.deployments };
    }

    // Upsert the entry for this flow.
    const existing = policy.deployments.findIndex((d) => d.flow === flowId);
    const entry: CanaryFileEntry = {
      flow: flowId,
      candidate: candidateId,
      trafficPercent,
      minSamples: 20,
      maxErrorRateDelta: 0.05,
      minScoreDelta: 0.05,
      autoRollback: true,
      receiptId,
    };

    if (existing >= 0) {
      policy.deployments[existing] = entry;
    } else {
      policy.deployments.push(entry);
    }

    // Write atomically: write to a temp file, then rename into place.
    const tmpPath = `${filePath}.tmp-autopilot`;
    try {
      await fs.promises.mkdir(flowsDir, { recursive: true });
      await fs.promises.writeFile(
        tmpPath,
        filePath.endsWith(".json")
          ? `${JSON.stringify(policy, null, 2)}\n`
          : stringifyYaml(policy, { lineWidth: 120 }),
        "utf-8",
      );
      await fs.promises.rename(tmpPath, filePath);
    } catch (err) {
      await fs.promises.unlink(tmpPath).catch(() => undefined);
      throw err;
    }

    // Hot-reload the canary manager immediately.
    canaryManager.reload();

    logger?.info("[Autopilot] Canary entry written and reloaded", {
      flowId,
      candidateId,
      trafficPercent,
      receiptId,
      file: filePath,
    });
  };
}
