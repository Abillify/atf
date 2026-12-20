// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  base64UrlDecode,
  base64UrlEncode,
} from "../packages/security-kit/src/base64url.ts";
import { parseReceiptSigningKey } from "../apps/runtime/src/receipts/signing-key.ts";
import { commitReceiptPayload } from "../apps/runtime/src/receipts/commitments.ts";
import { signReceiptPayload } from "../apps/runtime/src/receipts/receipt-builder.ts";
import { InMemoryTransparencyLog } from "../apps/runtime/src/receipts/transparency-log.ts";
import { parsePqSigningKey, transparentStatement } from "../apps/runtime/src/receipts/scitt.ts";
import type {
  DecisionReceiptPayload,
  ReceiptGrounding,
  ReceiptInformationFlowEntry,
} from "../apps/runtime/src/receipts/types.ts";
import {
  parseEvidenceSigningKey,
  type Ed25519EvidenceKey,
} from "../apps/runtime/src/observability/evidence-key.ts";
import { parseEvidencePqSigningKey } from "../apps/runtime/src/observability/evidence-key-pq.ts";
import {
  buildEvidenceBundle,
  signEvidenceBundle,
  type SignedEvidenceBundle,
} from "../apps/runtime/src/observability/evidence-bundle.ts";
import type { ExplainCard } from "../apps/runtime/src/observability/explain.ts";
import {
  ed25519ReceiptKey,
  hmacReceiptKey,
  signReceipt,
  type ErasureReceiptEnvelope,
} from "../apps/runtime/src/compliance/erasure-receipt.ts";
import type { ErasureReceiptPayload } from "../packages/erasure-contract/src/receipt.ts";
import {
  signPolicyProof,
  proveInvariants,
  type PolicyProofReport,
  type SignedPolicyProof,
} from "../apps/runtime/src/policy/policy-prove.ts";
import {
  InMemoryAuditLog,
  signAuditAnchor,
  type AuditRecord,
} from "../apps/runtime/src/observability/audit-log.ts";
import {
  buildReleaseReceipt,
  signReleaseReceipt,
  type FlowReleaseReceipt,
} from "../apps/runtime/src/eval/flow-release.ts";
import { signCitationImpact } from "../apps/runtime/src/compliance/citation-impact.ts";
import { parseTimestampResponse } from "../packages/security-kit/src/tsa/client.ts";
import type { FlowDefinition } from "../apps/runtime/src/types/flow.ts";
import {
  aibomContentDigest,
  aibomSerialNumberFromDigest,
  buildFlowAibom,
  signFlowAibom,
} from "../apps/runtime/src/compliance/aibom.ts";
import {
  buildReferencePackManifest,
  referencePackContentDigest,
  signReferencePackManifest,
} from "../apps/runtime/src/compliance/reference-pack.ts";
import { proveFlow } from "../apps/runtime/src/compliance/ifc/prove-flow.ts";
import {
  ifcProofContentDigest,
  signIfcProof,
} from "../apps/runtime/src/compliance/ifc/sign.ts";
import {
  serializeOscalSignatureFile,
  signOscalDocument,
} from "../apps/runtime/src/compliance/oscal/sign.ts";
import { atfOscalUuid } from "../apps/runtime/src/compliance/oscal/uuid.ts";
import type { IfcProof } from "../apps/runtime/src/compliance/ifc/analyze.ts";
import { computeFlowDigest } from "../apps/runtime/src/graph/flow-revision.ts";

const CLI = join(import.meta.dir, "atf-verify.ts");
// A fixed 32-byte Ed25519 seed (base64) so the kid is deterministic.
const SEED_B64 = Buffer.alloc(32, 7).toString("base64");
// A fixed ML-DSA-65 seed (bytes 200-i) for the post-quantum fixtures (ADR 0080).
const PQ_SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => 200 - i),
).toString("base64");

function fixturePayload(receiptId: string): DecisionReceiptPayload {
  return {
    receipt_id: receiptId,
    typ: "atf.decision-receipt",
    version: 1,
    kind: "chat_completion",
    parent_receipt_id: null,
    execution_id: `exec-${receiptId}`,
    tenant_id: "acme",
    flow_id: "flows/test",
    flow_version: "1.0.0",
    status: "completed",
    policy_hashes: {
      prompt_template: null,
      tool_authz: "atf:tool-authz:noop",
      compliance: "atf:compliance:none",
    },
    models: [{ model: "openai/gpt-4o", provider: "openai" }],
    pii: null,
    retrieval_sources: [],
    approvals: [],
    tool_calls: [],
    cost: {
      prompt_tokens: 10,
      completion_tokens: 20,
      total_tokens: 30,
      usd: 0.01,
    },
    started_at: "2026-01-01T00:00:00.000Z",
    finished_at: "2026-01-01T00:00:01.000Z",
    response_hash: "a".repeat(64),
    grounding: null,
    information_flow: null,
  };
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

interface Artifacts {
  dir: string;
  receiptPath: string;
  proofPath: string;
  jwksPath: string;
  kid: string;
}

/** Issue a receipt, append it to a transparency log, and write the three
 * files a holder would download from the Runtime. */
async function makeArtifacts(
  receiptId: string,
  grounding?: ReceiptGrounding,
  informationFlow?: ReceiptInformationFlowEntry[],
): Promise<Artifacts> {
  const key = await parseReceiptSigningKey(SEED_B64);
  const payload = fixturePayload(receiptId);
  if (grounding !== undefined) payload.grounding = grounding;
  if (informationFlow !== undefined)
    payload.information_flow = informationFlow;
  const signed = await signReceiptPayload(payload, key.privateKey, key.kid);
  const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
  await log.append(receiptId, signed.coseBytes);
  await log.sealTreeHead();
  const proof = await log.proofForReceipt(receiptId);
  const head = log.latestTreeHead();
  if (proof === undefined || head === undefined) {
    throw new Error("fixture: missing proof or head");
  }
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-"));
  const receiptPath = join(dir, "receipt.json");
  const proofPath = join(dir, "proof.json");
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    receiptPath,
    JSON.stringify({
      receipt_id: receiptId,
      cose_base64: base64UrlEncode(signed.coseBytes),
      payload: {},
    }),
  );
  await writeFile(
    proofPath,
    JSON.stringify({
      receipt_id: receiptId,
      proof: {
        leaf_index: proof.leafIndex,
        tree_size: proof.treeSize,
        node_hashes: proof.nodeHashes,
      },
      tree_head: {
        tree_size: head.treeSize,
        cose_base64: base64UrlEncode(head.coseBytes),
      },
    }),
  );
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [{ ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" }],
    }),
  );
  return { dir, receiptPath, proofPath, jwksPath, kid: key.kid };
}

async function runCli(args: readonly string[]): Promise<{
  exit: number;
  stdout: string;
  stderr: string;
}> {
  const proc = Bun.spawn(["bun", "run", CLI, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [out, err] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  return { exit: await proc.exited, stdout: out, stderr: err };
}

describe("atf-verify CLI", () => {
  it("verifies a valid receipt offline (exit 0)", async () => {
    const a = await makeArtifacts("r-ok");
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      receipt_id: string;
      kid: string;
      signature_valid: boolean;
      summary: Record<string, string>;
    };
    expect(report.valid).toBe(true);
    expect(report.receipt_id).toBe("r-ok");
    expect(report.kid).toBe(a.kid);
    expect(report.signature_valid).toBe(true);
    expect(report.summary.flow_id).toBe("flows/test");
  });

  it("checks the document list of a research against the receipt", async () => {
    const key = await parseReceiptSigningKey(SEED_B64);
    const documents = [{ ref: "/a", outcome: "used", basis: "full_text" }];
    const salt = "ab".repeat(32);
    const { jwksPath, dir } = await makeArtifacts("r-research");
    const { payload } = commitReceiptPayload(
      {
        ...fixturePayload("r-research"),
        research: [
          {
            node_id: "n", source_tool: "s/list", listed: 1, used: 1, excluded: 0, open: 0,
            complete: true, stop_reason: "completed",
            documents_hash: sha256Hex(JSON.stringify(documents.map(({ basis, outcome, ref }) => ({ basis, outcome, ref })))),
          },
        ],
      },
      salt,
    );
    const signed = await signReceiptPayload(payload, key.privateKey, key.kid);
    const check = async (research: unknown) => {
      const path = join(dir, "research.json");
      await writeFile(
        path,
        JSON.stringify({
          cose_base64: base64UrlEncode(signed.coseBytes),
          disclosure: { salt, names: {}, ...(research !== undefined ? { research } : {}) },
        }),
      );
      const r = await runCli(["--receipt", path, "--jwks", jwksPath, "--json"]);
      return { exit: r.exit, research: (JSON.parse(r.stdout) as { research: { documents: string }[] }).research };
    };
    expect(await check({ n: documents })).toMatchObject({ exit: 0, research: [{ complete: true, documents: "matches" }] });
    expect(await check(undefined)).toMatchObject({ exit: 0, research: [{ documents: "not_disclosed" }] });
    expect(await check({ n: [] })).toMatchObject({ exit: 1, research: [{ documents: "changed" }] });
  });

  it("verifies receipt + inclusion proof (exit 0)", async () => {
    const a = await makeArtifacts("r-proof");
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--proof",
      a.proofPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      inclusion: {
        valid: boolean;
        head_signature_valid: boolean;
        tree_size: number;
      } | null;
    };
    expect(report.valid).toBe(true);
    expect(report.inclusion?.valid).toBe(true);
    expect(report.inclusion?.head_signature_valid).toBe(true);
    expect(report.inclusion?.tree_size).toBe(1);
  });

  it("rejects a tampered receipt (exit 1)", async () => {
    const a = await makeArtifacts("r-tamper");
    const doc = JSON.parse(await readFile(a.receiptPath, "utf8")) as {
      cose_base64: string;
    };
    const bytes = base64UrlDecode(doc.cose_base64);
    // Flip a bit inside the COSE payload (well before the trailing signature)
    // so the message stays decodable but no longer verifies.
    bytes[Math.floor(bytes.length / 2)] ^= 0x01;
    await writeFile(
      a.receiptPath,
      JSON.stringify({ ...doc, cose_base64: base64UrlEncode(bytes) }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
  });

  it("rejects a receipt signed with a different key (exit 1)", async () => {
    const a = await makeArtifacts("r-other");
    const otherKey = await parseReceiptSigningKey(
      Buffer.alloc(32, 9).toString("base64"),
    );
    await writeFile(
      a.jwksPath,
      JSON.stringify({
        keys: [{ ...otherKey.jwk, kid: otherKey.kid, alg: "EdDSA", use: "sig" }],
      }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--kid",
      otherKey.kid,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      signature_valid: boolean;
    };
    expect(report.valid).toBe(false);
    expect(report.signature_valid).toBe(false);
  });

  it("rejects a proof from a different tree (exit 1)", async () => {
    const a = await makeArtifacts("r-tree");
    const key = await parseReceiptSigningKey(SEED_B64);
    const receiptBytes = base64UrlDecode(
      (JSON.parse(await readFile(a.receiptPath, "utf8")) as {
        cose_base64: string;
      }).cose_base64,
    );
    // Grow a fresh log with the same receipt plus a second entry and seal a
    // NEW head over tree size 2. The old single-leaf proof (tree size 1)
    // recomputes a different root than the new head covers — invalid.
    const signed2 = await signReceiptPayload(
      fixturePayload("r-tree-2"),
      key.privateKey,
      key.kid,
    );
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    await log.append("r-tree", receiptBytes);
    await log.append("r-tree-2", signed2.coseBytes);
    await log.sealTreeHead();
    const head = log.latestTreeHead();
    if (head === undefined) throw new Error("fixture: missing head");
    // Old proof (leaf 0, tree 1) against the new head (tree 2): invalid.
    await writeFile(
      a.proofPath,
      JSON.stringify({
        receipt_id: "r-tree",
        proof: { leaf_index: 0, tree_size: 1, node_hashes: [] },
        tree_head: {
          tree_size: head.treeSize,
          cose_base64: base64UrlEncode(head.coseBytes),
        },
      }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--proof",
      a.proofPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      inclusion: { valid: boolean; head_signature_valid: boolean } | null;
    };
    expect(report.inclusion?.head_signature_valid).toBe(true);
    expect(report.inclusion?.valid).toBe(false);
    expect(report.valid).toBe(false);
  });

  it("accepts raw COSE bytes as receipt input", async () => {
    const a = await makeArtifacts("r-raw");
    const doc = JSON.parse(await readFile(a.receiptPath, "utf8")) as {
      cose_base64: string;
    };
    const rawPath = join(a.dir, "receipt.cose");
    await Bun.write(rawPath, base64UrlDecode(doc.cose_base64));
    const r = await runCli(["--receipt", rawPath, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails with usage errors (exit 2)", async () => {
    const r1 = await runCli([]);
    expect(r1.exit).toBe(2);
    expect(r1.stderr).toContain(
      "--receipt, --bundle, --erasure-receipt, --release-receipt, --policy-proof, --citation-impact, --audit-export, --aibom, --reference-pack, --ifc-proof, --oscal or --c2pa is required",
    );
    const a = await makeArtifacts("r-usage");
    const r2 = await runCli(["--receipt", a.receiptPath, "--jwks", "/nope/x"]);
    expect(r2.exit).toBe(2);
    expect(r2.stderr).toContain("cannot read JWKS file");
    const r3 = await runCli(["--bundle", "/nope/b", "--check-evidence", "/nope/e"]);
    expect(r3.exit).toBe(2);
    expect(r3.stderr).toContain("--check-evidence is only valid with --receipt");
    const r4 = await runCli(["--bundle", "/nope/b", "--check-sources", "/nope/s"]);
    expect(r4.exit).toBe(2);
    expect(r4.stderr).toContain("--check-sources is only valid with --receipt");
    // --require-pq (ADR 0080) is limited to the eight hybrid-capable modes:
    // the SCITT receipt, policy proof, citation impact and C2PA have no
    // hybrid envelope, and a chain-only audit export carries no anchor
    // signature to enforce.
    const requirePqUsage = [
      ["--receipt", a.receiptPath],
      ["--policy-proof", "/nope/p"],
      ["--citation-impact", "/nope/c"],
      ["--c2pa", "/nope/i.jpg"],
      ["--audit-export", "/nope/a.jsonl"],
    ];
    for (const argv of requirePqUsage) {
      const rq = await runCli([...argv, "--require-pq"]);
      expect(rq.exit).toBe(2);
      expect(rq.stderr).toContain(
        "--require-pq is only valid with --bundle, --erasure-receipt",
      );
    }
  });

  // -------------------------------------------------------------------------
  // Grounding attestation (T3.5): receipts issued without one keep verifying
  // unchanged; --check-evidence reproduces every sealed evidence_hash from a
  // local passage file.
  // -------------------------------------------------------------------------

  const passageA = "Der Mahnbescheid wurde am 1. Januar zugestellt.";
  const passageB = "Der offene Betrag liegt bei 500 Euro.";
  const groundingFixture: ReceiptGrounding = {
    verifier: { kind: "llm", model: "judge-model-1" },
    claims: [
      {
        claim_hash: sha256Hex("Der Mahnbescheid wurde zugestellt."),
        verdict: "supported",
        score: 0.95,
        evidence_ref: {
          source: "dok-a",
          document_id: "doc-1",
          chunk_id: "chunk-1",
          char_start: 0,
          char_end: 51,
        },
        evidence_hash: sha256Hex(passageA),
      },
      {
        claim_hash: sha256Hex("Der Betrag liegt bei 500 Euro."),
        verdict: "supported",
        score: 0.9,
        evidence_ref: {
          source: "dok-b",
          document_id: "doc-2",
          chunk_id: null,
          char_start: null,
          char_end: null,
        },
        evidence_hash: sha256Hex(passageB),
      },
      {
        claim_hash: sha256Hex("Der Schuldner ist verzogen."),
        verdict: "unverifiable",
        score: 0,
        evidence_ref: null,
        evidence_hash: null,
      },
    ],
    supported_ratio: 0.6666666666666666,
  };

  it("verifies an old receipt without a grounding field unchanged", async () => {
    // The default fixture has grounding: null — the pre-T3.5 shape. It must
    // still verify, and --json must report no grounding section.
    const a = await makeArtifacts("r-g-old");
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as { valid: boolean };
    expect(report.valid).toBe(true);
  });

  it("verifies a receipt carrying a grounding attestation", async () => {
    const a = await makeArtifacts("r-g-new", groundingFixture);
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as { valid: boolean };
    expect(report.valid).toBe(true);
  });

  it("--check-evidence reproduces every sealed evidence_hash", async () => {
    const a = await makeArtifacts("r-g-check", groundingFixture);
    const evidencePath = join(a.dir, "evidence.json");
    await writeFile(
      evidencePath,
      JSON.stringify({ [sha256Hex(passageA)]: passageA, [sha256Hex(passageB)]: passageB }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-evidence",
      evidencePath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      grounding: {
        valid: boolean;
        present: boolean;
        claims: number;
        matched: number;
        supported: number;
        unverifiable: number;
      } | null;
    };
    expect(report.valid).toBe(true);
    expect(report.grounding?.present).toBe(true);
    expect(report.grounding?.claims).toBe(3);
    expect(report.grounding?.matched).toBe(2);
    expect(report.grounding?.supported).toBe(2);
    expect(report.grounding?.unverifiable).toBe(1);
  });

  it("--check-evidence rejects a passage that does not hash to the seal", async () => {
    const a = await makeArtifacts("r-g-tamper", groundingFixture);
    const evidencePath = join(a.dir, "evidence.json");
    await writeFile(
      evidencePath,
      JSON.stringify({
        [sha256Hex(passageA)]: "Der Mahnbescheid wurde am 2. Januar zugestellt.",
        [sha256Hex(passageB)]: passageB,
      }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-evidence",
      evidencePath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      grounding: { matched: number } | null;
    };
    expect(report.valid).toBe(false);
    expect(report.grounding?.matched).toBe(1);
  });

  it("--check-evidence rejects a missing passage", async () => {
    const a = await makeArtifacts("r-g-missing", groundingFixture);
    const evidencePath = join(a.dir, "evidence.json");
    await writeFile(
      evidencePath,
      JSON.stringify({ [sha256Hex(passageA)]: passageA }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-evidence",
      evidencePath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      grounding: { matched: number } | null;
    };
    expect(report.valid).toBe(false);
    expect(report.grounding?.matched).toBe(1);
  });

  it("--check-evidence fails on a receipt without a grounding attestation", async () => {
    const a = await makeArtifacts("r-g-absent");
    const evidencePath = join(a.dir, "evidence.json");
    await writeFile(evidencePath, JSON.stringify({ [sha256Hex(passageA)]: passageA }));
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-evidence",
      evidencePath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      grounding: { present: boolean } | null;
    };
    expect(report.valid).toBe(false);
    expect(report.grounding?.present).toBe(false);
  });

  it("prints help with --help (exit 0)", async () => {
    const r = await runCli(["--help"]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("atf-verify");
  });
});

// ---------------------------------------------------------------------------
// Information-flow attestation (T4.6): receipts issued without one keep
// verifying unchanged; --check-sources reproduces every sealed sources_hash
// from a local source-ref file.
// ---------------------------------------------------------------------------

describe("atf-verify --receipt information_flow", () => {
  const sourceRef = "retrieval/kb:doc-1";
  const informationFlowFixture: ReceiptInformationFlowEntry[] = [
    {
      tool_ref: "crm/update",
      node_id: "act",
      args: [
        {
          arg: "recipient",
          origin: "untrusted",
          sources_hashes: [sha256Hex(sourceRef)],
          decision: "approved",
          rule: "recipient-trusted",
        },
        {
          arg: "amount",
          origin: "trusted",
          sources_hashes: [],
          decision: "allowed",
          rule: "amount-trusted",
        },
      ],
    },
  ];

  it("verifies a receipt carrying an information_flow attestation", async () => {
    const a = await makeArtifacts("r-f-new", undefined, informationFlowFixture);
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as { valid: boolean };
    expect(report.valid).toBe(true);
  });

  it("--check-sources reproduces every sealed sources_hash", async () => {
    const a = await makeArtifacts(
      "r-f-check",
      undefined,
      informationFlowFixture,
    );
    const sourcesPath = join(a.dir, "sources.json");
    await writeFile(
      sourcesPath,
      JSON.stringify({ [sha256Hex(sourceRef)]: sourceRef }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-sources",
      sourcesPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      information_flow: {
        valid: boolean;
        present: boolean;
        calls: number;
        args: number;
        allowed: number;
        approved: number;
        sources_checked: number;
        sources_matched: number;
      } | null;
    };
    expect(report.valid).toBe(true);
    expect(report.information_flow?.present).toBe(true);
    expect(report.information_flow?.calls).toBe(1);
    expect(report.information_flow?.args).toBe(2);
    expect(report.information_flow?.allowed).toBe(1);
    expect(report.information_flow?.approved).toBe(1);
    expect(report.information_flow?.sources_checked).toBe(1);
    expect(report.information_flow?.sources_matched).toBe(1);
  });

  it("--check-sources rejects a ref that does not hash to the seal", async () => {
    const a = await makeArtifacts(
      "r-f-tamper",
      undefined,
      informationFlowFixture,
    );
    const sourcesPath = join(a.dir, "sources.json");
    await writeFile(
      sourcesPath,
      JSON.stringify({ [sha256Hex(sourceRef)]: "retrieval/kb:doc-2" }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-sources",
      sourcesPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      information_flow: { sources_matched: number } | null;
    };
    expect(report.valid).toBe(false);
    expect(report.information_flow?.sources_matched).toBe(0);
  });

  it("--check-sources rejects a missing ref", async () => {
    const a = await makeArtifacts(
      "r-f-missing",
      undefined,
      informationFlowFixture,
    );
    const sourcesPath = join(a.dir, "sources.json");
    await writeFile(sourcesPath, JSON.stringify({}));
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-sources",
      sourcesPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      information_flow: { sources_checked: number; sources_matched: number } | null;
    };
    expect(report.valid).toBe(false);
    expect(report.information_flow?.sources_checked).toBe(1);
    expect(report.information_flow?.sources_matched).toBe(0);
  });

  it("--check-sources fails on a receipt without an attestation", async () => {
    const a = await makeArtifacts("r-f-absent");
    const sourcesPath = join(a.dir, "sources.json");
    await writeFile(
      sourcesPath,
      JSON.stringify({ [sha256Hex(sourceRef)]: sourceRef }),
    );
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-sources",
      sourcesPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      information_flow: { present: boolean } | null;
    };
    expect(report.valid).toBe(false);
    expect(report.information_flow?.present).toBe(false);
  });

  it("--check-sources rejects a malformed source file (exit 2)", async () => {
    const a = await makeArtifacts("r-f-bad", undefined, informationFlowFixture);
    const sourcesPath = join(a.dir, "sources.json");
    await writeFile(sourcesPath, JSON.stringify({ [sha256Hex(sourceRef)]: 7 }));
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--check-sources",
      sourcesPath,
    ]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("source file must be a JSON object");
  });
});

// ---------------------------------------------------------------------------
// --bundle mode
// ---------------------------------------------------------------------------

function fixtureCard(executionId: string): ExplainCard {
  return {
    executionId,
    flowId: "flows/test",
    status: "completed",
    startedAt: "2026-01-01T00:00:00.000Z",
    finishedAt: "2026-01-01T00:00:01.000Z",
    totalLatencyMs: 1000,
    totalCost: 0.01,
    userName: "alice",
    userPrompt: "hello",
    steps: [],
    modelsUsed: [],
    routingDecisions: [],
    auditEntries: [],
    degraded: [],
  };
}

interface BundleArtifacts {
  dir: string;
  bundlePath: string;
  jwksPath: string;
  kid: string;
  signed: SignedEvidenceBundle;
}

/** Build and sign an Ed25519 Evidence Bundle and write the bundle JSON plus
 * the evidence JWKS a holder would download. With `pq` the bundle carries the
 * hybrid ML-DSA-65 envelope too (ADR 0080, WS27-T09) and the JWKS publishes
 * the AKP entry as the runtime JWKS does. */
async function makeBundleArtifacts(
  executionId: string,
  pq = false,
): Promise<BundleArtifacts> {
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture: evidence key parse failed");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pq && pqKey === undefined)
    throw new Error("fixture: PQ key parse failed");
  const signed = signEvidenceBundle(
    buildEvidenceBundle(fixtureCard(executionId), { now: () => 1_767_225_600_000 }),
    key,
    pq ? pqKey : undefined,
  );
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-bundle-"));
  const bundlePath = join(dir, "bundle.json");
  const jwksPath = join(dir, "jwks.json");
  await writeFile(bundlePath, JSON.stringify(signed));
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" },
        ...(pq && pqKey !== undefined
          ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }]
          : []),
      ],
    }),
  );
  return { dir, bundlePath, jwksPath, kid: key.kid, signed };
}

describe("atf-verify --bundle", () => {
  it("verifies a valid Ed25519 bundle (exit 0)", async () => {
    const a = await makeBundleArtifacts("exec-bundle-ok");
    const r = await runCli(["--bundle", a.bundlePath, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("exec-bundle-ok");
  });

  it("emits a JSON report with --json", async () => {
    const a = await makeBundleArtifacts("exec-bundle-json");
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      execution_id: string;
      kid: string;
      algorithm: string;
      content_hash_valid: boolean;
      signature_valid: boolean;
    };
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("bundle");
    expect(report.execution_id).toBe("exec-bundle-json");
    expect(report.kid).toBe(a.kid);
    expect(report.algorithm).toBe("ed25519");
    expect(report.content_hash_valid).toBe(true);
    expect(report.signature_valid).toBe(true);
  });

  it("fails on a tampered bundle (exit 1)", async () => {
    const a = await makeBundleArtifacts("exec-bundle-tampered");
    const tampered = JSON.parse(
      JSON.stringify(a.signed),
    ) as SignedEvidenceBundle;
    // Alter the embedded card but keep the stale content hash.
    (tampered.bundle.card as { userPrompt: string | null }).userPrompt =
      "tampered";
    const tamperedPath = join(a.dir, "tampered.json");
    await writeFile(tamperedPath, JSON.stringify(tampered));
    const r = await runCli(["--bundle", tamperedPath, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("content does not match its recorded content hash");
  });

  it("fails with exit 2 for an unknown --kid", async () => {
    const a = await makeBundleArtifacts("exec-bundle-wrongkid");
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--kid",
      "unknown-kid",
    ]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain('no JWKS key with kid "unknown-kid"');
  });

  it("accepts --require-pq on a hybrid bundle (exit 0, ADR 0080)", async () => {
    const a = await makeBundleArtifacts("exec-bundle-pq", true);
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails --require-pq on an Ed25519-only bundle (exit 1)", async () => {
    const a = await makeBundleArtifacts("exec-bundle-pq-absent");
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("post-quantum signature required but absent");
  });

  it("fails a hybrid bundle whose JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makeBundleArtifacts("exec-bundle-pq-nokey", true);
    // Strip the AKP entry: a present PQ signature without a PQ key to check
    // it against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli(["--bundle", a.bundlePath, "--jwks", jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("rejects mode-flag misuse (exit 2)", async () => {
    const a = await makeBundleArtifacts("exec-bundle-modes");
    const both = await runCli([
      "--bundle",
      a.bundlePath,
      "--receipt",
      join(a.dir, "receipt.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(both.exit).toBe(2);
    expect(both.stderr).toContain("cannot be combined");

    const noJwks = await runCli(["--bundle", a.bundlePath]);
    expect(noJwks.exit).toBe(2);
    expect(noJwks.stderr).toContain("--jwks is required");

    const missing = await runCli(["--bundle", join(a.dir, "nope.json"), "--jwks", a.jwksPath]);
    expect(missing.exit).toBe(2);
    expect(missing.stderr).toContain("cannot read bundle file");
  });
});

// ---------------------------------------------------------------------------
// --erasure-receipt mode
// ---------------------------------------------------------------------------

// The receipt id must be a UUID (contract schema); the fixture derives one
// deterministically from a label so tests can assert on it.
function fixtureReceiptId(label: string): string {
  const hex = Buffer.from(label.padEnd(36, "-").slice(0, 36), "utf8").toString("hex");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-4${hex.slice(13, 16)}-8${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

function fixtureErasurePayload(receiptId: string): ErasureReceiptPayload {
  return {
    receiptId,
    requestId: "5f0c7a52-2c6e-4e6a-9b98-3b1a2c3d4e5f",
    tenantId: "acme",
    scope: "subject",
    subjectHashes: ["a".repeat(64)],
    completedAt: "2026-01-01T00:00:00.000Z",
    results: [{ store: "search", status: "ok", erased: 3 }],
    status: "complete",
  };
}

async function makeErasureArtifacts(
  label: string,
  pq = false,
): Promise<{
  dir: string;
  receiptId: string;
  receiptPath: string;
  jwksPath: string;
  kid: string;
  envelope: ErasureReceiptEnvelope;
}> {
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-erasure-"));
  const receiptId = fixtureReceiptId(label);
  const key = ed25519ReceiptKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pq && pqKey === undefined)
    throw new Error("fixture PQ signing key missing");
  const envelope = signReceipt(
    fixtureErasurePayload(receiptId),
    key,
    pq ? pqKey : undefined,
  );
  const receiptPath = join(dir, "receipt.json");
  await writeFile(receiptPath, JSON.stringify(envelope));
  // The Ed25519 receipt kid is the same thumbprint as the evidence key, so a
  // single-key evidence JWKS verifies the receipt. With pq the post-quantum
  // AKP entry (ADR 0080, WS27-T09) is published too, as the runtime JWKS does.
  const evidenceKey = parseEvidenceSigningKey(SEED_B64);
  if (evidenceKey === undefined) throw new Error("fixture JWKS key missing");
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...evidenceKey.jwk, kid: evidenceKey.kid, alg: "EdDSA", use: "sig" },
        ...(pq && pqKey !== undefined
          ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }]
          : []),
      ],
    }),
  );
  return { dir, receiptId, receiptPath, jwksPath, kid: evidenceKey.kid, envelope };
}

describe("atf-verify --erasure-receipt", () => {
  it("verifies a valid Ed25519 erasure receipt (exit 0)", async () => {
    const a = await makeErasureArtifacts("erasure-ok");
    const r = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain(a.receiptId);
  });

  it("emits a JSON report with --json", async () => {
    const a = await makeErasureArtifacts("erasure-json");
    const r = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      receipt_id: string;
      tenant_id: string;
      scope: string;
      status: string;
      algorithm: string;
      kid: string;
      signature_valid: boolean;
    };
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("erasure-receipt");
    expect(report.receipt_id).toBe(a.receiptId);
    expect(report.tenant_id).toBe("acme");
    expect(report.scope).toBe("subject");
    expect(report.status).toBe("complete");
    expect(report.algorithm).toBe("Ed25519");
    expect(report.kid).toBe(a.kid);
    expect(report.signature_valid).toBe(true);
  });

  it("uses the single JWKS key when the envelope has no kid", async () => {
    const a = await makeErasureArtifacts("erasure-nokid");
    // An HS256-style envelope has no kid; simulate the Ed25519 case by
    // stripping the kid from a valid envelope and re-signing with the same key.
    const key = ed25519ReceiptKey(SEED_B64);
    if (key === undefined) throw new Error("fixture signing key missing");
    const noKid = { ...signReceipt(a.envelope.payload, key), kid: undefined };
    const path = join(a.dir, "no-kid.json");
    await writeFile(path, JSON.stringify(noKid));
    const r = await runCli(["--erasure-receipt", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails on a modified payload with stale signature (exit 1)", async () => {
    const a = await makeErasureArtifacts("erasure-tampered");
    const tampered = JSON.parse(JSON.stringify(a.envelope)) as {
      payload: { tenantId: string };
    };
    tampered.payload.tenantId = "evil";
    const path = join(a.dir, "tampered.json");
    await writeFile(path, JSON.stringify(tampered));
    const r = await runCli(["--erasure-receipt", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("signature does not verify against this key");
  });

  it("accepts --require-pq on a hybrid receipt (exit 0, ADR 0080)", async () => {
    const a = await makeErasureArtifacts("erasure-pq", true);
    const r = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails --require-pq on an Ed25519-only receipt (exit 1)", async () => {
    const a = await makeErasureArtifacts("erasure-pq-absent");
    const r = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("post-quantum signature required but absent");
  });

  it("fails a hybrid receipt whose JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makeErasureArtifacts("erasure-pq-nokey", true);
    // Strip the AKP entry: a present PQ signature without a PQ key to check
    // it against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--jwks",
      jwksPath,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("fails on a schema-invalid payload even with a valid signature (exit 1)", async () => {
    const a = await makeErasureArtifacts("erasure-badschema");
    const key = ed25519ReceiptKey(SEED_B64);
    if (key === undefined) throw new Error("fixture signing key missing");
    // Sign a payload that does not satisfy the contract schema (bad scope).
    const bad = {
      ...fixtureErasurePayload("erasure-badschema"),
      scope: "everything",
    } as unknown as ErasureReceiptPayload;
    const envelope = signReceipt(bad, key);
    const path = join(a.dir, "bad-schema.json");
    await writeFile(path, JSON.stringify(envelope));
    const r = await runCli(["--erasure-receipt", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("payload is not a valid erasure receipt");
  });

  it("rejects HS256 receipts with the shared-secret message (exit 2)", async () => {
    const a = await makeErasureArtifacts("erasure-hmac");
    const hmacKey = hmacReceiptKey("s".repeat(32));
    if (hmacKey === undefined) throw new Error("fixture HMAC key missing");
    const envelope = signReceipt(a.envelope.payload, hmacKey);
    const path = join(a.dir, "hmac.json");
    await writeFile(path, JSON.stringify(envelope));
    const r = await runCli(["--erasure-receipt", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain(
      "HMAC receipts need the shared secret; use the Runtime API",
    );
  });

  it("fails with exit 2 for an unknown --kid", async () => {
    const a = await makeErasureArtifacts("erasure-wrongkid");
    const r = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--kid",
      "unknown-kid",
    ]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain('no JWKS key with kid "unknown-kid"');
  });

  it("rejects mode-flag misuse and bad input (exit 2)", async () => {
    const a = await makeErasureArtifacts("erasure-modes");
    const both = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--bundle",
      join(a.dir, "bundle.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(both.exit).toBe(2);
    expect(both.stderr).toContain("cannot be combined");

    const proof = await runCli([
      "--erasure-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--proof",
      join(a.dir, "proof.json"),
    ]);
    expect(proof.exit).toBe(2);
    expect(proof.stderr).toContain("--proof is only valid with --receipt");

    const missing = await runCli([
      "--erasure-receipt",
      join(a.dir, "nope.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(missing.exit).toBe(2);
    expect(missing.stderr).toContain("cannot read erasure receipt file");

    const notJson = join(a.dir, "not-json.json");
    await writeFile(notJson, "hello");
    const bad = await runCli(["--erasure-receipt", notJson, "--jwks", a.jwksPath]);
    expect(bad.exit).toBe(2);
    expect(bad.stderr).toContain("erasure receipt file is not valid JSON");

    const wrongTyp = join(a.dir, "wrong-typ.json");
    await writeFile(
      wrongTyp,
      JSON.stringify({ ...a.envelope, typ: "atf-something-else/1.0.0" }),
    );
    const typ = await runCli(["--erasure-receipt", wrongTyp, "--jwks", a.jwksPath]);
    expect(typ.exit).toBe(2);
    expect(typ.stderr).toContain('no "typ" of "atf-erasure-receipt/1.0.0"');
  });
});

async function makeReleaseArtifacts(
  label: string,
  pq = false,
): Promise<{
  dir: string;
  receiptPath: string;
  jwksPath: string;
  kid: string;
  receipt: FlowReleaseReceipt;
}> {
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-release-"));
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pq && pqKey === undefined)
    throw new Error("fixture PQ signing key missing");
  const receipt = signReleaseReceipt(
    buildReleaseReceipt({
      flowId: `flow-${label}`,
      flowVersion: "1.2.4",
      flowDigest: "sha256:aaa",
      baseRef: "v1.2.3",
      baseFlowVersion: "1.2.3",
      benchDigest: "sha256:bbb",
      results: { cases: 3, passed: 3, passRate: 1, latencyMsP50: 12, tokensP50: 20 },
      thresholds: { passRate: 1, maxLatencyMsP50: 30_000 },
      createdAt: "2026-02-22T12:00:00.000Z",
    }),
    key,
    pq ? pqKey : undefined,
  );
  const receiptPath = join(dir, "release-receipt.json");
  await writeFile(receiptPath, JSON.stringify(receipt));
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" },
        ...(pq && pqKey !== undefined
          ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }]
          : []),
      ],
    }),
  );
  return { dir, receiptPath, jwksPath, kid: key.kid, receipt };
}

describe("atf-verify --release-receipt", () => {
  it("verifies a valid signed release receipt (exit 0)", async () => {
    const a = await makeReleaseArtifacts("release-ok");
    const r = await runCli([
      "--release-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("flow-release-ok");
  });

  it("emits a JSON report with --json", async () => {
    const a = await makeReleaseArtifacts("release-json");
    const r = await runCli([
      "--release-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      flow_id: string;
      flow_version: string;
      flow_digest: string;
      base_ref: string;
      base_flow_version: string;
      bench_digest: string;
      pass_rate: number;
      created_at: string;
      algorithm: string;
      kid: string;
      signature_valid: boolean;
    };
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("release-receipt");
    expect(report.flow_id).toBe("flow-release-json");
    expect(report.flow_version).toBe("1.2.4");
    expect(report.flow_digest).toBe("sha256:aaa");
    expect(report.base_ref).toBe("v1.2.3");
    expect(report.base_flow_version).toBe("1.2.3");
    expect(report.bench_digest).toBe("sha256:bbb");
    expect(report.pass_rate).toBe(1);
    expect(report.created_at).toBe("2026-02-22T12:00:00.000Z");
    expect(report.algorithm).toBe("EdDSA");
    expect(report.kid).toBe(a.kid);
    expect(report.signature_valid).toBe(true);
  });

  it("fails on a tampered field with stale signature (exit 1)", async () => {
    const a = await makeReleaseArtifacts("release-tampered");
    const tampered = JSON.parse(JSON.stringify(a.receipt)) as FlowReleaseReceipt;
    tampered.results.passRate = 0.5;
    const path = join(a.dir, "tampered.json");
    await writeFile(path, JSON.stringify(tampered));
    const r = await runCli(["--release-receipt", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("signature does not verify against this key");
  });

  it("accepts --require-pq on a hybrid release receipt (exit 0, ADR 0080)", async () => {
    const a = await makeReleaseArtifacts("release-pq", true);
    const r = await runCli([
      "--release-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails --require-pq on an Ed25519-only release receipt (exit 1)", async () => {
    const a = await makeReleaseArtifacts("release-pq-absent");
    const r = await runCli([
      "--release-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain(
      "hybrid signature envelope does not verify against these keys",
    );
  });

  it("fails a hybrid release receipt whose JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makeReleaseArtifacts("release-pq-nokey", true);
    // Strip the AKP entry: a present PQ signature without a PQ key to check
    // it against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli([
      "--release-receipt",
      a.receiptPath,
      "--jwks",
      jwksPath,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("fails on a schema-invalid document even with a valid signature (exit 1)", async () => {
    const a = await makeReleaseArtifacts("release-badschema");
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("fixture signing key missing");
    // Sign a document that does not satisfy the receipt schema (passRate > 1).
    const bad = signReleaseReceipt(
      buildReleaseReceipt({
        flowId: "flow-release-badschema",
        flowVersion: "1.0.0",
        flowDigest: "sha256:aaa",
        benchDigest: "sha256:bbb",
        results: { cases: 1, passed: 1, passRate: 2, latencyMsP50: 1, tokensP50: 0 },
        thresholds: { passRate: 1 },
        createdAt: "2026-02-22T12:00:00.000Z",
      }),
      key,
    );
    const path = join(a.dir, "bad-schema.json");
    await writeFile(path, JSON.stringify(bad));
    const r = await runCli(["--release-receipt", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("document is not a valid release receipt");
  });

  it("fails with exit 2 for an unknown --kid", async () => {
    const a = await makeReleaseArtifacts("release-wrongkid");
    const r = await runCli([
      "--release-receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--kid",
      "unknown-kid",
    ]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain('no JWKS key with kid "unknown-kid"');
  });

  it("rejects mode-flag misuse and bad input (exit 2)", async () => {
    const a = await makeReleaseArtifacts("release-modes");
    const both = await runCli([
      "--release-receipt",
      a.receiptPath,
      "--bundle",
      join(a.dir, "bundle.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(both.exit).toBe(2);
    expect(both.stderr).toContain("cannot be combined");

    const missing = await runCli([
      "--release-receipt",
      join(a.dir, "nope.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(missing.exit).toBe(2);
    expect(missing.stderr).toContain("cannot read release receipt file");

    const notJson = join(a.dir, "not-json.json");
    await writeFile(notJson, "hello");
    const bad = await runCli(["--release-receipt", notJson, "--jwks", a.jwksPath]);
    expect(bad.exit).toBe(2);
    expect(bad.stderr).toContain("release receipt file is not valid JSON");

    const wrongType = join(a.dir, "wrong-type.json");
    await writeFile(
      wrongType,
      JSON.stringify({ ...a.receipt, type: "atf.something-else" }),
    );
    const typ = await runCli([
      "--release-receipt",
      wrongType,
      "--jwks",
      a.jwksPath,
    ]);
    expect(typ.exit).toBe(2);
    expect(typ.stderr).toContain('no "type" of "atf.flow-release-receipt"');

    const noSig = join(a.dir, "no-sig.json");
    const { signature: _signature, ...unsigned } = a.receipt;
    await writeFile(noSig, JSON.stringify(unsigned));
    const sig = await runCli(["--release-receipt", noSig, "--jwks", a.jwksPath]);
    expect(sig.exit).toBe(2);
    expect(sig.stderr).toContain('no "signature" object');
  });
});

interface AuditArtifacts {
  dir: string;
  exportPath: string;
  jwksPath: string;
  kid: string;
  records: AuditRecord[];
  key: Ed25519EvidenceKey;
  /** Post-quantum key of the fixture seed; published in the JWKS only when
   * the artifacts were built with `pq` (ADR 0080, WS27-T09). */
  pqKey: NonNullable<ReturnType<typeof parseEvidencePqSigningKey>>;
}

/**
 * Build an audit-log export the way GET /monitoring/audit/export?format=jsonl
 * serves it (JSONL from InMemoryAuditLog.list(), newest first) plus a JWKS
 * file for anchor verification. With `pq` the JWKS also publishes the AKP
 * entry, as the runtime JWKS does once a PQ key is configured.
 */
async function makeAuditArtifacts(
  label: string,
  pq = false,
): Promise<AuditArtifacts> {
  const log = new InMemoryAuditLog();
  for (let i = 0; i < 5; i++) {
    log.record({
      actor: `actor-${i}`,
      role: "operator",
      action: i % 2 === 0 ? "flows.publish" : "replay.run",
      target: `target-${i}`,
      details: { index: i, note: `${label}-${i}` },
    });
  }
  const newestFirst = await log.list();
  const body =
    newestFirst.map((e) => JSON.stringify(e)).join("\n") + "\n";
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-audit-"));
  const exportPath = join(dir, "audit.jsonl");
  await writeFile(exportPath, body);
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pqKey === undefined) throw new Error("fixture PQ signing key missing");
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" },
        ...(pq ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }] : []),
      ],
    }),
  );
  const records = newestFirst.toReversed();
  return { dir, exportPath, jwksPath, kid: key.kid, records, key, pqKey };
}

describe("atf-verify --audit-export", () => {
  it("verifies an intact export chain (exit 0)", async () => {
    const a = await makeAuditArtifacts("ok");
    const r = await runCli(["--audit-export", a.exportPath]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("records:      5");
    expect(r.stdout).toContain(`ids:          ${a.records[0]?.id} .. ${a.records[a.records.length - 1]?.id}`);
  });

  it("emits a JSON report with --json", async () => {
    const a = await makeAuditArtifacts("json");
    const r = await runCli(["--audit-export", a.exportPath, "--json"]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      lines: number;
      first_id: number;
      last_id: number;
      checked: number;
      legacy_form: number;
      broken_at_id: number | null;
    };
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("audit-export");
    expect(report.lines).toBe(5);
    expect(report.first_id).toBe(a.records[0]?.id);
    expect(report.last_id).toBe(a.records[a.records.length - 1]?.id);
    expect(report.checked).toBe(5);
    expect(report.legacy_form).toBe(0);
    expect(report.broken_at_id).toBeNull();
  });

  it("fails on a modified record and names the first divergent id (exit 1)", async () => {
    const a = await makeAuditArtifacts("tampered");
    const lines = (await readFile(a.exportPath, "utf8"))
      .split("\n")
      .filter((l) => l !== "");
    // newest-first: modify the third line (id 3) without rehashing
    const rec = JSON.parse(lines[2] ?? "") as AuditRecord;
    const tamperedPath = join(a.dir, "tampered.jsonl");
    lines[2] = JSON.stringify({ ...rec, actor: "mallory" });
    await writeFile(tamperedPath, lines.join("\n") + "\n");
    const r = await runCli(["--audit-export", tamperedPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain(`chain broken at record ${rec.id}`);
    expect(r.stderr).toContain("hash_mismatch");
  });

  it("verifies an Ed25519 anchor against the export (exit 0)", async () => {
    const a = await makeAuditArtifacts("anchor");
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, a.key);
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(anchor) + "\n");
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("anchor:       valid");
  });

  it("accepts --require-pq on a hybrid anchor (exit 0, ADR 0080)", async () => {
    const a = await makeAuditArtifacts("anchor-pq", true);
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, a.key, a.pqKey);
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(anchor) + "\n");
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("anchor:       valid");
  });

  it("fails --require-pq on an Ed25519-only anchor (exit 1)", async () => {
    const a = await makeAuditArtifacts("anchor-pq-absent");
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, a.key);
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(anchor) + "\n");
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("anchor for record");
  });

  it("fails a hybrid anchor whose JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makeAuditArtifacts("anchor-pq-nokey", true);
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, a.key, a.pqKey);
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(anchor) + "\n");
    // Strip the AKP entry: a present PQ signature without a PQ key to check
    // it against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      jwksPath,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("fails when the chain was rewritten after the anchor (exit 1)", async () => {
    const a = await makeAuditArtifacts("anchor-broken");
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, a.key);
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(anchor) + "\n");
    // Tamper with an earlier record: the chain check fails first.
    const lines = (await readFile(a.exportPath, "utf8"))
      .split("\n")
      .filter((l) => l !== "");
    const rec = JSON.parse(lines[3] ?? "") as AuditRecord;
    lines[3] = JSON.stringify({ ...rec, action: "evil.action" });
    await writeFile(a.exportPath, lines.join("\n") + "\n");
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain(`chain broken at record ${rec.id}`);
  });

  it("reports HMAC anchors as unverifiable offline (exit 2)", async () => {
    const a = await makeAuditArtifacts("anchor-hmac");
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, "shared-secret");
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(anchor) + "\n");
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("HMAC anchors need the shared secret");
  });

  it("rejects malformed input and bad flag combinations (exit 2)", async () => {
    const a = await makeAuditArtifacts("usage");

    const missing = await runCli(["--audit-export", join(a.dir, "nope.jsonl")]);
    expect(missing.exit).toBe(2);
    expect(missing.stderr).toContain("cannot read audit export file");

    const badLine = join(a.dir, "bad.jsonl");
    await writeFile(badLine, `${JSON.stringify(a.records[0])}\nnot json\n`);
    const bad = await runCli(["--audit-export", badLine]);
    expect(bad.exit).toBe(2);
    expect(bad.stderr).toContain("audit export line 2 is not valid JSON");

    const notRecord = join(a.dir, "not-record.jsonl");
    await writeFile(notRecord, '{"hello":"world"}\n');
    const nr = await runCli(["--audit-export", notRecord]);
    expect(nr.exit).toBe(2);
    expect(nr.stderr).toContain("audit export line 1 is not an audit record");

    const anchorOnly = await runCli([
      "--receipt",
      join(a.dir, "receipt.json"),
      "--anchor",
      join(a.dir, "anchors.jsonl"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(anchorOnly.exit).toBe(2);
    expect(anchorOnly.stderr).toContain("--anchor is only valid with --audit-export");

    const noJwks = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      join(a.dir, "anchors.jsonl"),
    ]);
    expect(noJwks.exit).toBe(2);
    expect(noJwks.stderr).toContain("--jwks is required");

    const combined = await runCli([
      "--audit-export",
      a.exportPath,
      "--receipt",
      join(a.dir, "receipt.json"),
    ]);
    expect(combined.exit).toBe(2);
    expect(combined.stderr).toContain("cannot be combined");
  });
});

// ---------------------------------------------------------------------------
// --citation-impact
// ---------------------------------------------------------------------------

interface CitationImpactArtifacts {
  dir: string;
  reportPath: string;
  jwksPath: string;
  kid: string;
  report: ReturnType<typeof signCitationImpact>;
}

async function makeCitationImpactArtifacts(
  label: string,
): Promise<CitationImpactArtifacts> {
  const dir = await mkdtemp(join(tmpdir(), `atf-verify-ci-${label}-`));
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const report = signCitationImpact(
    {
      generated_at: "2026-10-20T12:00:00.000Z",
      since: "2026-07-01T00:00:00.000Z",
      tenant_id: "acme",
      summary: {
        executions_checked: 12,
        executions_affected: 2,
        chunks: { current: 9, carried: 0, changed: 1, removed: 1, unknown: 0, unverified: 0 },
      },
      affected: [
        {
          execution_id: "exec-1",
          flow_id: "flows/test",
          flow_version: "1.0.0",
          created_at: "2026-10-01T10:00:00.000Z",
          chunks: [
            {
              base_ref: "doc-a",
              chunk_id: "c1",
              status: "changed",
              current_revision: "7",
            },
          ],
        },
      ],
    },
    key,
  );
  const reportPath = join(dir, "citation-impact.json");
  await writeFile(reportPath, JSON.stringify(report));
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [{ ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" }],
    }),
  );
  return { dir, reportPath, jwksPath, kid: key.kid, report };
}

describe("atf-verify --citation-impact", () => {
  it("verifies a valid signed citation impact report (exit 0)", async () => {
    const a = await makeCitationImpactArtifacts("ok");
    const r = await runCli([
      "--citation-impact",
      a.reportPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("acme");
    expect(r.stdout).toContain("12 checked, 2 affected");
  });

  it("emits a JSON report with --json", async () => {
    const a = await makeCitationImpactArtifacts("json");
    const r = await runCli([
      "--citation-impact",
      a.reportPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      generated_at: string;
      since: string;
      tenant_id: string | null;
      executions_checked: number;
      executions_affected: number;
      changed: number;
      removed: number;
      algorithm: string;
      kid: string;
      signature_valid: boolean;
    };
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("citation-impact");
    expect(report.generated_at).toBe("2026-10-20T12:00:00.000Z");
    expect(report.since).toBe("2026-07-01T00:00:00.000Z");
    expect(report.tenant_id).toBe("acme");
    expect(report.executions_checked).toBe(12);
    expect(report.executions_affected).toBe(2);
    expect(report.changed).toBe(1);
    expect(report.removed).toBe(1);
    expect(report.algorithm).toBe("EdDSA");
    expect(report.kid).toBe(a.kid);
    expect(report.signature_valid).toBe(true);
  });

  it("fails on a tampered field with stale signature (exit 1)", async () => {
    const a = await makeCitationImpactArtifacts("tampered");
    const tampered = JSON.parse(JSON.stringify(a.report)) as {
      summary: { executions_affected: number };
    };
    tampered.summary.executions_affected = 99;
    const path = join(a.dir, "tampered.json");
    await writeFile(path, JSON.stringify(tampered));
    const r = await runCli(["--citation-impact", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("signature does not verify against this key");
  });

  it("rejects an unsigned report (exit 2)", async () => {
    const a = await makeCitationImpactArtifacts("unsigned");
    const unsigned = JSON.parse(JSON.stringify(a.report)) as {
      signature?: unknown;
    };
    delete unsigned.signature;
    const path = join(a.dir, "unsigned.json");
    await writeFile(path, JSON.stringify(unsigned));
    const r = await runCli(["--citation-impact", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("report is not signed");
  });

  it("fails with exit 2 for an unknown --kid", async () => {
    const a = await makeCitationImpactArtifacts("wrongkid");
    const r = await runCli([
      "--citation-impact",
      a.reportPath,
      "--jwks",
      a.jwksPath,
      "--kid",
      "unknown-kid",
    ]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain('no JWKS key with kid "unknown-kid"');
  });

  it("rejects mode-flag misuse and bad input (exit 2)", async () => {
    const a = await makeCitationImpactArtifacts("modes");
    const both = await runCli([
      "--citation-impact",
      a.reportPath,
      "--bundle",
      join(a.dir, "bundle.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(both.exit).toBe(2);
    expect(both.stderr).toContain("cannot be combined");

    const missing = await runCli([
      "--citation-impact",
      join(a.dir, "nope.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(missing.exit).toBe(2);
    expect(missing.stderr).toContain("cannot read citation impact file");

    const notJson = join(a.dir, "not-json.json");
    await writeFile(notJson, "hello");
    const bad = await runCli([
      "--citation-impact",
      notJson,
      "--jwks",
      a.jwksPath,
    ]);
    expect(bad.exit).toBe(2);
    expect(bad.stderr).toContain("citation impact file is not valid JSON");
  });
});

async function makePolicyProofArtifacts(label: string, verdict: "holds" | "violated"): Promise<{
  dir: string;
  proofPath: string;
  jwksPath: string;
  proof: SignedPolicyProof;
}> {
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-policy-proof-"));
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const report: PolicyProofReport = proveInvariants(
    { flows: [], tools: [{ id: `crm/${label}`, annotations: { destructiveHint: true } }], approvalRequireTools: verdict === "holds" ? ["*"] : [] },
    [{ id: "destructive-needs-approval", forall: "tool", where: { destructiveHint: true }, require: "approval" }],
    { createdAt: "2026-12-09T12:00:00.000Z", digests: { invariants: [], flows: [], tools: [] } },
  );
  const proof = signPolicyProof(report, key);
  const proofPath = join(dir, "policy-proof.json");
  await writeFile(proofPath, JSON.stringify(proof));
  const jwksPath = join(dir, "jwks.json");
  await writeFile(jwksPath, JSON.stringify({ keys: [{ ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" }] }));
  return { dir, proofPath, jwksPath, proof };
}

describe("atf-verify --policy-proof", () => {
  it("verifies a genuine proof whose verdict is holds (exit 0)", async () => {
    const a = await makePolicyProofArtifacts("ok", "holds");
    const r = await runCli(["--policy-proof", a.proofPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as { valid: boolean; mode: string; verdict: string; signature_valid: boolean; results: Array<{ id: string; status: string }> };
    expect(report).toMatchObject({ valid: true, mode: "policy-proof", verdict: "holds", signature_valid: true });
    expect(report.results[0]).toMatchObject({ id: "destructive-needs-approval", status: "holds" });
    const text = await runCli(["--policy-proof", a.proofPath, "--jwks", a.jwksPath]);
    expect(text.stdout).toContain("RESULT: VALID");
  });

  it("a genuine proof of a violated invariant is not valid (exit 1) but its signature is", async () => {
    const a = await makePolicyProofArtifacts("bad", "violated");
    const r = await runCli(["--policy-proof", a.proofPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as { valid: boolean; verdict: string; signature_valid: boolean; errors: string[] };
    expect(report).toMatchObject({ valid: false, verdict: "violated", signature_valid: true });
    expect(report.errors.join(" ")).toContain('verdict is "violated"');
  });

  it("fails when the verdict was edited after signing (exit 1)", async () => {
    const a = await makePolicyProofArtifacts("tampered", "violated");
    const tampered = { ...a.proof, verdict: "holds" } as SignedPolicyProof;
    const path = join(a.dir, "tampered.json");
    await writeFile(path, JSON.stringify(tampered));
    const r = await runCli(["--policy-proof", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("signature does not verify against this key");
  });

  it("rejects an unsigned proof and a wrong type as input errors (exit 2)", async () => {
    const a = await makePolicyProofArtifacts("inputs", "holds");
    const { signature: _s, ...unsigned } = a.proof;
    const unsignedPath = join(a.dir, "unsigned.json");
    await writeFile(unsignedPath, JSON.stringify(unsigned));
    const u = await runCli(["--policy-proof", unsignedPath, "--jwks", a.jwksPath]);
    expect(u.exit).toBe(2);
    expect(u.stderr).toContain('no "signature" object');
    const wrongPath = join(a.dir, "wrong.json");
    await writeFile(wrongPath, JSON.stringify({ ...a.proof, type: "atf.something-else" }));
    const w = await runCli(["--policy-proof", wrongPath, "--jwks", a.jwksPath]);
    expect(w.exit).toBe(2);
    expect(w.stderr).toContain('no "type" of "atf.policy-proof"');
  });

  it("cannot be combined with another mode", async () => {
    const a = await makePolicyProofArtifacts("combo", "holds");
    const r = await runCli(["--policy-proof", a.proofPath, "--bundle", a.proofPath, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("cannot be combined");
  });
});

// --- atf-verify --ifc-proof (WS23-T09, ADR 0077) ---------------------------

async function makeIfcProofArtifacts(
  label: string,
  opts: { gate?: boolean; pq?: boolean } = {},
): Promise<{
  dir: string;
  proofPath: string;
  jwksPath: string;
  proof: IfcProof;
  flowDigest: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-ifc-proof-"));
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (opts.pq && pqKey === undefined)
    throw new Error("fixture PQ signing key missing");
  const flowDef = {
    id: `acme/ifc-${label}`,
    name: `acme/ifc-${label}`,
    dataClasses: ["personal"],
    nodes: [
      {
        id: "answer",
        type: "llm",
        llm: { provider: "ollama", model: "local" },
        tools: ["crm/update"],
        ...(opts.gate
          ? { config: { requiresApproval: ["crm/update"] } }
          : {}),
      },
    ],
    edges: [],
  } as unknown as FlowDefinition;
  const flowDigest = computeFlowDigest(flowDef);
  const proof = signIfcProof(
    proveFlow({
      flow: flowDef,
      flowDigest,
      tools: [{ id: "crm/update", annotations: { readOnlyHint: false } }],
      createdAt: "2026-12-18T12:00:00.000Z",
    }),
    key,
    opts.pq ? pqKey : undefined,
  );
  const proofPath = join(dir, "ifc-proof.json");
  await writeFile(proofPath, JSON.stringify(proof));
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" },
        ...(opts.pq && pqKey !== undefined
          ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }]
          : []),
      ],
    }),
  );
  return { dir, proofPath, jwksPath, proof, flowDigest };
}

describe("atf-verify --ifc-proof", () => {
  it("verifies a genuine proof whose verdict is holds (exit 0)", async () => {
    const a = await makeIfcProofArtifacts("ok", { gate: true });
    const r = await runCli(["--ifc-proof", a.proofPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      verdict: string;
      signature_valid: boolean;
      flow_id: string;
      content_digest: string;
      flow_digest: string;
      sinks: Array<{ status: string }>;
    };
    expect(report).toMatchObject({
      valid: true,
      mode: "ifc-proof",
      verdict: "holds",
      signature_valid: true,
      flow_id: "acme/ifc-ok",
      flow_digest: a.flowDigest,
    });
    // The content digest is the stable binding of WS23-T10: it equals
    // ifcProofContentDigest of the same document.
    expect(report.content_digest).toBe(ifcProofContentDigest(a.proof));
    const text = await runCli(["--ifc-proof", a.proofPath, "--jwks", a.jwksPath]);
    expect(text.stdout).toContain("RESULT: VALID");
  });

  it("a genuine proof of a violated flow is not valid (exit 1) but its signature is", async () => {
    const a = await makeIfcProofArtifacts("bad");
    const r = await runCli(["--ifc-proof", a.proofPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as { valid: boolean; verdict: string; signature_valid: boolean; violated_count: number; errors: string[] };
    expect(report).toMatchObject({ valid: false, verdict: "violated", signature_valid: true, violated_count: 1 });
    expect(report.errors.join(" ")).toContain('verdict is "violated"');
  });

  it("fails when the verdict was edited after signing (exit 1)", async () => {
    const a = await makeIfcProofArtifacts("tampered");
    const tampered = { ...a.proof, verdict: "holds" } as IfcProof;
    const path = join(a.dir, "tampered.json");
    await writeFile(path, JSON.stringify(tampered));
    const r = await runCli(["--ifc-proof", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("signature does not verify against this key");
  });

  it("binds to a flow digest with --flow-digest (match yes / mismatch no)", async () => {
    const a = await makeIfcProofArtifacts("bind", { gate: true });
    const good = await runCli(["--ifc-proof", a.proofPath, "--jwks", a.jwksPath, "--flow-digest", a.flowDigest, "--json"]);
    expect(good.exit).toBe(0);
    const g = JSON.parse(good.stdout) as { digest_match: boolean };
    expect(g.digest_match).toBe(true);
    const bad = await runCli(["--ifc-proof", a.proofPath, "--jwks", a.jwksPath, "--flow-digest", "sha256:other"]);
    expect(bad.exit).toBe(1);
    expect(bad.stdout).toContain("RESULT: INVALID");
    expect(bad.stderr).toContain("flow digest does not match");
  });

  it("accepts --require-pq on a hybrid proof (exit 0, ADR 0080)", async () => {
    const a = await makeIfcProofArtifacts("pq", { gate: true, pq: true });
    const r = await runCli([
      "--ifc-proof",
      a.proofPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails --require-pq on an Ed25519-only proof (exit 1)", async () => {
    const a = await makeIfcProofArtifacts("pq-absent", { gate: true });
    const r = await runCli([
      "--ifc-proof",
      a.proofPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("post-quantum signature required but absent");
  });

  it("fails a hybrid proof whose JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makeIfcProofArtifacts("pq-nokey", { gate: true, pq: true });
    // Strip the AKP entry: a present PQ signature without a PQ key to check
    // it against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli(["--ifc-proof", a.proofPath, "--jwks", jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("rejects an unsigned proof and a wrong schema as input errors (exit 2)", async () => {
    const a = await makeIfcProofArtifacts("inputs", { gate: true });
    const { signature: _s, ...unsigned } = a.proof;
    const unsignedPath = join(a.dir, "unsigned.json");
    await writeFile(unsignedPath, JSON.stringify(unsigned));
    const u = await runCli(["--ifc-proof", unsignedPath, "--jwks", a.jwksPath, "--json"]);
    expect(u.exit).toBe(1);
    const ur = JSON.parse(u.stdout) as { valid: boolean; signature_valid: boolean; errors: string[] };
    expect(ur.valid).toBe(false);
    expect(ur.errors.join(" ")).toContain("not signed");
    const wrongPath = join(a.dir, "wrong.json");
    await writeFile(wrongPath, JSON.stringify({ ...a.proof, schema: "atf.something-else" }));
    const w = await runCli(["--ifc-proof", wrongPath, "--jwks", a.jwksPath]);
    expect(w.exit).toBe(2);
    expect(w.stderr).toContain('no "schema" of "atf.ifc-proof/1"');
  });

  it("rejects a structurally invalid document (unknown class, extra field)", async () => {
    const a = await makeIfcProofArtifacts("schema", { gate: true });
    const badClass = { ...a.proof, forbiddenClasses: ["topsecret"] } as unknown as IfcProof;
    const p1 = join(a.dir, "bad-class.json");
    await writeFile(p1, JSON.stringify(badClass));
    const r1 = await runCli(["--ifc-proof", p1, "--jwks", a.jwksPath, "--json"]);
    expect(r1.exit).toBe(1);
    const j1 = JSON.parse(r1.stdout) as { errors: string[] };
    expect(j1.errors.join(" ")).toContain("not a valid IFC proof");
    const extra = { ...a.proof, hacked: true } as unknown as IfcProof;
    const p2 = join(a.dir, "extra-field.json");
    await writeFile(p2, JSON.stringify(extra));
    const r2 = await runCli(["--ifc-proof", p2, "--jwks", a.jwksPath]);
    expect(r2.exit).toBe(1);
    expect(r2.stderr).toContain("not a valid IFC proof");
  });

  it("--flow-digest alone is a usage error; modes cannot be combined", async () => {
    const a = await makeIfcProofArtifacts("usage", { gate: true });
    // With no mode at all, the missing-mode error wins (exit 2 either way).
    const u0 = await runCli(["--jwks", a.jwksPath, "--flow-digest", "sha256:x"]);
    expect(u0.exit).toBe(2);
    // With another mode selected, the flag-specific error names --ifc-proof.
    const u = await runCli(["--policy-proof", a.proofPath, "--flow-digest", "sha256:x", "--jwks", a.jwksPath]);
    expect(u.exit).toBe(2);
    expect(u.stderr).toContain("--flow-digest is only valid with --ifc-proof");
    const c = await runCli(["--ifc-proof", a.proofPath, "--policy-proof", a.proofPath, "--jwks", a.jwksPath]);
    expect(c.exit).toBe(2);
    expect(c.stderr).toContain("cannot be combined");
  });
});

describe("a Transparent Statement (RFC 9943)", () => {
  it("is verified together with the proofs it holds", async () => {
    const key = await parseReceiptSigningKey(SEED_B64);
    const pq = await parsePqSigningKey(Buffer.alloc(32, 9).toString("base64"));
    const signed = await signReceiptPayload(fixturePayload("r-scitt"), key.privateKey, key.kid);
    const log = new InMemoryTransparencyLog(key.privateKey, key.kid);
    await log.append("other", new Uint8Array([1, 2, 3]));
    await log.append("r-scitt", signed.coseBytes);
    const { rootHash } = await log.currentHead();
    const proof = await log.proofForReceipt("r-scitt");
    if (proof === undefined) throw new Error("fixture: no proof");
    const write = async (root: Uint8Array): Promise<string> => {
      const statement = await transparentStatement(signed.coseBytes, "e", root, proof, [
        { alg: "EdDSA", privateKey: key.privateKey, kid: key.kid },
        pq,
      ]);
      const path = join(await mkdtemp(join(tmpdir(), "atf-verify-")), "receipt.cose");
      await writeFile(path, statement);
      return path;
    };
    const { dir } = await makeArtifacts("r-scitt");
    const jwks = join(dir, "both.json");
    await writeFile(jwks, JSON.stringify({ keys: [key.jwk, { ...pq.jwk, kid: pq.kid, use: "sig" }] }));

    const good = await runCli(["--receipt", await write(rootHash), "--jwks", jwks]);
    expect(good.stdout).toContain("VALID (EdDSA, leaf 1 in tree 2)");
    expect(good.stdout).toContain("VALID (ML-DSA-65, leaf 1 in tree 2)");
    expect(good.exit).toBe(0);

    const bad = await runCli(["--receipt", await write(new Uint8Array(32)), "--jwks", jwks]);
    expect(bad.stdout).toContain("INVALID (ML-DSA-65)");
    expect(bad.exit).toBe(1);
  });
});

describe("atf-verify quorum re-check (ADR 0060 point 7)", () => {
  // A receipt whose sealed rule + votes the CLI re-evaluates on the salted
  // commitments. Identities are opaque digests here — the point is that the
  // relations (one vote per principal, deny-wins) hold without disclosure.
  async function makeApprovalArtifacts(
    receiptId: string,
    approvals: DecisionReceiptPayload["approvals"],
  ): Promise<{ receiptPath: string; jwksPath: string }> {
    const key = await parseReceiptSigningKey(SEED_B64);
    const payload = { ...fixturePayload(receiptId), approvals };
    const signed = await signReceiptPayload(payload, key.privateKey, key.kid);
    const dir = await mkdtemp(join(tmpdir(), "atf-verify-quorum-"));
    const receiptPath = join(dir, "receipt.json");
    const jwksPath = join(dir, "jwks.json");
    await writeFile(
      receiptPath,
      JSON.stringify({
        receipt_id: receiptId,
        cose_base64: base64UrlEncode(signed.coseBytes),
        payload: {},
      }),
    );
    await writeFile(
      jwksPath,
      JSON.stringify({ keys: [{ ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" }] }),
    );
    return { receiptPath, jwksPath };
  }

  const rule = { approvers: { min: 2 } as const, scopes: [] };
  const requester = { subject: "0".repeat(64), ids: [], tenant: "t1" };
  const vote = (subject: string, decision: "approved" | "denied") => ({
    subject,
    ids: [],
    tenant: "t1",
    scopes: [],
    decision,
    at: "2026-01-01T00:00:00.000Z",
  });

  async function run(approvals: DecisionReceiptPayload["approvals"]) {
    const a = await makeApprovalArtifacts("r-q", approvals);
    const r = await runCli(["--receipt", a.receiptPath, "--jwks", a.jwksPath, "--json"]);
    return {
      exit: r.exit,
      approvals: (JSON.parse(r.stdout) as { approvals: {
        valid: boolean;
        present: boolean;
        checked: number;
        satisfied: number;
        errors: string[];
      } }).approvals,
    };
  }

  it("accepts an approval whose sealed votes settle a min:2 rule", async () => {
    const { exit, approvals } = await run([
      {
        id: "appr-1",
        approved: true,
        tool: "erp/pay",
        approver: "Bob",
        evidence_hash: "a".repeat(64),
        rule,
        requester,
        decisions: [vote("1".repeat(64), "approved"), vote("2".repeat(64), "approved")],
      },
    ]);
    expect(exit).toBe(0);
    expect(approvals).toMatchObject({ valid: true, present: true, checked: 1, satisfied: 1 });
    expect(approvals.errors).toEqual([]);
  });

  it("rejects an approval recorded as approved on an unsettled quorum", async () => {
    const { exit, approvals } = await run([
      {
        id: "appr-1",
        approved: true,
        tool: "erp/pay",
        approver: "Ann",
        evidence_hash: "a".repeat(64),
        rule,
        requester,
        decisions: [vote("1".repeat(64), "approved")],
      },
    ]);
    expect(exit).toBe(1);
    expect(approvals.valid).toBe(false);
    expect(approvals.errors.join(" ")).toContain("never settle the rule");
    expect(approvals.errors.join(" ")).toContain("min:2");
    expect(approvals.errors.join(" ")).toContain("1 of 2");
  });

  it("rejects an approval recorded as approved whose sealed votes deny it", async () => {
    const { exit, approvals } = await run([
      {
        id: "appr-1",
        approved: true,
        tool: "erp/pay",
        approver: "Bob",
        evidence_hash: "a".repeat(64),
        rule,
        requester,
        decisions: [
          vote("1".repeat(64), "approved"),
          vote("2".repeat(64), "denied"),
        ],
      },
    ]);
    expect(exit).toBe(1);
    expect(approvals.valid).toBe(false);
    expect(approvals.errors.join(" ")).toContain("contain a denial");
  });

  it("accepts a denial that its sealed votes settle (deny-wins)", async () => {
    const { exit, approvals } = await run([
      {
        id: "appr-1",
        approved: false,
        tool: "erp/pay",
        approver: "Ann",
        evidence_hash: "a".repeat(64),
        rule,
        requester,
        decisions: [vote("1".repeat(64), "denied")],
      },
    ]);
    expect(exit).toBe(0);
    expect(approvals).toMatchObject({ valid: true, present: true, checked: 1, satisfied: 1 });
  });

  it("counts a two-vote principal once so a min:2 quorum stays unsettled", async () => {
    // Same subject twice: dedup leaves one eligible approval, so the recorded
    // "approved" outcome is not settled — the double vote is not two people.
    const { exit, approvals } = await run([
      {
        id: "appr-1",
        approved: true,
        tool: "erp/pay",
        approver: "Ann",
        evidence_hash: "a".repeat(64),
        rule,
        requester,
        decisions: [vote("1".repeat(64), "approved"), vote("1".repeat(64), "approved")],
      },
    ]);
    expect(exit).toBe(1);
    expect(approvals.valid).toBe(false);
    expect(approvals.errors.join(" ")).toContain("1 of 2");
  });

  it("reports no approvals for a receipt that sealed none", async () => {
    const { exit, approvals } = await run([]);
    expect(exit).toBe(0);
    expect(approvals).toEqual({ valid: true, present: false, checked: 0, satisfied: 0, errors: [] });
  });
});

// ---------------------------------------------------------------------------
// --aibom
// ---------------------------------------------------------------------------

// A synthetic flow (same shape as the AI-BOM unit tests) — no real customer
// data, no real model endpoints.
function aibomFixtureFlow(): FlowDefinition {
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
      },
      {
        id: "retrieve",
        type: "retrieval",
        config: { collection: "case-docs", topK: 6 },
      },
    ],
    edges: [],
  };
}

interface AibomArtifacts {
  dir: string;
  aibomPath: string;
  jwksPath: string;
  kid: string;
  contentDigest: string;
  doc: Record<string, unknown>;
}

async function makeAibomArtifacts(
  label: string,
  pq = false,
): Promise<AibomArtifacts> {
  const dir = await mkdtemp(join(tmpdir(), `atf-verify-aibom-${label}-`));
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pqKey === undefined) throw new Error("fixture PQ signing key missing");
  const flow = aibomFixtureFlow();
  const doc = signFlowAibom(
    buildFlowAibom({
      flow,
      timestamp: "2026-12-14T10:00:00.000Z",
      serialNumber: aibomSerialNumberFromDigest(computeFlowDigest(flow)),
    }),
    key,
    pq ? pqKey : undefined,
  );
  const aibomPath = join(dir, "aibom.json");
  await writeFile(aibomPath, JSON.stringify(doc));
  // The JWKS carries both keys the mode can encounter: the AI-BOM evidence
  // key (picked via signature.keyId) and the receipt COSE key (picked via the
  // protected header kid) for --receipt cross-checks. With pq the post-quantum
  // AKP entry (ADR 0080, WS27-T07) is published too, as the runtime JWKS does.
  const receiptKey = await parseReceiptSigningKey(SEED_B64);
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" },
        { ...receiptKey.jwk, kid: receiptKey.kid, alg: "EdDSA", use: "sig" },
        ...(pq
          ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }]
          : []),
      ],
    }),
  );
  return {
    dir,
    aibomPath,
    jwksPath,
    kid: key.kid,
    contentDigest: aibomContentDigest(doc),
    doc: doc as unknown as Record<string, unknown>,
  };
}

/** Write a decision receipt whose payload binds `aibomDigest` (or none). */
async function writeAibomCrossReceipt(
  dir: string,
  aibomDigest: string | undefined,
): Promise<string> {
  const key = await parseReceiptSigningKey(SEED_B64);
  const payload: DecisionReceiptPayload = {
    ...fixturePayload("r-aibom"),
    ...(aibomDigest !== undefined ? { aibom_digest: aibomDigest } : {}),
  };
  const signed = await signReceiptPayload(payload, key.privateKey, key.kid);
  const path = join(dir, "cross-receipt.json");
  await writeFile(
    path,
    JSON.stringify({
      receipt_id: "r-aibom",
      cose_base64: base64UrlEncode(signed.coseBytes),
      payload: {},
    }),
  );
  return path;
}

describe("atf-verify --aibom", () => {
  it("verifies a valid signed AI-BOM (exit 0)", async () => {
    const a = await makeAibomArtifacts("ok");
    const r = await runCli(["--aibom", a.aibomPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      flow_id: string | null;
      serial_number: string | null;
      content_digest: string | null;
      digest_match: boolean | null;
      kid: string | null;
      signature_valid: boolean;
    };
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("aibom");
    expect(report.flow_id).toBe("claims-flow");
    expect(report.serial_number).toMatch(/^urn:uuid:/);
    expect(report.content_digest).toBe(a.contentDigest);
    expect(report.digest_match).toBeNull();
    expect(report.kid).toBe(a.kid);
    expect(report.signature_valid).toBe(true);
  });

  it("prints a human-readable report without --json", async () => {
    const a = await makeAibomArtifacts("text");
    const r = await runCli(["--aibom", a.aibomPath, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("claims-flow");
  });

  it("fails on a tampered component (exit 1)", async () => {
    const a = await makeAibomArtifacts("tamper");
    const tampered = JSON.parse(JSON.stringify(a.doc)) as {
      components: { name: string }[];
    };
    tampered.components[0].name = "evil-model";
    const path = join(a.dir, "tampered.json");
    await writeFile(path, JSON.stringify(tampered));
    const r = await runCli(["--aibom", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("signature does not verify against this key");
  });

  it("rejects an unsigned document (exit 1)", async () => {
    const a = await makeAibomArtifacts("unsigned");
    const flow = aibomFixtureFlow();
    const unsigned = buildFlowAibom({
      flow,
      timestamp: "2026-12-14T10:00:00.000Z",
      serialNumber: aibomSerialNumberFromDigest(computeFlowDigest(flow)),
    });
    const path = join(a.dir, "unsigned.json");
    await writeFile(path, JSON.stringify(unsigned));
    // No signature.keyId to pick the key from, so the two-key JWKS needs --kid.
    const r = await runCli([
      "--aibom",
      path,
      "--jwks",
      a.jwksPath,
      "--kid",
      a.kid,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("AI-BOM is not signed");
  });

  it("matches a receipt that binds the same content digest (exit 0)", async () => {
    const a = await makeAibomArtifacts("match");
    const receiptPath = await writeAibomCrossReceipt(a.dir, a.contentDigest);
    const r = await runCli([
      "--aibom",
      a.aibomPath,
      "--receipt",
      receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      receipt_digest: string | null;
      digest_match: boolean | null;
    };
    expect(report.valid).toBe(true);
    expect(report.receipt_digest).toBe(a.contentDigest);
    expect(report.digest_match).toBe(true);
  });

  it("fails when the receipt binds a different digest (exit 1)", async () => {
    const a = await makeAibomArtifacts("mismatch");
    const receiptPath = await writeAibomCrossReceipt(
      a.dir,
      `sha256:${"f".repeat(64)}`,
    );
    const r = await runCli([
      "--aibom",
      a.aibomPath,
      "--receipt",
      receiptPath,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      digest_match: boolean | null;
      errors: string[];
    };
    expect(report.digest_match).toBe(false);
    expect(report.errors.join(" ")).toContain("does not match the receipt");
  });

  it("fails when the receipt carries no binding (exit 1)", async () => {
    const a = await makeAibomArtifacts("unbound");
    const receiptPath = await writeAibomCrossReceipt(a.dir, undefined);
    const r = await runCli([
      "--aibom",
      a.aibomPath,
      "--receipt",
      receiptPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("carries no aibom_digest");
  });

  it("rejects mode-flag misuse and bad input (exit 2)", async () => {
    const a = await makeAibomArtifacts("modes");
    const both = await runCli([
      "--aibom",
      a.aibomPath,
      "--bundle",
      join(a.dir, "bundle.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(both.exit).toBe(2);
    expect(both.stderr).toContain("cannot be combined");

    const missing = await runCli([
      "--aibom",
      join(a.dir, "nope.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(missing.exit).toBe(2);
    expect(missing.stderr).toContain("cannot read AI-BOM file");

    const notJson = join(a.dir, "not-json.json");
    await writeFile(notJson, "hello");
    const bad = await runCli(["--aibom", notJson, "--jwks", a.jwksPath]);
    expect(bad.exit).toBe(2);
    expect(bad.stderr).toContain("AI-BOM file is not valid JSON");

    const badSig = join(a.dir, "bad-sig.json");
    await writeFile(badSig, JSON.stringify({ signature: "nope" }));
    const sig = await runCli(["--aibom", badSig, "--jwks", a.jwksPath]);
    expect(sig.exit).toBe(2);
    expect(sig.stderr).toContain('malformed "signature" member');
  });

  it("verifies a hybrid multisignature AI-BOM (exit 0, ADR 0080)", async () => {
    const a = await makeAibomArtifacts("hybrid", true);
    const signers = (a.doc.signature as {
      signers: Array<{ algorithm: string }>;
    }).signers;
    expect(signers.map((s) => s.algorithm)).toEqual([
      "Ed25519",
      "urn:atf:alg:ml-dsa-65",
    ]);
    const r = await runCli(["--aibom", a.aibomPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      content_digest: string | null;
      signature_valid: boolean;
    };
    expect(report.valid).toBe(true);
    expect(report.content_digest).toBe(a.contentDigest);
    expect(report.signature_valid).toBe(true);
  });

  it("fails a hybrid AI-BOM whose PQ signer is tampered (exit 1)", async () => {
    const a = await makeAibomArtifacts("hybrid-tamper", true);
    const tampered = JSON.parse(JSON.stringify(a.doc)) as {
      signature: { signers: Array<{ value: string }> };
    };
    tampered.signature.signers[1].value = Buffer.alloc(3309, 5).toString("base64url");
    const path = join(a.dir, "hybrid-tampered.json");
    await writeFile(path, JSON.stringify(tampered));
    const r = await runCli(["--aibom", path, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("post-quantum signature does not verify");
  });

  it("fails a hybrid AI-BOM when the JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makeAibomArtifacts("hybrid-nokey", true);
    // Strip the AKP entry: a present PQ signer without a PQ key to check it
    // against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli(["--aibom", a.aibomPath, "--jwks", jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("accepts --require-pq on a hybrid AI-BOM (exit 0, ADR 0080)", async () => {
    const a = await makeAibomArtifacts("pq-required", true);
    const r = await runCli([
      "--aibom",
      a.aibomPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails --require-pq on an Ed25519-only AI-BOM (exit 1)", async () => {
    const a = await makeAibomArtifacts("pq-absent");
    const r = await runCli([
      "--aibom",
      a.aibomPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("post-quantum signature required but absent");
  });
});

// ---------------------------------------------------------------------------
// --tsa mode: offline RFC 3161 verification against the
// security-kit OpenSSL fixtures (synthetic CA, deterministic token).
// ---------------------------------------------------------------------------

const TSA_DIR = join(
  import.meta.dir,
  "..",
  "packages",
  "security-kit",
  "test",
  "fixtures",
  "tsa",
);
const TSA_ANCHORS = join(TSA_DIR, "ca.pem");
const TSA_POLICY = "1.2.3.4.99999.1";

/** The fixture token: base64 ContentInfo DER over payload.bin, as the
 * Runtime stores it in AnchorTimestamp.token. */
async function fixtureToken(): Promise<string> {
  const resp = new Uint8Array(
    await readFile(join(TSA_DIR, "resp.der")),
  );
  const raw = parseTimestampResponse(resp).timeStampTokenRaw;
  if (raw === undefined) throw new Error("fixture resp.der carries no token");
  return Buffer.from(raw).toString("base64");
}

/** SHA-256 (hex) over the fixture payload — the imprint the token covers. */
async function fixtureImprintHex(): Promise<string> {
  const payload = await readFile(join(TSA_DIR, "payload.bin"));
  return createHash("sha256").update(payload).digest("hex");
}

interface TsaBundleArtifacts {
  dir: string;
  bundlePath: string;
  jwksPath: string;
}

/** Sign a bundle whose embedded anchor status carries the given RFC 3161
 * tokens over `tipHash` — the shape a TSA-enabled Runtime writes. */
async function makeTsaBundleArtifacts(
  label: string,
  tipHash: string,
  timestamps:
    | { token: string; tsaUrl: string; stampedAt: string }[]
    | undefined,
): Promise<TsaBundleArtifacts> {
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture: evidence key parse failed");
  const bundle = buildEvidenceBundle(fixtureCard(`exec-${label}`), {
    auditAnchor: {
      active: true,
      verified: true,
      latest: {
        uptoId: 5,
        tipHash,
        signature: "sig",
        anchoredAt: "2026-12-14T17:00:00.000Z",
        ...(timestamps !== undefined ? { timestamps } : {}),
      },
    },
    now: () => 1_767_225_600_000,
  });
  const signed = signEvidenceBundle(bundle, key);
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-tsa-"));
  const bundlePath = join(dir, "bundle.json");
  const jwksPath = join(dir, "jwks.json");
  await writeFile(bundlePath, JSON.stringify(signed));
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [{ ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" }],
    }),
  );
  return { dir, bundlePath, jwksPath };
}

describe("atf-verify --tsa", () => {
  it("verifies a fixture token over the bundle's anchor tip hash (exit 0)", async () => {
    const a = await makeTsaBundleArtifacts("ok", await fixtureImprintHex(), [
      {
        token: await fixtureToken(),
        tsaUrl: "https://tsa.example.invalid/timestamp",
        stampedAt: "2026-12-14T17:20:29.000Z",
      },
    ]);
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
      "--tsa-policy",
      TSA_POLICY,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      tsa?: { valid: boolean; tokens: { valid: boolean; tsa_url: string }[] };
    };
    expect(report.valid).toBe(true);
    expect(report.tsa?.valid).toBe(true);
    expect(report.tsa?.tokens.length).toBe(1);
    expect(report.tsa?.tokens[0]?.valid).toBe(true);
    expect(report.tsa?.tokens[0]?.tsa_url).toBe(
      "https://tsa.example.invalid/timestamp",
    );
  });

  it("prints the token verdict in text mode", async () => {
    const a = await makeTsaBundleArtifacts("text", await fixtureImprintHex(), [
      {
        token: await fixtureToken(),
        tsaUrl: "https://tsa.example.invalid/timestamp",
        stampedAt: "2026-12-14T17:20:29.000Z",
      },
    ]);
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("tsa:          VALID (1 token(s))");
    expect(r.stdout).toContain(
      "VALID https://tsa.example.invalid/timestamp genTime 2026-12-14T17:20:29.000Z",
    );
  });

  it("leaves the report byte-identical without --tsa (ADR 0068)", async () => {
    const a = await makeTsaBundleArtifacts("d03", await fixtureImprintHex(), [
      {
        token: await fixtureToken(),
        tsaUrl: "https://tsa.example.invalid/timestamp",
        stampedAt: "2026-12-14T17:20:29.000Z",
      },
    ]);
    const r = await runCli(["--bundle", a.bundlePath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as Record<string, unknown>;
    expect(Object.keys(report)).not.toInclude("tsa");
    expect(r.stdout).not.toContain("tsa:");
  });

  it("fails on a wrong policy OID (exit 1, policy_mismatch)", async () => {
    const a = await makeTsaBundleArtifacts("policy", await fixtureImprintHex(), [
      {
        token: await fixtureToken(),
        tsaUrl: "https://tsa.example.invalid/timestamp",
        stampedAt: "2026-12-14T17:20:29.000Z",
      },
    ]);
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
      "--tsa-policy",
      "1.2.3.4.99999.2",
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      tsa: { valid: boolean; tokens: { valid: boolean; reason?: string }[] };
    };
    expect(report.valid).toBe(false);
    expect(report.tsa.valid).toBe(false);
    expect(report.tsa.tokens[0]?.reason).toBe("policy_mismatch");
  });

  it("fails on a manipulated token (exit 1)", async () => {
    const resp = new Uint8Array(
      await readFile(join(TSA_DIR, "resp-manipulated.der")),
    );
    const raw = parseTimestampResponse(resp).timeStampTokenRaw;
    if (raw === undefined) throw new Error("fixture resp-manipulated.der has no token");
    const a = await makeTsaBundleArtifacts("manip", await fixtureImprintHex(), [
      {
        token: Buffer.from(raw).toString("base64"),
        tsaUrl: "https://tsa.example.invalid/timestamp",
        stampedAt: "2026-12-14T17:20:29.000Z",
      },
    ]);
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      tsa: { valid: boolean; tokens: { valid: boolean; reason?: string }[] };
    };
    expect(report.tsa.valid).toBe(false);
    // The fixture flips a genTime digit inside TSTInfo: the sealed
    // messageDigest no longer matches.
    expect(report.tsa.tokens[0]?.reason).toBe("message_digest_mismatch");
  });

  it("fails when the token covers a different hash (exit 1, imprint_mismatch)", async () => {
    const a = await makeTsaBundleArtifacts("imprint", "f".repeat(64), [
      {
        token: await fixtureToken(),
        tsaUrl: "https://tsa.example.invalid/timestamp",
        stampedAt: "2026-12-14T17:20:29.000Z",
      },
    ]);
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      tsa: { tokens: { reason?: string }[] };
    };
    expect(report.tsa.tokens[0]?.reason).toBe("imprint_mismatch");
  });

  it("fails when --tsa is requested but the artifact carries no tokens (exit 1)", async () => {
    const a = await makeTsaBundleArtifacts("empty", await fixtureImprintHex(), undefined);
    const r = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("carries no timestamp tokens");
  });

  it("verifies anchor tokens against the anchor tip hash (exit 1, imprint)", async () => {
    // A fully valid anchor+token pair would need a chain tip equal to the
    // fixture imprint, which the in-memory chain cannot produce; this proves
    // the anchor path wires the tip hash through as the expected imprint.
    const a = await makeAuditArtifacts("tsa-anchor");
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, a.key);
    const withTokens = {
      ...anchor,
      timestamps: [
        {
          token: await fixtureToken(),
          tsaUrl: "https://tsa.example.invalid/timestamp",
          stampedAt: "2026-12-14T17:20:29.000Z",
        },
      ],
    };
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(withTokens) + "\n");
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      anchor_status: string;
      tsa: { valid: boolean; tokens: { valid: boolean; reason?: string }[] };
    };
    // The anchor signature itself verifies; only the token does not cover this tip.
    expect(report.anchor_status).toBe("valid");
    expect(report.tsa.valid).toBe(false);
    expect(report.tsa.tokens[0]?.reason).toBe("imprint_mismatch");
  });

  it("fails an anchor without tokens when --tsa is set (exit 1)", async () => {
    const a = await makeAuditArtifacts("tsa-anchor-empty");
    const tip = a.records[a.records.length - 1];
    if (tip === undefined) throw new Error("fixture missing tip");
    const anchor = signAuditAnchor(tip, a.key);
    const anchorPath = join(a.dir, "anchors.jsonl");
    await writeFile(anchorPath, JSON.stringify(anchor) + "\n");
    const r = await runCli([
      "--audit-export",
      a.exportPath,
      "--anchor",
      anchorPath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stderr).toContain("carries no timestamp tokens");
  });

  it("checks tree-head tokens in proof mode (exit 1, imprint)", async () => {
    // The fixture token cannot cover a freshly sealed head either; this
    // proves the proof path parses tree_head.timestamps and checks them.
    const a = await makeArtifacts("r-tsa-proof");
    const proof = JSON.parse(await readFile(a.proofPath, "utf8")) as {
      receipt_id: string;
      proof: unknown;
      tree_head: Record<string, unknown>;
    };
    proof.tree_head.timestamps = [
      {
        token_base64: await fixtureToken(),
        tsa_url: "https://tsa.example.invalid/timestamp",
        stamped_at: "2026-12-14T17:20:29.000Z",
      },
    ];
    const proofPath = join(a.dir, "proof-tsa.json");
    await writeFile(proofPath, JSON.stringify(proof));
    const r = await runCli([
      "--receipt",
      a.receiptPath,
      "--jwks",
      a.jwksPath,
      "--proof",
      proofPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      inclusion: { valid: boolean; head_signature_valid: boolean };
      tsa: { valid: boolean; tokens: { reason?: string }[] };
    };
    // Inclusion itself stays valid — only the stamp does not match the head.
    expect(report.inclusion.valid).toBe(true);
    expect(report.inclusion.head_signature_valid).toBe(true);
    expect(report.tsa.valid).toBe(false);
    expect(report.tsa.tokens[0]?.reason).toBe("imprint_mismatch");
  });

  it("rejects bad --tsa flag combinations (exit 2)", async () => {
    const a = await makeTsaBundleArtifacts("usage", "a".repeat(64), undefined);

    const noAnchors = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
    ]);
    expect(noAnchors.exit).toBe(2);
    expect(noAnchors.stderr).toContain("--tsa needs --tsa-anchors");

    const anchorsOnly = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa-anchors",
      TSA_ANCHORS,
    ]);
    expect(anchorsOnly.exit).toBe(2);
    expect(anchorsOnly.stderr).toContain("--tsa-anchors is only valid with --tsa");

    const policyOnly = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa-policy",
      TSA_POLICY,
    ]);
    expect(policyOnly.exit).toBe(2);
    expect(policyOnly.stderr).toContain("--tsa-policy is only valid with --tsa");

    const receiptNoProof = await makeArtifacts("r-tsa-usage");
    const rp = await runCli([
      "--receipt",
      receiptNoProof.receiptPath,
      "--jwks",
      receiptNoProof.jwksPath,
      "--tsa",
      "--tsa-anchors",
      TSA_ANCHORS,
    ]);
    expect(rp.exit).toBe(2);
    expect(rp.stderr).toContain("--tsa is only valid with");

    const missingAnchors = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      join(a.dir, "nope.pem"),
    ]);
    expect(missingAnchors.exit).toBe(2);
    expect(missingAnchors.stderr).toContain("cannot read TSA anchor file");

    const notPem = join(a.dir, "not-pem.pem");
    await writeFile(notPem, "hello");
    const badPem = await runCli([
      "--bundle",
      a.bundlePath,
      "--jwks",
      a.jwksPath,
      "--tsa",
      "--tsa-anchors",
      notPem,
    ]);
    expect(badPem.exit).toBe(2);
    expect(badPem.stderr).toContain("holds no PEM certificate");
  });
});

// ---------------------------------------------------------------------------
// --reference-pack (ADR 0074)
// ---------------------------------------------------------------------------

interface PackArtifacts {
  dir: string;
  jwksPath: string;
  kid: string;
  contentDigest: string;
}

/**
 * Build a signed reference pack in a temp dir: three present parts, one part
 * the deployment did not serve (`missing: true`), a signed manifest and a
 * JWKS holding the collecting key. `postureScore` defaults to 95.
 */
async function makePackArtifacts(
  label: string,
  opts: { postureScore?: number; pq?: boolean } = {},
): Promise<PackArtifacts> {
  const dir = await mkdtemp(join(tmpdir(), `atf-verify-pack-${label}-`));
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (opts.pq && pqKey === undefined)
    throw new Error("fixture PQ signing key missing");
  const postureScore = opts.postureScore ?? 95;
  const parts: Record<string, string> = {
    "posture.json": JSON.stringify({ score: postureScore, checks: [] }),
    "dossier.json": JSON.stringify({ generated_at: "2026-12-14T10:00:00.000Z" }),
    "version.json": JSON.stringify({ version: "9.9.9" }),
  };
  const manifest = signReferencePackManifest(
    buildReferencePackManifest({
      createdAt: "2026-12-14T10:00:00.000Z",
      atfVersion: "9.9.9",
      postureScore,
      criticalFailures: [],
      files: [
        ...Object.entries(parts).map(([name, body]) => ({ name, bytes: body })),
        // Honest absence (ADR 0074 decision 1): reported, never required.
        { name: "aibom-gone.json", missing: true },
      ],
    }),
    key,
    opts.pq ? pqKey : undefined,
  );
  for (const [name, body] of Object.entries(parts)) {
    await writeFile(join(dir, name), body);
  }
  await writeFile(join(dir, "manifest.json"), JSON.stringify(manifest));
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" },
        ...(opts.pq && pqKey !== undefined
          ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }]
          : []),
      ],
    }),
  );
  return {
    dir,
    jwksPath,
    kid: key.kid,
    contentDigest: referencePackContentDigest(manifest),
  };
}

describe("atf-verify --reference-pack", () => {
  it("verifies a valid signed pack (exit 0)", async () => {
    const a = await makePackArtifacts("ok");
    const r = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      atf_version: string;
      content_digest: string;
      posture_score: number;
      min_score: number;
      files_present: number;
      files_missing: number;
      hash_mismatches: string[];
      absent_files: string[];
      kid: string;
      signature_valid: boolean;
      errors: string[];
    };
    expect(report.valid).toBe(true);
    expect(report.mode).toBe("reference-pack");
    expect(report.atf_version).toBe("9.9.9");
    expect(report.content_digest).toBe(a.contentDigest);
    expect(report.posture_score).toBe(95);
    expect(report.min_score).toBe(0);
    expect(report.files_present).toBe(3);
    expect(report.files_missing).toBe(1);
    expect(report.hash_mismatches).toEqual([]);
    expect(report.absent_files).toEqual([]);
    expect(report.kid).toBe(a.kid);
    expect(report.signature_valid).toBe(true);
    expect(report.errors).toEqual([]);
  });

  it("prints a human-readable report", async () => {
    const a = await makePackArtifacts("text");
    const r = await runCli(["--reference-pack", a.dir, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
    expect(r.stdout).toContain("3 present, 1 missing");
  });

  it("fails on a tampered file (exit 1)", async () => {
    const a = await makePackArtifacts("tamper");
    await writeFile(join(a.dir, "posture.json"), '{"score":0,"checks":[]}');
    const r = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      signature_valid: boolean;
      hash_mismatches: string[];
      errors: string[];
    };
    expect(report.valid).toBe(false);
    // The manifest itself is untouched — only the file hash fails.
    expect(report.signature_valid).toBe(true);
    expect(report.hash_mismatches).toEqual(["posture.json"]);
    expect(report.errors.join(" ")).toContain("file hash mismatch for posture.json");
  });

  it("fails when a hashed file is absent from disk (exit 1)", async () => {
    const a = await makePackArtifacts("absent");
    await unlink(join(a.dir, "dossier.json"));
    const r = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      absent_files: string[];
      errors: string[];
    };
    expect(report.valid).toBe(false);
    expect(report.absent_files).toEqual(["dossier.json"]);
    expect(report.errors.join(" ")).toContain(
      "file listed in the manifest is absent: dossier.json",
    );
  });

  it("fails when the JWKS holds a different key (exit 1)", async () => {
    const a = await makePackArtifacts("wrong-key");
    const other = parseEvidenceSigningKey(Buffer.alloc(32, 9).toString("base64"));
    if (other === undefined) throw new Error("fixture signing key missing");
    // Same kid, different key material: the kid lookup succeeds and the
    // signature check is what fails (a JWKS without the kid would be a
    // usage error, not a verification failure).
    const otherJwks = join(a.dir, "other-jwks.json");
    await writeFile(
      otherJwks,
      JSON.stringify({
        keys: [{ ...other.jwk, kid: a.kid, alg: "EdDSA", use: "sig" }],
      }),
    );
    const r = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      otherJwks,
      "--json",
    ]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      signature_valid: boolean;
      errors: string[];
    };
    expect(report.valid).toBe(false);
    expect(report.signature_valid).toBe(false);
    expect(report.errors.join(" ")).toContain(
      "signature does not verify against this key",
    );
  });

  it("accepts --require-pq on a hybrid pack (exit 0, ADR 0080)", async () => {
    const a = await makePackArtifacts("pq", { pq: true });
    const r = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails --require-pq on an Ed25519-only pack (exit 1)", async () => {
    const a = await makePackArtifacts("pq-absent");
    const r = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("post-quantum signature required but absent");
  });

  it("fails a hybrid pack whose JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makePackArtifacts("pq-nokey", { pq: true });
    // Strip the AKP entry: a present PQ signature without a PQ key to check
    // it against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli(["--reference-pack", a.dir, "--jwks", jwksPath]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("enforces --min-score (below fails, at the score passes)", async () => {
    const a = await makePackArtifacts("score");
    const below = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--min-score",
      "96",
      "--json",
    ]);
    expect(below.exit).toBe(1);
    const report = JSON.parse(below.stdout) as {
      valid: boolean;
      signature_valid: boolean;
      min_score: number;
      errors: string[];
    };
    expect(report.valid).toBe(false);
    // The pack itself is intact — only the threshold is missed.
    expect(report.signature_valid).toBe(true);
    expect(report.min_score).toBe(96);
    expect(report.errors.join(" ")).toContain(
      "posture score 95 is below the required minimum 96",
    );
    const at = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--min-score",
      "95",
    ]);
    expect(at.exit).toBe(0);
    expect(at.stdout).toContain("RESULT: VALID");
  });

  it("rejects usage errors (exit 2)", async () => {
    const a = await makePackArtifacts("usage");
    const noManifest = await runCli([
      "--reference-pack",
      join(a.dir, "nope"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(noManifest.exit).toBe(2);
    expect(noManifest.stderr).toContain("cannot read reference pack manifest");

    const notJson = join(a.dir, "broken-pack");
    // Bun.write creates the parent directory.
    await Bun.write(`${notJson}/manifest.json`, "not json");
    const badJson = await runCli([
      "--reference-pack",
      notJson,
      "--jwks",
      a.jwksPath,
    ]);
    expect(badJson.exit).toBe(2);
    expect(badJson.stderr).toContain("not valid JSON");

    const strayMinScore = await runCli([
      "--receipt",
      "/nope/r.json",
      "--jwks",
      a.jwksPath,
      "--min-score",
      "90",
    ]);
    expect(strayMinScore.exit).toBe(2);
    expect(strayMinScore.stderr).toContain(
      "--min-score is only valid with --reference-pack",
    );

    const badMinScore = await runCli([
      "--reference-pack",
      a.dir,
      "--jwks",
      a.jwksPath,
      "--min-score",
      "101",
    ]);
    expect(badMinScore.exit).toBe(2);
    expect(badMinScore.stderr).toContain(
      "--min-score must be a number between 0 and 100",
    );
  });
});

// --- atf-verify --oscal (WS24-T11, ADR 0078 decision 6) --------------------

async function makeOscalArtifacts(
  label: string,
  pq = false,
): Promise<{
  dir: string;
  docPath: string;
  sigPath: string;
  jwksPath: string;
  documentJson: string;
}> {
  const dir = await mkdtemp(join(tmpdir(), "atf-verify-oscal-"));
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("fixture signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pq && pqKey === undefined)
    throw new Error("fixture PQ signing key missing");
  // A minimal OSCAL catalog-shaped document (the CLI does not schema-check
  // the document itself — the export tests do that against the official
  // schemas; here the detached signature is what matters).
  const documentJson = JSON.stringify({
    catalog: {
      uuid: atfOscalUuid(`atf:catalog:test-${label}`),
      metadata: {
        title: `test catalog ${label}`,
        "last-modified": "2026-12-19T10:00:00Z",
        version: "1.0.0",
        "oscal-version": "1.2.3",
      },
      controls: [],
    },
  });
  const docPath = join(dir, "catalog.json");
  await writeFile(docPath, documentJson);
  const signature = signOscalDocument(key, documentJson, pq ? pqKey : undefined);
  const sigPath = join(dir, "catalog.json.sig.json");
  await writeFile(sigPath, serializeOscalSignatureFile(signature));
  const jwksPath = join(dir, "jwks.json");
  await writeFile(
    jwksPath,
    JSON.stringify({
      keys: [
        { ...key.jwk, kid: key.kid, alg: "EdDSA", use: "sig" },
        ...(pq && pqKey !== undefined
          ? [{ ...pqKey.jwk, kid: pqKey.kid, use: "sig" }]
          : []),
      ],
    }),
  );
  return { dir, docPath, sigPath, jwksPath, documentJson };
}

describe("atf-verify --oscal", () => {
  it("verifies a genuine document against its sibling .sig.json (exit 0)", async () => {
    const a = await makeOscalArtifacts("ok");
    // Default sibling discovery: no --sig given.
    const r = await runCli(["--oscal", a.docPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(0);
    const report = JSON.parse(r.stdout) as {
      valid: boolean;
      mode: string;
      model: string;
      uuid: string;
      document_version: string;
      signature_valid: boolean;
      signature_file: string;
    };
    expect(report).toMatchObject({
      valid: true,
      mode: "oscal",
      model: "catalog",
      uuid: atfOscalUuid("atf:catalog:test-ok"),
      document_version: "1.0.0",
      signature_valid: true,
      signature_file: `${a.docPath}.sig.json`,
    });
    const text = await runCli(["--oscal", a.docPath, "--sig", a.sigPath, "--jwks", a.jwksPath]);
    expect(text.stdout).toContain("RESULT: VALID");
  });

  it("fails when a byte of the document changed after signing (exit 1)", async () => {
    const a = await makeOscalArtifacts("tampered");
    const tammed = a.documentJson.replace("test catalog tampered", "test catalog evil");
    const path = join(a.dir, "tampered.json");
    await writeFile(path, tammed);
    const r = await runCli(["--oscal", path, "--sig", a.sigPath, "--jwks", a.jwksPath, "--json"]);
    expect(r.exit).toBe(1);
    const report = JSON.parse(r.stdout) as { valid: boolean; signature_valid: boolean; errors: string[] };
    expect(report).toMatchObject({ valid: false, signature_valid: false });
    expect(report.errors.join(" ")).toContain("signature does not verify against this key");
  });

  it("fails when the signature was made by a different key (exit 1)", async () => {
    const a = await makeOscalArtifacts("wrong-key");
    const other = parseEvidenceSigningKey(Buffer.alloc(32, 9).toString("base64"));
    if (other === undefined) throw new Error("other signing key missing");
    const jwksPath = join(a.dir, "other-jwks.json");
    await writeFile(
      jwksPath,
      JSON.stringify({ keys: [{ ...other.jwk, kid: other.kid, alg: "EdDSA", use: "sig" }] }),
    );
    // Without --kid the kid recorded in the signature selects no key here
    // (input error, exit 2); with --kid the foreign key is selected and the
    // signature itself fails (exit 1).
    const noMatch = await runCli([
      "--oscal",
      a.docPath,
      "--sig",
      a.sigPath,
      "--jwks",
      jwksPath,
    ]);
    expect(noMatch.exit).toBe(2);
    expect(noMatch.stderr).toContain("no JWKS key with kid");
    const r = await runCli([
      "--oscal",
      a.docPath,
      "--sig",
      a.sigPath,
      "--jwks",
      jwksPath,
      "--kid",
      other.kid,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("accepts --require-pq on a hybrid document (exit 0, ADR 0080)", async () => {
    const a = await makeOscalArtifacts("pq", true);
    const r = await runCli([
      "--oscal",
      a.docPath,
      "--sig",
      a.sigPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(0);
    expect(r.stdout).toContain("RESULT: VALID");
  });

  it("fails --require-pq on an Ed25519-only document (exit 1)", async () => {
    const a = await makeOscalArtifacts("pq-absent");
    const r = await runCli([
      "--oscal",
      a.docPath,
      "--sig",
      a.sigPath,
      "--jwks",
      a.jwksPath,
      "--require-pq",
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
    expect(r.stderr).toContain("signature does not verify against this key");
  });

  it("fails a hybrid document whose JWKS lacks the PQ key (exit 1)", async () => {
    const a = await makeOscalArtifacts("pq-nokey", true);
    // Strip the AKP entry: a present PQ signature without a PQ key to check
    // it against is an error, never a downgrade to Ed25519-only.
    const jwks = JSON.parse(await readFile(a.jwksPath, "utf8")) as {
      keys: Array<{ kty?: string }>;
    };
    jwks.keys = jwks.keys.filter((k) => k.kty !== "AKP");
    const jwksPath = join(a.dir, "jwks-no-akp.json");
    await writeFile(jwksPath, JSON.stringify(jwks));
    const r = await runCli([
      "--oscal",
      a.docPath,
      "--sig",
      a.sigPath,
      "--jwks",
      jwksPath,
    ]);
    expect(r.exit).toBe(1);
    expect(r.stdout).toContain("RESULT: INVALID");
  });

  it("rejects a missing signature file or unknown model as input errors (exit 2)", async () => {
    const a = await makeOscalArtifacts("inputs");
    const missing = await runCli([
      "--oscal",
      a.docPath,
      "--sig",
      join(a.dir, "absent.json.sig.json"),
      "--jwks",
      a.jwksPath,
    ]);
    expect(missing.exit).toBe(2);
    expect(missing.stderr).toContain("cannot read OSCAL signature file");

    const notOscal = join(a.dir, "not-oscal.json");
    await writeFile(notOscal, JSON.stringify({ something: { uuid: "x" } }));
    const r = await runCli(["--oscal", notOscal, "--sig", a.sigPath, "--jwks", a.jwksPath]);
    expect(r.exit).toBe(2);
    expect(r.stderr).toContain("none of the top-level models");

    const badSig = join(a.dir, "bad.sig.json");
    await writeFile(badSig, JSON.stringify({ algorithm: "RSA", value: "!!!" }));
    const r2 = await runCli(["--oscal", a.docPath, "--sig", badSig, "--jwks", a.jwksPath]);
    expect(r2.exit).toBe(2);
    expect(r2.stderr).toContain("not a detached Ed25519 signature");
  });

  it("rejects --sig without --oscal and --oscal combined with another mode (exit 2)", async () => {
    const a = await makeOscalArtifacts("usage");
    const stray = await runCli([
      "--receipt",
      a.docPath,
      "--sig",
      a.sigPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(stray.exit).toBe(2);
    expect(stray.stderr).toContain("--sig is only valid with --oscal");
    const combined = await runCli([
      "--oscal",
      a.docPath,
      "--receipt",
      a.docPath,
      "--jwks",
      a.jwksPath,
    ]);
    expect(combined.exit).toBe(2);
    expect(combined.stderr).toContain("cannot be combined");
  });
});
