// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for `GET /admin/flows/:id/aibom` (ADR-0069): the admin
 * route serves the CycloneDX 1.6 AI-BOM of the flow revision the runtime
 * executes — signed when an evidence key is configured, with the stable
 * content digest in `X-AIBOM-Digest`.
 */

import { describe, expect, test } from "bun:test";
import { createHash, randomBytes } from "node:crypto";
import { canonicalJson } from "@atf/canonical-json";
import { Hono } from "hono";
import { createFlowsRouter } from "../flows.js";
import {
  aibomContentDigest,
  FlowAibomSchema,
  verifyFlowAibomSignature,
} from "../../compliance/aibom.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import { parseEvidencePqSigningKey } from "../../observability/evidence-key-pq.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { AppConfig } from "../../config/index.js";

const key = parseEvidenceSigningKey(
  Buffer.from(randomBytes(32)).toString("base64"),
);
// Fixed ML-DSA-65 seed (bytes 200-i), matching the PQ fixtures elsewhere.
const PQ_SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => 200 - i),
).toString("base64");

const flowWithPrompt = (id: string): FlowDefinition =>
  ({
    id,
    name: id,
    metadata: { version: "1.0.0" },
    nodes: [
      {
        id: "answer",
        type: "llm",
        llm: { provider: "openai", model: "gpt-4o-mini" },
        systemPrompt: "You answer briefly.",
      },
      {
        id: "search",
        type: "retrieval",
        config: { collection: "kb-example" },
      },
    ],
    edges: [],
  }) as unknown as FlowDefinition;

/** File registry whose SOURCE form keeps the prompt-include marker. */
function registryWithSource(
  flow: FlowDefinition,
  sourceSystemPrompt: string,
): FlowRegistry {
  const source = structuredClone(flow) as unknown as Record<string, unknown>;
  const nodes = source["nodes"] as Array<Record<string, unknown>>;
  const firstNode = nodes[0];
  if (firstNode === undefined) throw new Error("flow fixture has no nodes");
  firstNode.systemPrompt = sourceSystemPrompt;
  return {
    get: (id) => (id === flow.id ? flow : undefined),
    list: () => [flow],
    getSource: (id) =>
      id === flow.id
        ? { definition: source, fileName: `${id}.yaml` }
        : undefined,
  };
}

function app(deps: Parameters<typeof createFlowsRouter>[0]): Hono {
  const a = new Hono();
  a.route("/", createFlowsRouter(deps));
  return a;
}

describe("GET /admin/flows/:id/aibom", () => {
  test("serves a CycloneDX 1.6 AI-BOM of the file flow", async () => {
    const flow = flowWithPrompt("aibom-file");
    const a = app({ fileRegistry: registryWithSource(flow, "You answer briefly.") });
    const res = await a.request("/admin/flows/aibom-file/aibom");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(FlowAibomSchema.safeParse(doc).success).toBe(true);
    expect(doc["bomFormat"]).toBe("CycloneDX");
    expect(doc["specVersion"]).toBe("1.6");
    const components = doc["components"] as Array<Record<string, unknown>>;
    // The model of the llm node is present; the collection of the retrieval node too.
    expect(
      components.some(
        (c) =>
          c["type"] === "machine-learning-model" && c["name"] === "openai/gpt-4o-mini",
      ),
    ).toBe(true);
    expect(
      components.some((c) => (c["bom-ref"] as string) === "atf:collection:kb-example"),
    ).toBe(true);
    // The flow component carries the digest the receipts reference.
    const metadata = doc["metadata"] as { component: { hashes: Array<{ content: string }> } };
    const bare = computeFlowDigest(flow).slice("sha256:".length);
    const [flowHash] = metadata.component.hashes;
    if (flowHash === undefined) throw new Error("flow component carries no hashes");
    expect(flowHash.content).toBe(bare);
  });

  test("X-AIBOM-Digest is the stable content digest, independent of the timestamp", async () => {
    const flow = flowWithPrompt("aibom-digest");
    const a = app({ fileRegistry: registryWithSource(flow, "You answer briefly.") });
    const first = await a.request("/admin/flows/aibom-digest/aibom");
    const second = await a.request("/admin/flows/aibom-digest/aibom");
    const headerFirst = first.headers.get("X-AIBOM-Digest");
    const headerSecond = second.headers.get("X-AIBOM-Digest");
    expect(headerFirst).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(headerFirst).toBe(headerSecond);
    if (headerFirst === null) throw new Error("missing X-AIBOM-Digest header");
    const doc = (await first.json()) as Record<string, unknown>;
    expect(aibomContentDigest(doc)).toBe(headerFirst);
    // The serial number is derived from the flow digest, so both responses
    // carry the same one even though the generation timestamp may differ.
    const docB = (await second.json()) as Record<string, unknown>;
    expect(doc["serialNumber"]).toBe(docB["serialNumber"]);
  });

  test("signs with the evidence key when one is configured", async () => {
    if (key === undefined) throw new Error("the test signing key failed to parse");
    const flow = flowWithPrompt("aibom-signed");
    const a = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      evidenceKey: key,
    });
    const res = await a.request("/admin/flows/aibom-signed/aibom");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    const signature = doc["signature"] as { algorithm: string; keyId: string; value: string };
    expect(signature.algorithm).toBe("Ed25519");
    expect(signature.keyId).toBe(key.kid);
    expect(verifyFlowAibomSignature(doc, key.publicKeyRaw)).toBe(true);
    // A different key must not verify.
    const other = parseEvidenceSigningKey(Buffer.from(randomBytes(32)).toString("base64"));
    if (other === undefined) throw new Error("the second signing key failed to parse");
    expect(verifyFlowAibomSignature(doc, other.publicKeyRaw)).toBe(false);
  });

  test("with the PQ key the served AI-BOM carries both signers (ADR 0080)", async () => {
    if (key === undefined) throw new Error("the test signing key failed to parse");
    const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
    if (pqKey === undefined) throw new Error("the test PQ key failed to parse");
    const flow = flowWithPrompt("aibom-hybrid");
    const a = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      evidenceKey: key,
      evidencePqKey: pqKey,
    });
    const res = await a.request("/admin/flows/aibom-hybrid/aibom");
    expect(res.status).toBe(200);
    const doc = (await res.json()) as Record<string, unknown>;
    expect(FlowAibomSchema.safeParse(doc).success).toBe(true);
    const signature = doc["signature"] as {
      signers: Array<{ algorithm: string; keyId: string }>;
    };
    expect(signature.signers.map((s) => s.algorithm)).toEqual([
      "Ed25519",
      "urn:atf:alg:ml-dsa-65",
    ]);
    expect(signature.signers[0]?.keyId).toBe(key.kid);
    expect(signature.signers[1]?.keyId).toBe(pqKey.kid);
    expect(
      verifyFlowAibomSignature(doc, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
        requirePq: true,
      }),
    ).toBe(true);
    // Ed25519 alone must not accept a PQ-signed document (fail-closed).
    expect(verifyFlowAibomSignature(doc, key.publicKeyRaw)).toBe(false);
    // The content digest is signature-shape independent (ADR-0069 D6).
    const unsignedApp = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      evidenceKey: key,
    });
    const unsignedRes = await unsignedApp.request("/admin/flows/aibom-hybrid/aibom");
    expect(unsignedRes.headers.get("X-AIBOM-Digest")).toBe(
      res.headers.get("X-AIBOM-Digest"),
    );
  });

  test("without the PQ key the served AI-BOM keeps the simple signer", async () => {
    if (key === undefined) throw new Error("the test signing key failed to parse");
    const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
    if (pqKey === undefined) throw new Error("the test PQ key failed to parse");
    const flow = flowWithPrompt("aibom-ed-only");
    const a = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      evidenceKey: key,
    });
    const res = await a.request("/admin/flows/aibom-ed-only/aibom");
    const doc = (await res.json()) as Record<string, unknown>;
    const signature = doc["signature"] as Record<string, unknown>;
    expect(signature.algorithm).toBe("Ed25519");
    expect(signature.signers).toBeUndefined();
    expect(verifyFlowAibomSignature(doc, key.publicKeyRaw)).toBe(true);
    // requirePq fails: no PQ signer present.
    expect(
      verifyFlowAibomSignature(doc, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
        requirePq: true,
      }),
    ).toBe(false);
  });

  test("serves an unsigned document when no evidence key is configured", async () => {
    const flow = flowWithPrompt("aibom-unsigned");
    const a = app({ fileRegistry: registryWithSource(flow, "You answer briefly.") });
    const res = await a.request("/admin/flows/aibom-unsigned/aibom");
    const doc = (await res.json()) as Record<string, unknown>;
    expect(doc["signature"]).toBeUndefined();
  });

  test("approver-rules stays unresolved without an identity provider", async () => {
    const flow = flowWithPrompt("aibom-appr-none");
    const a = app({ fileRegistry: registryWithSource(flow, "You answer briefly.") });
    const res = await a.request("/admin/flows/aibom-appr-none/aibom");
    const doc = (await res.json()) as Record<string, unknown>;
    const components = doc["components"] as Array<Record<string, unknown>>;
    const approver = components.find(
      (c) => c["bom-ref"] === "atf:policy:approver-rules",
    );
    if (approver === undefined) throw new Error("the approver-rules component is missing");
    expect(approver["hashes"]).toBeUndefined();
    expect(
      (approver.properties as Array<{ name: string; value: string }>).find(
        (p) => p.name === "atf:digest",
      )?.value,
    ).toBe("unresolved");
  });

  test("approver-rules digests the approver-rule identity view when provided", async () => {
    const flow = flowWithPrompt("aibom-appr");
    const identity = {
      schema: "atf:approver-rules:v1" as const,
      serviceDefault: { approvers: "self" as const },
      entries: [
        {
          tool: "erp/write",
          approvers: "other" as const,
          scopes: ["claims"],
          fromServiceDefault: false,
        },
      ],
    };
    const a = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      getApproverRuleIdentity: () => identity,
    });
    const res = await a.request("/admin/flows/aibom-appr/aibom");
    const doc = (await res.json()) as Record<string, unknown>;
    const components = doc["components"] as Array<Record<string, unknown>>;
    const approver = components.find(
      (c) => c["bom-ref"] === "atf:policy:approver-rules",
    );
    if (approver === undefined) throw new Error("the approver-rules component is missing");
    // The digest is SHA-256 over the canonical JSON of the view — the same
    // canonicalization the CLI and the receipt binding apply.
    const expected = createHash("sha256")
      .update(canonicalJson(identity), "utf8")
      .digest("hex");
    expect((approver.hashes as Array<{ content: string }>)[0]?.content).toBe(expected);
    // A changed identity moves the stable content digest.
    const b = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      getApproverRuleIdentity: () => ({
        ...identity,
        serviceDefault: { approvers: "other" as const },
      }),
    });
    const resB = await b.request("/admin/flows/aibom-appr/aibom");
    expect(resB.headers.get("X-AIBOM-Digest")).not.toBe(res.headers.get("X-AIBOM-Digest"));
  });

  test("prompt file origins come from the source form", async () => {
    const flow = flowWithPrompt("aibom-prompt");
    const a = app({
      fileRegistry: registryWithSource(flow, "#[[file:prompts/answer.md]]"),
    });
    const res = await a.request("/admin/flows/aibom-prompt/aibom");
    const doc = (await res.json()) as {
      components: Array<{ "bom-ref"?: string; properties?: Array<{ name: string; value: string }> }>;
    };
    const prompt = doc.components.find(
      (c) => c["bom-ref"] === "atf:prompt:answer",
    );
    if (prompt === undefined) throw new Error("the prompt component is missing");
    expect(
      prompt.properties?.find((p) => p.name === "atf:prompt_file")?.value,
    ).toBe("prompts/answer.md");
  });

  test("an inline prompt stays unresolved rather than guessing a path", async () => {
    const flow = flowWithPrompt("aibom-inline");
    const a = app({ fileRegistry: registryWithSource(flow, "You answer briefly.") });
    const res = await a.request("/admin/flows/aibom-inline/aibom");
    const doc = (await res.json()) as {
      components: Array<{ "bom-ref"?: string; properties?: Array<{ name: string; value: string }> }>;
    };
    const prompt = doc.components.find((c) => c["bom-ref"] === "atf:prompt:answer");
    if (prompt === undefined) throw new Error("the prompt component is missing");
    expect(
      prompt.properties?.find((p) => p.name === "atf:prompt_file")?.value,
    ).toBe("unresolved");
  });

  test("deployment embedding facts reach the collection component", async () => {
    const flow = flowWithPrompt("aibom-embed");
    const appConfig = {
      embeddingModel: { provider: "openai", model: "text-embedding-3-small" },
      embeddingExpectedDimension: 1536,
    } as unknown as AppConfig;
    const a = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      appConfig,
    });
    const res = await a.request("/admin/flows/aibom-embed/aibom");
    const doc = (await res.json()) as {
      components: Array<{ "bom-ref"?: string; properties?: Array<{ name: string; value: string }> }>;
    };
    const collection = doc.components.find(
      (c) => c["bom-ref"] === "atf:collection:kb-example",
    );
    if (collection === undefined) throw new Error("the collection component is missing");
    expect(
      collection.properties?.find((p) => p.name === "atf:embedding_model")?.value,
    ).toBe("text-embedding-3-small");
    expect(
      collection.properties?.find((p) => p.name === "atf:embedding_dimension")?.value,
    ).toBe("1536");
  });

  test("no secret or endpoint URL travels in the document", async () => {
    const flow = flowWithPrompt("aibom-secret");
    const a = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      appConfig: {
        embeddingModel: { provider: "openai", model: "text-embedding-3-small" },
      } as unknown as AppConfig,
    });
    const res = await a.request("/admin/flows/aibom-secret/aibom");
    const doc = (await res.json()) as Record<string, unknown>;
    const { $schema: _schema, ...rest } = doc;
    const text = JSON.stringify(rest);
    expect(text).not.toContain("://");
    expect(text.toLowerCase()).not.toContain("apikey");
    expect(text.toLowerCase()).not.toContain("api_key");
  });

  test("404 for an unknown flow", async () => {
    const a = app({ fileRegistry: { get: () => undefined, list: () => [] } });
    const res = await a.request("/admin/flows/nope/aibom");
    expect(res.status).toBe(404);
  });

  test("401 when auth is required and no token is given", async () => {
    const flow = flowWithPrompt("aibom-auth");
    const a = app({
      fileRegistry: registryWithSource(flow, "You answer briefly."),
      authRequired: true,
    });
    const res = await a.request("/admin/flows/aibom-auth/aibom");
    expect(res.status).toBe(401);
  });

  test("the published revision wins over the draft", async () => {
    const flow = flowWithPrompt("aibom-store");
    const draft = flowWithPrompt("aibom-store");
    (draft.nodes[0] as { llm: { model: string } }).llm.model = "gpt-4o";
    const store = {
      get: async () => ({
        published: flow,
        draft,
        drafts: [],
        version: 3,
      }),
    } as never;
    const a = app({ fileRegistry: { get: () => undefined, list: () => [] }, store });
    const res = await a.request("/admin/flows/aibom-store/aibom");
    const doc = (await res.json()) as {
      components: Array<{ name?: string }>;
    };
    expect(
      doc.components.some((c) => c.name === "openai/gpt-4o-mini"),
    ).toBe(true);
    expect(doc.components.some((c) => c.name === "openai/gpt-4o")).toBe(false);
  });
});
