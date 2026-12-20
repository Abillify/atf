// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for `GET /admin/flows/:id/ifc-proof` (WS23-T14, ADR 0077): the
 * admin route serves the static information-flow proof of the flow revision
 * the runtime executes — signed when an evidence key is configured, with
 * the stable content digest in `X-IFC-Proof-Digest`. Every flow and tool is
 * synthetic (`crm`, `example.test`).
 */

import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { Hono } from "hono";
import { createFlowsRouter } from "../flows.js";
import { IfcProofSchema, type IfcProof } from "../../compliance/ifc/analyze.js";
import {
  ifcProofContentDigest,
  verifyIfcProofSignature,
} from "../../compliance/ifc/sign.js";
import type { IfcLoadGateContext } from "../../compliance/ifc/load-gate.js";
import { createOperatorAuthorizer } from "../../middleware/operator-rbac.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import {
  MLDSA65_ALG,
  parseEvidencePqSigningKey,
} from "../../observability/evidence-key-pq.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import { InMemoryFlowStore } from "../../graph/flow-store.js";
import type { CompliancePolicy } from "../../compliance/policy-schema.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { FlowDefinition } from "../../types/flow.js";

const key = parseEvidenceSigningKey(
  Buffer.from(randomBytes(32)).toString("base64"),
);

// Fixed ML-DSA-65 seed (bytes 200-i) for the hybrid fixture (ADR 0080).
const pqKey = parseEvidencePqSigningKey(
  Buffer.from(Array.from({ length: 32 }, (_, i) => 200 - i)).toString("base64"),
);

/** input → answer(ollama, tool crm/update) — egress without approval. */
const writeToolFlow = (id: string): FlowDefinition =>
  ({
    id,
    name: id,
    metadata: { version: "1.0.0" },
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
  }) as unknown as FlowDefinition;

/** input → answer(ollama) — no tool sink at all. */
const localOnlyFlow = (id: string): FlowDefinition =>
  ({
    id,
    name: id,
    metadata: { version: "1.0.0" },
    dataClasses: ["personal"],
    nodes: [
      { id: "answer", type: "llm", llm: { provider: "ollama", model: "local" } },
    ],
    edges: [],
  }) as unknown as FlowDefinition;

function registryOf(flow: FlowDefinition): FlowRegistry {
  return {
    get: (id) => (id === flow.id ? flow : undefined),
    list: () => [flow],
  };
}

const EGRESS_INVENTORY = [{ id: "crm/update", annotations: { readOnlyHint: false } }];

function facts(
  overrides: Partial<IfcLoadGateContext> = {},
): IfcLoadGateContext {
  return {
    tools: EGRESS_INVENTORY,
    localProviders: new Set(["ollama"]),
    ...overrides,
  };
}

function app(deps: Parameters<typeof createFlowsRouter>[0]): Hono {
  const a = new Hono();
  a.route("/", createFlowsRouter(deps));
  return a;
}

describe("GET /admin/flows/:id/ifc-proof", () => {
  test("serves the proof of the file flow with a violated verdict", async () => {
    const flow = writeToolFlow("ifc-write");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => facts(),
    });
    const res = await a.request("/admin/flows/ifc-write/ifc-proof");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as IfcProof;
    expect(IfcProofSchema.safeParse(doc).success).toBe(true);
    expect(doc.schema).toBe("atf.ifc-proof/1");
    expect(doc.flowId).toBe("ifc-write");
    expect(doc.verdict).toBe("violated");
    expect(
      doc.sinks.some(
        (s) =>
          s.sink.kind === "tool" &&
          s.sink.ref === "crm/update" &&
          s.status === "violated",
      ),
    ).toBe(true);
  });

  test("verdict holds for a local-only flow", async () => {
    const flow = localOnlyFlow("ifc-local");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => facts(),
    });
    const res = await a.request("/admin/flows/ifc-local/ifc-proof");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as IfcProof;
    expect(IfcProofSchema.safeParse(doc).success).toBe(true);
    expect(doc.verdict).toBe("holds");
  });

  test("X-IFC-Proof-Digest is the stable content digest, independent of createdAt", async () => {
    const flow = localOnlyFlow("ifc-digest");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => facts(),
    });
    const first = await a.request("/admin/flows/ifc-digest/ifc-proof");
    const second = await a.request("/admin/flows/ifc-digest/ifc-proof");
    const headerFirst = first.headers.get("X-IFC-Proof-Digest");
    expect(headerFirst).toMatch(/^sha256:[0-9a-f]{64}$/);
    if (headerFirst === null) throw new Error("missing X-IFC-Proof-Digest header");
    expect(second.headers.get("X-IFC-Proof-Digest")).toBe(headerFirst);
    const doc = (await first.json()) as IfcProof;
    expect(ifcProofContentDigest(doc)).toBe(headerFirst);
  });

  test("signs with the evidence key when one is configured", async () => {
    if (key === undefined) throw new Error("the test signing key failed to parse");
    const flow = localOnlyFlow("ifc-signed");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => facts(),
      evidenceKey: key,
    });
    const res = await a.request("/admin/flows/ifc-signed/ifc-proof");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as IfcProof;
    expect(doc.signature?.alg).toBe("EdDSA");
    expect(doc.signature?.kid).toBe(key.kid);
    expect(verifyIfcProofSignature(doc, key.publicKeyRaw)).toBe(true);
    const other = parseEvidenceSigningKey(
      Buffer.from(randomBytes(32)).toString("base64"),
    );
    if (other === undefined) throw new Error("the second signing key failed to parse");
    expect(verifyIfcProofSignature(doc, other.publicKeyRaw)).toBe(false);
    // Signing does not change the stable content digest.
    const digestHeader = res.headers.get("X-IFC-Proof-Digest");
    if (digestHeader === null) throw new Error("missing X-IFC-Proof-Digest header");
    expect(ifcProofContentDigest(doc)).toBe(digestHeader);
  });

  test("with a PQ key the served proof carries both signatures (ADR 0080)", async () => {
    if (key === undefined) throw new Error("the test signing key failed to parse");
    if (pqKey === undefined) throw new Error("the test PQ key failed to parse");
    const flow = localOnlyFlow("ifc-hybrid");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => facts(),
      evidenceKey: key,
      evidencePqKey: pqKey,
    });
    const res = await a.request("/admin/flows/ifc-hybrid/ifc-proof");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as IfcProof;
    expect(IfcProofSchema.safeParse(doc).success).toBe(true);
    expect(doc.signatures?.map((s) => s.alg)).toEqual(["EdDSA", MLDSA65_ALG]);
    expect(doc.signatures?.[1]?.kid).toBe(pqKey.kid);
    expect(
      verifyIfcProofSignature(doc, key.publicKeyRaw, key.kid, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: pqKey.kid,
        requirePq: true,
      }),
    ).toBe(true);
    // The envelope does not change the stable content digest.
    const digestHeader = res.headers.get("X-IFC-Proof-Digest");
    if (digestHeader === null) throw new Error("missing X-IFC-Proof-Digest header");
    expect(ifcProofContentDigest(doc)).toBe(digestHeader);
  });

  test("serves an unsigned proof when no evidence key is configured", async () => {
    const flow = localOnlyFlow("ifc-unsigned");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => facts(),
    });
    const res = await a.request("/admin/flows/ifc-unsigned/ifc-proof");
    const doc = (await res.json()) as IfcProof;
    expect(doc.signature).toBeUndefined();
  });

  test("501 while the tool inventory has not loaded", async () => {
    const flow = localOnlyFlow("ifc-no-facts");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => undefined,
    });
    const res = await a.request("/admin/flows/ifc-no-facts/ifc-proof");
    expect(res.status).toBe(501);
    const doc = (await res.json()) as {
      error: { message: string; type: string };
    };
    expect(doc.error.type).toBe("not_implemented_error");
    expect(doc.error.message).toContain("tool inventory");
  });

  test("501 when the facts provider is not wired at all", async () => {
    const flow = localOnlyFlow("ifc-unwired");
    const a = app({ fileRegistry: registryOf(flow) });
    const res = await a.request("/admin/flows/ifc-unwired/ifc-proof");
    expect(res.status).toBe(501);
  });

  test("404 for an unknown flow", async () => {
    const a = app({
      fileRegistry: registryOf(localOnlyFlow("ifc-known")),
      getIfcFacts: () => facts(),
    });
    const res = await a.request("/admin/flows/ifc-unknown/ifc-proof");
    expect(res.status).toBe(404);
    const doc = (await res.json()) as { error: { type: string } };
    expect(doc.error.type).toBe("not_found_error");
  });

  test("401 without a token when auth is required (same scope as aibom)", async () => {
    const flow = localOnlyFlow("ifc-auth");
    const a = app({
      fileRegistry: registryOf(flow),
      getIfcFacts: () => facts(),
      operatorAuth: createOperatorAuthorizer({
        authRequired: true,
        tokens: [{ token: "secret-token", role: "admin" }],
      }),
    });
    const res = await a.request("/admin/flows/ifc-auth/ifc-proof");
    expect(res.status).toBe(401);
    const withToken = await a.request(
      "/admin/flows/ifc-auth/ifc-proof?token=secret-token",
    );
    expect(withToken.status).toBe(200);
  });
});

describe("online flows under `enforcement: enforce`", () => {
  const JSON_HEADERS = { "content-type": "application/json" };
  const NO_FILES: FlowRegistry = { get: () => undefined, list: () => [] };
  const enforcing = (mode: "off" | "enforce" = "enforce") =>
    facts({
      policy: {
        version: "1",
        informationFlow: { enforcement: mode },
      } as unknown as CompliancePolicy,
    });

  async function expectRefused(res: Response): Promise<void> {
    expect(res.status).toBe(400);
    const doc = (await res.json()) as { error: { type: string; message: string } };
    expect(doc.error.type).toBe("information_flow_violation");
    expect(doc.error.message).toContain("crm/update");
  }

  test("publish refuses a violating draft and leaves the live version alone", async () => {
    const flowStore = new InMemoryFlowStore();
    await flowStore.saveDraft("on", localOnlyFlow("on"));
    await flowStore.publish("on");
    await flowStore.saveDraft("on", writeToolFlow("on"));
    const a = app({ fileRegistry: NO_FILES, store: flowStore, getIfcFacts: () => enforcing() });
    const publish = () =>
      a.request("/flows/on/publish", {
        method: "POST",
        headers: JSON_HEADERS,
        body: "{}",
      });
    await expectRefused(await publish());
    expect((await flowStore.get("on"))?.version).toBe(1);

    await flowStore.saveDraft("on", localOnlyFlow("on"));
    expect((await publish()).status).toBe(200);
  });

  test("rollback refuses a version the policy does not allow any more", async () => {
    const flowStore = new InMemoryFlowStore();
    await flowStore.saveDraft("on", writeToolFlow("on"));
    await flowStore.publish("on");
    await flowStore.saveDraft("on", localOnlyFlow("on"));
    await flowStore.publish("on");
    let mode: "off" | "enforce" = "enforce";
    const a = app({ fileRegistry: NO_FILES, store: flowStore, getIfcFacts: () => enforcing(mode) });
    const rollback = () =>
      a.request("/flows/on/rollback", {
        method: "POST",
        headers: JSON_HEADERS,
        body: JSON.stringify({ version: 1 }),
      });
    await expectRefused(await rollback());
    expect((await flowStore.get("on"))?.version).toBe(2);
    mode = "off";
    expect((await rollback()).status).toBe(200);
  });

  test("the proof names the digest of the stored revision", async () => {
    const flowStore = new InMemoryFlowStore();
    const flow = localOnlyFlow("on");
    await flowStore.saveDraft("on", flow);
    await flowStore.publish("on");
    const a = app({ fileRegistry: NO_FILES, store: flowStore, getIfcFacts: () => facts() });
    const res = await a.request("/admin/flows/on/ifc-proof");
    const doc = (await res.json()) as IfcProof;
    expect(doc.flowDigest).toBe(computeFlowDigest(flow));
    expect(doc.verdict).toBe("holds");
  });
});
