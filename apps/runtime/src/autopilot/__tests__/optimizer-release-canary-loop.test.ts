// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * End-to-end CI test for the WS-26 release loop (ADR 0012, amendment): a
 * complete optimizer run goes through the real wiring (`wireCandidateRelease`)
 * — optimizer → release gate → signed receipt → canary entry → routing — and
 * the published version stays untouched throughout.
 *
 * Everything model-side is mocked (WS26-T10): the judge scores the compound
 * candidate, the generator model throws when called (a field-search run must
 * not need an LLM), and the executor returns deterministic cost/latency for
 * whatever definition the registry resolves. Flow store, registries, gate,
 * receipt signing and canary manager are the real implementations; the only
 * filesystem I/O is a temp directory.
 */

import { describe, test, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { parse as parseYaml } from "yaml";
import type { LanguageModel } from "ai";
import {
  createFlowOptimizer,
  type FlowOptimizer,
  type OptimizerConfig,
} from "../../graph/flow-optimizer.js";
import { createOptimizerScheduler } from "../../graph/optimizer-scheduler.js";
import { InMemoryFlowStore } from "../../graph/flow-store.js";
import { bucketOf, createCanaryManager } from "../../graph/canary.js";
import { createCanaryCandidates } from "../../graph/canary-candidates.js";
import {
  createCompositeRegistry,
  createDbFlowSource,
  createVersionedRegistry,
} from "../../graph/flow-registry-composite.js";
import { createStudioTestRegistry } from "../../graph/flow-registry-studio.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import type { ReplayStore, ExecutionSnapshot } from "../../graph/replay.js";
import type { FlowExecutor, Judge } from "../../eval/eval-runner.js";
import {
  FlowReleaseReceiptSchema,
  verifyReleaseReceiptSignature,
} from "../../eval/flow-release.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { AuditLog } from "../../observability/audit-log.js";
import type { Logger } from "../../observability/logger.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import { wireCandidateRelease } from "../../bootstrap/autopilot.js";
import { releaseReceiptFileName } from "../canary-release-gate.js";

// ---------------------------------------------------------------------------
// Fixtures (mock judge + mock model + deterministic executor)
// ---------------------------------------------------------------------------

const FLOW_ID = "tuned-flow";

/** Two optimizable nodes (both whitelisted fields SET); the compound
 * candidate spans them. `metadata.version` lets the gate sign a receipt. */
const BASE_FLOW: FlowDefinition = {
  id: FLOW_ID,
  name: "Tuned Flow",
  metadata: { version: "1.0.0" },
  nodes: [
    {
      id: "responder",
      type: "llm",
      label: "Responder",
      systemPrompt: "Answer the question.",
      config: { maxToolSteps: 4, temperature: 0.3 },
    },
    {
      id: "search",
      type: "retrieval",
      label: "Search",
      config: { topK: 4 },
    },
  ],
  edges: [{ source: "responder", target: "search" }],
};

function makeSnapshot(i: number): ExecutionSnapshot {
  return {
    executionId: `exec-${i}`,
    flowId: FLOW_ID,
    messages: [{ role: "user", content: `Question ${i}` }],
    responseText: "The answer is 42.",
    createdAt: new Date(Date.now() - i * 1000).toISOString(),
  };
}

function makeReplayStore(snapshots: ExecutionSnapshot[]): ReplayStore {
  return {
    save: async () => {},
    get: async (id) => snapshots.find((s) => s.executionId === id),
    list: async (limit = 500, filter = {}) =>
      snapshots
        .filter((s) => filter.flowId === undefined || s.flowId === filter.flowId)
        .slice(0, limit),
    purgeOlderThan: async () => 0,
    eraseSubject: async () => 0,
  };
}

/**
 * Deterministic executor: the compound change (more tool steps AND more
 * results) is cheaper and faster, everything else costs the same. Like the
 * real one it runs what the registry resolves and fails for unknown ids.
 */
function makeExecutor(registry: FlowRegistry, executed: string[] = []): FlowExecutor {
  return async (flowId) => {
    const flow = registry.get(flowId);
    if (flow === undefined) throw new Error(`Flow '${flowId}' not found.`);
    executed.push(flowId);
    const changed = flow.nodes.filter(
      (n, i) => JSON.stringify(n.config) !== JSON.stringify(BASE_FLOW.nodes[i]?.config),
    ).length;
    return changed === 2
      ? { text: "compound: 42", cost: 0.002, latencyMs: 200 }
      : { text: changed === 1 ? "single: 42" : "The answer is 42.", cost: 0.01, latencyMs: 1000 };
  };
}

/** Mock judge: the compound wins, singles improve a little over baseline. */
const judge: Judge = async ({ response }) => {
  if (response.includes("compound")) {
    return { score: 0.9, reasoning: "compound wins" };
  }
  if (response.includes("single")) {
    return { score: 0.3, reasoning: "single improves a little" };
  }
  return { score: 0.2, reasoning: "baseline" };
};

/** Mock model that must NEVER be called: field search plans without an LLM. */
const forbiddenModel = {
  specificationVersion: "v3",
  provider: "fake",
  modelId: "must-not-be-called",
  doGenerate: async () => {
    throw new Error("field search must not call the generator LLM");
  },
  doStream: async () => {
    throw new Error("field search must not call the generator LLM");
  },
} as unknown as LanguageModel;

const key = parseEvidenceSigningKey(Buffer.alloc(32, 7).toString("base64"));
if (key === undefined) throw new Error("fixture signing key missing");

/** Temp flows dir with a passing bench file for {@link FLOW_ID}. */
function makeFlowsDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-ws26-loop-"));
  fs.mkdirSync(path.join(dir, "bench"), { recursive: true });
  fs.writeFileSync(
    path.join(dir, "bench", `${FLOW_ID}.bench.yaml`),
    [
      "version: 1",
      `flow: ${FLOW_ID}`,
      "cases:",
      "  - id: answer",
      "    messages:",
      "      - role: user",
      "        content: What is the answer?",
      "    assert:",
      "      - type: contains",
      "        value: '42'",
      "thresholds:",
      "  passRate: 1",
      "",
    ].join("\n"),
    "utf-8",
  );
  return dir;
}

// ---------------------------------------------------------------------------
// The full loop
// ---------------------------------------------------------------------------

const quiet = {
  info: () => {},
  warn: () => {},
  error: () => {},
  debug: () => {},
} as unknown as Logger;

/** The composition root in small: the same parts in the same order. */
async function makeRuntime(opts: { bench?: boolean; signed?: boolean } = {}) {
  const flowsDir = makeFlowsDir();
  if (opts.bench === false) fs.rmSync(path.join(flowsDir, "bench"), { recursive: true });
  const flowStore = new InMemoryFlowStore();
  await flowStore.saveDraft(FLOW_ID, BASE_FLOW, "test");
  await flowStore.publish(FLOW_ID, "test");
  const source = createDbFlowSource(flowStore);
  await source.refresh();

  const canaryManager = createCanaryManager(flowsDir);
  const candidates = createCanaryCandidates(flowsDir, async (flow, version) =>
    (await flowStore.listVersions(flow)).find((v) => v.version === version)?.definition,
  );
  const none: FlowRegistry = { get: () => undefined, list: () => [] };
  const registry = createStudioTestRegistry(
    createVersionedRegistry(createCompositeRegistry(none, source), candidates.get),
  );
  canaryManager.setCandidateCheck((id) => registry.get(id) !== undefined);

  const executed: string[] = [];
  const executor = makeExecutor(registry, executed);
  const optimizer = createFlowOptimizer({
    replayStore: makeReplayStore(Array.from({ length: 6 }, (_, i) => makeSnapshot(i))),
    flowStore,
    executor,
    judge,
    generatorModel: forbiddenModel,
    registerFlow: (def) => registry.registerEphemeral(def),
  });
  const audit: Array<{ action: string; details?: Record<string, unknown> }> = [];
  wireCandidateRelease({
    flowsDir,
    logger: quiet,
    auditLog: { record: (e: { action: string }) => audit.push(e) } as unknown as AuditLog,
    canaryManager,
    flowOptimizer: optimizer,
    flowRegistry: registry,
    refreshCandidates: () => candidates.refresh(),
    benchExecutor: executor,
    ...(opts.signed !== false ? { evidenceKey: key } : {}),
  });
  return { flowsDir, flowStore, canaryManager, registry, optimizer, executed, audit, candidates };
}

const RUN = {
  flowId: FLOW_ID,
  minSamples: 5,
  autoPromote: true,
  fieldSearch: true,
  compound: { maxFields: 2 },
  fieldSearchMaxCandidates: 6,
  objectives: ["quality", "cost", "latency"],
} satisfies OptimizerConfig;

/** A routing key the 10 % canary share applies to, and one it does not. */
const bucketKey = (inCanary: boolean): string => {
  for (let i = 0; ; i++) {
    if (bucketOf(`user-${i}`) < 10 === inCanary) return `user-${i}`;
  }
};

describe("WS-26 release loop — optimizer → receipt → canary", () => {
  test("a complete run ends with a signed receipt and a runnable canary", async () => {
    const rt = await makeRuntime();
    const run = await rt.optimizer.run(RUN);

    // 1. The compound wins the front and is staged as version 2.
    expect(run).toMatchObject({
      status: "done",
      candidateVariant: "c-responder+search",
      candidateVersion: 2,
      canaryRegistered: true,
    });
    expect(run.objectiveFront?.map((f) => f.label)).toEqual(["c-responder+search"]);
    const row = run.paretoTable?.find((r) => r.candidate === "c-responder+search");
    expect(row).toMatchObject({ latencyP95: 200, dominated: false });
    expect(row?.quality).toBeCloseTo(0.9, 10);

    // 2. Nothing was published: not the version, not the definition, not the draft.
    const record = await rt.flowStore.get(FLOW_ID);
    expect(record).toMatchObject({ version: 1, published: BASE_FLOW, draft: BASE_FLOW });
    expect(run.promotedVersion).toBeUndefined();

    // 3. The bench ran the candidate itself, after all evaluations.
    expect(rt.executed.at(-1)).toBe(`${FLOW_ID}@2`);

    // 4. The receipt certifies exactly the staged definition.
    const receipt = FlowReleaseReceiptSchema.parse(
      JSON.parse(
        fs.readFileSync(
          path.join(rt.flowsDir, "receipts", releaseReceiptFileName(FLOW_ID, 2)),
          "utf-8",
        ),
      ),
    );
    const staged = (await rt.flowStore.listVersions(FLOW_ID))[0];
    if (staged === undefined) throw new Error("no staged version");
    expect(receipt.receiptId).toBe(run.releaseReceiptId ?? "");
    expect(receipt.flowDigest).toBe(computeFlowDigest(staged.definition));
    expect(receipt.parentDigest).toBe(computeFlowDigest(BASE_FLOW));
    expect(receipt.objectiveVector).toEqual(run.objectiveFront?.[0]?.vector);
    expect(Object.keys(receipt.patch ?? {}).sort()).toEqual(["responder", "search"]);
    expect(verifyReleaseReceiptSignature(receipt, key.publicKeyRaw)).toBe(true);

    // 5. The canary entry references it, and its share of traffic runs version 2.
    const policy = parseYaml(
      fs.readFileSync(path.join(rt.flowsDir, "canary.yaml"), "utf-8"),
    ) as { deployments: Record<string, unknown>[] };
    expect(policy.deployments).toHaveLength(1);
    expect(policy.deployments[0]).toMatchObject({
      flow: FLOW_ID,
      candidate: `${FLOW_ID}@2`,
      trafficPercent: 10,
      receiptId: receipt.receiptId,
    });
    const canary = rt.canaryManager.select(FLOW_ID, bucketKey(true));
    expect(canary).toMatchObject({ flowId: `${FLOW_ID}@2`, variant: "canary" });
    expect(rt.registry.get(canary.flowId)?.nodes).toEqual(staged.definition.nodes);
    const stable = rt.canaryManager.select(FLOW_ID, bucketKey(false));
    expect(rt.registry.get(stable.flowId)).toEqual(BASE_FLOW);

    expect(rt.audit).toMatchObject([
      { action: "canary.registered", details: { candidateVersion: 2, optimizerRunId: run.id } },
    ]);

    // 6. A human makes it live from the history; only now the flow changes.
    const live = await rt.flowStore.rollback(FLOW_ID, 2, "alice");
    expect(live).toMatchObject({ version: 3, updatedBy: "alice" });
    expect(computeFlowDigest(live.published ?? BASE_FLOW)).toBe(receipt.flowDigest);
  });

  test("the scheduler cannot get around the gate", async () => {
    for (const [opts, reason] of [
      [{ bench: false }, "no bench file"],
      [{ signed: false }, "evidence signing key"],
    ] as const) {
      const rt = await makeRuntime(opts);
      const scheduler = createOptimizerScheduler(
        {
          flows: [FLOW_ID],
          intervalMs: 1000,
          minNewSamples: 1,
          cooldownMs: 1000,
          autoPromote: true,
          variantCount: 3,
          minScoreImprovement: 0.05,
        },
        {
          // The scheduler starts plain runs; field search keeps this one LLM-free.
          optimizer: {
            getRun: (id) => rt.optimizer.getRun(id),
            start: (config: OptimizerConfig) => rt.optimizer.start({ ...RUN, ...config }),
          } as FlowOptimizer,
          countSnapshots: async () => 10,
        },
      );
      const { started } = await scheduler.tick();
      const runId = started[0]?.runId ?? "";
      while (rt.optimizer.getRun(runId)?.finishedAt === undefined) await Bun.sleep(5);

      const run = rt.optimizer.getRun(runId);
      expect(run?.status).toBe("done");
      expect(run?.canaryRegistered).toBeUndefined();
      expect(run?.canaryGateReason).toContain(reason);
      expect((await rt.flowStore.get(FLOW_ID))?.version).toBe(1);
      expect(fs.existsSync(path.join(rt.flowsDir, "canary.yaml"))).toBe(false);
      expect(rt.canaryManager.select(FLOW_ID, bucketKey(true)).flowId).toBe(FLOW_ID);
    }
  });

  test("a manual canary deployment of the operator is never replaced", async () => {
    const rt = await makeRuntime();
    const file = path.join(rt.flowsDir, "canary.yaml");
    const manual = `deployments:\n  - flow: ${FLOW_ID}\n    candidate: other-flow\n    trafficPercent: 50\n`;
    fs.writeFileSync(file, manual);
    rt.canaryManager.reload();
    const run = await rt.optimizer.run(RUN);
    expect(run.canaryGateReason).toContain("manual deployment");
    expect(fs.readFileSync(file, "utf-8")).toBe(manual);
  });

  test("deployments of other flows survive, and an unreadable file is not overwritten", async () => {
    const rt = await makeRuntime();
    const json = path.join(rt.flowsDir, "canary.json");
    const other = { flow: "other", candidate: "other-v2", trafficPercent: 5 };
    fs.writeFileSync(json, JSON.stringify({ deployments: [other] }));
    expect((await rt.optimizer.run(RUN)).canaryRegistered).toBe(true);
    // Written back to the file the operator uses, next to their entry.
    const written = JSON.parse(fs.readFileSync(json, "utf-8")) as { deployments: unknown[] };
    expect(written.deployments).toHaveLength(2);
    expect(written.deployments[0]).toEqual(other);
    expect(fs.existsSync(path.join(rt.flowsDir, "canary.yaml"))).toBe(false);

    const broken = await makeRuntime();
    const file = path.join(broken.flowsDir, "canary.yaml");
    fs.writeFileSync(file, "deployments: [oops");
    const run = await broken.optimizer.run(RUN);
    expect(run.canaryRegistered).toBeUndefined();
    expect(run.canaryGateReason).toContain("candidate release failed");
    expect(fs.readFileSync(file, "utf-8")).toBe("deployments: [oops");
  });

  test("a candidate that cannot be resolved is served by the stable flow", async () => {
    const rt = await makeRuntime();
    fs.writeFileSync(
      path.join(rt.flowsDir, "canary.yaml"),
      `deployments:\n  - flow: ${FLOW_ID}\n    candidate: ${FLOW_ID}@7\n    trafficPercent: 100\n`,
    );
    rt.canaryManager.reload();
    await rt.candidates.refresh();
    expect(rt.canaryManager.select(FLOW_ID, "anyone")).toEqual({
      flowId: FLOW_ID,
      variant: "stable",
      active: true,
    });
    // As soon as the version exists, a refresh is enough.
    for (let v = 2; v <= 7; v++) await rt.flowStore.stageVersion(FLOW_ID, BASE_FLOW);
    await rt.candidates.refresh();
    expect(rt.canaryManager.select(FLOW_ID, "anyone").flowId).toBe(`${FLOW_ID}@7`);
  });
});
