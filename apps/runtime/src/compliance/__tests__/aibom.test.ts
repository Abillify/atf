// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";

import type { FlowDefinition } from "../../types/flow.js";
import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import { parseEvidencePqSigningKey } from "../../observability/evidence-key-pq.js";
import { computeFlowDigest } from "../../graph/flow-revision.js";
import {
  AIBOM_PQ_ALGORITHM,
  AIBOM_UNRESOLVED,
  aibomContentDigest,
  aibomSerialNumberFromDigest,
  buildFlowAibom,
  collectFlowCollections,
  extractPromptOriginsFromSource,
  FlowAibomSchema,
  signFlowAibom,
  verifyFlowAibomSignature,
} from "../aibom.js";

const SEED_B64 = Buffer.from(randomBytes(32)).toString("base64");
// Fixed ML-DSA-65 seed for the hybrid tests (ADR 0080): bytes 200-i, matching
// the PQ fixture in evidence-bundle.test.ts.
const PQ_SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => 200 - i),
).toString("base64");

function sampleFlow(): FlowDefinition {
  return {
    id: "claims-flow",
    name: "Claims",
    description: "Answers claims questions",
    metadata: { version: "3.1" },
    dataClasses: ["personal"],
    nodes: [
      {
        id: "answer",
        type: "llm",
        llm: { provider: "openai", model: "gpt-4o-mini" },
        systemPrompt: "You answer claims questions.",
        tools: ["vectorsearch/search"],
        overrides: [
          {
            whenClass: "ESCALATE",
            systemPrompt: "Escalate politely.",
          },
        ],
      },
      {
        id: "retrieve",
        type: "retrieval",
        config: { collection: "case-docs", topK: 6 },
      },
      {
        id: "assemble",
        type: "parallel",
        config: {
          ragProfiles: {
            profiles: {
              main: [{ collection: "policy-docs", limit: 4 }],
            },
            shared: [{ collection: "glossary" }],
          },
        },
      },
      {
        id: "local-classify",
        type: "classifier",
        llm: { provider: "ollama", model: "llama3.1" },
        config: {
          toolArgs: { "vectorsearch/search": { collection: "case-docs" } },
        },
      },
    ],
    edges: [],
  };
}

const TS = "2026-12-14T10:00:00.000Z";

describe("buildFlowAibom", () => {
  test("produces a CycloneDX 1.6 document that satisfies the strict schema", () => {
    const doc = buildFlowAibom({ flow: sampleFlow(), timestamp: TS });
    const parsed = FlowAibomSchema.safeParse(doc);
    if (!parsed.success) {
      throw new Error(
        `schema violations: ${JSON.stringify(parsed.error.issues, null, 2)}`,
      );
    }
    expect(doc.bomFormat).toBe("CycloneDX");
    expect(doc.specVersion).toBe("1.6");
  });

  test("anchors the flow component on the flow digest", () => {
    const flow = sampleFlow();
    const doc = buildFlowAibom({ flow, timestamp: TS });
    const parsed = FlowAibomSchema.parse(doc);
    const flowDigest = computeFlowDigest(flow);
    expect(parsed.metadata.component["bom-ref"]).toBe("atf:flow:claims-flow");
    expect(parsed.metadata.component.hashes?.[0]?.content).toBe(
      flowDigest.slice("sha256:".length),
    );
    expect(parsed.metadata.component.version).toBe("3.1");
    const digestProp = parsed.metadata.component.properties?.find(
      (p) => p.name === "atf:flow_digest",
    );
    expect(digestProp?.value).toBe(flowDigest);
  });

  test("ifcProofDigest becomes atf:ifc-proof-digest on the flow component", () => {
    const proofDigest = `sha256:${"c".repeat(64)}`;
    const doc = FlowAibomSchema.parse(
      buildFlowAibom({
        flow: sampleFlow(),
        timestamp: TS,
        ifcProofDigest: proofDigest,
      }),
    );
    expect(
      doc.metadata.component.properties?.find(
        (p) => p.name === "atf:ifc-proof-digest",
      )?.value,
    ).toBe(proofDigest);
    // Without the input the property is absent — existing documents unchanged.
    const plain = FlowAibomSchema.parse(
      buildFlowAibom({ flow: sampleFlow(), timestamp: TS }),
    );
    expect(
      plain.metadata.component.properties?.some(
        (p) => p.name === "atf:ifc-proof-digest",
      ),
    ).toBe(false);
  });

  test("models carry provider, protocol and local flag — never keys or URLs", () => {
    const doc = buildFlowAibom({ flow: sampleFlow(), timestamp: TS });
    const parsed = FlowAibomSchema.parse(doc);
    const models = parsed.components.filter(
      (c) => c.type === "machine-learning-model",
    );
    expect(models.map((m) => m.name).sort()).toEqual([
      "ollama/llama3.1",
      "openai/gpt-4o-mini",
    ]);
    const ollama = models.find((m) => m.name === "ollama/llama3.1");
    expect(
      ollama?.properties?.find((p) => p.name === "atf:local")?.value,
    ).toBe("true");
    const openai = models.find((m) => m.name === "openai/gpt-4o-mini");
    expect(
      openai?.properties?.find((p) => p.name === "atf:protocol")?.value,
    ).toBe("openai");
    // modelCard only on models, and models carry one.
    expect(models.every((m) => m.modelCard !== undefined)).toBe(true);
    expect(
      parsed.components
        .filter((c) => c.type !== "machine-learning-model")
        .every((c) => c.modelCard === undefined),
    ).toBe(true);
    // Negative: no secret material or endpoints anywhere in the document
    // (the $schema pointer is the only URL-shaped member, by design).
    const { $schema: _schema, ...withoutSchema } = doc;
    const json = JSON.stringify(withoutSchema);
    expect(json).not.toMatch(/apiKey|api_key|sk-[A-Za-z0-9]/);
    expect(json).not.toContain("://");
  });

  test("prompts appear as path + SHA-256, content never embedded", () => {
    const flow = sampleFlow();
    const doc = buildFlowAibom({
      flow,
      timestamp: TS,
      promptPaths: { answer: "prompts/claims-answer.md" },
    });
    const parsed = FlowAibomSchema.parse(doc);
    const prompts = parsed.components.filter(
      (c) => c.type === "data" && c["bom-ref"]?.startsWith("atf:prompt:"),
    );
    // One for the node prompt, one for the override.
    expect(prompts).toHaveLength(2);
    const main = prompts.find((p) => p["bom-ref"] === "atf:prompt:answer");
    expect(main?.name).toBe("prompts/claims-answer.md");
    expect(main?.hashes?.[0]?.alg).toBe("SHA-256");
    expect(main?.hashes?.[0]?.content).toMatch(/^[a-f0-9]{64}$/);
    const json = JSON.stringify(doc);
    expect(json).not.toContain("You answer claims questions");
    expect(json).not.toContain("Escalate politely");
  });

  test("collections resolve embedding facts or mark them unresolved", () => {
    const flow = sampleFlow();
    const bare = FlowAibomSchema.parse(buildFlowAibom({ flow, timestamp: TS }));
    const collections = bare.components.filter((c) =>
      c["bom-ref"]?.startsWith("atf:collection:"),
    );
    expect(collections.map((c) => c.name).sort()).toEqual([
      "collection:case-docs",
      "collection:glossary",
      "collection:policy-docs",
    ]);
    for (const c of collections) {
      expect(
        c.properties?.find((p) => p.name === "atf:embedding_model")?.value,
      ).toBe(AIBOM_UNRESOLVED);
      expect(c.data?.[0]?.type).toBe("dataset");
    }
    const withEmbedding = FlowAibomSchema.parse(
      buildFlowAibom({
        flow,
        timestamp: TS,
        embedding: { model: "openai/text-embedding-3-small", dimension: 1536 },
      }),
    );
    const c0 = withEmbedding.components.find(
      (c) => c["bom-ref"] === "atf:collection:case-docs",
    );
    expect(
      c0?.properties?.find((p) => p.name === "atf:embedding_model")?.value,
    ).toBe("openai/text-embedding-3-small");
    expect(
      c0?.properties?.find((p) => p.name === "atf:embedding_dimension")?.value,
    ).toBe("1536");
  });

  test("collectFlowCollections dedupes pinned toolArgs collections", () => {
    expect(collectFlowCollections(sampleFlow())).toEqual([
      "case-docs",
      "glossary",
      "policy-docs",
    ]);
  });

  test("policies become configuration components keyed by digest", () => {
    const doc = FlowAibomSchema.parse(
      buildFlowAibom({
        flow: sampleFlow(),
        timestamp: TS,
        policies: {
          toolAuthz: "a".repeat(64),
          compliance: "atf:compliance:none",
          guardrails: { maxRepeats: 3 },
          approverRules: { approvers: "other", scopes: ["claims"] },
        },
      }),
    );
    const policies = doc.components.filter((c) =>
      c["bom-ref"]?.startsWith("atf:policy:"),
    );
    expect(policies.map((c) => c["bom-ref"]).sort()).toEqual([
      "atf:policy:approver-rules",
      "atf:policy:compliance",
      "atf:policy:guardrails",
      "atf:policy:tool-authz",
    ]);
    const toolAuthz = policies.find(
      (c) => c["bom-ref"] === "atf:policy:tool-authz",
    );
    expect(toolAuthz?.hashes?.[0]?.content).toBe("a".repeat(64));
    // A marker (not a hash) stays a property, never a fake hash.
    const compliance = policies.find(
      (c) => c["bom-ref"] === "atf:policy:compliance",
    );
    expect(compliance?.hashes).toBeUndefined();
    expect(
      compliance?.properties?.find((p) => p.name === "atf:digest")?.value,
    ).toBe("atf:compliance:none");
    // Guardrails/approver rules are hashed canonically — equal config, equal digest.
    const again = FlowAibomSchema.parse(
      buildFlowAibom({
        flow: sampleFlow(),
        timestamp: TS,
        policies: { guardrails: { maxRepeats: 3 } },
      }),
    );
    const g1 = policies.find((c) => c["bom-ref"] === "atf:policy:guardrails");
    const g2 = again.components.find(
      (c) => c["bom-ref"] === "atf:policy:guardrails",
    );
    expect(g1?.hashes?.[0]?.content).toBe(g2?.hashes?.[0]?.content);
  });

  test("release receipt becomes an evidence reference plus bench component", () => {
    const doc = FlowAibomSchema.parse(
      buildFlowAibom({
        flow: sampleFlow(),
        timestamp: TS,
        release: {
          receiptId: "0f2f4f2c-1111-2222-3333-444444444444",
          benchDigest: `sha256:${"b".repeat(64)}`,
        },
      }),
    );
    expect(doc.externalReferences?.[0]?.url).toBe(
      "urn:atf:receipt:0f2f4f2c-1111-2222-3333-444444444444",
    );
    expect(doc.externalReferences?.[0]?.type).toBe("evidence");
    const bench = doc.components.find((c) =>
      c["bom-ref"]?.startsWith("atf:eval:"),
    );
    expect(bench?.hashes?.[0]?.content).toBe("b".repeat(64));
  });

  test("template provenance becomes a data component with the file hash", () => {
    const flow = sampleFlow();
    flow.metadata = {
      ...flow.metadata,
      $templateProvenance: {
        id: "research-assistant",
        version: "1.2.0",
        sha256: "c".repeat(64),
      },
    };
    const doc = FlowAibomSchema.parse(buildFlowAibom({ flow, timestamp: TS }));
    const template = doc.components.find(
      (c) => c["bom-ref"] === "atf:template:research-assistant",
    );
    expect(template?.type).toBe("data");
    expect(template?.version).toBe("1.2.0");
    expect(template?.hashes?.[0]?.content).toBe("c".repeat(64));
    expect(
      template?.properties?.find((p) => p.name === "atf:template_version")
        ?.value,
    ).toBe("1.2.0");
    expect(template?.data?.[0]?.type).toBe("definition");
    const flowDeps = doc.dependencies[0];
    expect(flowDeps?.dependsOn).toContain("atf:template:research-assistant");
  });

  test("a flow without a template has no template component", () => {
    const doc = FlowAibomSchema.parse(
      buildFlowAibom({ flow: sampleFlow(), timestamp: TS }),
    );
    expect(
      doc.components.some((c) => c["bom-ref"]?.startsWith("atf:template:")),
    ).toBe(false);
  });

  test("prompt-package provenance becomes a data component per file (WS21-T18)", () => {
    const flow = sampleFlow();
    flow.metadata = {
      ...flow.metadata,
      $promptPackageVersions: [
        { name: "tone", version: "1.4.2", file: "de/style.md", sha256: "d".repeat(64) },
        { name: "tone", version: "1.4.2", file: "de/style.md", sha256: "d".repeat(64) },
        { name: "legal", version: "2.0.0", file: "x.md", sha256: "e".repeat(64) },
      ],
    };
    const doc = FlowAibomSchema.parse(buildFlowAibom({ flow, timestamp: TS }));
    const pkgs = doc.components.filter((c) =>
      c["bom-ref"]?.startsWith("atf:prompt-package:"),
    );
    // Duplicates collapse; every resolved file becomes exactly one component.
    expect(pkgs).toHaveLength(2);
    const tone = doc.components.find(
      (c) => c["bom-ref"] === "atf:prompt-package:tone@1.4.2:de/style.md",
    );
    expect(tone?.type).toBe("data");
    expect(tone?.version).toBe("1.4.2");
    expect(tone?.hashes?.[0]?.alg).toBe("SHA-256");
    expect(tone?.hashes?.[0]?.content).toBe("d".repeat(64));
    expect(
      tone?.properties?.find((p) => p.name === "atf:prompt_package_name")?.value,
    ).toBe("tone");
    expect(
      tone?.properties?.find((p) => p.name === "atf:prompt_package_version")
        ?.value,
    ).toBe("1.4.2");
    expect(
      tone?.properties?.find((p) => p.name === "atf:prompt_package_file")?.value,
    ).toBe("de/style.md");
    const flowDeps = doc.dependencies[0];
    expect(flowDeps?.dependsOn).toContain(
      "atf:prompt-package:tone@1.4.2:de/style.md",
    );
    expect(flowDeps?.dependsOn).toContain("atf:prompt-package:legal@2.0.0:x.md");
  });

  test("a flow without package includes has no prompt-package component", () => {
    const doc = FlowAibomSchema.parse(
      buildFlowAibom({ flow: sampleFlow(), timestamp: TS }),
    );
    expect(
      doc.components.some((c) =>
        c["bom-ref"]?.startsWith("atf:prompt-package:"),
      ),
    ).toBe(false);
  });

  test("dependencies hang every component off the flow and are complete", () => {
    const doc = FlowAibomSchema.parse(buildFlowAibom({ flow: sampleFlow(), timestamp: TS }));
    expect(doc.dependencies).toHaveLength(1);
    const flowDeps = doc.dependencies[0];
    expect(flowDeps?.ref).toBe("atf:flow:claims-flow");
    const refs = new Set(doc.components.map((c) => c["bom-ref"]));
    for (const dep of flowDeps?.dependsOn ?? []) {
      expect(refs.has(dep)).toBe(true);
    }
    // Every component is reachable from the flow.
    for (const ref of refs) {
      expect(flowDeps?.dependsOn).toContain(ref);
    }
    expect(doc.compositions[0]?.aggregate).toBe("complete");
  });

  test("is deterministic for equal inputs; content digest ignores the timestamp", () => {
    const flow = sampleFlow();
    const a = buildFlowAibom({ flow, timestamp: TS });
    const b = buildFlowAibom({ flow, timestamp: "2026-12-14T11:00:00.000Z" });
    expect(JSON.stringify(a)).not.toBe(JSON.stringify(b));
    expect(aibomContentDigest(a)).toBe(aibomContentDigest(b));
    expect(aibomContentDigest(a)).toMatch(/^sha256:[a-f0-9]{64}$/);
  });
});

describe("aibomSerialNumberFromDigest", () => {
  test("is a RFC 4122 UUID derived from the flow digest", () => {
    const flow = sampleFlow();
    const serial = aibomSerialNumberFromDigest(computeFlowDigest(flow));
    expect(serial).toMatch(
      /^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
    // Deterministic per revision, different across revisions.
    expect(serial).toBe(aibomSerialNumberFromDigest(computeFlowDigest(flow)));
    const other = structuredClone(flow) as FlowDefinition;
    other.name = "Other";
    expect(aibomSerialNumberFromDigest(computeFlowDigest(other))).not.toBe(serial);
  });

  test("a serial number derived this way satisfies the document schema", () => {
    const flow = sampleFlow();
    const doc = buildFlowAibom({
      flow,
      timestamp: TS,
      serialNumber: aibomSerialNumberFromDigest(computeFlowDigest(flow)),
    });
    expect(FlowAibomSchema.safeParse(doc).success).toBe(true);
  });
});

describe("signing (ADR-0069 decision 5)", () => {
  test("sign/verify round-trip with the evidence key", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const signed = signFlowAibom(buildFlowAibom({ flow: sampleFlow(), timestamp: TS }), key);
    const parsed = FlowAibomSchema.safeParse(signed);
    expect(parsed.success).toBe(true);
    expect(signed.signature).toBeDefined();
    expect(verifyFlowAibomSignature(signed, key.publicKeyRaw)).toBe(true);
  });

  test("a tampered document fails verification", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const signed = signFlowAibom(buildFlowAibom({ flow: sampleFlow(), timestamp: TS }), key);
    const tampered = structuredClone(signed) as Record<string, unknown>;
    const metadata = tampered.metadata as Record<string, unknown>;
    const component = metadata.component as Record<string, unknown>;
    component.name = "other-flow";
    expect(verifyFlowAibomSignature(tampered, key.publicKeyRaw)).toBe(false);
  });

  test("verification never throws on malformed input", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    expect(verifyFlowAibomSignature({}, key.publicKeyRaw)).toBe(false);
    expect(
      verifyFlowAibomSignature(
        buildFlowAibom({ flow: sampleFlow(), timestamp: TS }),
        key.publicKeyRaw,
      ),
    ).toBe(false); // unsigned
    expect(
      verifyFlowAibomSignature(
        {
          ...buildFlowAibom({ flow: sampleFlow(), timestamp: TS }),
          signature: { algorithm: "Ed25519", value: "!!not base64url!!" },
        },
        key.publicKeyRaw,
      ),
    ).toBe(false);
  });
});

describe("hybrid signing (ADR 0080, WS27-T08)", () => {
  const signDoc = (pq = false) => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
    if (pqKey === undefined) throw new Error("expected a PQ key");
    const doc = buildFlowAibom({ flow: sampleFlow(), timestamp: TS });
    return {
      key,
      pqKey,
      signed: signFlowAibom(doc, key, pq ? pqKey : undefined),
    };
  };

  test("without the PQ key the document keeps the simple signer form", () => {
    const { key, signed } = signDoc(false);
    expect(FlowAibomSchema.safeParse(signed).success).toBe(true);
    expect(signed.signature).toEqual({
      algorithm: "Ed25519",
      keyId: key.kid,
      value: expect.any(String),
    });
    expect(verifyFlowAibomSignature(signed, key.publicKeyRaw)).toBe(true);
  });

  test("with the PQ key both signers are present and verify", () => {
    const { key, pqKey, signed } = signDoc(true);
    expect(FlowAibomSchema.safeParse(signed).success).toBe(true);
    const signature = signed.signature as {
      signers: Array<{ algorithm: string; keyId: string; value: string }>;
    };
    expect(Array.isArray(signature.signers)).toBe(true);
    expect(signature.signers.map((s) => s.algorithm)).toEqual([
      "Ed25519",
      AIBOM_PQ_ALGORITHM,
    ]);
    expect(signature.signers[0]?.keyId).toBe(key.kid);
    expect(signature.signers[1]?.keyId).toBe(pqKey.kid);
    expect(
      verifyFlowAibomSignature(signed, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
      }),
    ).toBe(true);
  });

  test("a PQ-signed document does NOT verify on Ed25519 alone", () => {
    const { key, signed } = signDoc(true);
    // Fail-closed: the present ML-DSA-65 signer must verify; without the PQ
    // public key the artifact is rejected, never downgraded.
    expect(verifyFlowAibomSignature(signed, key.publicKeyRaw)).toBe(false);
  });

  test("a tampered PQ signer fails even when Ed25519 is valid", () => {
    const { key, pqKey, signed } = signDoc(true);
    const tampered = structuredClone(signed) as Record<string, unknown>;
    const signature = tampered.signature as {
      signers: Array<{ value: string }>;
    };
    const pqSigner = signature.signers[1];
    if (pqSigner === undefined) throw new Error("missing PQ signer");
    pqSigner.value = Buffer.from(randomBytes(3309)).toString("base64url");
    expect(
      verifyFlowAibomSignature(tampered, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
      }),
    ).toBe(false);
  });

  test("a tampered document fails both signers", () => {
    const { key, pqKey, signed } = signDoc(true);
    const tampered = structuredClone(signed) as Record<string, unknown>;
    const metadata = tampered.metadata as Record<string, unknown>;
    const component = metadata.component as Record<string, unknown>;
    component.name = "other-flow";
    expect(
      verifyFlowAibomSignature(tampered, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
      }),
    ).toBe(false);
  });

  test("a wrong PQ public key fails; a wrong PQ kid fails", () => {
    const { key, pqKey, signed } = signDoc(true);
    const other = parseEvidencePqSigningKey(
      Buffer.from(randomBytes(32)).toString("base64"),
    );
    if (other === undefined) throw new Error("expected a second PQ key");
    expect(
      verifyFlowAibomSignature(signed, key.publicKeyRaw, {
        pqPublicKey: other.publicKeyRaw,
      }),
    ).toBe(false);
    expect(
      verifyFlowAibomSignature(signed, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: other.kid,
      }),
    ).toBe(false);
  });

  test("requirePq rejects an Ed25519-only document", () => {
    const { key, pqKey, signed } = signDoc(false);
    expect(
      verifyFlowAibomSignature(signed, key.publicKeyRaw, { requirePq: true }),
    ).toBe(false);
    const hybrid = signDoc(true).signed;
    expect(
      verifyFlowAibomSignature(hybrid, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
        requirePq: true,
      }),
    ).toBe(true);
  });

  test("an unknown signer algorithm is ignored, not rejected (rule 5)", () => {
    const { key, pqKey, signed } = signDoc(true);
    const unknownAlg = structuredClone(signed) as Record<string, unknown>;
    const signers = (unknownAlg.signature as { signers: Array<Record<string, unknown>> })
      .signers;
    signers[1] = { ...signers[1], algorithm: "urn:atf:alg:ml-dsa-44" };
    // The unknown signer is skipped; the document verifies on its Ed25519
    // signer alone — a future third algorithm must not break today's verifier.
    expect(verifyFlowAibomSignature(unknownAlg, key.publicKeyRaw)).toBe(true);
    // But it no longer satisfies requirePq: no valid ML-DSA-65 signer remains.
    expect(
      verifyFlowAibomSignature(unknownAlg, key.publicKeyRaw, {
        pqPublicKey: pqKey.publicKeyRaw,
        requirePq: true,
      }),
    ).toBe(false);
  });
});

describe("FlowAibomSchema rejects malformed documents", () => {
  const base = () => buildFlowAibom({ flow: sampleFlow(), timestamp: TS });

  test("modelCard on a non-model component", () => {
    const doc = base();
    const components = doc.components as Array<Record<string, unknown>>;
    const tool = components.find((c) =>
      (c["bom-ref"] as string)?.startsWith("atf:tool:"),
    );
    if (tool === undefined) throw new Error("expected a tool component");
    tool.modelCard = { properties: [{ name: "x", value: "y" }] };
    expect(FlowAibomSchema.safeParse(doc).success).toBe(false);
  });

  test("componentData on a non-data component", () => {
    const doc = base();
    const flowComponent = (doc.metadata as Record<string, unknown>)
      .component as Record<string, unknown>;
    flowComponent.data = [{ type: "dataset" }];
    expect(FlowAibomSchema.safeParse(doc).success).toBe(false);
  });

  test("a non-hex hash content", () => {
    const doc = base();
    const components = doc.components as Array<Record<string, unknown>>;
    const prompt = components.find((c) =>
      (c["bom-ref"] as string)?.startsWith("atf:prompt:"),
    );
    if (prompt === undefined) throw new Error("expected a prompt component");
    prompt.hashes = [{ alg: "SHA-256", content: "not-hex" }];
    expect(FlowAibomSchema.safeParse(doc).success).toBe(false);
  });

  test("unknown top-level members (additionalProperties: false)", () => {
    const doc = { ...base(), evil: true };
    expect(FlowAibomSchema.safeParse(doc).success).toBe(false);
  });
});

describe("extractPromptOriginsFromSource", () => {
  test("maps pure include markers to their file path", () => {
    const origins = extractPromptOriginsFromSource({
      nodes: [
        { id: "a", type: "llm", systemPrompt: "#[[file:prompts/a.md]]" },
        { id: "b", type: "llm", systemPrompt: "inline prompt" },
        { id: "c", type: "llm", systemPrompt: "prefix #[[file:prompts/c.md]]" },
      ],
    });
    expect(origins).toEqual({ a: "prompts/a.md" });
  });

  test("tolerates non-object input", () => {
    expect(extractPromptOriginsFromSource(null)).toEqual({});
    expect(extractPromptOriginsFromSource({ nodes: "nope" })).toEqual({});
  });
});
