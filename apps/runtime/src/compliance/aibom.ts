// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * AI bill of materials per flow revision (ADR-0069).
 *
 * Maps a LOADED flow definition (prompts, sub-flows and shortcuts already
 * expanded) plus the deployment context the caller supplies — provider
 * resolution, policy digests, the last release receipt — to a CycloneDX 1.6
 * ML-BOM document. Pure: no file, network or config access; every input is a
 * parameter, so the same inputs always produce the same document (the
 * generation timestamp is injected for exactly this reason).
 *
 * Identity is by hash, not by name: the flow component carries
 * `computeFlowDigest`, prompts/policies/bench their SHA-256 — the same digests
 * receipts reference, which is what lets `atf-verify` check a BOM against a
 * receipt. Content never travels in the document: prompts appear as path +
 * hash only, providers as name/protocol/local flag only — no API keys, no
 * endpoint URLs. The document is written to be handed to an auditor.
 *
 * The signed-artifact shape mirrors `eval/flow-release.ts`: Ed25519 over the
 * canonical JSON of the document without its `signature` member. Because the
 * document carries a generation timestamp, the *content digest* (canonical
 * JSON without `metadata.timestamp` and `signature`) is the stable binding —
 * that is what the decision receipt's optional `aibom_digest` field carries.
 *
 * CycloneDX 1.6 facts implemented here (schema read at v1.6):
 * - `machine-learning-model` components may carry `modelCard`; others must not.
 * - `data` components carry `componentData` in `data[]`; other types must not.
 * - `hash.content` for SHA-256 is bare 64-char hex (no `sha256:` prefix).
 * - `additionalProperties: false` throughout — the zod schema below mirrors
 *   exactly the members this module emits, and verification parses untrusted
 *   documents through it.
 */
import { z } from "zod";

import {
  isLocalProviderName,
  resolveProviderProtocol,
} from "../config/providers.js";
import { canonicalizeForBundleHash } from "../observability/evidence-bundle.js";
import {
  signEvidenceBytes,
  verifyEvidenceBytes,
  type Ed25519EvidenceKey,
} from "../observability/evidence-key.js";
import {
  signEvidencePqBytes,
  verifyEvidencePqBytes,
  type MlDsaEvidenceKey,
} from "../observability/evidence-key-pq.js";
import {
  computeFlowDigest,
  promptPackageVersionsOf,
  subflowVersionsOf,
  templateProvenanceOf,
} from "../graph/flow-revision.js";
import { collectFlowLlmConfigs } from "../graph/flow-capabilities.js";
import { getModelCapabilities } from "../graph/model-capabilities.js";
import type { FlowDefinition } from "../types/flow.js";
import { sha256Hex } from "../receipts/receipt-builder.js";

/** Marker value for a fact the deployment does not expose (never guessed). */
export const AIBOM_UNRESOLVED = "unresolved";

/**
 * Deterministic `urn:uuid:` serial number derived from a flow digest (its
 * first 128 bits with RFC 4122 version/variant bits set): re-generating the
 * AI-BOM of the same flow revision yields the same serial number, while two
 * revisions differ.
 */
export function aibomSerialNumberFromDigest(flowDigest: string): string {
  const hex = (flowDigest.startsWith("sha256:") ? flowDigest.slice(7) : flowDigest)
    .toLowerCase()
    .replace(/[^0-9a-f]/g, "")
    .padEnd(32, "0")
    .slice(0, 32);
  // RFC 4122 variant bits: the high bits of the clock-seq byte become 10xx,
  // so the byte is (b & 0x3f) | 0x80 — kept as two hex digits, followed by
  // the original low byte to fill the four-digit clock-seq field.
  const variantByte = (((parseInt(hex.slice(16, 18), 16) & 0x3f) | 0x80)
    .toString(16)
    .padStart(2, "0"));
  const uuid = [
    hex.slice(0, 8),
    hex.slice(8, 12),
    `5${hex.slice(13, 16)}`, // version 5 (name-derived, like RFC 4122 v5)
    `${variantByte}${hex.slice(18, 20)}`,
    hex.slice(20, 32),
  ].join("-");
  return `urn:uuid:${uuid}`;
}

/**
 * The `#[[file:<relPath>]]` prompt-include marker, as resolved by
 * `graph/flow-parser/normalize.ts`. The loaded definition carries the inlined
 * content; the SOURCE form still carries the marker, which is where prompt
 * paths come from.
 */
const PROMPT_INCLUDE_RE = /#\[\[file:([^\]]+)\]\]/g;

/**
 * Extracts `nodeId -> prompt file path` from a flow's SOURCE form (the raw
 * YAML/JSON before prompt includes are resolved). Nodes whose `systemPrompt`
 * is a `#[[file:…]]` include (exactly, as authored) map to their relPath;
 * everything else has no file origin. Pure over the raw object.
 */
export function extractPromptOriginsFromSource(
  rawSource: unknown,
): Record<string, string> {
  const out: Record<string, string> = {};
  if (rawSource === null || typeof rawSource !== "object") return out;
  const nodes = (rawSource as Record<string, unknown>).nodes;
  if (!Array.isArray(nodes)) return out;
  for (const node of nodes) {
    if (node === null || typeof node !== "object") continue;
    const id = (node as Record<string, unknown>).id;
    const sp = (node as Record<string, unknown>).systemPrompt;
    if (typeof id !== "string" || typeof sp !== "string") continue;
    PROMPT_INCLUDE_RE.lastIndex = 0;
    const m = PROMPT_INCLUDE_RE.exec(sp);
    // Only a pure include (the whole string is the marker) has a file origin;
    // mixed inline text makes the prompt a node-local artifact again.
    if (m !== null && m[0] === sp.trim() && m[1] !== undefined) {
      out[id] = m[1].trim();
    }
  }
  return out;
}

/** Deployment-wide embedding facts, from `AppConfig.embeddingModel`/`…Dimension`. */
export interface AibomEmbeddingInfo {
  model?: string;
  dimension?: number;
}

/** Policy digests in force for the flow (ADR-0069 decision 2, row "Policy"). */
export interface AibomPolicyDigests {
  /** `ToolAuthzEngine.policyHash()` (plain hex), or null when not active. */
  toolAuthz?: string | null;
  /** SHA-256 hex over the canonical compliance policy, or the none-marker. */
  compliance?: string | null;
  /** Guardrail configuration as loaded; hashed canonically here. */
  guardrails?: unknown;
  /**
   * Effective approver rules (ADR 0060); hashed canonically here. Callers
   * pass the approver-rule identity view (`approverRuleIdentityView`, ADR 0069) so CLI,
   * admin route and receipt binding digest the same
   * effective resolution — never an ad-hoc projection of one source.
   */
  approverRules?: unknown;
}

/** The last passing release receipt, referenced as evidence. */
export interface AibomReleaseRef {
  receiptId: string;
  /** `sha256:<hex>` bench digest from the receipt. */
  benchDigest?: string;
}

/** Input for {@link buildFlowAibom}. All facts, no fetching. */
export interface AibomInput {
  /** Loaded (expanded) flow definition — the thing the runtime executes. */
  flow: FlowDefinition;
  /** ISO-8601 generation timestamp (injected: keeps the build deterministic). */
  timestamp: string;
  /** `urn:uuid:…` serial number (injected; omitted when absent). */
  serialNumber?: string;
  /** `nodeId -> prompt file relPath` (from the source form); inline prompts otherwise. */
  promptPaths?: Record<string, string>;
  /** Deployment-wide embedding facts for collection components. */
  embedding?: AibomEmbeddingInfo;
  /** Policy digests in force. */
  policies?: AibomPolicyDigests;
  /** Last release receipt for this flow, when one exists. */
  release?: AibomReleaseRef;
  /**
   * Content digest (`ifcProofContentDigest`) of the signed information-flow
   * proof (WS23-T07/T09) for this flow revision. Appears as the
   * `atf:ifc-proof-digest` property on the flow component when present.
   */
  ifcProofDigest?: string;
}

type CdxHash = { alg: "SHA-256"; content: string };
type CdxProperty = { name: string; value: string };
interface CdxComponent {
  type: "application" | "machine-learning-model" | "data";
  name: string;
  "bom-ref"?: string;
  version?: string;
  description?: string;
  hashes?: CdxHash[];
  properties?: CdxProperty[];
  modelCard?: { properties: CdxProperty[] };
  data?: Array<{
    type: "configuration" | "dataset" | "definition";
    name?: string;
    "bom-ref"?: string;
    classification?: string;
  }>;
}
interface CdxDependency {
  ref: string;
  dependsOn?: string[];
}

/** Strip a `sha256:` prefix; CycloneDX hash content is bare hex. */
function bareHex(digest: string): string | undefined {
  const hex = digest.startsWith("sha256:") ? digest.slice(7) : digest;
  return /^[a-fA-F0-9]{64}$/.test(hex) ? hex : undefined;
}

function hashProp(name: string, digest: string | null | undefined): CdxProperty[] {
  return [{ name, value: digest ?? AIBOM_UNRESOLVED }];
}

/** Policy component: `data`/`configuration` with the digest as identity. */
function policyComponent(kind: string, digest: string | null | undefined): CdxComponent {
  const hex = digest !== null && digest !== undefined ? bareHex(digest) : undefined;
  return {
    type: "data",
    name: `${kind} policy`,
    "bom-ref": `atf:policy:${kind}`,
    ...(hex !== undefined ? { hashes: [{ alg: "SHA-256" as const, content: hex }] } : {}),
    properties: [
      { name: "atf:policy_kind", value: kind },
      { name: "atf:digest", value: digest ?? AIBOM_UNRESOLVED },
    ],
    data: [{ type: "configuration", name: kind }],
  };
}

/**
 * Collect vector-store collection names referenced by a loaded flow:
 * `retrieval` nodes (`config.collection`), `parallel` RAG profiles
 * (`profiles.*[].collection`, `shared[].collection`), asset sources and
 * pinned `toolArgs` collection values. Names only — never contents.
 */
export function collectFlowCollections(flow: FlowDefinition): string[] {
  const names = new Set<string>();
  const addSource = (source: unknown): void => {
    if (source !== null && typeof source === "object" && !Array.isArray(source)) {
      const c = (source as Record<string, unknown>).collection;
      if (typeof c === "string" && c.length > 0) names.add(c);
    }
  };
  for (const node of flow.nodes) {
    const config = node.config as Record<string, unknown> | undefined;
    if (!config) continue;
    if (typeof config.collection === "string" && config.collection.length > 0) {
      names.add(config.collection);
    }
    const profiles = config.ragProfiles as Record<string, unknown> | undefined;
    if (profiles && typeof profiles === "object") {
      const named = profiles.profiles;
      if (named && typeof named === "object" && !Array.isArray(named)) {
        for (const sources of Object.values(named as Record<string, unknown>)) {
          if (Array.isArray(sources)) for (const s of sources) addSource(s);
        }
      }
      if (Array.isArray(profiles.shared)) {
        for (const s of profiles.shared) addSource(s);
      }
    }
    const assetSource = config.assetSource as Record<string, unknown> | undefined;
    if (assetSource && typeof assetSource.collection === "string" && assetSource.collection.length > 0) {
      names.add(assetSource.collection);
    }
    const toolArgs = config.toolArgs as Record<string, unknown> | undefined;
    if (toolArgs && typeof toolArgs === "object" && !Array.isArray(toolArgs)) {
      for (const args of Object.values(toolArgs as Record<string, unknown>)) {
        if (args !== null && typeof args === "object" && !Array.isArray(args)) {
          const c = (args as Record<string, unknown>).collection;
          if (typeof c === "string" && c.length > 0) names.add(c);
        }
      }
    }
  }
  return [...names].sort();
}

/**
 * Build the CycloneDX 1.6 AI-BOM for one flow revision (ADR-0069). Deterministic
 * for equal inputs: components and dependencies are sorted, the timestamp comes
 * from the caller.
 */
export function buildFlowAibom(input: AibomInput): Record<string, unknown> {
  const { flow } = input;
  const flowDigest = computeFlowDigest(flow);
  const flowRef = `atf:flow:${flow.id}`;
  const components: CdxComponent[] = [];
  const dependsOn: string[] = [];

  // --- Models: provider, model, protocol, local flag. No keys, no URLs.
  const modelRefs: string[] = [];
  for (const llm of collectFlowLlmConfigs(flow)) {
    const ref = `atf:model:${llm.provider}/${llm.model}`;
    if (!modelRefs.includes(ref)) modelRefs.push(ref);
    const protocol = resolveProviderProtocol(llm.provider) ?? AIBOM_UNRESOLVED;
    const caps = getModelCapabilities(llm.provider, llm.model);
    components.push({
      type: "machine-learning-model",
      name: `${llm.provider}/${llm.model}`,
      "bom-ref": ref,
      // The spec's modelCard is for facts the platform observes: the wire
      // formats this runtime sends and receives. Learning approach, training
      // provenance and quality metrics of third-party models stay unstated.
      modelCard: {
        properties: [
          { name: "atf:input_format", value: "text" },
          ...(caps.visionInput ? [{ name: "atf:input_format", value: "image" }] : []),
          { name: "atf:output_format", value: "text" },
        ],
      },
      properties: [
        { name: "atf:provider", value: llm.provider },
        { name: "atf:protocol", value: protocol },
        { name: "atf:local", value: isLocalProviderName(llm.provider) ? "true" : "false" },
      ],
    });
  }
  dependsOn.push(...modelRefs.sort());

  // --- Prompts: path + SHA-256, content never embedded.
  const promptRefs: string[] = [];
  for (const node of flow.nodes) {
    const prompts: Array<{ ref: string; name: string; content: string }> = [];
    if (typeof node.systemPrompt === "string" && node.systemPrompt.length > 0) {
      prompts.push({
        ref: `atf:prompt:${node.id}`,
        name: input.promptPaths?.[node.id] ?? `node:${node.id}`,
        content: node.systemPrompt,
      });
    }
    (node.overrides ?? []).forEach((override, i) => {
      if (typeof override.systemPrompt === "string" && override.systemPrompt.length > 0) {
        prompts.push({
          ref: `atf:prompt:${node.id}#override${i}`,
          name: `node:${node.id} (override ${i})`,
          content: override.systemPrompt,
        });
      }
    });
    for (const p of prompts) {
      if (promptRefs.includes(p.ref)) continue;
      promptRefs.push(p.ref);
      components.push({
        type: "data",
        name: p.name,
        "bom-ref": p.ref,
        hashes: [{ alg: "SHA-256", content: sha256Hex(p.content) }],
        properties: [
          { name: "atf:prompt_node", value: node.id },
          { name: "atf:prompt_file", value: input.promptPaths?.[node.id] ?? AIBOM_UNRESOLVED },
        ],
        data: [{ type: "definition", name: p.name, "bom-ref": `${p.ref}:content` }],
      });
    }
  }
  dependsOn.push(...promptRefs.sort());

  // --- Collections: name + embedding facts, "unresolved" when the
  // deployment does not expose them (per-collection channel does not exist yet).
  const collectionRefs: string[] = [];
  for (const name of collectFlowCollections(flow)) {
    const ref = `atf:collection:${name}`;
    if (collectionRefs.includes(ref)) continue;
    collectionRefs.push(ref);
    components.push({
      type: "data",
      name: `collection:${name}`,
      "bom-ref": ref,
      properties: [
        { name: "atf:collection", value: name },
        { name: "atf:embedding_model", value: input.embedding?.model ?? AIBOM_UNRESOLVED },
        {
          name: "atf:embedding_dimension",
          value:
            input.embedding?.dimension !== undefined
              ? String(input.embedding.dimension)
              : AIBOM_UNRESOLVED,
        },
      ],
      data: [{ type: "dataset", name }],
    });
  }
  dependsOn.push(...collectionRefs.sort());

  // --- Tools: MCP refs the nodes may invoke (identity by ref, no endpoints).
  const toolNames = new Set<string>();
  for (const node of flow.nodes) {
    for (const t of node.tools ?? []) toolNames.add(t);
    for (const o of node.overrides ?? []) for (const t of o.tools ?? []) toolNames.add(t);
  }
  const toolRefs: string[] = [];
  for (const name of [...toolNames].sort()) {
    const ref = `atf:tool:${name}`;
    toolRefs.push(ref);
    components.push({ type: "application", name: `tool:${name}`, "bom-ref": ref });
  }
  dependsOn.push(...toolRefs);

  // --- Policies: digests as identity.
  const policyRefs: string[] = [];
  const addPolicy = (kind: string, digest: string | null | undefined): void => {
    const ref = `atf:policy:${kind}`;
    if (policyRefs.includes(ref)) return;
    policyRefs.push(ref);
    components.push(policyComponent(kind, digest));
  };
  const p = input.policies;
  addPolicy("tool-authz", p?.toolAuthz);
  addPolicy("compliance", p?.compliance);
  addPolicy(
    "guardrails",
    p?.guardrails === undefined ? null : sha256Hex(canonicalizeForBundleHash(p.guardrails)),
  );
  addPolicy(
    "approver-rules",
    p?.approverRules === undefined ? null : sha256Hex(canonicalizeForBundleHash(p.approverRules)),
  );
  dependsOn.push(...policyRefs.sort());

  // --- Sub-flows: merged files with their declared versions.
  const subflowRefs: string[] = [];
  for (const sf of subflowVersionsOf(flow)) {
    const ref = `atf:subflow:${sf.path}`;
    if (subflowRefs.includes(ref)) continue;
    subflowRefs.push(ref);
    components.push({
      type: "application",
      name: `subflow:${sf.path}`,
      "bom-ref": ref,
      ...(sf.version !== null ? { version: sf.version } : {}),
    });
  }
  dependsOn.push(...subflowRefs.sort());

  // --- Prompt packages (ADR 0075, WS21-T18): every `#[[pkg:…]]` file the
  // flow inlined, with the version its range resolved to and the SHA-256 of
  // the file bytes. Like prompts, the content never travels in the document.
  const pkgRefs: string[] = [];
  for (const pkg of promptPackageVersionsOf(flow)) {
    const ref = `atf:prompt-package:${pkg.name}@${pkg.version}:${pkg.file}`;
    if (pkgRefs.includes(ref)) continue;
    pkgRefs.push(ref);
    components.push({
      type: "data",
      name: `prompt-package:${pkg.name}@${pkg.version}/${pkg.file}`,
      "bom-ref": ref,
      version: pkg.version,
      hashes: [{ alg: "SHA-256", content: pkg.sha256 }],
      properties: [
        { name: "atf:prompt_package_name", value: pkg.name },
        { name: "atf:prompt_package_version", value: pkg.version },
        { name: "atf:prompt_package_file", value: pkg.file },
      ],
    });
  }
  dependsOn.push(...pkgRefs.sort());

  // --- Flow template (ADR 0075, WS21-T08): the template file an instance was
  // expanded from, identified by the SHA-256 of its raw bytes. Like prompts,
  // the template content never travels in the document.
  const template = templateProvenanceOf(flow);
  if (template !== undefined) {
    const ref = `atf:template:${template.id}`;
    components.push({
      type: "data",
      name: `template:${template.id}`,
      "bom-ref": ref,
      version: template.version,
      hashes: [
        { alg: "SHA-256", content: bareHex(template.sha256) ?? sha256Hex(template.sha256) },
      ],
      properties: [
        { name: "atf:template_id", value: template.id },
        { name: "atf:template_version", value: template.version },
      ],
      data: [{ type: "definition", name: `template:${template.id}` }],
    });
    dependsOn.push(ref);
  }

  // --- Eval evidence: bench set as data component, receipt as
  // external reference.
  const externalReferences: Array<{
    type: "evidence";
    url: string;
    comment?: string;
  }> = [];
  if (input.release !== undefined) {
    const benchHex =
      input.release.benchDigest !== undefined ? bareHex(input.release.benchDigest) : undefined;
    if (benchHex !== undefined) {
      const ref = `atf:eval:${flow.id}`;
      components.push({
        type: "data",
        name: `bench:${flow.id}`,
        "bom-ref": ref,
        hashes: [{ alg: "SHA-256", content: benchHex }],
        data: [{ type: "dataset", name: `bench:${flow.id}` }],
      });
      dependsOn.push(ref);
    }
    externalReferences.push({
      type: "evidence",
      url: `urn:atf:receipt:${input.release.receiptId}`,
      comment: "last passing flow release receipt",
    });
  }

  const flowVersion =
    typeof flow.metadata?.version === "string" ||
    typeof flow.metadata?.version === "number"
      ? String(flow.metadata.version)
      : undefined;

  const flowComponent: CdxComponent = {
    type: "application",
    name: flow.id,
    "bom-ref": flowRef,
    ...(flowVersion !== undefined ? { version: flowVersion } : {}),
    ...(flow.description !== undefined ? { description: flow.description } : {}),
    hashes: [{ alg: "SHA-256", content: bareHex(flowDigest) ?? sha256Hex(flowDigest) }],
    properties: [
      { name: "atf:flow_digest", value: flowDigest },
      ...hashProp("atf:flow_version", flowVersion),
      ...(input.ifcProofDigest !== undefined
        ? [{ name: "atf:ifc-proof-digest", value: input.ifcProofDigest }]
        : []),
    ],
  };

  const metadata: Record<string, unknown> = {
    timestamp: input.timestamp,
    component: flowComponent,
    properties: [
      { name: "atf:artifact_kind", value: "flow-aibom" },
      { name: "atf:flow_id", value: flow.id },
    ],
  };

  const sortedComponents = [...components].sort((a, b) =>
    (a["bom-ref"] ?? a.name).localeCompare(b["bom-ref"] ?? b.name),
  );
  const dependencies: CdxDependency[] = [
    { ref: flowRef, dependsOn: [...new Set(dependsOn)].sort() },
  ];

  const doc: Record<string, unknown> = {
    $schema: "https://cyclonedx.org/schema/bom-1.6.schema.json",
    bomFormat: "CycloneDX",
    specVersion: "1.6",
    ...(input.serialNumber !== undefined ? { serialNumber: input.serialNumber } : {}),
    version: 1,
    metadata,
    components: sortedComponents,
    dependencies,
    // A loaded flow definition is fully resolved (includes expanded), so the
    // inventory is complete — nothing the flow uses is left out by construction.
    compositions: [{ aggregate: "complete", assemblies: [flowRef] }],
    ...(externalReferences.length > 0 ? { externalReferences } : {}),
  };
  return doc;
}

// ---------------------------------------------------------------------------
// Schema (verification gate for untrusted documents) and signing (ADR-0069
// decisions 5 and 6). The zod schema mirrors exactly the members this module
// emits — CycloneDX 1.6 is `additionalProperties: false` throughout, so a
// strict schema is the faithful check.
// ---------------------------------------------------------------------------

const Hex64 = z.string().regex(/^[a-fA-F0-9]{64}$/);
const PropertySchema = z
  .object({ name: z.string().min(1), value: z.string() })
  .strict();
const HashSchema = z.object({ alg: z.literal("SHA-256"), content: Hex64 }).strict();
const ComponentDataSchema = z
  .object({
    type: z.enum(["source-code", "configuration", "dataset", "definition", "other"]),
    name: z.string().min(1).optional(),
    "bom-ref": z.string().min(1).optional(),
    classification: z.string().optional(),
  })
  .strict();
const ModelCardSchema = z
  .object({ properties: z.array(PropertySchema).min(1) })
  .strict();
const ComponentSchema = z
  .object({
    type: z.enum(["application", "machine-learning-model", "data"]),
    name: z.string().min(1),
    "bom-ref": z.string().min(1).optional(),
    version: z.string().min(1).optional(),
    description: z.string().optional(),
    hashes: z.array(HashSchema).min(1).optional(),
    properties: z.array(PropertySchema).optional(),
    modelCard: ModelCardSchema.optional(),
    data: z.array(ComponentDataSchema).min(1).optional(),
  })
  .strict()
  .superRefine((c, ctx) => {
    // Spec constraints the structural schema cannot express: modelCard belongs
    // to machine-learning-model components only, componentData to data only.
    if (c.modelCard !== undefined && c.type !== "machine-learning-model") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "modelCard is only allowed on machine-learning-model components",
      });
    }
    if (c.data !== undefined && c.type !== "data") {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "data (componentData) is only allowed on data components",
      });
    }
  });
const DependencySchema = z
  .object({
    ref: z.string().min(1),
    dependsOn: z.array(z.string().min(1)).optional(),
  })
  .strict();
const ExternalReferenceSchema = z
  .object({
    type: z.literal("evidence"),
    url: z.string().min(1),
    comment: z.string().optional(),
  })
  .strict();

/**
 * JSF algorithm identifier for the post-quantum signature (ADR 0080). JSF
 * (jsf-0.82, embedded in CycloneDX 1.6) enumerates only the classic JWA names
 * and requires anything else to be expressed as a URI — `ML-DSA-65` (the RFC
 * 9964 JOSE name) is not in that enum and a bare string fails the strict
 * `format: uri` branch. `urn:atf:alg:ml-dsa-65` names exactly the scheme this
 * repository produces: pure ML-DSA-65 (FIPS 204), empty context, raw
 * 3309-byte signature, base64url-encoded in `value`.
 */
export const AIBOM_PQ_ALGORITHM = "urn:atf:alg:ml-dsa-65";

/**
 * One JSF signer entry. The algorithm is a free string here — the official
 * CycloneDX schema already restricts it to the JWA enum or a URI, and the
 * verification loop applies ADR 0080 rule 5: `Ed25519` and
 * {@link AIBOM_PQ_ALGORITHM} are verified, anything else is ignored so a
 * future third algorithm does not break today's verifier.
 */
const AibomSignerSchema = z
  .object({
    algorithm: z.string().min(1),
    keyId: z.string().min(1).optional(),
    value: z.string().min(1),
  })
  .strict();

/**
 * Signature member: JSF shape over Ed25519 (same key as evidence bundles).
 * JSF requires the explicit Ed* algorithm name — unlike JWA/JWS it does not
 * allow the generic "EdDSA" — so the official CycloneDX 1.6 schema (which
 * embeds jsf-0.82) only accepts "Ed25519" here.
 *
 * With a post-quantum key configured the member switches to the JSF
 * *multisignature* form `{ signers: [ed25519, ml-dsa-65] }` — the generic
 * additive `signatures[]` envelope of ADR 0080 is not available for this
 * artifact because the CycloneDX 1.6 root is `additionalProperties: false`
 * and `signature` is the only signature member the standard allows. The
 * deviation (shape switch instead of an added field, so pre-PQ readers of
 * `signature.value` must understand `signers[]`) is recorded in ADR 0080.
 * Without the PQ key the document keeps the simple signer form and stays
 * byte-identical.
 */
export const AibomSignatureSchema = z.union([
  AibomSignerSchema,
  z
    .object({
      signers: z.array(AibomSignerSchema).min(1),
    })
    .strict(),
]);

/** A parsed signature member: simple signer or JSF multisignature. */
export type AibomSignature = z.infer<typeof AibomSignatureSchema>;

/** A flow AI-BOM document as produced by {@link buildFlowAibom}. */
export const FlowAibomSchema = z
  .object({
    $schema: z.string().optional(),
    bomFormat: z.literal("CycloneDX"),
    specVersion: z.literal("1.6"),
    serialNumber: z
      .string()
      .regex(/^urn:uuid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/)
      .optional(),
    version: z.literal(1),
    metadata: z
      .object({
        timestamp: z.string().min(1),
        component: ComponentSchema,
        properties: z.array(PropertySchema).optional(),
      })
      .strict(),
    components: z.array(ComponentSchema),
    dependencies: z.array(DependencySchema),
    compositions: z
      .array(
        z
          .object({
            aggregate: z.literal("complete"),
            assemblies: z.array(z.string().min(1)).optional(),
          })
          .strict(),
      )
      .min(1),
    externalReferences: z.array(ExternalReferenceSchema).optional(),
    signature: AibomSignatureSchema.optional(),
  })
  .strict();

export type FlowAibom = z.infer<typeof FlowAibomSchema>;

/**
 * Canonical bytes covered by the signature: the document without its
 * `signature` member (mirrors `releaseReceiptSigningBytes`).
 */
export function aibomSigningBytes(doc: Record<string, unknown>): string {
  const { signature: _signature, ...unsigned } = doc;
  return canonicalizeForBundleHash(unsigned);
}

/**
 * Stable content digest (`sha256:<hex>`): canonical JSON without
 * `metadata.timestamp` and without `signature`. This — not the document hash —
 * is what the decision receipt binds (`aibom_digest`), so re-generating the
 * BOM later verifies equal while the generation timestamp may differ.
 */
export function aibomContentDigest(doc: Record<string, unknown>): string {
  const { signature: _signature, ...unsigned } = doc;
  const metadata = (unsigned.metadata ?? {}) as Record<string, unknown>;
  const { timestamp: _timestamp, ...metadataRest } = metadata;
  return `sha256:${sha256Hex(canonicalizeForBundleHash({ ...unsigned, metadata: metadataRest }))}`;
}

/** Sign the AI-BOM with the Ed25519 evidence key (ADR-0069 decision 5). */
export function signFlowAibom(
  doc: Record<string, unknown>,
  key: Ed25519EvidenceKey,
  pqKey?: MlDsaEvidenceKey,
): Record<string, unknown> {
  const bytes = aibomSigningBytes(doc);
  const ed25519Signer = {
    algorithm: "Ed25519",
    keyId: key.kid,
    value: signEvidenceBytes(key, bytes),
  } as const;
  if (pqKey === undefined) {
    return { ...doc, signature: ed25519Signer };
  }
  // JSF multisignature (ADR 0080): both signers cover the SAME canonical
  // bytes as the legacy simple signer; Ed25519 first, ML-DSA-65 second.
  return {
    ...doc,
    signature: {
      signers: [
        ed25519Signer,
        {
          algorithm: AIBOM_PQ_ALGORITHM,
          keyId: pqKey.kid,
          value: signEvidencePqBytes(pqKey, bytes),
        },
      ],
    },
  };
}

/**
 * Options for {@link verifyFlowAibomSignature} (ADR 0080). Mirrors the
 * fail-closed rules of `verifyHybrid`: a present ML-DSA-65 signer must verify
 * (an artifact signed with a PQ key cannot be accepted on Ed25519 alone),
 * `requirePq` additionally demands its presence.
 */
export interface AibomVerifyOptions {
  /** Raw 1952-byte ML-DSA-65 public key of the PQ evidence key. */
  pqPublicKey?: Uint8Array;
  /** Expected PQ `kid`; when set, a mismatching signer entry fails. */
  pqKid?: string;
  /** Require a valid ML-DSA-65 signer, not merely tolerate one. */
  requirePq?: boolean;
}

/** Verify the AI-BOM signature against a public key. Never throws. */
export function verifyFlowAibomSignature(
  doc: Record<string, unknown>,
  publicKey: Uint8Array,
  options: AibomVerifyOptions = {},
): boolean {
  const parsed = FlowAibomSchema.safeParse(doc);
  if (!parsed.success) return false;
  const signature = parsed.data.signature;
  if (signature === undefined) return false;
  const bytes = aibomSigningBytes(doc);
  const signers = "signers" in signature ? signature.signers : [signature];
  let edFound = false;
  let pqValid = false;
  for (const signer of signers) {
    if (signer.algorithm === "Ed25519") {
      edFound = true;
      if (!verifyEvidenceBytes(publicKey, bytes, signer.value)) return false;
    } else if (signer.algorithm === AIBOM_PQ_ALGORITHM) {
      // A present ML-DSA-65 signer must verify — never a downgrade (rule 2).
      if (options.pqPublicKey === undefined) return false;
      if (options.pqKid !== undefined && signer.keyId !== options.pqKid) {
        return false;
      }
      if (!verifyEvidencePqBytes(options.pqPublicKey, bytes, signer.value)) {
        return false;
      }
      pqValid = true;
    }
    // Unknown algorithm: ignored, not rejected (rule 5) — a future third
    // algorithm must not break today's verifier.
  }
  // The Ed25519 signer is the legacy member's replacement: without one there
  // is nothing this verifier is configured to check.
  if (!edFound) return false;
  if (options.requirePq === true && !pqValid) return false;
  return true;
}
