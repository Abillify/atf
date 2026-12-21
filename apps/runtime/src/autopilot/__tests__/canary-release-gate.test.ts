// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the canary release gate (`src/autopilot/canary-release-gate.ts`)
 * — the governance step ADR 0012 (amendment) inserts before every canary
 * registration: bench gate → signed receipt → receipt id for the canary.
 *
 * Covers the three mandated cases (pass with a signed receipt; missing
 * evidence key; missing bench file — both fail closed with a reason) plus
 * the threshold failure, the unversioned-flow refusal and the persisted
 * receipt file. All I/O is a temp directory; the executor is a fake.
 */

import { describe, test, expect } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import {
  createCanaryReleaseGate,
  releaseReceiptFileName,
} from "../canary-release-gate.js";
import {
  FlowReleaseReceiptSchema,
  verifyReleaseReceiptSignature,
} from "../../eval/flow-release.js";
import type { FlowExecutor } from "../../eval/eval-runner.js";
import type {
  CandidateReleaseRequest,
  OptimizationRun,
} from "../../graph/flow-optimizer.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import {
  MLDSA65_ALG,
  parseEvidencePqSigningKey,
} from "../../observability/evidence-key-pq.js";
import type { FlowDefinition } from "../../types/flow.js";

// ---------------------------------------------------------------------------
// Fixtures
// ---------------------------------------------------------------------------

const key = parseEvidenceSigningKey(Buffer.alloc(32, 7).toString("base64"));
if (key === undefined) throw new Error("fixture signing key missing");

function flowDef(version: string | undefined, marker: string): FlowDefinition {
  return {
    nodes: [{ id: "responder", type: "llm", data: { prompt: marker } }],
    edges: [],
    ...(version !== undefined ? { metadata: { version } } : {}),
  } as unknown as FlowDefinition;
}

const parentDef = flowDef("1.1.0", "parent");
const candidateDef = flowDef("1.2.0", "candidate");

/** Registry that knows only what the gate registers (nothing is published). */
function ephemeralFlows() {
  const flows = new Map<string, FlowDefinition>();
  return {
    flows,
    registerFlow: (def: FlowDefinition) => {
      flows.set(def.id, def);
      return () => {
        flows.delete(def.id);
      };
    },
  };
}
const { registerFlow } = ephemeralFlows();

/** Echo executor: answers with the last user message, so `contains` passes. */
const echoExecutor: FlowExecutor = async (_flowId, messages) => ({
  response: String(messages[messages.length - 1]?.content ?? ""),
});

function makeCtx(
  overrides: Partial<OptimizationRun> = {},
  request: Partial<CandidateReleaseRequest> = {},
): CandidateReleaseRequest {
  return {
    flowId: "demo",
    candidateVersion: 2,
    definition: candidateDef,
    parent: parentDef,
    patch: { responder: { temperature: 0.2 } },
    optimizerRun: {
      id: "opt-1",
      flowId: "demo",
      targetNodeId: "responder",
      startedAt: new Date().toISOString(),
      status: "done",
      sampleCount: 10,
      variants: [],
      candidateVersion: 2,
      candidateVariant: "v1",
      objectiveFront: [
        {
          label: "baseline",
          vector: { quality: 0.7, cost: 2, latencyP95: 900 },
        },
        { label: "v1", vector: { quality: 0.8, cost: 1, latencyP95: 700 } },
      ],
      ...overrides,
    } as OptimizationRun,
    ...request,
  };
}

/** Temp flows dir with an optional passing bench file for flow `demo`. */
function makeFlowsDir(opts: { bench?: boolean; passRate?: number } = {}): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-canary-gate-"));
  if (opts.bench !== false) {
    fs.mkdirSync(path.join(dir, "bench"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "bench", "demo.bench.yaml"),
      [
        "version: 1",
        "flow: demo",
        "cases:",
        "  - id: one",
        "    messages:",
        "      - role: user",
        "        content: hello",
        "    assert:",
        "      - type: contains",
        "        value: hello",
        "thresholds:",
        `  passRate: ${opts.passRate ?? 1}`,
        "",
      ].join("\n"),
      "utf-8",
    );
  }
  return dir;
}

// ---------------------------------------------------------------------------
// Case 1: gate passes → signed receipt with the extended fields
// ---------------------------------------------------------------------------

describe("canary release gate — passing gate", () => {
  test("issues a signed receipt with vector, parent digest and patch", async () => {
    const flowsDir = makeFlowsDir();
    const gate = createCanaryReleaseGate({
      flowsDir,
      registerFlow,
      executor: echoExecutor,
      evidenceKey: key,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    expect(outcome.receiptId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/,
    );

    // The receipt is persisted where the canary's receiptId resolves to it.
    const file = path.join(
      flowsDir,
      "receipts",
      releaseReceiptFileName("demo", 2),
    );
    const receipt = FlowReleaseReceiptSchema.parse(
      JSON.parse(fs.readFileSync(file, "utf-8")),
    );
    expect(receipt.receiptId).toBe(outcome.receiptId);
    expect(receipt.flowId).toBe("demo");
    expect(receipt.flowVersion).toBe("1.2.0");
    expect(receipt.flowDigest).toBe(computeFlowDigest(candidateDef));
    expect(receipt.results.passRate).toBe(1);
    // ADR 0012 amendment extensions:
    expect(receipt.objectiveVector).toEqual({ quality: 0.8, cost: 1, latencyP95: 700 });
    expect(receipt.parentDigest).toBe(computeFlowDigest(parentDef));
    expect(receipt.patch).toEqual({ responder: { temperature: 0.2 } });
    // Signed with the evidence key, verifiable offline.
    expect(receipt.signature.alg).toBe("EdDSA");
    expect(receipt.signature.kid).toBe(key.kid);
    expect(verifyReleaseReceiptSignature(receipt, key.publicKeyRaw)).toBe(true);
  });

  test("with a PQ key the persisted receipt carries both signatures", async () => {
    // ADR 0080 / WS27-T08: the gate threads the configured PQ companion key
    // into every receipt it issues.
    const pqKey = parseEvidencePqSigningKey(
      Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString(
        "base64",
      ),
    );
    if (pqKey === undefined) throw new Error("fixture PQ signing key missing");
    const flowsDir = makeFlowsDir();
    const gate = createCanaryReleaseGate({
      flowsDir,
      registerFlow,
      executor: echoExecutor,
      evidenceKey: key,
      evidencePqKey: pqKey,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const receipt = FlowReleaseReceiptSchema.parse(
      JSON.parse(
        fs.readFileSync(
          path.join(flowsDir, "receipts", releaseReceiptFileName("demo", 2)),
          "utf-8",
        ),
      ),
    );
    expect(receipt.signatures?.map((s) => s.alg)).toEqual([
      "EdDSA",
      MLDSA65_ALG,
    ]);
    expect(receipt.signatures?.[1]?.kid).toBe(pqKey.kid);
    expect(
      verifyReleaseReceiptSignature(receipt, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: pqKey.kid,
        requirePq: true,
      }),
    ).toBe(true);
  });

  test("omits vector/patch when the optimizer run recorded none", async () => {
    const flowsDir = makeFlowsDir();
    const gate = createCanaryReleaseGate({
      flowsDir,
      registerFlow,
      executor: echoExecutor,
      evidenceKey: key,
    });

    const outcome = await gate(
      makeCtx({ objectiveFront: undefined }, { patch: undefined }),
    );
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;
    const receipt = FlowReleaseReceiptSchema.parse(
      JSON.parse(
        fs.readFileSync(
          path.join(flowsDir, "receipts", releaseReceiptFileName("demo", 2)),
          "utf-8",
        ),
      ),
    );
    expect(receipt.receiptId).toBe(outcome.receiptId);
    expect(receipt.objectiveVector).toBeUndefined();
    expect(receipt.patch).toBeUndefined();
  });

  test("receiptsDir writes receipts outside the flows directory", async () => {
    // AUTOPILOT_STATE_DIR: the flows mount can be read-only in production,
    // so the gate must persist receipts into the separate writable state dir
    // while still reading the bench file from the flows directory.
    const flowsDir = makeFlowsDir();
    const stateDir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-canary-state-"));
    const gate = createCanaryReleaseGate({
      flowsDir,
      receiptsDir: stateDir,
      registerFlow,
      executor: echoExecutor,
      evidenceKey: key,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(true);
    if (!outcome.ok) return;

    const file = path.join(stateDir, "receipts", releaseReceiptFileName("demo", 2));
    const receipt = FlowReleaseReceiptSchema.parse(
      JSON.parse(fs.readFileSync(file, "utf-8")),
    );
    expect(receipt.receiptId).toBe(outcome.receiptId);
    // Nothing may leak into the (read-only) flows directory.
    expect(fs.existsSync(path.join(flowsDir, "receipts"))).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Case 2: missing evidence key → no canary (fail closed)
// ---------------------------------------------------------------------------

describe("canary release gate — fail closed", () => {
  test("without an evidence signing key the candidate is refused", async () => {
    const gate = createCanaryReleaseGate({
      flowsDir: makeFlowsDir(),
      registerFlow,
      executor: echoExecutor,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("evidence signing key");
    expect(outcome.reason).toContain("fail closed");
  });

  test("without a bench executor the candidate is refused", async () => {
    const gate = createCanaryReleaseGate({
      flowsDir: makeFlowsDir(),
      registerFlow,
      evidenceKey: key,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("no bench executor");
  });

  // Case 3: missing bench file → no canary (fail closed).
  test("without a bench file the candidate is refused", async () => {
    const gate = createCanaryReleaseGate({
      flowsDir: makeFlowsDir({ bench: false }),
      registerFlow,
      executor: echoExecutor,
      evidenceKey: key,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("no bench file");
    expect(outcome.reason).toContain("bench/demo.bench.yaml");
  });

  test("an invalid bench file is refused with the parse problem", async () => {
    const flowsDir = makeFlowsDir({ bench: false });
    fs.mkdirSync(path.join(flowsDir, "bench"), { recursive: true });
    fs.writeFileSync(
      path.join(flowsDir, "bench", "demo.bench.yaml"),
      "version: 1\nflow: demo\ncases: []\nthresholds: {}\n",
      "utf-8",
    );
    const gate = createCanaryReleaseGate({
      flowsDir,
      registerFlow,
      executor: echoExecutor,
      evidenceKey: key,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("bench file invalid");
  });

  test("a failing threshold refuses the candidate and names the failure", async () => {
    // Executor returns nothing → the `contains` case fails → passRate 0 < 1.
    const gate = createCanaryReleaseGate({
      flowsDir: makeFlowsDir(),
      registerFlow,
      executor: async () => ({ response: "wrong answer" }),
      evidenceKey: key,
    });

    const outcome = await gate(makeCtx());
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("release gate failed");
    expect(outcome.reason).toContain("passRate");
  });

  test("a flow without metadata.version cannot be certified", async () => {
    const gate = createCanaryReleaseGate({
      flowsDir: makeFlowsDir(),
      registerFlow,
      executor: echoExecutor,
      evidenceKey: key,
    });

    const outcome = await gate(
      makeCtx({}, { definition: flowDef(undefined, "candidate") }),
    );
    expect(outcome.ok).toBe(false);
    if (outcome.ok) return;
    expect(outcome.reason).toContain("metadata.version");
  });

  test("without a way to run an unpublished candidate it is refused", async () => {
    const gate = createCanaryReleaseGate({
      flowsDir: makeFlowsDir(),
      executor: echoExecutor,
      evidenceKey: key,
    });
    const outcome = await gate(makeCtx());
    expect(outcome).toMatchObject({ ok: false });
    if (!outcome.ok) expect(outcome.reason).toContain("unpublished candidate");
  });
});

describe("canary release gate — what is tested", () => {
  test("the bench runs the staged candidate, never the live flow", async () => {
    const { flows, registerFlow: register } = ephemeralFlows();
    const executed: Array<{ id: string; prompt: unknown }> = [];
    const gate = createCanaryReleaseGate({
      flowsDir: makeFlowsDir(),
      registerFlow: register,
      executor: async (flowId, messages) => {
        const node = flows.get(flowId)?.nodes[0] as
          | { data?: { prompt?: string } }
          | undefined;
        executed.push({ id: flowId, prompt: node?.data?.prompt });
        return echoExecutor(flowId, messages);
      },
      evidenceKey: key,
    });
    expect((await gate(makeCtx())).ok).toBe(true);
    expect(executed).toEqual([{ id: "demo@2", prompt: "candidate" }]);
    // The temporary registration is gone, also when the bench fails.
    expect(flows.size).toBe(0);
  });
});
