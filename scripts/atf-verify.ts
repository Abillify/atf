#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * atf-verify — offline verification of ATF Decision_Receipts (Req 15.5).
 *
 * Checks, without contacting the issuing Runtime, that
 *
 *   1. the receipt's COSE_Sign1 (Ed25519) signature verifies against a key
 *      from a JWKS (URL or local file, selected by `kid`),
 *   2. with --proof, that the receipt is included in the RFC 6962 Merkle
 *      tree covered by the signed tree head (SCITT-style audit anchor), and
 *   3. with --check-evidence, that every evidence hash in the receipt's
 *      grounding attestation is reproduced by a passage text supplied in a
 *      local JSON file (sha256 hex -> text). Receipts issued before the
 *      grounding field, or without one, carry nothing to check.
 *   4. with --check-sources, that every source hash in the receipt's
 *      information_flow attestation is reproduced by a source ref supplied
 *      in a local JSON file (sha256 hex -> ref). Receipts issued before the
 *      information_flow field, or without one, carry nothing to check.
 *   5. when the receipt attests a research, that the list of documents in
 *      the receipt file ("disclosure") is the list that was sealed.
 *   6. when an approval seals its effective approver rule (ADR 0060), that
 *      the sealed per-approver votes actually satisfy that quorum: the same
 *      pure evaluation the Runtime applied (deny-wins, one vote per
 *      principal, requester exclusion, scope) is re-run on the sealed
 *      evidence. Identities are salted commitments; equality and dedup
 *      survive them, so the re-check needs no disclosure. Receipts from
 *      before per-tool rules seal no rule and carry nothing to check.
 *
 * Inputs are the files a holder downloads from the Runtime:
 *
 *   GET /v1/receipts/{id}         -> receipt file (JSON with "cose_base64",
 *                                    or raw COSE_Sign1 bytes)
 *   GET /v1/receipts/{id}/scitt   -> receipt file, as a Transparent Statement
 *                                    of RFC 9943; holds the proof as well
 *   GET /v1/receipts/{id}/proof   -> proof file (JSON with "proof" and
 *                                    "tree_head")
 *   GET /.well-known/atf-receipt-jwks.json -> JWKS (URL or saved file)
 *
 * Modes (exactly one is required):
 *
 *   --receipt <file>  Decision_Receipt verification (checks 1 and 2 above).
 *   --bundle <file>   Signed Evidence Bundle (the JSON envelope with
 *                     "bundle", "contentHash", "signature" and "kid"): the
 *                     content hash and the Ed25519 signature are verified
 *                     offline against the key from the JWKS.
 *   --erasure-receipt <file>
 *                     Signed erasure receipt envelope ({"typ", "alg", "kid",
 *                     "payload", "signature"}): the Ed25519 signature over
 *                     the canonical JSON payload is verified offline against
 *                     the key from the JWKS and the payload is schema-checked.
 *   --release-receipt <file>
 *                     Signed flow release receipt (JSON with "type":
 *                     "atf.flow-release-receipt" and a "signature" object):
 *                     the Ed25519 signature over the canonical JSON receipt
 *                     (without the signature field) is verified offline
 *                     against the key from the JWKS and the document is
 *                     schema-checked.
 *   --policy-proof <file>
 *                     Signed policy proof (JSON with "type":
 *                     "atf.policy-proof", written by
 *                     "policy prove --signing-key-file"): the Ed25519
 *                     signature over the canonical JSON report without its
 *                     "signature" field is verified offline, the document
 *                     is schema-checked, and the exit code is 0 only when
 *                     the verdict is "holds".
 *   --audit-export <file>
 *                     Audit-log export (JSONL from
 *                     GET /monitoring/audit/export?format=jsonl): the hash
 *                     chain is re-verified offline. With --anchor, anchors
 *                     written by the AUDIT_ANCHOR_FILE writer are verified
 *                     against the Ed25519 key from the JWKS.
 *   --tsa             With --anchor (audit export), --bundle or --proof
 *                     (receipt): additionally verify every RFC 3161 timestamp
 *                     token the artifact carries, offline, against the trust
 *                     anchors in --tsa-anchors. Fail-closed: every token must
 *                     verify, and an artifact without tokens fails the check.
 *                     Without --tsa nothing about the output changes (ADR 0068).
 *   --require-pq      With a hybrid-capable artifact mode (bundle, erasure
 *                     receipt, release receipt, anchored audit export, AI-BOM,
 *                     reference pack, IFC proof, OSCAL): demand a valid
 *                     ML-DSA-65 entry in the hybrid envelope (ADR 0080).
 *                     Without it, hybrid artifacts still verify on their
 *                     Ed25519 signature; a present-but-broken post-quantum
 *                     signature always fails.
 *   --aibom <file>    Signed flow AI-BOM (CycloneDX 1.6, the body of
 *                     GET /admin/flows/{id}/aibom): the Ed25519 signature over
 *                     the canonical JSON document without its "signature"
 *                     member is verified offline, the document is schema-checked,
 *                     and its stable content digest (ADR-0069 D6) is reported.
 *                     With --receipt, the digest is additionally checked against
 *                     the aibom_digest bound into that receipt.
 *   --ifc-proof <file>
 *                     Signed static information-flow proof (JSON with
 *                     "schema": "atf.ifc-proof/1", written by
 *                     "flows prove-flow --signing-key-file", ADR 0077): the
 *                     Ed25519 signature over the canonical JSON document
 *                     without its "signature" member is verified offline, the
 *                     document is schema-checked, and the exit code is 0 only
 *                     when the verdict is "holds". With --flow-digest, the
 *                     proof is additionally bound to that flow revision.
 *   --oscal <file>    OSCAL 1.x document (ADR 0078 decision 6): the Ed25519
 *                     signature over the canonical JSON of the document is
 *                     verified offline against the detached signature file
 *                     given by --sig (default: <file>.sig.json). The
 *                     signature never rides inside the document, keeping the
 *                     OSCAL file schema-valid for third-party tooling.
 *   --c2pa <image>    Image carrying C2PA content credentials (PNG/JPEG/WebP):
 *                     the pinned `c2patool` reference implementation validates
 *                     the manifest and the asset's integrity (ADR-0071), and
 *                     the manifest must carry the `io.atf.receipt` assertion
 *                     linking the asset to a Decision_Receipt. With --receipt
 *                     (and --jwks), the linked receipt id and response hash are
 *                     checked against that receipt's COSE-verified payload.
 *
 * Usage:
 *   atf-verify --receipt <file> --jwks <url|file> [--proof <file>]
 *              [--check-evidence <file>] [--check-sources <file>]
 *              [--tsa --tsa-anchors <file>] [--kid <kid>] [--json] [--help]
 *   atf-verify --bundle <file> --jwks <url|file] [--tsa --tsa-anchors <file>]
 *              [--kid <kid>] [--json] [--help]
 *   atf-verify --erasure-receipt <file> --jwks <url|file> [--kid <kid>]
 *              [--json] [--help]
 *   atf-verify --release-receipt <file> --jwks <url|file> [--kid <kid>]
 *              [--json] [--help]
 *   atf-verify --audit-export <file> [--anchor <file>] [--jwks <url|file>]
 *              [--tsa --tsa-anchors <file>] [--kid <kid>] [--json] [--help]
 *   atf-verify --aibom <file> --jwks <url|file> [--receipt <file>]
 *              [--kid <kid>] [--json] [--help]
 *   atf-verify --c2pa <image> [--manifest <store>] [--receipt <file>
 *              --jwks <url|file>] [--json] [--help]
 *
 * Exit codes: 0 = everything verified, 1 = verification failed,
 * 2 = usage or input error.
 *
 * A compiled standalone binary can be built with:
 *   bun run atf-verify:build
 */

import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { canonicalJson } from "../packages/canonical-json/src/index.ts";
import {
  COSE_ALG_EDDSA,
  cborDecodeSign1,
  coseSign1Verify,
  decodeProtectedHeader,
  jwkToEd25519RawKey,
} from "../packages/security-kit/src/cose/index.ts";
import {
  cborDecode,
  type CborValue,
} from "../packages/security-kit/src/cbor/index.ts";
import { base64UrlDecode } from "../packages/security-kit/src/base64url.ts";
import {
  type InclusionProofResult,
  treeHeadStampHash,
  verifyWitnessedTreeHead,
  verifyReceiptInclusion,
} from "../apps/runtime/src/receipts/transparency-log.ts";
import {
  type LogReceiptCheck,
  openStatement,
  verifyLogReceipt,
} from "../apps/runtime/src/receipts/scitt.ts";
import {
  RECEIPT_COMMITMENT,
  receiptCommitment,
} from "../apps/runtime/src/receipts/commitments.ts";
import {
  type ApprovalRequester,
  type ApprovalVote,
  evaluateQuorum,
} from "../apps/runtime/src/graph/approver-quorum.ts";
import type { EffectiveApproverRule } from "../apps/runtime/src/graph/approver-rule.ts";
import {
  type SignedEvidenceBundle,
  verifyEvidenceBundle,
} from "../apps/runtime/src/observability/evidence-bundle.ts";
import {
  createHash,
  createPublicKey,
  verify as ed25519Verify,
} from "node:crypto";
import {
  MLDSA65_ALG,
  verifyEvidencePqBytes,
  verifyHybrid,
  type EvidenceSignature,
} from "../apps/runtime/src/observability/evidence-key-pq.ts";
import type { ErasureReceiptEnvelope } from "../apps/runtime/src/compliance/erasure-receipt.ts";
import {
  ERASURE_RECEIPT_TYPE,
  ErasureReceiptPayloadSchema,
  canonicalizeJson,
} from "../packages/erasure-contract/src/receipt.ts";
import {
  type AuditChainAnchor,
  type AuditRecord,
  verifyAuditAnchor,
  verifyAuditChain,
} from "../apps/runtime/src/observability/audit-log.ts";
import { verifyTsaToken } from "../packages/security-kit/src/tsa/verify.ts";
import {
  type FlowReleaseReceipt,
  FlowReleaseReceiptSchema,
  RELEASE_RECEIPT_TYPE,
  releaseReceiptSigningBytes,
  verifyReleaseReceiptSignature,
} from "../apps/runtime/src/eval/flow-release.ts";
import {
  type SignedPolicyProof,
  PolicyProofSchema,
  POLICY_PROOF_TYPE,
  policyProofSigningBytes,
} from "../apps/runtime/src/policy/policy-prove.ts";
import {
  citationImpactSigningBytes,
  type CitationImpactReport,
} from "../apps/runtime/src/compliance/citation-impact.ts";
import {
  AIBOM_PQ_ALGORITHM,
  aibomContentDigest,
  aibomSigningBytes,
  FlowAibomSchema,
} from "../apps/runtime/src/compliance/aibom.ts";
import {
  referencePackContentDigest,
  referencePackSigningBytes,
  ReferencePackManifestSchema,
  verifyReferencePackSignature,
} from "../apps/runtime/src/compliance/reference-pack.ts";
import {
  IfcProofSchema,
  IFC_PROOF_SCHEMA_ID,
  type IfcProof,
} from "../apps/runtime/src/compliance/ifc/analyze.ts";
import {
  ifcProofContentDigest,
  ifcProofSigningBytes,
  verifyIfcProofSignature,
} from "../apps/runtime/src/compliance/ifc/sign.ts";
import {
  isOscalDetachedSignature,
  oscalSignatureFileName,
  verifyOscalDocumentSignature,
  type OscalDetachedSignature,
} from "../apps/runtime/src/compliance/oscal/sign.ts";
import { ATF_RECEIPT_ASSERTION_LABEL } from "../apps/runtime/src/compliance/c2pa-manifest.ts";
import { decodeReceiptPayload } from "../apps/runtime/src/receipts/receipt-builder.ts";

const EXIT_VALID = 0;
const EXIT_INVALID = 1;
const EXIT_USAGE = 2;

const USAGE = `atf-verify — offline verification of ATF artifacts

Usage:
  atf-verify --receipt <file> --jwks <url|file> [options]
  atf-verify --bundle <file> --jwks <url|file> [options]
  atf-verify --erasure-receipt <file> --jwks <url|file> [options]
  atf-verify --release-receipt <file> --jwks <url|file> [options]
  atf-verify --citation-impact <file> --jwks <url|file> [options]
  atf-verify --policy-proof <file> --jwks <url|file> [options]
  atf-verify --audit-export <file> [--anchor <file>] [--jwks <url|file>]
             [options]
  atf-verify --aibom <file> --jwks <url|file> [--receipt <file>] [options]
  atf-verify --reference-pack <dir> --jwks <url|file> [--min-score <n>]
             [options]
  atf-verify --ifc-proof <file> --jwks <url|file> [--flow-digest <d>]
             [options]
  atf-verify --oscal <file> [--sig <file>] --jwks <url|file> [options]
  atf-verify --c2pa <image> [--manifest <store>] [--receipt <file>
             --jwks <url|file>] [options]

Modes (exactly one is required):
  --receipt <file>  Decision_Receipt: JSON response from GET /v1/receipts/{id}
                    ({"cose_base64": ...}) or raw COSE_Sign1 bytes, or the
                    Transparent Statement (RFC 9943) from
                    GET /v1/receipts/{id}/scitt, which holds its inclusion
                    proof.
  --bundle <file>   Signed Evidence Bundle JSON (the envelope with "bundle",
                    "contentHash", "signature" and "kid") as downloaded from
                    the Runtime.
  --erasure-receipt <file>
                    Signed erasure receipt JSON (the envelope with "typ",
                    "alg", "kid", "payload" and "signature"): the Ed25519
                    signature over the canonical JSON payload is verified
                    offline and the payload is schema-checked.
  --release-receipt <file>
                    Signed flow release receipt JSON ("type":
                    "atf.flow-release-receipt", written by
                    "atf flows release --signing-key-file"): the Ed25519
                    signature over the canonical JSON receipt without its
                    "signature" field is verified offline and the document
                    is schema-checked.
  --citation-impact <file>
                    Citation impact report JSON (the body of
                    GET /monitoring/citation-impact): the Ed25519 signature
                    over the canonical JSON report without its "signature"
                    field is verified offline, same envelope mode as the
                    release receipt. An unsigned report is rejected.
  --audit-export <file>
                    Audit-log export in JSON Lines format (the body of
                    GET /monitoring/audit/export?format=jsonl, one compact
                    JSON AuditRecord per line). The hash chain is recomputed
                    offline; the report lists the line count, the first and
                    last record id and the number of rows that only verify
                    under the legacy hash form.
  --aibom <file>      Signed flow AI-BOM JSON (CycloneDX 1.6, the body of
                    GET /admin/flows/{id}/aibom or "atf flows aibom
                    --signing-key-file"): the Ed25519 signature over the
                    canonical JSON document without its "signature" member is
                    verified offline and the document is schema-checked. The
                    stable content digest (signature- and timestamp-
                    independent, ADR-0069 D6) is reported; combine with
                    --receipt to check it against the aibom_digest a Decision_-
                    Receipt carries. An unsigned AI-BOM is rejected.
  --reference-pack <dir>
                    Reference evidence pack directory written by
                    "bun run reference:pack" (ADR 0074): the Ed25519 signature
                    over the canonical JSON manifest.json without its
                    "signature" member is verified offline, every file listed
                    in the manifest is re-hashed and compared, and the
                    postureScore must reach --min-score. Parts the manifest
                    records as missing are reported but not required on disk.
  --ifc-proof <file>  Signed static information-flow proof (JSON with
                    "schema": "atf.ifc-proof/1", written by "atf flows
                    prove-flow --signing-key-file", ADR 0077): the Ed25519
                    signature over the canonical JSON document without its
                    "signature" member is verified offline and the document
                    is schema-checked. The exit code is 0 only when the
                    verdict is "holds". Combine with --flow-digest to bind
                    the proof to a specific flow revision. An unsigned proof
                    is rejected.
  --oscal <file>      OSCAL 1.x document (catalog, component-definition or
                    assessment-results, ADR 0078 decision 6): the Ed25519
                    signature over the canonical JSON of the document is
                    verified offline against the detached signature file
                    given by --sig (default: <file>.sig.json, the sibling
                    written by the OSCAL export). The signature never rides
                    inside the document, so the OSCAL file stays schema-valid
                    against the official schema. A missing or unreadable
                    signature file is an input error (exit 2); a signature
                    that does not verify fails (exit 1).
  --c2pa <image>      Image with C2PA content credentials (PNG/JPEG/WebP, as
                    marked by the Runtime with C2PA_MODE=embed; with
                    --manifest, the unmodified asset plus the external
                    .c2pa store of C2PA_MODE=store): the pinned c2patool
                    reference implementation validates the manifest and the
                    asset integrity (ADR-0071). The manifest must carry the
                    io.atf.receipt assertion; an asset without a claim, an
                    altered asset (assertion.dataHash.mismatch) or a manifest
                    without the assertion is rejected. Combine with --receipt
                    and --jwks to check the linked receipt id and response
                    hash against that receipt's COSE-verified payload. An
                    untrusted signing credential (private CA) is reported but
                    does not fail verification; trust lists are a deployment
                    concern (docs/runbooks/c2pa-certificates.md).

Options:
  --jwks <url|file> JWKS used to verify the signature (http(s) URL or local
                    file). Required except for --audit-export without
                    --anchor.
  --anchor <file>   Audit chain anchor file written by the
                    AUDIT_ANCHOR_FILE writer (JSON Lines of anchors). The
                    newest anchor is verified against the record with the
                    same id in the export and the Ed25519 key from the JWKS.
                    --audit-export mode only.
  --proof <file>    Inclusion proof from GET /v1/receipts/{id}/proof (JSON).
                    Receipt mode only. When given, the Merkle inclusion and
                    the signed tree head are verified too.
  --witness <file>  State file of an atf-witness: the proof must be for the tree
                    head that witness signed. Needs --proof and
                    --witness-jwks <url|file>, the witness's public key.
  --check-evidence <file>
                    Evidence file for the grounding attestation (receipt mode
                    only): a JSON object mapping the sha256 hex of each
                    passage text to that text. Every evidence_hash sealed in
                    the receipt's grounding must appear as a key and the
                    file's text must hash to it. A receipt without a
                    grounding attestation fails this check.
  --check-sources <file>
                    Source file for the information_flow attestation (receipt
                    mode only): a JSON object mapping the sha256 hex of each
                    provenance source ref to that ref. Every sources_hash
                    sealed in the receipt's information_flow must appear as a
                    key and the file's ref must hash to it. A receipt without
                    an information_flow attestation fails this check.
  --manifest <file> External C2PA manifest store (the .c2pa file of
                    C2PA_MODE=store). --c2pa mode only.
  --kid <kid>       Override the key id selected from the JWKS (default: the
                    kid in the artifact).
  --min-score <n>   Minimum postureScore a reference pack must reach
                    (default 0; the reference run uses 90 per ADR 0074).
                    --reference-pack mode only.
  --flow-digest <d> Required flow digest the --ifc-proof document must carry
                    (binds the proof to one flow revision, ADR 0077).
                    --ifc-proof mode only.
  --sig <file>      Detached signature file for --oscal (default:
                    <file>.sig.json next to the document). --oscal mode only.
  --require-pq      Demand a valid ML-DSA-65 signature in the artifact's
                    hybrid envelope (ADR 0080). Without it, a hybrid
                    artifact still verifies on its Ed25519 signature (a
                    present-but-broken post-quantum signature always fails,
                    never a downgrade). With it, an artifact signed Ed25519
                    only fails as "post-quantum signature required but
                    absent". Valid with --bundle, --erasure-receipt,
                    --release-receipt, --anchor (and --audit-export),
                    --aibom, --reference-pack, --ifc-proof and --oscal; a
                    usage error elsewhere.
  --tsa             Verify the artifact's RFC 3161 timestamp tokens offline
                    (ADR 0068). Needs --tsa-anchors, and one of: --anchor
                    (with --audit-export; the newest anchor's tokens are
                    checked against its tip hash), --bundle (the embedded
                    anchor's tokens against its tip hash), or --proof (the
                    tree head's tokens against SHA-256 of the signed COSE
                    head). Every token must verify; an artifact without
                    tokens fails. Off by default — without this flag the
                    report is unchanged (ADR 0068).
  --tsa-anchors <file>
                    PEM bundle of trusted TSA certificates (the same content
                    as TSA_TRUST_ANCHORS_FILE on the Runtime).
  --tsa-policy <oid>
                    Require this exact RFC 3161 policy OID on every token
                    (default: any policy the anchor chain accepts).
  --json            Emit a machine-readable JSON report instead of text.
  --help            Show this help.

Exit codes:
  0  signature (and inclusion, if requested) verified
  1  verification failed (bad signature, bad proof, altered content)
  2  usage or input error (missing file, unreadable JWKS, no matching key)
`;

/** Input/usage problems: the artifact could not even be examined. */
class UsageError extends Error {}

/** Exactly one verification mode is selected on the command line. */
type Mode =
  | "receipt"
  | "bundle"
  | "erasure-receipt"
  | "release-receipt"
  | "policy-proof"
  | "citation-impact"
  | "audit-export"
  | "aibom"
  | "reference-pack"
  | "ifc-proof"
  | "oscal"
  | "c2pa";

interface CliOptions {
  mode: Mode;
  receipt?: string;
  bundle?: string;
  erasureReceipt?: string;
  releaseReceipt?: string;
  policyProof?: string;
  citationImpact?: string;
  auditExport?: string;
  aibom?: string;
  referencePack?: string;
  ifcProof?: string;
  /** Required flow digest for `--ifc-proof` (ADR 0077 binding). */
  flowDigest?: string;
  oscal?: string;
  /** Detached signature file for `--oscal` (default `<oscal>.sig.json`). */
  sig?: string;
  c2pa?: string;
  manifest?: string;
  anchor?: string;
  jwks: string;
  proof?: string;
  witness?: string;
  witnessJwks?: string;
  checkEvidence?: string;
  checkSources?: string;
  kid?: string;
  /** Verify RFC 3161 tokens offline. Off by default (ADR 0068). */
  tsa: boolean;
  /** PEM bundle of trusted TSA certificates (`--tsa-anchors`). */
  tsaAnchors?: string;
  /** Required token policy OID (`--tsa-policy`). */
  tsaPolicy?: string;
  /** Minimum postureScore for `--reference-pack` (ADR 0074 decision 3). */
  minScore: number;
  /**
   * Demand a valid ML-DSA-65 entry in the hybrid envelope (ADR 0080,
   * WS27-T09). Only the eight hybrid-capable artifact modes accept it; the
   * SCITT receipt log, the policy proof, the citation-impact report and C2PA
   * have no hybrid envelope, so it is a usage error there.
   */
  requirePq?: boolean;
  json: boolean;
  help: boolean;
}

function parseArgs(argv: readonly string[]): CliOptions {
  const opts: Partial<CliOptions> = {};
  const needValue = (flag: string, value: string | undefined): string => {
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flag} requires a value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    switch (arg) {
      case "--receipt":
        opts.receipt = needValue(arg, argv[++i]);
        break;
      case "--bundle":
        opts.bundle = needValue(arg, argv[++i]);
        break;
      case "--erasure-receipt":
        opts.erasureReceipt = needValue(arg, argv[++i]);
        break;
      case "--release-receipt":
        opts.releaseReceipt = needValue(arg, argv[++i]);
        break;
      case "--policy-proof":
        opts.policyProof = needValue(arg, argv[++i]);
        break;
      case "--citation-impact":
        opts.citationImpact = needValue(arg, argv[++i]);
        break;
      case "--audit-export":
        opts.auditExport = needValue(arg, argv[++i]);
        break;
      case "--aibom":
        opts.aibom = needValue(arg, argv[++i]);
        break;
      case "--reference-pack":
        opts.referencePack = needValue(arg, argv[++i]);
        break;
      case "--ifc-proof":
        opts.ifcProof = needValue(arg, argv[++i]);
        break;
      case "--flow-digest":
        opts.flowDigest = needValue(arg, argv[++i]);
        break;
      case "--oscal":
        opts.oscal = needValue(arg, argv[++i]);
        break;
      case "--sig":
        opts.sig = needValue(arg, argv[++i]);
        break;
      case "--c2pa":
        opts.c2pa = needValue(arg, argv[++i]);
        break;
      case "--manifest":
        opts.manifest = needValue(arg, argv[++i]);
        break;
      case "--anchor":
        opts.anchor = needValue(arg, argv[++i]);
        break;
      case "--jwks":
        opts.jwks = needValue(arg, argv[++i]);
        break;
      case "--proof":
        opts.proof = needValue(arg, argv[++i]);
        break;
      case "--witness":
        opts.witness = needValue(arg, argv[++i]);
        break;
      case "--witness-jwks":
        opts.witnessJwks = needValue(arg, argv[++i]);
        break;
      case "--check-evidence":
        opts.checkEvidence = needValue(arg, argv[++i]);
        break;
      case "--check-sources":
        opts.checkSources = needValue(arg, argv[++i]);
        break;
      case "--kid":
        opts.kid = needValue(arg, argv[++i]);
        break;
      case "--min-score": {
        const raw = needValue(arg, argv[++i]);
        const parsed = Number(raw);
        if (!Number.isFinite(parsed) || parsed < 0 || parsed > 100) {
          throw new UsageError("--min-score must be a number between 0 and 100");
        }
        opts.minScore = parsed;
        break;
      }
      case "--require-pq":
        opts.requirePq = true;
        break;
      case "--tsa":
        opts.tsa = true;
        break;
      case "--tsa-anchors":
        opts.tsaAnchors = needValue(arg, argv[++i]);
        break;
      case "--tsa-policy":
        opts.tsaPolicy = needValue(arg, argv[++i]);
        break;
      case "--json":
        opts.json = true;
        break;
      case "--help":
      case "-h":
        opts.help = true;
        break;
      default:
        throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (opts.help === true) {
    return {
      mode: "receipt",
      jwks: "",
      json: false,
      help: true,
      tsa: false,
      minScore: 0,
      requirePq: false,
    };
  }
  // Exactly one mode flag is required.
  const modeFlags = [
    opts.receipt !== undefined ? "--receipt" : undefined,
    opts.bundle !== undefined ? "--bundle" : undefined,
    opts.erasureReceipt !== undefined ? "--erasure-receipt" : undefined,
    opts.releaseReceipt !== undefined ? "--release-receipt" : undefined,
    opts.policyProof !== undefined ? "--policy-proof" : undefined,
    opts.citationImpact !== undefined ? "--citation-impact" : undefined,
    opts.auditExport !== undefined ? "--audit-export" : undefined,
    opts.aibom !== undefined ? "--aibom" : undefined,
    opts.referencePack !== undefined ? "--reference-pack" : undefined,
    opts.ifcProof !== undefined ? "--ifc-proof" : undefined,
    opts.oscal !== undefined ? "--oscal" : undefined,
    opts.c2pa !== undefined ? "--c2pa" : undefined,
  ].filter((flag): flag is string => flag !== undefined);
  // The AI-BOM and C2PA modes are the modes that consume a second mode flag
  // as input: --aibom --receipt cross-checks the document against the digest
  // the receipt binds (ADR-0069 D6), --c2pa --receipt against the receipt the
  // manifest links to (ADR-0071). Every other combination stays an error.
  const receiptPair =
    (opts.aibom !== undefined || opts.c2pa !== undefined) &&
    opts.receipt !== undefined &&
    modeFlags.length === 2;
  if (modeFlags.length > 1 && !receiptPair) {
    throw new UsageError(
      `${modeFlags.join(" and ")} cannot be combined; choose one mode`,
    );
  }
  if (modeFlags.length === 0) {
    throw new UsageError(
      "--receipt, --bundle, --erasure-receipt, --release-receipt, --policy-proof, --citation-impact, --audit-export, --aibom, --reference-pack, --ifc-proof, --oscal or --c2pa is required",
    );
  }
  if (opts.proof !== undefined && opts.receipt === undefined) {
    throw new UsageError("--proof is only valid with --receipt");
  }
  if (
    (opts.witness !== undefined || opts.witnessJwks !== undefined) &&
    (opts.proof === undefined || opts.witness === undefined || opts.witnessJwks === undefined)
  ) {
    throw new UsageError("--witness needs --witness-jwks, --receipt and --proof");
  }
  if (opts.checkEvidence !== undefined && opts.receipt === undefined) {
    throw new UsageError("--check-evidence is only valid with --receipt");
  }
  if (opts.checkSources !== undefined && opts.receipt === undefined) {
    throw new UsageError("--check-sources is only valid with --receipt");
  }
  if (opts.anchor !== undefined && opts.auditExport === undefined) {
    throw new UsageError("--anchor is only valid with --audit-export");
  }
  // RFC 3161 verification is opt-in and needs its trust anchors.
  // It applies to the three artifacts that can carry tokens: an anchored
  // audit export, a bundle with an embedded anchor, and a receipt proof
  // (whose sealed tree head may be stamped).
  if (opts.tsa === true) {
    if (opts.tsaAnchors === undefined) {
      throw new UsageError("--tsa needs --tsa-anchors <file>");
    }
    const carriesTokens =
      (opts.auditExport !== undefined && opts.anchor !== undefined) ||
      opts.bundle !== undefined ||
      (opts.receipt !== undefined && opts.proof !== undefined);
    if (!carriesTokens) {
      throw new UsageError(
        "--tsa is only valid with --anchor (and --audit-export), --bundle, or --proof (and --receipt)",
      );
    }
  }
  if (opts.tsa !== true && opts.tsaAnchors !== undefined) {
    throw new UsageError("--tsa-anchors is only valid with --tsa");
  }
  if (opts.tsaPolicy !== undefined && opts.tsa !== true) {
    throw new UsageError("--tsa-policy is only valid with --tsa");
  }
  if (opts.manifest !== undefined && opts.c2pa === undefined) {
    throw new UsageError("--manifest is only valid with --c2pa");
  }
  if (opts.minScore !== undefined && opts.referencePack === undefined) {
    throw new UsageError("--min-score is only valid with --reference-pack");
  }
  if (opts.flowDigest !== undefined && opts.ifcProof === undefined) {
    throw new UsageError("--flow-digest is only valid with --ifc-proof");
  }
  if (opts.sig !== undefined && opts.oscal === undefined) {
    throw new UsageError("--sig is only valid with --oscal");
  }
  // Post-quantum enforcement (ADR 0080, WS27-T09) applies to the eight
  // artifacts whose signer emits the hybrid `signatures[]` envelope. The
  // Decision_Receipt is signed by the separate SCITT log root
  // (RECEIPT_PQ_SIGNING_KEY, verified via COSE/ES256 — not this flag), the
  // policy proof and citation-impact report have no hybrid envelope at all,
  // and C2PA signatures belong to the c2patool trust model.
  if (opts.requirePq === true) {
    const hybridCapable =
      opts.bundle !== undefined ||
      opts.erasureReceipt !== undefined ||
      opts.releaseReceipt !== undefined ||
      (opts.auditExport !== undefined && opts.anchor !== undefined) ||
      opts.aibom !== undefined ||
      opts.referencePack !== undefined ||
      opts.ifcProof !== undefined ||
      opts.oscal !== undefined;
    if (!hybridCapable) {
      throw new UsageError(
        "--require-pq is only valid with --bundle, --erasure-receipt, --release-receipt, --anchor (and --audit-export), --aibom, --reference-pack, --ifc-proof or --oscal",
      );
    }
  }
  // A chain-only audit export verification needs no key, and a C2PA image
  // without a receipt cross-check is verified by the c2patool binary, not by
  // a JWKS; every other mode verifies a signature and needs a JWKS.
  const jwksOptional =
    (opts.auditExport !== undefined && opts.anchor === undefined) ||
    (opts.c2pa !== undefined && opts.receipt === undefined);
  if (opts.jwks === undefined && !jwksOptional) {
    throw new UsageError("--jwks is required");
  }
  return {
    mode:
      opts.bundle !== undefined
        ? "bundle"
        : opts.erasureReceipt !== undefined
          ? "erasure-receipt"
          : opts.releaseReceipt !== undefined
            ? "release-receipt"
            : opts.policyProof !== undefined
              ? "policy-proof"
              : opts.citationImpact !== undefined
              ? "citation-impact"
              : opts.auditExport !== undefined
                ? "audit-export"
                : opts.aibom !== undefined
                  ? "aibom"
                  : opts.referencePack !== undefined
                    ? "reference-pack"
                    : opts.ifcProof !== undefined
                      ? "ifc-proof"
                      : opts.oscal !== undefined
                        ? "oscal"
                        : opts.c2pa !== undefined
                          ? "c2pa"
                          : "receipt",
    jwks: opts.jwks ?? "",
    tsa: opts.tsa === true,
    minScore: opts.minScore ?? 0,
    requirePq: opts.requirePq === true,
    json: opts.json === true,
    help: false,
    ...(opts.receipt !== undefined ? { receipt: opts.receipt } : {}),
    ...(opts.bundle !== undefined ? { bundle: opts.bundle } : {}),
    ...(opts.erasureReceipt !== undefined
      ? { erasureReceipt: opts.erasureReceipt }
      : {}),
    ...(opts.releaseReceipt !== undefined
      ? { releaseReceipt: opts.releaseReceipt }
      : {}),
    ...(opts.policyProof !== undefined
      ? { policyProof: opts.policyProof }
      : {}),
    ...(opts.citationImpact !== undefined
      ? { citationImpact: opts.citationImpact }
      : {}),
    ...(opts.auditExport !== undefined
      ? { auditExport: opts.auditExport }
      : {}),
    ...(opts.aibom !== undefined ? { aibom: opts.aibom } : {}),
    ...(opts.referencePack !== undefined ? { referencePack: opts.referencePack } : {}),
    ...(opts.ifcProof !== undefined ? { ifcProof: opts.ifcProof } : {}),
    ...(opts.flowDigest !== undefined ? { flowDigest: opts.flowDigest } : {}),
    ...(opts.oscal !== undefined ? { oscal: opts.oscal } : {}),
    ...(opts.sig !== undefined ? { sig: opts.sig } : {}),
    ...(opts.c2pa !== undefined ? { c2pa: opts.c2pa } : {}),
    ...(opts.manifest !== undefined ? { manifest: opts.manifest } : {}),
    ...(opts.anchor !== undefined ? { anchor: opts.anchor } : {}),
    ...(opts.proof !== undefined ? { proof: opts.proof } : {}),
    ...(opts.witness !== undefined ? { witness: opts.witness } : {}),
    ...(opts.witnessJwks !== undefined ? { witnessJwks: opts.witnessJwks } : {}),
    ...(opts.checkEvidence !== undefined
      ? { checkEvidence: opts.checkEvidence }
      : {}),
    ...(opts.checkSources !== undefined
      ? { checkSources: opts.checkSources }
      : {}),
    ...(opts.kid !== undefined ? { kid: opts.kid } : {}),
    ...(opts.tsaAnchors !== undefined ? { tsaAnchors: opts.tsaAnchors } : {}),
    ...(opts.tsaPolicy !== undefined ? { tsaPolicy: opts.tsaPolicy } : {}),
  };
}

/**
 * Load the receipt as COSE_Sign1 bytes. Accepts the JSON response shape of
 * GET /v1/receipts/{id} ({"cose_base64": ...}, also nested under
 * {"receipt": {...}}) or a file containing the raw COSE bytes.
 */
async function loadReceipt(
  path: string,
): Promise<{
  coseBytes: Uint8Array;
  salt?: string;
  /** Of a Transparent Statement (RFC 9943): proof that the log holds it. */
  logReceipts?: Uint8Array[];
  research?: Record<string, unknown>;
}> {
  let raw: Uint8Array;
  try {
    raw = new Uint8Array(await readFile(path));
  } catch {
    throw new UsageError(`cannot read receipt file: ${path}`);
  }
  const text = new TextDecoder("utf-8", { fatal: false })
    .decode(raw)
    .trim();
  if (text.startsWith("{")) {
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new UsageError(`receipt file is not valid JSON: ${path}`);
    }
    const top = (doc ?? {}) as Record<string, unknown>;
    const nested = (top.receipt ?? {}) as Record<string, unknown>;
    const b64 = top.cose_base64 ?? nested.cose_base64;
    if (typeof b64 !== "string") {
      throw new UsageError(`receipt file has no "cose_base64" field: ${path}`);
    }
    const disclosure = (top.disclosure ?? nested.disclosure ?? {}) as Record<
      string,
      unknown
    >;
    return {
      coseBytes: base64UrlDecode(b64),
      ...(typeof disclosure.salt === "string" ? { salt: disclosure.salt } : {}),
      ...(disclosure.research !== null && typeof disclosure.research === "object"
        ? { research: disclosure.research as Record<string, unknown> }
        : {}),
    };
  }
  return openStatement(raw) ?? { coseBytes: raw };
}

/**
 * Load the signed Evidence Bundle envelope written by the Runtime
 * (`GET /v1/executions/{id}/evidence-bundle`). Structural problems are input
 * errors (exit 2); a well-formed envelope may still fail verification (exit 1).
 */
async function loadBundleFile(path: string): Promise<SignedEvidenceBundle> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read bundle file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`bundle file is not valid JSON: ${path}`);
  }
  const top = (doc ?? {}) as Record<string, unknown>;
  if (
    top.bundle === null ||
    typeof top.bundle !== "object" ||
    Array.isArray(top.bundle)
  ) {
    throw new UsageError(`bundle file has no "bundle" object: ${path}`);
  }
  if (typeof top.contentHash !== "string" || top.contentHash === "") {
    throw new UsageError(`bundle file has no "contentHash" string: ${path}`);
  }
  if (typeof top.signature !== "string" || top.signature === "") {
    throw new UsageError(`bundle file has no "signature" string: ${path}`);
  }
  if (top.algorithm !== "ed25519" && top.algorithm !== "hmac-sha256") {
    throw new UsageError(`bundle file has an unsupported "algorithm": ${path}`);
  }
  if (top.kid !== undefined && typeof top.kid !== "string") {
    throw new UsageError(`bundle file has a non-string "kid": ${path}`);
  }
  if (top.algorithm === "hmac-sha256") {
    throw new UsageError(
      'bundles signed with "hmac-sha256" need the shared secret; verify them with the Runtime',
    );
  }
  return doc as unknown as SignedEvidenceBundle;
}

/**
 * Load the signed erasure receipt envelope served by the Runtime
 * (`GET /v1/me/data/erasures/{id}`). Structural problems are input errors
 * (exit 2); a well-formed envelope may still fail verification (exit 1).
 */
async function loadErasureReceiptFile(path: string): Promise<ErasureReceiptEnvelope> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read erasure receipt file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`erasure receipt file is not valid JSON: ${path}`);
  }
  const top = (doc ?? {}) as Record<string, unknown>;
  if (top.typ !== ERASURE_RECEIPT_TYPE) {
    throw new UsageError(
      `erasure receipt file has no "typ" of "${ERASURE_RECEIPT_TYPE}": ${path}`,
    );
  }
  if (top.alg === "HS256") {
    throw new UsageError(
      "HMAC receipts need the shared secret; use the Runtime API",
    );
  }
  if (top.alg !== "Ed25519") {
    throw new UsageError(`erasure receipt file has an unsupported "alg": ${path}`);
  }
  if (top.payload === null || typeof top.payload !== "object" || Array.isArray(top.payload)) {
    throw new UsageError(`erasure receipt file has no "payload" object: ${path}`);
  }
  if (typeof top.signature !== "string" || top.signature === "") {
    throw new UsageError(`erasure receipt file has no "signature" string: ${path}`);
  }
  if (top.kid !== undefined && typeof top.kid !== "string") {
    throw new UsageError(`erasure receipt file has a non-string "kid": ${path}`);
  }
  return doc as unknown as ErasureReceiptEnvelope;
}

/**
 * Load a signed flow release receipt written by
 * `atf flows release --signing-key-file`. Structural problems are input
 * errors (exit 2); a well-formed receipt may still fail verification (exit 1).
 */
async function loadReleaseReceiptFile(path: string): Promise<FlowReleaseReceipt> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read release receipt file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`release receipt file is not valid JSON: ${path}`);
  }
  const top = (doc ?? {}) as Record<string, unknown>;
  if (top.type !== RELEASE_RECEIPT_TYPE) {
    throw new UsageError(
      `release receipt file has no "type" of "${RELEASE_RECEIPT_TYPE}": ${path}`,
    );
  }
  const signature = top.signature;
  if (signature === null || typeof signature !== "object" || Array.isArray(signature)) {
    throw new UsageError(`release receipt file has no "signature" object: ${path}`);
  }
  const sig = signature as Record<string, unknown>;
  if (sig.alg !== "EdDSA") {
    throw new UsageError(
      `release receipt file has an unsupported signature algorithm: ${path}`,
    );
  }
  if (typeof sig.kid !== "string" || sig.kid === "") {
    throw new UsageError(`release receipt file has no "signature.kid": ${path}`);
  }
  if (typeof sig.value !== "string" || sig.value === "") {
    throw new UsageError(`release receipt file has no "signature.value": ${path}`);
  }
  return doc as unknown as FlowReleaseReceipt;
}

/**
 * Load an audit-log export in JSON Lines format — the body of
 * GET /monitoring/audit/export?format=jsonl (one compact JSON AuditRecord
 * per line, newest first, trailing newline). Structural problems are input
 * errors (exit 2). Returns the records sorted ASCENDING by id, which is the
 * order verifyAuditChain expects.
 */
async function loadAuditExportFile(path: string): Promise<AuditRecord[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read audit export file: ${path}`);
  }
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    throw new UsageError(`audit export file is empty: ${path}`);
  }
  const records: AuditRecord[] = [];
  for (let i = 0; i < lines.length; i++) {
    let doc: unknown;
    try {
      doc = JSON.parse(lines[i]);
    } catch {
      throw new UsageError(
        `audit export line ${i + 1} is not valid JSON: ${path}`,
      );
    }
    const rec = (doc ?? {}) as Record<string, unknown>;
    if (
      typeof rec.id !== "number" ||
      typeof rec.at !== "string" ||
      typeof rec.hash !== "string" ||
      typeof rec.prevHash !== "string" ||
      typeof rec.actor !== "string" ||
      typeof rec.action !== "string"
    ) {
      throw new UsageError(
        `audit export line ${i + 1} is not an audit record: ${path}`,
      );
    }
    records.push(doc as AuditRecord);
  }
  records.sort((a, b) => a.id - b.id);
  return records;
}

/**
 * Load an anchor file written by the AUDIT_ANCHOR_FILE writer (JSON Lines,
 * one AuditChainAnchor per line, oldest first). Returns all anchors in file
 * order; the newest (last) one is the relevant checkpoint.
 */
async function loadAnchorFile(path: string): Promise<AuditChainAnchor[]> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read anchor file: ${path}`);
  }
  const lines = text.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    throw new UsageError(`anchor file is empty: ${path}`);
  }
  const anchors: AuditChainAnchor[] = [];
  for (let i = 0; i < lines.length; i++) {
    let doc: unknown;
    try {
      doc = JSON.parse(lines[i]);
    } catch {
      throw new UsageError(
        `anchor file line ${i + 1} is not valid JSON: ${path}`,
      );
    }
    const rec = (doc ?? {}) as Record<string, unknown>;
    if (
      typeof rec.uptoId !== "number" ||
      typeof rec.tipHash !== "string" ||
      typeof rec.signature !== "string"
    ) {
      throw new UsageError(
        `anchor file line ${i + 1} is not an audit chain anchor: ${path}`,
      );
    }
    anchors.push(doc as AuditChainAnchor);
  }
  return anchors;
}

// ---------------------------------------------------------------------------
// RFC 3161 timestamp verification (ADR 0068)
// ---------------------------------------------------------------------------

interface TsaTokenReport {
  /** The TSA endpoint the token came from, as stored on the artifact. */
  tsa_url: string;
  /** The token's `genTime` — the STAMP time, never the artifact's own time. */
  stamped_at: string | null;
  valid: boolean;
  reason?: string;
}

interface TsaReport {
  valid: boolean;
  tokens: TsaTokenReport[];
  errors: string[];
}

function emptyTsaReport(errors: string[]): TsaReport {
  return { valid: false, tokens: [], errors };
}

/** Read the trust-anchor PEM bundle (`--tsa-anchors`). */
async function loadTsaAnchorFile(path: string): Promise<string> {
  let pem: string;
  try {
    pem = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read TSA anchor file: ${path}`);
  }
  if (!pem.includes("-----BEGIN CERTIFICATE-----")) {
    throw new UsageError(`TSA anchor file holds no PEM certificate: ${path}`);
  }
  return pem;
}

function hexToSha256(hex: string): Uint8Array | undefined {
  if (!/^[\da-fA-F]{64}$/.test(hex)) return undefined;
  const out = new Uint8Array(32);
  for (let i = 0; i < 32; i++) {
    const byte = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    if (Number.isNaN(byte)) return undefined;
    out[i] = byte;
  }
  return out;
}

/**
 * Fail-closed offline verification of the RFC 3161 tokens an artifact carries
 * (`--tsa`): every token must parse, match `expectedHash` as its message
 * imprint, carry the timeStamping EKU, chain to one of the `--tsa-anchors`
 * certificates, and (when `--tsa-policy` is set) use exactly that policy OID.
 * An artifact WITHOUT tokens fails the check — `--tsa` was explicitly
 * requested, so "no timestamp" is a finding, not a pass (mirrors
 * TSA_REQUIRED at the artifact level). Without `--tsa` this never runs and
 * reports stay byte-identical (ADR 0068).
 */
async function verifyTimestampTokens(
  value: unknown,
  expectedHash: Uint8Array,
  opts: CliOptions,
): Promise<TsaReport> {
  const entries: readonly unknown[] = Array.isArray(value) ? value : [];
  // Read the anchors first: a broken --tsa-anchors file is a usage error
  // (exit 2) even when the artifact turns out to carry no tokens.
  const pem = await loadTsaAnchorFile(opts.tsaAnchors ?? "");
  if (entries.length === 0) {
    return emptyTsaReport([
      "--tsa was requested but the artifact carries no timestamp tokens",
    ]);
  }
  const errors: string[] = [];
  const tokens: TsaTokenReport[] = [];
  for (const entry of entries) {
    const rec = (entry ?? {}) as Record<string, unknown>;
    // Anchors store the `AnchorTimestamp` shape ({token, tsaUrl, stampedAt});
    // the tree-head wire shape uses snake_case ({token_base64, tsa_url,
    // stamped_at}). Both spellings appear in downloaded artifacts.
    const token =
      typeof rec.token === "string"
        ? rec.token
        : typeof rec.token_base64 === "string"
          ? rec.token_base64
          : undefined;
    const tsaUrl =
      typeof rec.tsaUrl === "string"
        ? rec.tsaUrl
        : typeof rec.tsa_url === "string"
          ? rec.tsa_url
          : "unknown TSA";
    const stampedAt =
      typeof rec.stampedAt === "string"
        ? rec.stampedAt
        : typeof rec.stamped_at === "string"
          ? rec.stamped_at
          : null;
    if (token === undefined) {
      tokens.push({
        tsa_url: tsaUrl,
        stamped_at: stampedAt,
        valid: false,
        reason: "token_malformed",
      });
      errors.push("timestamp entry without a token string");
      continue;
    }
    const result = await verifyTsaToken(
      new Uint8Array(Buffer.from(token, "base64")),
      {
        expectedHash,
        trustAnchors: [pem],
        ...(opts.tsaPolicy !== undefined
          ? { policyOid: opts.tsaPolicy }
          : {}),
      },
    );
    tokens.push({
      tsa_url: tsaUrl,
      stamped_at: stampedAt,
      valid: result.valid,
      ...(result.valid ? {} : { reason: result.reason ?? "invalid" }),
    });
    if (!result.valid) {
      errors.push(
        `timestamp token from ${tsaUrl} does not verify (${result.reason ?? "invalid"})`,
      );
    }
  }
  return { valid: errors.length === 0, tokens, errors };
}

function printTsaLines(
  line: (label: string, value: string) => string,
  tsa: TsaReport,
): void {
  console.log(
    line(
      "tsa:",
      tsa.valid
        ? `VALID (${tsa.tokens.length} token(s))`
        : "INVALID",
    ),
  );
  for (const t of tsa.tokens) {
    console.log(
      line(
        "  token:",
        `${t.valid ? "VALID" : `INVALID (${t.reason ?? "?"})`} ${t.tsa_url}` +
          (t.stamped_at !== null ? ` genTime ${t.stamped_at}` : ""),
      ),
    );
  }
}

/**
 * The DOM JsonWebKey type has no `kid`; JWKS entries always carry one. `pub`
 * is the RFC 9964 public-key member of an ML-DSA `AKP` entry, which the DOM
 * type does not model either.
 */
type JwkEntry = JsonWebKey & { kid?: string; pub?: string };

interface Jwks {
  keys: JwkEntry[];
}

/** Load a JWKS from an http(s) URL or a local file. */
async function loadJwks(spec: string): Promise<Jwks> {
  let text: string;
  if (/^https?:\/\//i.test(spec)) {
    let res: Response;
    try {
      res = await fetch(spec);
    } catch {
      throw new UsageError(`cannot fetch JWKS: ${spec}`);
    }
    if (!res.ok) {
      throw new UsageError(`JWKS fetch failed with HTTP ${res.status}: ${spec}`);
    }
    text = await res.text();
  } else {
    try {
      text = await readFile(spec, "utf8");
    } catch {
      throw new UsageError(`cannot read JWKS file: ${spec}`);
    }
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`JWKS is not valid JSON: ${spec}`);
  }
  const keys = (doc as { keys?: unknown }).keys;
  if (!Array.isArray(keys)) {
    throw new UsageError(`JWKS has no "keys" array: ${spec}`);
  }
  return { keys: keys as JwkEntry[] };
}

function selectKey(keys: readonly JwkEntry[], kid: string | undefined): JwkEntry {
  if (kid !== undefined) {
    const found = keys.find((k) => k.kid === kid);
    if (found === undefined) {
      throw new UsageError(`no JWKS key with kid "${kid}"`);
    }
    return found;
  }
  const only = keys.length === 1 ? keys[0] : undefined;
  if (only !== undefined) return only;
  throw new UsageError(
    "receipt has no kid; pass --kid or provide a single-key JWKS",
  );
}

/** The ML-DSA-65 entry of a hybrid `signatures[]` envelope, if any. */
function findPqEntry(
  signatures: readonly EvidenceSignature[] | undefined,
): EvidenceSignature | undefined {
  return signatures?.find((entry) => entry.alg === MLDSA65_ALG);
}

/**
 * Resolve the post-quantum verification key for an envelope entry (ADR 0080,
 * WS27-T09): the JWKS entry with the entry's kid, which must be an RFC 9964
 * `AKP` key. A missing or mismatched key is a verification failure (exit 1),
 * never a downgrade to Ed25519-only — same rule as the AI-BOM mode.
 */
function pqKeyFromJwks(
  jwks: Jwks,
  kid: string,
  errors: string[],
): Uint8Array | undefined {
  try {
    const pqJwk = selectKey(jwks.keys, kid);
    if (pqJwk.kty !== "AKP" || typeof pqJwk.pub !== "string") {
      errors.push(
        `JWKS key "${pqJwk.kid ?? kid}" is not a ML-DSA-65 (AKP) public key`,
      );
      return undefined;
    }
    return base64UrlDecode(pqJwk.pub);
  } catch (err) {
    errors.push(
      err instanceof UsageError
        ? err.message
        : `post-quantum key "${kid}" could not be read from the JWKS`,
    );
    return undefined;
  }
}

/**
 * The PQ options to hand a module verifier (ADR 0080): the resolved PQ key
 * when the envelope carries an ML-DSA-65 entry, plus `requirePq` when asked
 * for. Without a PQ entry and without `--require-pq` the result is empty and
 * the module verifier behaves exactly as before this flag existed.
 */
function pqVerifyOptions(
  opts: CliOptions,
  jwks: Jwks,
  signatures: readonly EvidenceSignature[] | undefined,
  errors: string[],
): {
  pqPublicKey?: Uint8Array;
  pqKid?: string;
  requirePq?: boolean;
} {
  const entry = findPqEntry(signatures);
  const pqPublicKey =
    entry !== undefined ? pqKeyFromJwks(jwks, entry.kid, errors) : undefined;
  return {
    ...(pqPublicKey !== undefined ? { pqPublicKey, pqKid: entry?.kid } : {}),
    ...(opts.requirePq === true ? { requirePq: true } : {}),
  };
}

/** The receipt payload is a string-keyed CBOR map; decode it for display. */
function decodePayloadFields(
  payload: Uint8Array,
): Record<string, CborValue> | undefined {
  let v: CborValue;
  try {
    v = cborDecode(payload);
  } catch {
    return undefined;
  }
  if (
    v === null ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    v instanceof Uint8Array ||
    "entries" in v ||
    "tag" in v
  ) {
    return undefined;
  }
  return v as Record<string, CborValue>;
}

function field(rec: Record<string, CborValue>, key: string): string {
  const v = rec[key];
  if (v === null || v === undefined) return "-";
  if (
    typeof v === "string" ||
    typeof v === "number" ||
    typeof v === "bigint" ||
    typeof v === "boolean"
  ) {
    return String(v);
  }
  return "-";
}

interface ProofFile {
  receipt_id?: string;
  proof: { leaf_index: number; tree_size: number; node_hashes: string[] };
  tree_head: { tree_size: number; cose_base64: string };
  /** RFC 3161 tokens over the signed tree head, when the head carries them. */
  tree_head_timestamps?: unknown[];
}

async function loadProofFile(path: string): Promise<ProofFile> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read proof file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`proof file is not valid JSON: ${path}`);
  }
  const d = (doc ?? {}) as Record<string, unknown>;
  const p = (d.proof ?? {}) as Record<string, unknown>;
  const h = (d.tree_head ?? {}) as Record<string, unknown>;
  if (
    typeof p.leaf_index !== "number" ||
    typeof p.tree_size !== "number" ||
    !Array.isArray(p.node_hashes) ||
    !p.node_hashes.every((n) => typeof n === "string") ||
    typeof h.tree_size !== "number" ||
    typeof h.cose_base64 !== "string"
  ) {
    throw new UsageError(`proof file has unexpected shape: ${path}`);
  }
  return {
    ...(typeof d.receipt_id === "string" ? { receipt_id: d.receipt_id } : {}),
    proof: {
      leaf_index: p.leaf_index,
      tree_size: p.tree_size,
      node_hashes: p.node_hashes as string[],
    },
    tree_head: { tree_size: h.tree_size, cose_base64: h.cose_base64 },
    ...(Array.isArray(h.timestamps)
      ? { tree_head_timestamps: h.timestamps }
      : {}),
  };
}

interface InclusionReport {
  valid: boolean;
  head_signature_valid: boolean;
  leaf_index: number;
  tree_size: number;
  leaf_hash: string | null;
  root_hash: string | null;
  head_timestamp: string | null;
  /** Present when a witness (--witness) signed the same tree head. */
  witnessed?: boolean;
}

interface Report {
  valid: boolean;
  receipt_id: string | null;
  kid: string | null;
  signature_valid: boolean;
  inclusion: InclusionReport | null;
  /** Of a Transparent Statement: one entry per signature of the log. */
  log_receipts?: LogReceiptCheck[];
  /** Present only with --check-evidence (grounding attestation, T3.5). */
  grounding: GroundingReport | null;
  /** Present only with --check-sources (information flow, T4.6). */
  information_flow: InformationFlowReport | null;
  /** Present when the receipt attests a research. */
  research?: ResearchReport[];
  /** Present only with --tsa: offline RFC 3161 verification. */
  tsa?: TsaReport;
  /** Quorum re-check of sealed approvals (check 6); always reported. */
  approvals: ApprovalQuorumReport;
  summary: Record<string, string>;
  errors: string[];
}

interface ApprovalQuorumReport {
  valid: boolean;
  /** Whether any approval sealed its effective rule (else nothing to check). */
  present: boolean;
  /** Approvals whose sealed rule was re-evaluated. */
  checked: number;
  /** Of those: the sealed votes satisfy the sealed rule. */
  satisfied: number;
  errors: string[];
}

interface ResearchReport {
  node_id: string;
  listed: number;
  used: number;
  excluded: number;
  open: number;
  complete: boolean;
  /** The document list next to the receipt against the sealed hash. */
  documents: "matches" | "changed" | "not_disclosed";
}

interface GroundingReport {
  valid: boolean;
  /** Whether the receipt carries a grounding attestation at all. */
  present: boolean;
  /** Claims listed in the attestation. */
  claims: number;
  /** Claims whose evidence_hash was reproduced from the evidence file. */
  matched: number;
  /** Verdict counts of the attestation as sealed. */
  supported: number;
  contradicted: number;
  unverifiable: number;
  errors: string[];
}

interface InformationFlowReport {
  valid: boolean;
  /** Whether the receipt carries an information_flow attestation at all. */
  present: boolean;
  /** Tool calls listed in the attestation. */
  calls: number;
  /** Rule-addressed arguments across all calls. */
  args: number;
  /** Argument decision counts as sealed. */
  allowed: number;
  approved: number;
  denied: number;
  no_gate: number;
  /** Source hashes sealed in the attestation. */
  sources_checked: number;
  /** Source hashes reproduced from the source file. */
  sources_matched: number;
  errors: string[];
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

function asMap(v: CborValue | undefined): Record<string, CborValue> | undefined {
  if (
    v === null ||
    v === undefined ||
    typeof v !== "object" ||
    Array.isArray(v) ||
    v instanceof Uint8Array ||
    "entries" in v ||
    "tag" in v
  ) {
    return undefined;
  }
  return v as Record<string, CborValue>;
}

function asList(v: CborValue | undefined): CborValue[] | undefined {
  return Array.isArray(v) ? v : undefined;
}

/**
 * How this receipt seals a content: plain SHA-256, or (since 0.35) a salted
 * commitment, whose salt the Runtime discloses next to the receipt until it
 * is erased.
 */
function contentSeal(
  fields: Record<string, CborValue> | undefined,
  salt: string | undefined,
): (text: string) => string {
  if (fields?.commitment === undefined) return sha256Hex;
  if (fields.commitment !== RECEIPT_COMMITMENT)
    throw new UsageError("the receipt uses an unknown commitment scheme");
  if (salt === undefined)
    throw new UsageError(
      "the receipt's hashes are salted and the receipt file discloses no salt; " +
        "it may have been erased, then the contents can no longer be checked",
    );
  return (text) => receiptCommitment(salt, sha256Hex(text));
}

/**
 * A research attestation: counts as sealed, and whether the list of documents
 * the receipt file discloses is the one that was sealed.
 */
function checkResearch(
  fields: Record<string, CborValue> | undefined,
  disclosed: Record<string, unknown> | undefined,
  salt: string | undefined,
): ResearchReport[] | undefined {
  const list = fields !== undefined ? asList(fields.research) : undefined;
  return list?.flatMap((entry) => {
    const m = asMap(entry);
    if (m === undefined) return [];
    const nodeId = String(m.node_id);
    const documents = disclosed?.[nodeId];
    return [
      {
        node_id: nodeId,
        listed: Number(m.listed),
        used: Number(m.used),
        excluded: Number(m.excluded),
        open: Number(m.open),
        complete: m.complete === true,
        documents:
          documents === undefined || salt === undefined
            ? ("not_disclosed" as const)
            : contentSeal(fields, salt)(canonicalJson(documents)) === m.documents_hash
              ? ("matches" as const)
              : ("changed" as const),
      },
    ];
  });
}

/**
 * The approver rule a receipt seals, back into the shape the Runtime's pure
 * quorum logic takes. `{ min: n }` arrives as a CBOR map.
 */
function decodeSealedRule(
  m: Record<string, CborValue>,
): EffectiveApproverRule | undefined {
  const rule = asMap(m.rule);
  if (rule === undefined) return undefined;
  const approvers = rule.approvers;
  if (approvers === "self" || approvers === "other") {
    return { approvers, scopes: strList(rule.scopes) };
  }
  const min = asMap(approvers)?.min;
  if (typeof min === "number" && Number.isInteger(min) && min >= 2) {
    return { approvers: { min }, scopes: strList(rule.scopes) };
  }
  return undefined;
}

/** String list of a CBOR value; empty when absent or not a list. */
function strList(v: CborValue | undefined): string[] {
  return (
    asList(v)?.filter((s): s is string => typeof s === "string") ?? []
  );
}

/**
 * Check 6 (ADR 0060): re-run the quorum on the sealed evidence.
 *
 * The Runtime sealed the effective rule, the requester and every vote, with
 * the identities as salted commitments. Commitment is deterministic, so the
 * relations the quorum depends on — same principal, one vote per principal,
 * deny-wins — hold on the sealed values without the disclosure being needed.
 * A receipt whose sealed votes do not settle its sealed rule is evidence that
 * the action ran without the approval its own flow demanded.
 *
 * Only approvals that sealed a rule are checked: a receipt from before
 * per-tool rules seals none, and inventing a rule after the fact would fail
 * receipts the Runtime issued correctly.
 */
function checkApprovals(
  fields: Record<string, CborValue> | undefined,
): ApprovalQuorumReport {
  const errors: string[] = [];
  const report: ApprovalQuorumReport = {
    valid: true,
    present: false,
    checked: 0,
    satisfied: 0,
    errors,
  };
  const list = fields !== undefined ? asList(fields.approvals) : undefined;
  if (list === undefined) return report;
  for (const entry of list) {
    const m = asMap(entry);
    if (m === undefined) continue;
    const rule = decodeSealedRule(m);
    if (rule === undefined) continue;
    report.present = true;
    report.checked += 1;
    const id = typeof m.id === "string" ? m.id : "?";
    const requesterMap = asMap(m.requester);
    const requester: ApprovalRequester = {
      ...(typeof requesterMap?.subject === "string"
        ? { subject: requesterMap.subject }
        : {}),
      ...(requesterMap !== undefined && strList(requesterMap.ids).length > 0
        ? { ids: strList(requesterMap.ids) }
        : {}),
      ...(typeof requesterMap?.tenant === "string"
        ? { tenant: requesterMap.tenant }
        : {}),
    };
    const votes: ApprovalVote[] = (asList(m.decisions) ?? []).flatMap((v) => {
      const vm = asMap(v);
      const decision = vm?.decision;
      if (vm === undefined || (decision !== "approved" && decision !== "denied"))
        return [];
      const credentialId = vm.credential_id;
      return [
        {
          ...(typeof vm.subject === "string" ? { subject: vm.subject } : {}),
          ...(strList(vm.ids).length > 0 ? { ids: strList(vm.ids) } : {}),
          ...(typeof vm.tenant === "string" ? { tenant: vm.tenant } : {}),
          ...(strList(vm.scopes).length > 0
            ? { scopes: strList(vm.scopes) }
            : {}),
          decision,
          at: typeof vm.at === "string" ? vm.at : "",
          ...(vm.capability_link === true ? { capabilityLink: true } : {}),
          ...(vm.service === true ? { service: true } : {}),
          ...(typeof credentialId === "string"
            ? { assertion: { credentialId } }
            : {}),
        },
      ];
    });
    const outcome = evaluateQuorum(rule, requester, votes, m.timed_out === true);
    const approved = m.approved === true;
    if (outcome.state === "approved" && approved) {
      report.satisfied += 1;
      continue;
    }
    if (outcome.state === "denied" && !approved) {
      report.satisfied += 1;
      continue;
    }
    report.valid = false;
    errors.push(
      outcome.state === "pending"
        ? `approval "${id}" was recorded as ${approved ? "approved" : "denied"} but its sealed votes never settle the rule "${approverRuleName(rule)}" (${outcome.received} of ${outcome.needed} eligible approvals)`
        : `approval "${id}" was recorded as ${approved ? "approved" : "denied"} but its sealed votes ${outcome.state === "denied" ? "contain a denial" : "approve it"}`,
    );
  }
  return report;
}

/** Human name of a sealed rule, for the failure message. */
function approverRuleName(rule: EffectiveApproverRule): string {
  return typeof rule.approvers === "object"
    ? `min:${rule.approvers.min}`
    : rule.approvers;
}

/**
 * `--check-evidence`: reproduce every `evidence_hash` of the receipt's
 * grounding attestation (T3.5) from a local evidence file mapping the sha256
 * hex of each passage text to that text. The signature already proves the
 * attestation came from the Runtime; this proves the sealed hashes still
 * match the passages a holder can present — a hash listed here that the
 * file's text does not reproduce means the passage and the receipt disagree.
 * Claims without evidence (unsupported / unverifiable verdicts) carry no hash
 * and are counted, not checked.
 */
async function checkGrounding(
  fields: Record<string, CborValue> | undefined,
  evidencePath: string,
  salt: string | undefined,
): Promise<GroundingReport> {
  const errors: string[] = [];
  const sealed = contentSeal(fields, salt);
  let evidence: Record<string, string>;
  {
    let text: string;
    try {
      text = await readFile(evidencePath, "utf8");
    } catch {
      throw new UsageError(`cannot read evidence file: ${evidencePath}`);
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new UsageError(`evidence file is not valid JSON: ${evidencePath}`);
    }
    const m = asMap(doc as CborValue);
    if (
      m === undefined ||
      !Object.values(m).every((v) => typeof v === "string")
    ) {
      throw new UsageError(
        `evidence file must be a JSON object of sha256 hex -> text: ${evidencePath}`,
      );
    }
    evidence = m as unknown as Record<string, string>;
  }

  const report: GroundingReport = {
    valid: false,
    present: false,
    claims: 0,
    matched: 0,
    supported: 0,
    contradicted: 0,
    unverifiable: 0,
    errors,
  };

  const grounding = fields !== undefined ? asMap(fields.grounding) : undefined;
  if (grounding === undefined) {
    errors.push(
      "receipt carries no grounding attestation (claims grounding was not active)",
    );
    return report;
  }
  report.present = true;
  const claims = asList(grounding.claims) ?? [];
  report.claims = claims.length;
  for (let i = 0; i < claims.length; i++) {
    const claim = asMap(claims[i]);
    if (claim === undefined) {
      errors.push(`grounding claim ${i} is not a map`);
      continue;
    }
    const verdict = claim.verdict;
    if (verdict === "supported") report.supported++;
    else if (verdict === "contradicted") report.contradicted++;
    else if (verdict === "unverifiable") report.unverifiable++;
    const hash = claim.evidence_hash;
    if (hash === null || typeof hash !== "string") continue;
    const passage =
      evidence[hash] ?? Object.values(evidence).find((t) => sealed(t) === hash);
    if (passage === undefined) {
      errors.push(
        `evidence file has no passage for sealed hash ${hash.slice(0, 16)}...`,
      );
      continue;
    }
    if (sealed(passage) !== hash) {
      errors.push(
        `passage for ${hash.slice(0, 16)}... does not hash to the sealed evidence_hash`,
      );
      continue;
    }
    report.matched++;
  }
  report.valid = errors.length === 0;
  return report;
}

/**
 * `--check-sources`: reproduce every `sources_hash` of the receipt's
 * information_flow attestation (T4.6) from a local source file mapping the
 * sha256 hex of each provenance source ref to that ref. The signature
 * already proves the attestation came from the Runtime; this proves the
 * sealed hashes still match the source refs a holder can present — a hash
 * listed here that the file's ref does not reproduce means the source and
 * the receipt disagree. Arguments without sources (a `trusted` or `unknown`
 * origin carries none) are counted, not checked.
 */
async function checkInformationFlow(
  fields: Record<string, CborValue> | undefined,
  sourcesPath: string,
  salt: string | undefined,
): Promise<InformationFlowReport> {
  const errors: string[] = [];
  const sealed = contentSeal(fields, salt);
  let sources: Record<string, string>;
  {
    let text: string;
    try {
      text = await readFile(sourcesPath, "utf8");
    } catch {
      throw new UsageError(`cannot read source file: ${sourcesPath}`);
    }
    let doc: unknown;
    try {
      doc = JSON.parse(text);
    } catch {
      throw new UsageError(`source file is not valid JSON: ${sourcesPath}`);
    }
    const m = asMap(doc as CborValue);
    if (
      m === undefined ||
      !Object.values(m).every((v) => typeof v === "string")
    ) {
      throw new UsageError(
        `source file must be a JSON object of sha256 hex -> source ref: ${sourcesPath}`,
      );
    }
    sources = m as unknown as Record<string, string>;
  }

  const report: InformationFlowReport = {
    valid: false,
    present: false,
    calls: 0,
    args: 0,
    allowed: 0,
    approved: 0,
    denied: 0,
    no_gate: 0,
    sources_checked: 0,
    sources_matched: 0,
    errors,
  };

  const flow =
    fields !== undefined ? asList(fields.information_flow) : undefined;
  if (flow === undefined) {
    errors.push(
      "receipt carries no information_flow attestation (argument policies were not active)",
    );
    return report;
  }
  report.present = true;
  report.calls = flow.length;
  for (let i = 0; i < flow.length; i++) {
    const entry = asMap(flow[i]);
    if (entry === undefined) {
      errors.push(`information_flow entry ${i} is not a map`);
      continue;
    }
    const args = asList(entry.args) ?? [];
    for (let j = 0; j < args.length; j++) {
      const arg = asMap(args[j]);
      if (arg === undefined) {
        errors.push(
          `information_flow args ${i}.${j} is not a map`,
        );
        continue;
      }
      report.args++;
      const decision = arg.decision;
      if (decision === "allowed") report.allowed++;
      else if (decision === "approved") report.approved++;
      else if (decision === "denied") report.denied++;
      else if (decision === "no_gate") report.no_gate++;
      const hashes = asList(arg.sources_hashes) ?? [];
      for (let k = 0; k < hashes.length; k++) {
        const hash = hashes[k];
        if (typeof hash !== "string") {
          errors.push(
            `information_flow sources_hashes ${i}.${j}.${k} is not a string`,
          );
          continue;
        }
        report.sources_checked++;
        const ref =
          sources[hash] ?? Object.values(sources).find((t) => sealed(t) === hash);
        if (ref === undefined) {
          errors.push(
            `source file has no ref for sealed hash ${hash.slice(0, 16)}...`,
          );
          continue;
        }
        if (sealed(ref) !== hash) {
          errors.push(
            `source ref for ${hash.slice(0, 16)}... does not hash to the sealed sources_hash`,
          );
          continue;
        }
        report.sources_matched++;
      }
    }
  }
  report.valid = errors.length === 0;
  return report;
}

/** The head in an atf-witness state file, if the witness really signed it. */
async function loadWitnessedHead(
  path: string,
  jwksSpec: string,
): Promise<{ size: number; root: string } | undefined> {
  let cose: Uint8Array;
  try {
    const doc = JSON.parse(await readFile(path, "utf8")) as { witness_cose_base64?: unknown };
    if (typeof doc.witness_cose_base64 !== "string") throw new Error("shape");
    cose = base64UrlDecode(doc.witness_cose_base64);
  } catch {
    throw new UsageError(`cannot read witness file: ${path}`);
  }
  let kid: string | undefined;
  try {
    kid = decodeProtectedHeader(cborDecodeSign1(cose).protectedBytes).kid;
  } catch {
    return undefined;
  }
  const jwk = selectKey((await loadJwks(jwksSpec)).keys, kid);
  const head = await verifyWitnessedTreeHead(cose, jwkToEd25519RawKey(jwk));
  return head === undefined
    ? undefined
    : { size: head.treeSize, root: bytesToHex(head.rootHash) };
}

async function run(opts: CliOptions): Promise<Report> {
  const errors: string[] = [];
  const { coseBytes, salt, logReceipts = [], research: documents } = await loadReceipt(
    opts.receipt ?? "",
  );

  let message: ReturnType<typeof cborDecodeSign1>;
  try {
    message = cborDecodeSign1(coseBytes);
  } catch {
    return {
      valid: false,
      receipt_id: null,
      kid: null,
      signature_valid: false,
      inclusion: null,
      grounding: null,
      information_flow: null,
      approvals: { valid: true, present: false, checked: 0, satisfied: 0, errors: [] },
      summary: {},
      errors: ["receipt is not a valid COSE_Sign1 message"],
    };
  }

  let header: ReturnType<typeof decodeProtectedHeader>;
  try {
    header = decodeProtectedHeader(message.protectedBytes);
  } catch {
    return {
      valid: false,
      receipt_id: null,
      kid: null,
      signature_valid: false,
      inclusion: null,
      grounding: null,
      information_flow: null,
      approvals: { valid: true, present: false, checked: 0, satisfied: 0, errors: [] },
      summary: {},
      errors: ["receipt protected header is invalid"],
    };
  }
  if (header.alg !== COSE_ALG_EDDSA) {
    return {
      valid: false,
      receipt_id: null,
      kid: header.kid ?? null,
      signature_valid: false,
      inclusion: null,
      grounding: null,
      information_flow: null,
      approvals: { valid: true, present: false, checked: 0, satisfied: 0, errors: [] },
      summary: {},
      errors: [`unsupported COSE alg ${header.alg} (only EdDSA/-8 is supported)`],
    };
  }

  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? header.kid;
  const jwk = selectKey(jwks.keys, kid);
  let rawKey: Uint8Array;
  try {
    rawKey = jwkToEd25519RawKey(jwk);
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not an OKP/Ed25519 key`);
  }

  const signatureValid = await coseSign1Verify(message, rawKey);
  if (!signatureValid) errors.push("signature does not verify against this key");

  const fields = decodePayloadFields(message.payload);
  const summary: Record<string, string> = {};
  let receiptId: string | null = null;
  if (fields !== undefined) {
    for (const key of [
      "receipt_id",
      "kind",
      "flow_id",
      "flow_version",
      "tenant_id",
      "execution_id",
      "status",
      "started_at",
      "finished_at",
    ]) {
      summary[key] = field(fields, key);
    }
    receiptId = summary.receipt_id !== "-" ? (summary.receipt_id ?? null) : null;
  } else {
    errors.push("receipt payload is not a CBOR map");
  }

  let inclusion: InclusionReport | null = null;
  let tsa: TsaReport | undefined;
  if (opts.proof !== undefined) {
    const pf = await loadProofFile(opts.proof);
    if (pf.receipt_id !== undefined && receiptId !== null && pf.receipt_id !== receiptId) {
      errors.push(
        `proof is for receipt "${pf.receipt_id}", not "${receiptId}"`,
      );
    }
    if (pf.proof.tree_size !== pf.tree_head.tree_size) {
      errors.push(
        `proof tree_size ${pf.proof.tree_size} does not match tree head tree_size ${pf.tree_head.tree_size}`,
      );
    }
    const proof: InclusionProofResult = {
      leafIndex: pf.proof.leaf_index,
      treeSize: pf.proof.tree_size,
      nodeHashes: pf.proof.node_hashes,
    };
    const check = await verifyReceiptInclusion(
      coseBytes,
      base64UrlDecode(pf.tree_head.cose_base64),
      proof,
      rawKey,
    );
    inclusion = {
      valid: check?.inclusionValid === true,
      head_signature_valid: check?.headSignatureValid === true,
      leaf_index: pf.proof.leaf_index,
      tree_size: pf.proof.tree_size,
      leaf_hash: check?.leafHash ?? null,
      root_hash: check !== undefined ? bytesToHex(check.head.rootHash) : null,
      head_timestamp: check?.head.timestamp ?? null,
    };
    if (check === undefined) {
      errors.push("tree head signature does not verify against this key");
    } else if (!check.inclusionValid) {
      errors.push("inclusion proof does not recompute the signed tree root");
    }
    if (opts.tsa === true) {
      // The stamp covers SHA-256 over the signed COSE head — the same
      // imprint the Runtime applied when sealing (treeHeadStampHash).
      tsa = await verifyTimestampTokens(
        pf.tree_head_timestamps ?? [],
        await treeHeadStampHash(base64UrlDecode(pf.tree_head.cose_base64)),
        opts,
      );
      for (const e of tsa.errors) errors.push(e);
    }
  }

  const checks = await Promise.all(
    logReceipts.map((r) =>
      verifyLogReceipt(r, coseBytes, (k) => jwks.keys.find((key) => key.kid === k)),
    ),
  );
  for (const c of checks)
    if (!c.valid) errors.push(`log receipt (${c.alg}): ${c.error}`);

  if (opts.witness !== undefined) {
    const witnessed = await loadWitnessedHead(opts.witness, opts.witnessJwks ?? "");
    if (witnessed === undefined) {
      errors.push("witness signature does not verify against the witness key");
    } else if (
      inclusion === null ||
      inclusion.root_hash !== witnessed.root ||
      inclusion.tree_size !== witnessed.size
    ) {
      errors.push(
        `the proof is for another tree head than the witness signed; fetch it with ?tree_size=${witnessed.size}`,
      );
    } else {
      inclusion.witnessed = true;
    }
  }

  const research = checkResearch(fields, documents, salt);
  for (const r of research ?? [])
    if (r.documents === "changed")
      errors.push(`the document list of research "${r.node_id}" is not the sealed one`);

  let grounding: GroundingReport | null = null;
  if (opts.checkEvidence !== undefined) {
    grounding = await checkGrounding(fields, opts.checkEvidence, salt);
    for (const e of grounding.errors) errors.push(e);
  }

  let informationFlow: InformationFlowReport | null = null;
  if (opts.checkSources !== undefined) {
    informationFlow = await checkInformationFlow(fields, opts.checkSources, salt);
    for (const e of informationFlow.errors) errors.push(e);
  }

  // Check 6: the quorum re-check needs no flag — sealed rule and votes are
  // in the signed payload, and a receipt whose votes contradict its own
  // recorded outcome is a verification failure, not an optional extra.
  const approvals = checkApprovals(fields);
  for (const e of approvals.errors) errors.push(e);

  return {
    valid: errors.length === 0,
    receipt_id: receiptId,
    kid: kid ?? null,
    signature_valid: signatureValid,
    inclusion,
    ...(checks.length > 0 ? { log_receipts: checks } : {}),
    grounding,
    information_flow: informationFlow,
    ...(research !== undefined ? { research } : {}),
    ...(tsa !== undefined ? { tsa } : {}),
    approvals,
    summary,
    errors,
  };
}

interface BundleReport {
  valid: boolean;
  mode: "bundle";
  execution_id: string | null;
  generated_at: string | null;
  algorithm: string | null;
  kid: string | null;
  content_hash_valid: boolean;
  signature_valid: boolean;
  verifier: string | null;
  /** Present only with --tsa: offline RFC 3161 verification. */
  tsa?: TsaReport;
  errors: string[];
}

async function runBundle(opts: CliOptions): Promise<BundleReport> {
  const signed = await loadBundleFile(opts.bundle ?? "");
  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? signed.kid;
  const jwk = selectKey(jwks.keys, kid);
  let rawKey: Uint8Array;
  try {
    rawKey = jwkToEd25519RawKey(jwk);
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not an OKP/Ed25519 key`);
  }

  const errors: string[] = [];
  // Hybrid envelope (ADR 0080, WS27-T09): when the bundle carries a
  // ML-DSA-65 entry, its JWKS key must be present and verify; --require-pq
  // demands a valid entry. A missing PQ key is a verification failure
  // (exit 1), never a silent downgrade to Ed25519-only.
  const pqOptions = pqVerifyOptions(opts, jwks, signed.signatures, errors);
  const check = verifyEvidenceBundle(signed, rawKey, pqOptions);
  // Distinguish the failure reasons for a human-readable report: the content
  // hash check is independent of the signature, so report both when the
  // bundle is broken.
  let contentHashValid = true;
  let signatureValid = true;
  if (!check.valid) {
    if (check.reason === "content_hash_mismatch") {
      contentHashValid = false;
      signatureValid = false;
      errors.push("content does not match its recorded content hash");
    } else {
      signatureValid = false;
      // The module verifier reports pass/fail only, so re-run verifyHybrid
      // over the same bytes the envelope covers to name the reason (missing
      // PQ key, unknown kid, requirePq) in the report.
      const hybrid = verifyHybrid(signed.contentHash, signed.signatures, {
        ed25519: { publicKey: rawKey },
        ...(pqOptions.pqPublicKey !== undefined
          ? { pq: { publicKey: pqOptions.pqPublicKey } }
          : {}),
        ...(pqOptions.requirePq === true ? { requirePq: true } : {}),
      });
      const details = hybrid.errors.filter((e) => !errors.includes(e));
      if (details.length > 0) {
        errors.push(...details);
      } else {
        errors.push("signature does not verify against this key");
      }
    }
  }

  const bundle = signed.bundle;
  let tsa: TsaReport | undefined;
  if (opts.tsa === true) {
    // The embedded anchor's tokens cover the anchor's tip hash — the same
    // imprint the Runtime applied in anchorNow(). The tokens live inside the
    // signed content hash, so this only makes sense on a bundle whose
    // signature verified above.
    const tipHash = bundle.auditAnchor?.latest?.tipHash;
    const hash = tipHash !== undefined ? hexToSha256(tipHash) : undefined;
    if (hash === undefined) {
      tsa = emptyTsaReport([
        "the bundle carries no embedded audit anchor with a tip hash to check the tokens against",
      ]);
    } else {
      tsa = await verifyTimestampTokens(
        bundle.auditAnchor?.latest?.timestamps ?? [],
        hash,
        opts,
      );
    }
    for (const e of tsa.errors) errors.push(e);
  }
  return {
    valid: check.valid && (tsa === undefined || tsa.valid),
    mode: "bundle",
    execution_id:
      typeof bundle.executionId === "string" ? bundle.executionId : null,
    generated_at:
      typeof bundle.generatedAt === "string" ? bundle.generatedAt : null,
    algorithm: signed.algorithm,
    kid: kid ?? signed.kid ?? null,
    content_hash_valid: contentHashValid,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    ...(tsa !== undefined ? { tsa } : {}),
    errors,
  };
}

interface ErasureReceiptReport {
  valid: boolean;
  mode: "erasure-receipt";
  receipt_id: string | null;
  request_id: string | null;
  tenant_id: string | null;
  scope: string | null;
  status: string | null;
  completed_at: string | null;
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

async function runErasureReceipt(opts: CliOptions): Promise<ErasureReceiptReport> {
  const envelope = await loadErasureReceiptFile(opts.erasureReceipt ?? "");
  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? envelope.kid;
  const jwk = selectKey(jwks.keys, kid);
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }

  const errors: string[] = [];
  // The signature covers the canonical JSON bytes of the payload, exactly as
  // produced by signReceipt() in the Runtime.
  const signingBytes = Buffer.from(canonicalizeJson(envelope.payload), "utf8");
  let signatureValid = true;
  try {
    signatureValid = ed25519Verify(
      null,
      signingBytes,
      publicKey,
      Buffer.from(envelope.signature, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    errors.push("signature does not verify against this key");
  }
  // Hybrid envelope (ADR 0080, WS27-T09): the module's verifyReceipt needs
  // the signing key struct, so the CLI checks the envelope directly — a
  // present ML-DSA-65 entry must verify against its JWKS key, --require-pq
  // demands a valid one. Fail-closed, never a downgrade to Ed25519-only.
  const pqEntry = findPqEntry(envelope.signatures);
  const pqPublicKey =
    pqEntry !== undefined ? pqKeyFromJwks(jwks, pqEntry.kid, errors) : undefined;
  const hybrid = verifyHybrid(signingBytes, envelope.signatures, {
    ed25519: { publicKey, ...(kid !== undefined ? { kid } : {}) },
    ...(pqPublicKey !== undefined
      ? { pq: { publicKey: pqPublicKey, kid: pqEntry?.kid } }
      : {}),
    ...(opts.requirePq === true ? { requirePq: true } : {}),
  });
  for (const e of hybrid.errors) errors.push(e);
  signatureValid = signatureValid && hybrid.valid;

  // The payload must additionally satisfy the contract schema, so a receipt
  // that verifies but attests something malformed is still rejected.
  const parsed = ErasureReceiptPayloadSchema.safeParse(envelope.payload);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const at = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
      errors.push(`payload is not a valid erasure receipt${at}: ${issue.message}`);
    }
  }

  const payload = (envelope.payload ?? {}) as Record<string, unknown>;
  return {
    valid: signatureValid && parsed.success,
    mode: "erasure-receipt",
    receipt_id:
      typeof payload.receiptId === "string" ? payload.receiptId : null,
    request_id:
      typeof payload.requestId === "string" ? payload.requestId : null,
    tenant_id: typeof payload.tenantId === "string" ? payload.tenantId : null,
    scope: typeof payload.scope === "string" ? payload.scope : null,
    status: typeof payload.status === "string" ? payload.status : null,
    completed_at:
      typeof payload.completedAt === "string" ? payload.completedAt : null,
    algorithm: envelope.alg,
    kid: kid ?? envelope.kid ?? null,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printErasureReceiptText(
  report: ErasureReceiptReport,
  opts: CliOptions,
): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF erasure receipt verification (offline)");
  console.log("");
  console.log(line("receipt:", opts.erasureReceipt ?? "-"));
  console.log(line("receipt id:", report.receipt_id ?? "-"));
  console.log(line("request:", report.request_id ?? "-"));
  console.log(line("tenant:", report.tenant_id ?? "-"));
  console.log(line("scope:", report.scope ?? "-"));
  console.log(line("status:", report.status ?? "-"));
  console.log(line("completed:", report.completed_at ?? "-"));
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

interface PolicyProofReportView {
  valid: boolean;
  mode: "policy-proof";
  verdict: string | null;
  created_at: string | null;
  engine: string | null;
  results: Array<{ id: string; status: string; checked: number }>;
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

async function loadPolicyProofFile(path: string): Promise<SignedPolicyProof> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read policy proof file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`policy proof file is not valid JSON: ${path}`);
  }
  const top = (doc ?? {}) as Record<string, unknown>;
  if (top.type !== POLICY_PROOF_TYPE) {
    throw new UsageError(`policy proof file has no "type" of "${POLICY_PROOF_TYPE}": ${path}`);
  }
  const sig = top.signature;
  if (sig === null || typeof sig !== "object" || Array.isArray(sig)) {
    throw new UsageError(`policy proof file has no "signature" object (unsigned proofs cannot be verified): ${path}`);
  }
  const s = sig as Record<string, unknown>;
  if (s.alg !== "EdDSA") {
    throw new UsageError(`policy proof file has an unsupported signature algorithm: ${path}`);
  }
  if (typeof s.kid !== "string" || s.kid === "" || typeof s.value !== "string") {
    throw new UsageError(`policy proof file has an incomplete "signature": ${path}`);
  }
  return doc as unknown as SignedPolicyProof;
}

async function runPolicyProof(opts: CliOptions): Promise<PolicyProofReportView> {
  const proof = await loadPolicyProofFile(opts.policyProof ?? "");
  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? proof.signature.kid;
  const jwk = selectKey(jwks.keys, kid);
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }
  const errors: string[] = [];
  let signatureValid = true;
  try {
    signatureValid = ed25519Verify(
      null,
      Buffer.from(policyProofSigningBytes(proof), "utf8"),
      publicKey,
      Buffer.from(proof.signature.value, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) errors.push("signature does not verify against this key");
  const parsed = PolicyProofSchema.safeParse(proof);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const at = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
      errors.push(`document is not a valid policy proof${at}: ${issue.message}`);
    }
  }
  const verdict = typeof proof.verdict === "string" ? proof.verdict : null;
  if (signatureValid && parsed.success && verdict !== "holds") {
    errors.push(`the proof is genuine but its verdict is "${verdict ?? "?"}", not "holds"`);
  }
  return {
    valid: signatureValid && parsed.success && verdict === "holds",
    mode: "policy-proof",
    verdict,
    created_at: typeof proof.createdAt === "string" ? proof.createdAt : null,
    engine: typeof proof.engine === "string" ? proof.engine : null,
    results: Array.isArray(proof.results)
      ? proof.results.map((r) => ({ id: String(r.id), status: String(r.status), checked: Number(r.checked) }))
      : [],
    algorithm: proof.signature?.alg ?? null,
    kid: kid ?? proof.signature?.kid ?? null,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printPolicyProofText(report: PolicyProofReportView, opts: CliOptions): void {
  const line = (label: string, value: string): string => `  ${label.padEnd(14)}${value}`;
  console.log("ATF policy proof verification (offline)");
  console.log("");
  console.log(line("proof:", opts.policyProof ?? "-"));
  console.log(line("engine:", report.engine ?? "-"));
  console.log(line("created:", report.created_at ?? "-"));
  console.log(line("verdict:", report.verdict ?? "-"));
  for (const r of report.results) console.log(line(`  ${r.id}:`, `${r.status} (${r.checked} checked)`));
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

interface ReleaseReceiptReport {
  valid: boolean;
  mode: "release-receipt";
  flow_id: string | null;
  flow_version: string | null;
  flow_digest: string | null;
  base_ref: string | null;
  base_flow_version: string | null;
  bench_digest: string | null;
  pass_rate: number | null;
  created_at: string | null;
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

async function runReleaseReceipt(opts: CliOptions): Promise<ReleaseReceiptReport> {
  const receipt = await loadReleaseReceiptFile(opts.releaseReceipt ?? "");
  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? receipt.signature.kid;
  const jwk = selectKey(jwks.keys, kid);
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }

  const errors: string[] = [];
  // Hybrid envelope (ADR 0080, WS27-T09): a present ML-DSA-65 entry must
  // verify against its JWKS key, --require-pq demands a valid one. The
  // module verifier reports pass/fail only, so the PQ key resolution errors
  // land in `errors` here and a failed hybrid check reads as the generic
  // signature failure below.
  const pqOptions = pqVerifyOptions(opts, jwks, receipt.signatures, errors);
  // The signature covers the canonical JSON bytes of the receipt without its
  // "signature" field, exactly as produced by signReleaseReceipt().
  const signingBytes = Buffer.from(releaseReceiptSigningBytes(receipt), "utf8");
  let signatureValid = true;
  try {
    signatureValid = ed25519Verify(
      null,
      signingBytes,
      publicKey,
      Buffer.from(receipt.signature.value, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    errors.push("signature does not verify against this key");
  }
  const hybridValid = verifyReleaseReceiptSignature(
    receipt,
    publicKey,
    pqOptions,
  );
  if (!hybridValid && signatureValid) {
    errors.push("hybrid signature envelope does not verify against these keys");
  }
  signatureValid = signatureValid && hybridValid;

  // The document must additionally satisfy the receipt schema, so a receipt
  // that verifies but attests something malformed is still rejected.
  const parsed = FlowReleaseReceiptSchema.safeParse(receipt);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const at = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
      errors.push(`document is not a valid release receipt${at}: ${issue.message}`);
    }
  }

  return {
    valid: signatureValid && parsed.success,
    mode: "release-receipt",
    flow_id: typeof receipt.flowId === "string" ? receipt.flowId : null,
    flow_version:
      typeof receipt.flowVersion === "string" ? receipt.flowVersion : null,
    flow_digest:
      typeof receipt.flowDigest === "string" ? receipt.flowDigest : null,
    base_ref: typeof receipt.baseRef === "string" ? receipt.baseRef : null,
    base_flow_version:
      typeof receipt.baseFlowVersion === "string"
        ? receipt.baseFlowVersion
        : null,
    bench_digest:
      typeof receipt.benchDigest === "string" ? receipt.benchDigest : null,
    pass_rate:
      typeof receipt.results?.passRate === "number"
        ? receipt.results.passRate
        : null,
    created_at:
      typeof receipt.createdAt === "string" ? receipt.createdAt : null,
    algorithm: receipt.signature?.alg ?? null,
    kid: kid ?? receipt.signature?.kid ?? null,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printReleaseReceiptText(
  report: ReleaseReceiptReport,
  opts: CliOptions,
): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF flow release receipt verification (offline)");
  console.log("");
  console.log(line("receipt:", opts.releaseReceipt ?? "-"));
  console.log(line("flow:", report.flow_id ?? "-"));
  console.log(line("version:", report.flow_version ?? "-"));
  console.log(line("digest:", report.flow_digest ?? "-"));
  console.log(line("base ref:", report.base_ref ?? "-"));
  console.log(line("base version:", report.base_flow_version ?? "-"));
  console.log(line("bench digest:", report.bench_digest ?? "-"));
  console.log(
    line(
      "pass rate:",
      report.pass_rate === null ? "-" : `${(report.pass_rate * 100).toFixed(1)}%`,
    ),
  );
  console.log(line("created:", report.created_at ?? "-"));
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

interface CitationImpactVerifyReport {
  valid: boolean;
  mode: "citation-impact";
  generated_at: string | null;
  since: string | null;
  tenant_id: string | null;
  executions_checked: number | null;
  executions_affected: number | null;
  changed: number | null;
  removed: number | null;
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

async function runCitationImpact(
  opts: CliOptions,
): Promise<CitationImpactVerifyReport> {
  const path = opts.citationImpact ?? "";
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read citation impact file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`citation impact file is not valid JSON: ${path}`);
  }
  const report = doc as Partial<CitationImpactReport> & {
    summary?: {
      executions_checked?: unknown;
      executions_affected?: unknown;
      chunks?: Record<string, unknown>;
    };
  };
  if (report === null || typeof report !== "object" || Array.isArray(doc)) {
    throw new UsageError(`citation impact file is not a report object: ${path}`);
  }
  const signature = report.signature;
  if (
    signature === null ||
    typeof signature !== "object" ||
    typeof signature.kid !== "string" ||
    signature.kid === "" ||
    typeof signature.value !== "string" ||
    signature.value === ""
  ) {
    throw new UsageError("report is not signed");
  }
  if (signature.alg !== "EdDSA") {
    throw new UsageError(
      `citation impact file has an unsupported signature algorithm: ${path}`,
    );
  }

  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? signature.kid;
  const jwk = selectKey(jwks.keys, kid);
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }

  const errors: string[] = [];
  // The signature covers the canonical JSON bytes of the report without its
  // "signature" field, exactly as produced by signCitationImpact().
  const signingBytes = Buffer.from(citationImpactSigningBytes(report as Omit<CitationImpactReport, "signature">), "utf8");
  let signatureValid = true;
  try {
    signatureValid = ed25519Verify(
      null,
      signingBytes,
      publicKey,
      Buffer.from(signature.value, "base64url"),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    errors.push("signature does not verify against this key");
  }
  if (typeof report.generated_at !== "string") {
    errors.push('report has no "generated_at"');
  }
  if (typeof report.since !== "string") {
    errors.push('report has no "since"');
  }
  if (
    report.summary === null ||
    typeof report.summary !== "object" ||
    typeof report.summary.executions_affected !== "number"
  ) {
    errors.push('report has no "summary.executions_affected"');
  }

  const num = (value: unknown): number | null =>
    typeof value === "number" ? value : null;
  return {
    valid: signatureValid && errors.length === 0,
    mode: "citation-impact",
    generated_at:
      typeof report.generated_at === "string" ? report.generated_at : null,
    since: typeof report.since === "string" ? report.since : null,
    tenant_id:
      typeof report.tenant_id === "string" ? report.tenant_id : null,
    executions_checked: num(report.summary?.executions_checked),
    executions_affected: num(report.summary?.executions_affected),
    changed: num(report.summary?.chunks?.["changed"]),
    removed: num(report.summary?.chunks?.["removed"]),
    algorithm: signature.alg ?? null,
    kid,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printCitationImpactText(
  report: CitationImpactVerifyReport,
  opts: CliOptions,
): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF citation impact report verification (offline)");
  console.log("");
  console.log(line("report:", opts.citationImpact ?? "-"));
  console.log(line("generated:", report.generated_at ?? "-"));
  console.log(line("since:", report.since ?? "-"));
  console.log(line("tenant:", report.tenant_id ?? "(all tenants)"));
  console.log(
    line(
      "executions:",
      `${report.executions_checked ?? "-"} checked, ${report.executions_affected ?? "-"} affected`,
    ),
  );
  console.log(
    line("chunks:", `changed=${report.changed ?? "-"} removed=${report.removed ?? "-"}`),
  );
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

interface AibomVerifyReport {
  valid: boolean;
  mode: "aibom";
  flow_id: string | null;
  serial_number: string | null;
  content_digest: string | null;
  /** The `aibom_digest` a cross-checked receipt binds (ADR-0069 D6). */
  receipt_digest: string | null;
  /** Null without --receipt; otherwise whether both digests are equal. */
  digest_match: boolean | null;
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

/**
 * Load a flow AI-BOM document. Structural problems (unreadable, not JSON,
 * not an object, malformed signature member) are input errors (exit 2); a
 * well-formed document may still fail verification (exit 1). An absent
 * signature is NOT a structural problem — it makes the document invalid.
 */
async function loadAibomFile(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read AI-BOM file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`AI-BOM file is not valid JSON: ${path}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new UsageError(`AI-BOM file is not a document object: ${path}`);
  }
  const signature = (doc as Record<string, unknown>).signature;
  if (signature !== undefined) {
    if (signature === null || typeof signature !== "object" || Array.isArray(signature)) {
      throw new UsageError(`AI-BOM file has a malformed "signature" member: ${path}`);
    }
    // Two JSF shapes are well-formed (ADR 0080): the simple signer
    // (`value` present) and the multisignature (`signers[]`). Anything else
    // is a structural input error.
    const sig = signature as Record<string, unknown>;
    const isMultisignature =
      Array.isArray(sig.signers) &&
      sig.signers.every(
        (s) =>
          s !== null &&
          typeof s === "object" &&
          typeof (s as Record<string, unknown>).value === "string",
      );
    if (typeof sig.value !== "string" && !isMultisignature) {
      throw new UsageError(`AI-BOM file has a malformed "signature" member: ${path}`);
    }
  }
  return doc as Record<string, unknown>;
}

async function runAibom(opts: CliOptions): Promise<AibomVerifyReport> {
  const doc = await loadAibomFile(opts.aibom ?? "");
  // JSF shape (ADR 0080): the simple signer form or the multisignature form
  // `{ signers: [...] }`. Normalise both to a signer list; unknown
  // algorithms are ignored downstream (rule 5), so a future third signer
  // does not break this verifier.
  const rawSignature = doc.signature as
    | { algorithm?: unknown; keyId?: unknown; value?: string; signers?: unknown }
    | undefined;
  type AibomSigner = { algorithm?: unknown; keyId?: unknown; value: string };
  const signers: AibomSigner[] =
    rawSignature === undefined
      ? []
      : Array.isArray(rawSignature.signers)
        ? (rawSignature.signers as AibomSigner[])
        : // loadAibomFile rejects a signature without a string `value` unless
          // it is a multisignature, so the simple form always carries one here.
          [rawSignature as AibomSigner];
  const signature = signers.find(
    (s) => s.algorithm === undefined || s.algorithm === "Ed25519",
  );
  const pqSigner = signers.find((s) => s.algorithm === AIBOM_PQ_ALGORITHM);

  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? (typeof signature?.keyId === "string" ? signature.keyId : undefined);
  const jwk = selectKey(jwks.keys, kid);
  let publicKey: ReturnType<typeof createPublicKey>;
  try {
    publicKey = createPublicKey({ key: jwk, format: "jwk" });
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }

  const errors: string[] = [];
  // The signature covers the canonical JSON bytes of the document without its
  // "signature" member, exactly as produced by signFlowAibom(). An unsigned
  // document is rejected (exit 1), same as the citation-impact mode.
  let signatureValid = false;
  if (rawSignature === undefined) {
    errors.push("AI-BOM is not signed");
  } else {
    // JSF (the shape CycloneDX 1.6 mandates for `signature`) uses the explicit
    // Ed* name, not the generic JWA "EdDSA". Signers with an unknown
    // algorithm are ignored, not rejected (rule 5 of ADR 0080).
    const signingBytes = Buffer.from(aibomSigningBytes(doc), "utf8");
    if (signature === undefined) {
      // Multisignature without an Ed25519 signer: this verifier is built
      // around the evidence key and has nothing to check the document against.
      errors.push("AI-BOM has no Ed25519 signer");
      signatureValid = false;
    } else {
      try {
        signatureValid = ed25519Verify(
          null,
          signingBytes,
          publicKey,
          Buffer.from(signature.value ?? "", "base64url"),
        );
      } catch {
        signatureValid = false;
      }
      if (!signatureValid) {
        errors.push("signature does not verify against this key");
      }
    }
    // Post-quantum signer (ADR 0080): present means it MUST verify — a
    // broken or keyless PQ signer fails the document, never a downgrade to
    // "valid on Ed25519 alone".
    if (pqSigner !== undefined) {
      const pqKid = typeof pqSigner.keyId === "string" ? pqSigner.keyId : undefined;
      let pqValid = false;
      try {
        const pqJwk = selectKey(jwks.keys, pqKid);
        if (pqJwk.kty !== "AKP" || typeof pqJwk.pub !== "string") {
          errors.push(
            `JWKS key "${pqJwk.kid ?? pqKid ?? "?"}" is not a ML-DSA-65 (AKP) public key`,
          );
        } else {
          pqValid = verifyEvidencePqBytes(
            base64UrlDecode(pqJwk.pub),
            signingBytes,
            pqSigner.value,
          );
        }
      } catch (err) {
        errors.push(
          err instanceof UsageError
            ? err.message
            : "post-quantum signature could not be verified",
        );
      }
      if (!pqValid && !errors.some((e) => e.includes("ML-DSA-65"))) {
        errors.push("post-quantum signature does not verify against this key");
      }
      signatureValid = signatureValid && pqValid;
    } else if (opts.requirePq === true) {
      // WS27-T09: --require-pq demands a ML-DSA-65 signer; an Ed25519-only
      // AI-BOM fails instead of quietly passing on its legacy signature.
      errors.push("post-quantum signature required but absent");
      signatureValid = false;
    }
  }

  // The document must additionally satisfy the AI-BOM schema, so a document
  // that verifies but is malformed CycloneDX is still rejected.
  const parsed = FlowAibomSchema.safeParse(doc);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const at = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
      errors.push(`document is not a valid flow AI-BOM${at}: ${issue.message}`);
    }
  }

  // Stable content digest (ADR-0069 D6): independent of the signature and the
  // generation timestamp, so it equals the X-AIBOM-Digest of the same revision.
  const contentDigest = parsed.success ? aibomContentDigest(doc) : null;

  // Cross-check against a Decision_Receipt (ADR-0069 D6): the receipt must
  // carry an aibom_digest and it must equal this document's content digest.
  // The receipt's own COSE signature is verified against the same JWKS first,
  // so a forged receipt payload cannot fake the match.
  let receiptDigest: string | null = null;
  let digestMatch: boolean | null = null;
  if (opts.receipt !== undefined) {
    const { coseBytes } = await loadReceipt(opts.receipt);
    let receiptKid: string | undefined;
    try {
      receiptKid = decodeProtectedHeader(cborDecodeSign1(coseBytes).protectedBytes).kid;
    } catch {
      receiptKid = undefined;
    }
    const receiptJwk = selectKey(jwks.keys, receiptKid);
    let receiptSignatureValid = false;
    try {
      receiptSignatureValid = await coseSign1Verify(
        cborDecodeSign1(coseBytes),
        jwkToEd25519RawKey(receiptJwk),
      );
    } catch {
      receiptSignatureValid = false;
    }
    if (!receiptSignatureValid) {
      errors.push("receipt signature does not verify against this key");
    }
    const payload = decodeReceiptPayload(coseBytes);
    if (payload === undefined) {
      errors.push("receipt payload could not be decoded");
    } else if (typeof payload.aibom_digest !== "string") {
      errors.push("receipt carries no aibom_digest (issued without an AI-BOM binding)");
    } else {
      receiptDigest = payload.aibom_digest;
      digestMatch = contentDigest !== null && contentDigest === receiptDigest;
      if (!digestMatch) {
        errors.push(
          `content digest does not match the receipt: AI-BOM ${contentDigest ?? "undeterminable"} != receipt ${receiptDigest}`,
        );
      }
    }
  }

  // Informational: the flow id the document attests (metadata property).
  const metadata = (doc.metadata ?? {}) as Record<string, unknown>;
  const properties = Array.isArray(metadata.properties) ? metadata.properties : [];
  const flowIdProp = properties.find(
    (p) => p !== null && typeof p === "object" && (p as { name?: unknown }).name === "atf:flow_id",
  ) as { value?: unknown } | undefined;

  return {
    // Every recorded error invalidates: an absent binding or an unverifiable
    // receipt must not leave the report "valid" just because digest_match
    // stayed null.
    valid: signatureValid && parsed.success && errors.length === 0,
    mode: "aibom",
    flow_id: typeof flowIdProp?.value === "string" ? flowIdProp.value : null,
    serial_number: typeof doc.serialNumber === "string" ? doc.serialNumber : null,
    content_digest: contentDigest,
    receipt_digest: receiptDigest,
    digest_match: digestMatch,
    algorithm:
      typeof signature?.algorithm === "string" ? signature.algorithm : "Ed25519",
    kid: kid ?? null,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printAibomText(report: AibomVerifyReport, opts: CliOptions): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF flow AI-BOM verification (offline)");
  console.log("");
  console.log(line("aibom:", opts.aibom ?? "-"));
  console.log(line("flow:", report.flow_id ?? "-"));
  console.log(line("serial:", report.serial_number ?? "-"));
  console.log(line("digest:", report.content_digest ?? "-"));
  if (opts.receipt !== undefined) {
    console.log(line("receipt:", opts.receipt));
    console.log(line("receipt digest:", report.receipt_digest ?? "-"));
    console.log(
      line(
        "digest match:",
        report.digest_match === null ? "-" : report.digest_match ? "YES" : "NO",
      ),
    );
  }
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

// -------------------------------------------------------------------------
// Static information-flow proof (ADR 0077, WS23-T09)
// -------------------------------------------------------------------------

interface IfcProofVerifyReport {
  valid: boolean;
  mode: "ifc-proof";
  flow_id: string | null;
  verdict: string | null;
  content_digest: string | null;
  /** The `flowDigest` the proof carries. */
  flow_digest: string | null;
  /** The `--flow-digest` the caller required; null without it. */
  expected_flow_digest: string | null;
  /** Null without --flow-digest; otherwise whether both digests are equal. */
  digest_match: boolean | null;
  created_at: string | null;
  sinks: Array<{
    node_id: string;
    kind: string;
    ref: string;
    status: string;
    reaching_classes: string[];
  }>;
  violated_count: number;
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

/**
 * Load an `atf.ifc-proof/1` document. Structural problems (unreadable, not
 * JSON, wrong `schema`, malformed signature member) are input errors
 * (exit 2); a well-formed document may still fail verification (exit 1).
 * An absent signature is NOT a structural problem — it makes the document
 * invalid, mirroring the citation-impact and AI-BOM modes.
 */
async function loadIfcProofFile(path: string): Promise<Record<string, unknown>> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    throw new UsageError(`cannot read IFC proof file: ${path}`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`IFC proof file is not valid JSON: ${path}`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new UsageError(`IFC proof file is not a document object: ${path}`);
  }
  const top = doc as Record<string, unknown>;
  if (top.schema !== IFC_PROOF_SCHEMA_ID) {
    throw new UsageError(
      `IFC proof file has no "schema" of "${IFC_PROOF_SCHEMA_ID}": ${path}`,
    );
  }
  const signature = top.signature;
  if (signature !== undefined) {
    if (
      signature === null ||
      typeof signature !== "object" ||
      Array.isArray(signature) ||
      typeof (signature as Record<string, unknown>).sig !== "string"
    ) {
      throw new UsageError(`IFC proof file has a malformed "signature" member: ${path}`);
    }
  }
  return top;
}

async function runIfcProof(opts: CliOptions): Promise<IfcProofVerifyReport> {
  const doc = await loadIfcProofFile(opts.ifcProof ?? "");
  const signature = doc.signature as
    | { alg?: unknown; kid?: unknown; sig?: string }
    | undefined;

  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? (typeof signature?.kid === "string" ? signature.kid : undefined);
  const jwk = selectKey(jwks.keys, kid);
  let publicKeyRaw: Uint8Array;
  try {
    publicKeyRaw = jwkToEd25519RawKey(jwk);
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }

  const errors: string[] = [];

  // The document must satisfy the atf.ifc-proof/1 schema before any of its
  // fields are trusted — same gate as the reference-pack manifest.
  const parsed = IfcProofSchema.safeParse(doc);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const at = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
      errors.push(`document is not a valid IFC proof${at}: ${issue.message}`);
    }
  }

  // Signature over the canonical JSON without the "signature" member
  // (mirrors signIfcProof). Unsigned fails, like every other mode. The
  // verifier never throws: a bad signature is an error, not an exception.
  let signatureValid = false;
  if (signature === undefined) {
    errors.push("IFC proof is not signed");
  } else {
    if (signature.alg !== undefined && signature.alg !== "EdDSA") {
      errors.push(`unsupported signature algorithm: ${String(signature.alg)}`);
    }
    // Hybrid envelope (ADR 0080, WS27-T09): a present ML-DSA-65 entry must
    // verify against its JWKS key, --require-pq demands a valid one. The
    // module verifier reports pass/fail only, so on failure the CLI re-runs
    // verifyHybrid over the same bytes to name the reason in the report.
    const docSignatures = (doc as { signatures?: readonly EvidenceSignature[] })
      .signatures;
    const pqOptions = pqVerifyOptions(opts, jwks, docSignatures, errors);
    try {
      signatureValid = verifyIfcProofSignature(
        doc as unknown as IfcProof,
        publicKeyRaw,
        undefined,
        pqOptions,
      );
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      const hybrid = verifyHybrid(ifcProofSigningBytes(doc as unknown as IfcProof), docSignatures, {
        ed25519: {
          publicKey: publicKeyRaw,
          ...(typeof signature.kid === "string" ? { kid: signature.kid } : {}),
        },
        ...(pqOptions.pqPublicKey !== undefined
          ? {
              pq: {
                publicKey: pqOptions.pqPublicKey,
                ...(pqOptions.pqKid !== undefined ? { kid: pqOptions.pqKid } : {}),
              },
            }
          : {}),
        ...(pqOptions.requirePq === true ? { requirePq: true } : {}),
      });
      const details = hybrid.errors.filter((e) => !errors.includes(e));
      if (details.length > 0) {
        errors.push(...details);
      } else {
        errors.push("signature does not verify against this key");
      }
    }
  }

  // Stable content digest (mirrors aibomContentDigest): independent of the
  // signature and the generation timestamp — this is what the AI-BOM
  // property of WS23-T10 binds to.
  const contentDigest = parsed.success
    ? ifcProofContentDigest(parsed.data)
    : null;

  // Optional binding to a flow revision (ADR 0077): the proof's own
  // flowDigest must equal the digest the caller supplied.
  const flowDigest =
    parsed.success && typeof parsed.data.flowDigest === "string"
      ? parsed.data.flowDigest
      : null;
  let digestMatch: boolean | null = null;
  if (opts.flowDigest !== undefined) {
    digestMatch = flowDigest !== null && flowDigest === opts.flowDigest;
    if (!digestMatch) {
      errors.push(
        `flow digest does not match: proof ${flowDigest ?? "undeterminable"} != expected ${opts.flowDigest}`,
      );
    }
  }

  // The proof is genuine but attests a violation: like the policy-proof
  // mode, a genuine "violated" verdict is reported honestly — signature
  // valid, document invalid.
  const verdict = parsed.success ? parsed.data.verdict : null;
  if (signatureValid && parsed.success && verdict !== "holds") {
    errors.push(`the proof is genuine but its verdict is "${verdict ?? "?"}", not "holds"`);
  }

  const sinks =
    parsed.success && Array.isArray(parsed.data.sinks)
      ? parsed.data.sinks.map((s) => ({
          node_id: s.nodeId,
          kind: s.sink.kind,
          ref: s.sink.ref,
          status: s.status,
          reaching_classes: [...s.reachingClasses],
        }))
      : [];

  return {
    valid: signatureValid && parsed.success && verdict === "holds" && errors.length === 0,
    mode: "ifc-proof",
    flow_id: parsed.success ? parsed.data.flowId : null,
    verdict,
    content_digest: contentDigest,
    flow_digest: flowDigest,
    expected_flow_digest: opts.flowDigest ?? null,
    digest_match: digestMatch,
    created_at: parsed.success ? parsed.data.createdAt : null,
    sinks,
    violated_count: sinks.filter((s) => s.status === "violated").length,
    algorithm: typeof signature?.alg === "string" ? signature.alg : "EdDSA",
    kid: kid ?? null,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printIfcProofText(report: IfcProofVerifyReport, opts: CliOptions): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF information-flow proof verification (offline)");
  console.log("");
  console.log(line("proof:", opts.ifcProof ?? "-"));
  console.log(line("flow:", report.flow_id ?? "-"));
  console.log(line("flow digest:", report.flow_digest ?? "-"));
  if (opts.flowDigest !== undefined) {
    console.log(line("expected:", opts.flowDigest));
    console.log(
      line(
        "digest match:",
        report.digest_match === null ? "-" : report.digest_match ? "YES" : "NO",
      ),
    );
  }
  console.log(line("content:", report.content_digest ?? "-"));
  console.log(line("created:", report.created_at ?? "-"));
  console.log(line("verdict:", report.verdict ?? "-"));
  for (const s of report.sinks) {
    console.log(
      line(
        `  ${s.node_id}:`,
        `${s.kind} ${s.ref} — ${s.status} (${s.reaching_classes.join(",")})`,
      ),
    );
  }
  if (report.violated_count > 0) {
    console.log(line("violated:", String(report.violated_count)));
  }
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

// -------------------------------------------------------------------------
// OSCAL export with detached signature (ADR 0078 decision 6, WS24-T11)
// -------------------------------------------------------------------------

interface OscalVerifyReport {
  valid: boolean;
  mode: "oscal";
  document: string;
  signature_file: string;
  /** Which OSCAL top-level model the document carries. */
  model: string | null;
  /** metadata.version of the document, when present. */
  document_version: string | null;
  /** uuid of the document root, when present. */
  uuid: string | null;
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

const OSCAL_MODELS = [
  "catalog",
  "component-definition",
  "assessment-results",
] as const;

/**
 * Verify an OSCAL document against its detached Ed25519 signature
 * (ADR 0078 decision 6): the signature file (`--sig`, default
 * `<document>.sig.json`) carries `{ algorithm, keyId, value }`; the signed
 * bytes are the canonical JSON of the document as read from disk. Structural
 * problems (unreadable document or signature file, non-JSON, unknown top-
 * level model, malformed signature member) are input errors (exit 2); a
 * signature that does not verify fails verification (exit 1). The document
 * itself is not schema-validated here — the official OSCAL schemas are
 * validated by the export tests, and third-party tooling consumes the
 * document unchanged.
 */
async function runOscal(opts: CliOptions): Promise<OscalVerifyReport> {
  const documentPath = opts.oscal ?? "";
  const signaturePath = opts.sig ?? oscalSignatureFileName(documentPath);
  let documentText: string;
  try {
    documentText = await readFile(documentPath, "utf8");
  } catch {
    throw new UsageError(`cannot read OSCAL document: ${documentPath}`);
  }
  let document: unknown;
  try {
    document = JSON.parse(documentText);
  } catch {
    throw new UsageError(`OSCAL document is not valid JSON: ${documentPath}`);
  }
  if (document === null || typeof document !== "object" || Array.isArray(document)) {
    throw new UsageError(`OSCAL document is not an object: ${documentPath}`);
  }
  const doc = document as Record<string, unknown>;
  const model = OSCAL_MODELS.find((m) => doc[m] !== undefined);
  if (model === undefined) {
    throw new UsageError(
      `OSCAL document has none of the top-level models ${OSCAL_MODELS.map((m) => `"${m}"`).join(", ")}: ${documentPath}`,
    );
  }
  const root = doc[model] as Record<string, unknown>;
  const metadata =
    root.metadata !== null && typeof root.metadata === "object"
      ? (root.metadata as Record<string, unknown>)
      : {};

  let signatureText: string;
  try {
    signatureText = await readFile(signaturePath, "utf8");
  } catch {
    throw new UsageError(`cannot read OSCAL signature file: ${signaturePath}`);
  }
  let signatureDoc: unknown;
  try {
    signatureDoc = JSON.parse(signatureText);
  } catch {
    throw new UsageError(
      `OSCAL signature file is not valid JSON: ${signaturePath}`,
    );
  }
  if (!isOscalDetachedSignature(signatureDoc)) {
    throw new UsageError(
      `OSCAL signature file is not a detached Ed25519 signature: ${signaturePath}`,
    );
  }
  const signature: OscalDetachedSignature = signatureDoc;

  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? signature.keyId;
  const jwk = selectKey(jwks.keys, kid);
  let publicKeyRaw: Uint8Array;
  try {
    publicKeyRaw = jwkToEd25519RawKey(jwk);
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }

  const errors: string[] = [];
  // Hybrid envelope (ADR 0080, WS27-T09): a present ML-DSA-65 entry in the
  // detached signature file must verify against its JWKS key, --require-pq
  // demands a valid one. Fail-closed, never a downgrade to Ed25519-only.
  const pqOptions = pqVerifyOptions(opts, jwks, signature.signatures, errors);
  const signatureValid = verifyOscalDocumentSignature(
    publicKeyRaw,
    documentText,
    signature,
    pqOptions,
  );
  if (!signatureValid && errors.length === 0) {
    errors.push("signature does not verify against this key");
  }

  return {
    valid: signatureValid,
    mode: "oscal",
    document: documentPath,
    signature_file: signaturePath,
    model,
    document_version:
      typeof metadata.version === "string" ? metadata.version : null,
    uuid: typeof root.uuid === "string" ? root.uuid : null,
    algorithm: signature.algorithm,
    kid: kid ?? null,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printOscalText(report: OscalVerifyReport): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF OSCAL document verification (offline, detached signature)");
  console.log("");
  console.log(line("document:", report.document));
  console.log(line("model:", report.model ?? "-"));
  console.log(line("uuid:", report.uuid ?? "-"));
  console.log(line("version:", report.document_version ?? "-"));
  console.log(line("signature:", report.signature_file));
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

// -------------------------------------------------------------------------
// Reference evidence pack (ADR 0074)
// -------------------------------------------------------------------------

interface ReferencePackVerifyReport {
  valid: boolean;
  mode: "reference-pack";
  dir: string;
  atf_version: string | null;
  created_at: string | null;
  content_digest: string | null;
  posture_score: number | null;
  min_score: number;
  critical_failures: string[];
  files_present: number;
  files_missing: number;
  /** Manifest entries whose recorded hash the on-disk file did not match. */
  hash_mismatches: string[];
  /** Manifest entries with a hash that are not on disk. */
  absent_files: string[];
  algorithm: string | null;
  kid: string | null;
  signature_valid: boolean;
  verifier: string | null;
  errors: string[];
}

/**
 * Verify a reference evidence pack directory (ADR 0074 decision 3): the
 * manifest signature against the JWKS key, the hash of every file the
 * manifest lists, and the posture score against `--min-score`. An unreadable
 * or non-JSON manifest is an input error (exit 2); a well-formed manifest
 * with a bad signature, a tampered or absent file, or a score below the
 * threshold fails verification (exit 1). Parts the manifest records as
 * `missing` are honest absence, not failure — they are reported, not hashed.
 */
async function runReferencePack(opts: CliOptions): Promise<ReferencePackVerifyReport> {
  const dir = opts.referencePack ?? "";
  let text: string;
  try {
    text = await readFile(`${dir}/manifest.json`, "utf8");
  } catch {
    throw new UsageError(`cannot read reference pack manifest: ${dir}/manifest.json`);
  }
  let doc: unknown;
  try {
    doc = JSON.parse(text);
  } catch {
    throw new UsageError(`reference pack manifest is not valid JSON: ${dir}/manifest.json`);
  }
  if (doc === null || typeof doc !== "object" || Array.isArray(doc)) {
    throw new UsageError(`reference pack manifest is not an object: ${dir}/manifest.json`);
  }
  const manifest = doc as Record<string, unknown>;
  const signature = manifest.signature as
    | { algorithm?: unknown; keyId?: unknown; value?: string }
    | undefined;

  const jwks = await loadJwks(opts.jwks);
  const kid = opts.kid ?? (typeof signature?.keyId === "string" ? signature.keyId : undefined);
  const jwk = selectKey(jwks.keys, kid);
  let publicKeyRaw: Uint8Array;
  try {
    publicKeyRaw = jwkToEd25519RawKey(jwk);
  } catch {
    throw new UsageError(`JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`);
  }

  const errors: string[] = [];

  // The manifest must satisfy the atf.reference-pack/1 schema before any of
  // its fields are trusted — same gate the pure module applies.
  const parsed = ReferencePackManifestSchema.safeParse(manifest);
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const at = issue.path.length > 0 ? ` at ${issue.path.join(".")}` : "";
      errors.push(`manifest is not a valid reference pack manifest${at}: ${issue.message}`);
    }
  }

  // Signature over the canonical JSON without the "signature" member
  // (mirrors signReferencePackManifest). Unsigned fails, like every mode.
  let signatureValid = false;
  if (signature === undefined) {
    errors.push("reference pack manifest is not signed");
  } else {
    if (signature.algorithm !== undefined && signature.algorithm !== "Ed25519") {
      errors.push(`unsupported signature algorithm: ${String(signature.algorithm)}`);
    }
    // Hybrid envelope (ADR 0080, WS27-T09): a present ML-DSA-65 entry must
    // verify against its JWKS key, --require-pq demands a valid one. The
    // module verifier reports pass/fail only, so on failure the CLI re-runs
    // verifyHybrid over the same bytes to name the reason in the report.
    const pqOptions = pqVerifyOptions(
      opts,
      jwks,
      manifest.signatures as readonly EvidenceSignature[] | undefined,
      errors,
    );
    try {
      signatureValid = verifyReferencePackSignature(manifest, publicKeyRaw, pqOptions);
    } catch {
      signatureValid = false;
    }
    if (!signatureValid) {
      const hybrid = verifyHybrid(
        referencePackSigningBytes(manifest),
        manifest.signatures as readonly EvidenceSignature[] | undefined,
        {
          ed25519: {
            publicKey: publicKeyRaw,
            ...(typeof signature.keyId === "string"
              ? { kid: signature.keyId }
              : {}),
          },
          ...(pqOptions.pqPublicKey !== undefined
            ? {
                pq: {
                  publicKey: pqOptions.pqPublicKey,
                  ...(pqOptions.pqKid !== undefined
                    ? { kid: pqOptions.pqKid }
                    : {}),
                },
              }
            : {}),
          ...(pqOptions.requirePq === true ? { requirePq: true } : {}),
        },
      );
      const details = hybrid.errors.filter((e) => !errors.includes(e));
      if (details.length > 0) {
        errors.push(...details);
      } else {
        errors.push("signature does not verify against this key");
      }
    }
  }

  // Re-hash every present file (only once the manifest is structurally
  // sound — a malformed files list is not hashed against guesses).
  const hashMismatches: string[] = [];
  const absentFiles: string[] = [];
  let filesPresent = 0;
  let filesMissing = 0;
  if (parsed.success) {
    for (const file of parsed.data.files) {
      if (file.missing === true) {
        filesMissing++;
        continue;
      }
      let fileBytes: Uint8Array;
      try {
        fileBytes = Buffer.from(await readFile(`${dir}/${file.name}`));
      } catch {
        absentFiles.push(file.name);
        errors.push(`file listed in the manifest is absent: ${file.name}`);
        continue;
      }
      filesPresent++;
      const actual = createHash("sha256").update(fileBytes).digest("hex");
      if (actual !== file.sha256) {
        hashMismatches.push(file.name);
        errors.push(
          `file hash mismatch for ${file.name}: manifest ${file.sha256} != on disk ${actual}`,
        );
      }
    }
    if (parsed.data.postureScore < opts.minScore) {
      errors.push(
        `posture score ${parsed.data.postureScore} is below the required minimum ${opts.minScore}`,
      );
    }
  }

  return {
    valid: signatureValid && parsed.success && errors.length === 0,
    mode: "reference-pack",
    dir,
    atf_version: parsed.success ? parsed.data.atfVersion : null,
    created_at: parsed.success ? parsed.data.createdAt : null,
    content_digest: parsed.success ? referencePackContentDigest(manifest) : null,
    posture_score: parsed.success ? parsed.data.postureScore : null,
    min_score: opts.minScore,
    critical_failures: parsed.success ? parsed.data.criticalFailures : [],
    files_present: filesPresent,
    files_missing: filesMissing,
    hash_mismatches: hashMismatches,
    absent_files: absentFiles,
    algorithm:
      typeof signature?.algorithm === "string" ? signature.algorithm : "Ed25519",
    kid: kid ?? null,
    signature_valid: signatureValid,
    verifier: opts.jwks,
    errors,
  };
}

function printReferencePackText(
  report: ReferencePackVerifyReport,
  opts: CliOptions,
): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF reference evidence pack verification (offline)");
  console.log("");
  console.log(line("pack:", report.dir));
  console.log(line("atf version:", report.atf_version ?? "-"));
  console.log(line("collected:", report.created_at ?? "-"));
  console.log(line("digest:", report.content_digest ?? "-"));
  console.log(
    line(
      "posture:",
      report.posture_score === null
        ? "-"
        : `${report.posture_score} (min ${opts.minScore})`,
    ),
  );
  console.log(line("critical:", report.critical_failures.join(",") || "none"));
  console.log(
    line(
      "files:",
      `${report.files_present} present, ${report.files_missing} missing` +
        (report.hash_mismatches.length > 0
          ? `, ${report.hash_mismatches.length} tampered`
          : "") +
        (report.absent_files.length > 0
          ? `, ${report.absent_files.length} absent`
          : ""),
    ),
  );
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

// -------------------------------------------------------------------------
// C2PA content credentials (ADR 0071)
// -------------------------------------------------------------------------

/**
 * Failure code the C2PA reader always reports for a signing credential whose
 * chain does not reach a trusted root. With a private CA (the deployment ADR
 * 0071 commits to) this is expected and informational: integrity is what this
 * tool verifies, trust lists are a deployment concern
 * (docs/runbooks/c2pa-certificates.md).
 */
const C2PATOOL_TRUST_WARNING = "signingCredential.untrusted";

/** Minimal typing of the `c2patool` reader report (only fields used here). */
interface C2paReaderAssertion {
  label: string;
  data?: Record<string, unknown>;
}
interface C2paReaderManifest {
  assertions?: C2paReaderAssertion[];
  claim_generator_info?: { name?: string; version?: string }[];
}
interface C2paReaderReport {
  active_manifest?: string;
  manifests?: Record<string, C2paReaderManifest>;
  validation_state?: string;
  validation_results?: {
    activeManifest?: { failure?: { code: string }[] };
  };
}

interface C2paVerifyReport {
  valid: boolean;
  mode: "c2pa";
  image: string;
  /** External manifest store (--manifest), null for embedded manifests. */
  manifest_store: string | null;
  /** The reader's verdict: "Valid"/"Trusted" pass, "Invalid" fails. */
  validation_state: string | null;
  /** Integrity failures from the reader; empty when the asset verifies. */
  failures: string[];
  /** Codes reported as failures that do not invalidate (trust warning). */
  warnings: string[];
  claim_generator: string | null;
  /** The Decision_Receipt the io.atf.receipt assertion links to. */
  receipt_id: string | null;
  response_hash: string | null;
  /** With --receipt: the receipt file and whether the linkage matches. */
  receipt_file: string | null;
  receipt_receipt_id: string | null;
  receipt_response_hash: string | null;
  receipt_id_match: boolean | null;
  response_hash_match: boolean | null;
  errors: string[];
}

/**
 * Validate an image's C2PA manifest with the pinned `c2patool` reference
 * implementation and check the `io.atf.receipt` linkage (ADR 0071). The
 * binary runs with an isolated, settings-free HOME/XDG directory so a
 * leftover `c2patool` settings file cannot change the verdict.
 *
 * Outcome mapping (empirically pinned in
 * `apps/runtime/src/compliance/__tests__/c2pa-reference-validator.test.ts`):
 * a missing binary is an input error (exit 2); an asset with no claim at all
 * ("No claim found") is a failed verification (exit 1) — the question this
 * mode answers is whether the asset carries valid credentials, and it does
 * not; an asset the binary cannot parse at all is an input error. Otherwise
 * the reader JSON carries the verdict: `validation_state` plus the active
 * manifest's failure codes, minus the always-expected trust warning for a
 * private-CA credential.
 */
async function runC2pa(opts: CliOptions): Promise<C2paVerifyReport> {
  const imagePath = opts.c2pa ?? "";
  try {
    await readFile(imagePath);
  } catch {
    throw new UsageError(`cannot read image file: ${imagePath}`);
  }
  if (opts.manifest !== undefined) {
    try {
      await readFile(opts.manifest);
    } catch {
      throw new UsageError(
        `cannot read C2PA manifest store: ${opts.manifest}`,
      );
    }
  }
  const binary = process.env["ATF_C2PATOOL_BINARY"] ?? "c2patool";
  const workDir = await mkdtemp(join(tmpdir(), "atf-verify-c2pa-"));
  let reader: C2paReaderReport;
  let exitStatus: number;
  let stderrText: string;
  try {
    const proc = spawnSync(
      binary,
      [
        imagePath,
        ...(opts.manifest !== undefined
          ? ["--external-manifest", opts.manifest]
          : []),
      ],
      {
        cwd: workDir,
        encoding: "utf8",
        env: {
          PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
          HOME: workDir,
          XDG_CONFIG_HOME: workDir,
        },
        maxBuffer: 32 * 1024 * 1024,
      },
    );
    if (proc.error !== undefined) {
      throw new UsageError(
        `cannot run ${binary}: ${proc.error.message}; the pinned c2patool reference binary must be installed (see docs/runbooks/c2pa-certificates.md)`,
      );
    }
    exitStatus = proc.status ?? 1;
    stderrText = proc.stderr ?? "";
    if (exitStatus !== 0) {
      if (!stderrText.includes("No claim found")) {
        throw new UsageError(
          `c2patool could not read the asset: ${stderrText.trim().slice(0, 300) || `exit ${exitStatus}`}`,
        );
      }
      reader = {};
    } else {
      try {
        reader = JSON.parse(proc.stdout) as C2paReaderReport;
      } catch {
        throw new UsageError("c2patool produced no parseable reader report");
      }
    }
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }

  const errors: string[] = [];
  const allFailures = (
    reader.validation_results?.activeManifest?.failure ?? []
  ).map((f) => f.code);
  const warnings = allFailures.filter((c) => c === C2PATOOL_TRUST_WARNING);
  const failures = allFailures.filter((c) => c !== C2PATOOL_TRUST_WARNING);
  const state = reader.validation_state ?? null;
  if (exitStatus !== 0) {
    errors.push("image carries no C2PA claim (unsigned asset)");
  } else if (state !== "Valid" && state !== "Trusted") {
    errors.push(`validation state is ${state ?? "missing"}`);
    for (const code of failures) errors.push(`reader failure: ${code}`);
  } else if (failures.length > 0) {
    // Defensive: a Valid state with failure codes other than the trust
    // warning would contradict the reader's own verdict — never trust it.
    for (const code of failures) errors.push(`reader failure: ${code}`);
  }

  const manifests = reader.manifests ?? {};
  const active =
    reader.active_manifest !== undefined
      ? manifests[reader.active_manifest]
      : undefined;
  let claimGenerator: string | null = null;
  let manifestReceiptId: string | null = null;
  let manifestResponseHash: string | null = null;
  if (active === undefined) {
    if (exitStatus === 0) errors.push("reader report has no active manifest");
  } else {
    const generator = active.claim_generator_info?.[0];
    claimGenerator =
      generator?.name !== undefined
        ? `${generator.name} ${generator.version ?? ""}`.trim()
        : null;
    const receiptAssertion = active.assertions?.find(
      (a) => a.label === ATF_RECEIPT_ASSERTION_LABEL,
    );
    const data = receiptAssertion?.data;
    if (typeof data?.["receipt_id"] === "string" && data["receipt_id"] !== "") {
      manifestReceiptId = data["receipt_id"];
    } else {
      errors.push(
        `manifest carries no ${ATF_RECEIPT_ASSERTION_LABEL} assertion linking a Decision_Receipt`,
      );
    }
    if (typeof data?.["response_hash"] === "string") {
      manifestResponseHash = data["response_hash"];
    }
  }

  // Cross-check against the receipt store (ADR 0071): the receipt's COSE
  // signature is verified against the JWKS first, so a forged receipt
  // payload cannot fake the linkage — same rule as the --aibom cross-check.
  let receiptReceiptId: string | null = null;
  let receiptResponseHash: string | null = null;
  let receiptIdMatch: boolean | null = null;
  let responseHashMatch: boolean | null = null;
  if (opts.receipt !== undefined) {
    const { coseBytes } = await loadReceipt(opts.receipt);
    let receiptKid: string | undefined;
    try {
      receiptKid = decodeProtectedHeader(cborDecodeSign1(coseBytes).protectedBytes).kid;
    } catch {
      receiptKid = undefined;
    }
    const jwks = await loadJwks(opts.jwks);
    const receiptJwk = selectKey(jwks.keys, receiptKid);
    let receiptSignatureValid = false;
    try {
      receiptSignatureValid = await coseSign1Verify(
        cborDecodeSign1(coseBytes),
        jwkToEd25519RawKey(receiptJwk),
      );
    } catch {
      receiptSignatureValid = false;
    }
    if (!receiptSignatureValid) {
      errors.push("receipt signature does not verify against this key");
    }
    const payload = decodeReceiptPayload(coseBytes);
    if (payload === undefined) {
      errors.push("receipt payload could not be decoded");
    } else {
      receiptReceiptId = payload.receipt_id;
      receiptResponseHash = payload.response_hash;
      receiptIdMatch =
        manifestReceiptId !== null && manifestReceiptId === receiptReceiptId;
      if (!receiptIdMatch) {
        errors.push(
          `manifest links receipt ${manifestReceiptId ?? "none"}, the receipt file is ${receiptReceiptId}`,
        );
      }
      if (manifestResponseHash !== null) {
        responseHashMatch = manifestResponseHash === receiptResponseHash;
        if (!responseHashMatch) {
          errors.push(
            `manifest response hash ${manifestResponseHash} does not match the receipt's ${receiptResponseHash ?? "none"}`,
          );
        }
      }
    }
  }

  return {
    valid: errors.length === 0,
    mode: "c2pa",
    image: imagePath,
    manifest_store: opts.manifest ?? null,
    validation_state: state,
    failures,
    warnings,
    claim_generator: claimGenerator,
    receipt_id: manifestReceiptId,
    response_hash: manifestResponseHash,
    receipt_file: opts.receipt ?? null,
    receipt_receipt_id: receiptReceiptId,
    receipt_response_hash: receiptResponseHash,
    receipt_id_match: receiptIdMatch,
    response_hash_match: responseHashMatch,
    errors,
  };
}

function printC2paText(report: C2paVerifyReport, opts: CliOptions): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF C2PA content credentials verification (offline)");
  console.log("");
  console.log(line("image:", opts.c2pa ?? "-"));
  if (opts.manifest !== undefined) console.log(line("store:", opts.manifest));
  console.log(line("state:", report.validation_state ?? "-"));
  console.log(line("generator:", report.claim_generator ?? "-"));
  console.log(line("receipt id:", report.receipt_id ?? "-"));
  console.log(line("resp. hash:", report.response_hash ?? "-"));
  if (opts.receipt !== undefined) {
    console.log(line("receipt:", opts.receipt));
    console.log(
      line(
        "id match:",
        report.receipt_id_match === null
          ? "-"
          : report.receipt_id_match
            ? "YES"
            : "NO",
      ),
    );
    console.log(
      line(
        "hash match:",
        report.response_hash_match === null
          ? "-"
          : report.response_hash_match
            ? "YES"
            : "NO",
      ),
    );
  }
  if (report.warnings.length > 0) {
    console.log("");
    for (const w of report.warnings) {
      console.log(`  ~ ${w} (private CA: trust list is a deployment concern)`);
    }
  }
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

interface AuditExportReport {
  valid: boolean;
  mode: "audit-export";
  /** Number of records in the export. */
  lines: number;
  first_id: number | null;
  last_id: number | null;
  /** Number of records the chain walk verified. */
  checked: number;
  /** Records that only verify under the legacy (pre-canonicalization) hash form. */
  legacy_form: number;
  broken_at_id: number | null;
  broken_at_reason: string | null;
  /** Present only with --anchor. */
  anchor_status?: "valid" | "invalid";
  anchor_upto_id?: number;
  anchor_kid?: string | null;
  verifier: string | null;
  /** Present only with --tsa: offline RFC 3161 verification. */
  tsa?: TsaReport;
  errors: string[];
}

async function runAuditExport(opts: CliOptions): Promise<AuditExportReport> {
  const records = await loadAuditExportFile(opts.auditExport ?? "");
  const verification = verifyAuditChain(records);

  const errors: string[] = [];
  if (!verification.valid && verification.brokenAt !== undefined) {
    errors.push(
      `chain broken at record ${verification.brokenAt.id} (${verification.brokenAt.reason})${
        verification.message !== undefined ? `: ${verification.message}` : ""
      }`,
    );
  }

  const report: AuditExportReport = {
    valid: verification.valid,
    mode: "audit-export",
    lines: records.length,
    first_id: records.length > 0 ? (records[0]?.id ?? null) : null,
    last_id: records.length > 0 ? (records[records.length - 1]?.id ?? null) : null,
    checked: verification.checked,
    legacy_form: verification.legacyForm ?? 0,
    broken_at_id: verification.brokenAt?.id ?? null,
    broken_at_reason: verification.brokenAt?.reason ?? null,
    verifier: opts.anchor !== undefined ? opts.jwks : null,
    errors,
  };

  if (opts.anchor === undefined) {
    return report;
  }
  const anchors = await loadAnchorFile(opts.anchor);
  const anchor = anchors[anchors.length - 1] as AuditChainAnchor;
  report.anchor_upto_id = anchor.uptoId;
  report.anchor_kid = anchor.kid ?? null;
  if ((anchor.alg ?? "hmac-sha256") !== "ed25519") {
    throw new UsageError(
      "HMAC anchors need the shared secret; use the Runtime API",
    );
  }
  const jwks = await loadJwks(opts.jwks);
  const jwk = selectKey(jwks.keys, opts.kid ?? anchor.kid);
  let publicKey: Uint8Array;
  try {
    publicKey = jwkToEd25519RawKey(jwk);
  } catch {
    throw new UsageError(
      `JWKS key "${jwk.kid ?? "?"}" is not a usable Ed25519 public key`,
    );
  }
  const tip = records.find((rec) => rec.id === anchor.uptoId);
  // Hybrid envelope (ADR 0080, WS27-T09): a present ML-DSA-65 entry must
  // verify against its JWKS key, --require-pq demands a valid one.
  const pqOptions = pqVerifyOptions(opts, jwks, anchor.signatures, errors);
  const result = verifyAuditAnchor(anchor, tip, publicKey, pqOptions);
  report.anchor_status = result.valid ? "valid" : "invalid";
  if (!result.valid) {
    errors.push(`anchor for record ${anchor.uptoId} is invalid (${result.reason ?? "unknown"})`);
    report.valid = false;
  }
  if (opts.tsa === true) {
    // The stamp covers the anchor's tip hash — the same imprint the Runtime
    // applied in anchorNow(): the token proves a third party saw THIS chain
    // state at the token's genTime, independent of the anchor key.
    const hash = hexToSha256(anchor.tipHash);
    if (hash === undefined) {
      report.tsa = emptyTsaReport([
        `anchor for record ${anchor.uptoId} has a malformed tip hash`,
      ]);
    } else {
      report.tsa = await verifyTimestampTokens(
        anchor.timestamps ?? [],
        hash,
        opts,
      );
    }
    for (const e of report.tsa.errors) errors.push(e);
    if (!report.tsa.valid) report.valid = false;
  }
  return report;
}

function printAuditExportText(
  report: AuditExportReport,
  opts: CliOptions,
): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF audit export verification (offline)");
  console.log("");
  console.log(line("export:", opts.auditExport ?? "-"));
  console.log(line("records:", String(report.lines)));
  console.log(
    line(
      "ids:",
      report.first_id !== null && report.last_id !== null
        ? `${report.first_id} .. ${report.last_id}`
        : "-",
    ),
  );
  console.log(line("verified:", String(report.checked)));
  console.log(line("legacy form:", String(report.legacy_form)));
  console.log(line("chain:", report.broken_at_id === null ? "VALID" : `BROKEN at ${report.broken_at_id}`));
  if (opts.anchor !== undefined) {
    console.log(line("anchor file:", opts.anchor));
    console.log(line("anchor:", report.anchor_status ?? "-"));
    console.log(line("upto id:", String(report.anchor_upto_id ?? "-")));
    console.log(line("kid:", report.anchor_kid ?? "-"));
  }
  if (report.tsa !== undefined) printTsaLines(line, report.tsa);
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

function printBundleText(report: BundleReport, opts: CliOptions): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF Evidence Bundle verification (offline)");
  console.log("");
  console.log(line("bundle:", opts.bundle ?? "-"));
  console.log(line("execution:", report.execution_id ?? "-"));
  console.log(line("generated:", report.generated_at ?? "-"));
  console.log(line("algorithm:", report.algorithm ?? "-"));
  console.log("");
  console.log(line("jwks:", report.verifier ?? "-"));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(
    line("content hash:", report.content_hash_valid ? "VALID" : "INVALID"),
  );
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.tsa !== undefined) printTsaLines(line, report.tsa);
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

function printText(report: Report, opts: CliOptions): void {
  const line = (label: string, value: string): string =>
    `  ${label.padEnd(14)}${value}`;
  console.log("ATF Decision_Receipt verification (offline)");
  console.log("");
  console.log(line("receipt:", opts.receipt ?? "-"));
  for (const [k, v] of Object.entries(report.summary)) {
    console.log(line(k, v));
  }
  console.log("");
  console.log(line("jwks:", opts.jwks));
  console.log(line("kid:", report.kid ?? "-"));
  console.log(line("signature:", report.signature_valid ? "VALID" : "INVALID"));
  if (report.inclusion !== null) {
    const inc = report.inclusion;
    console.log(
      line(
        "inclusion:",
        inc.valid
          ? `VALID (leaf ${inc.leaf_index} in tree ${inc.tree_size})`
          : "INVALID",
      ),
    );
    console.log(line("head sig:", inc.head_signature_valid ? "VALID" : "INVALID"));
    if (inc.root_hash !== null) console.log(line("root:", inc.root_hash));
    if (inc.head_timestamp !== null) {
      console.log(line("head time:", inc.head_timestamp));
    }
  }
  if (report.tsa !== undefined) printTsaLines(line, report.tsa);
  for (const r of report.log_receipts ?? []) {
    console.log(
      line(
        "log receipt:",
        r.valid ? `VALID (${r.alg}, leaf ${r.leafIndex} in tree ${r.treeSize})` : `INVALID (${r.alg})`,
      ),
    );
  }
  if (report.grounding !== null) {
    const g = report.grounding;
    console.log(
      line(
        "grounding:",
        g.present
          ? `${g.claims} claims, verdicts supported=${g.supported} contradicted=${g.contradicted} unverifiable=${g.unverifiable}`
          : "ABSENT",
      ),
    );
    console.log(
      line(
        "evidence:",
        g.present
          ? `${g.matched}/${g.claims} hashes reproduced`
          : "-",
      ),
    );
  }
  if (report.information_flow !== null) {
    const f = report.information_flow;
    console.log(
      line(
        "info flow:",
        f.present
          ? `${f.calls} calls, ${f.args} args, decisions allowed=${f.allowed} approved=${f.approved} denied=${f.denied} no_gate=${f.no_gate}`
          : "ABSENT",
      ),
    );
    console.log(
      line(
        "sources:",
        f.present
          ? `${f.sources_matched}/${f.sources_checked} hashes reproduced`
          : "-",
      ),
    );
  }
  for (const r of report.research ?? []) {
    console.log(
      line(
        "research:",
        `${r.complete ? "COMPLETE" : "INCOMPLETE"}: ${r.listed} documents, ` +
          `${r.used} used, ${r.excluded} excluded, ${r.open} open`,
      ),
    );
    console.log(line("documents:", r.documents));
  }
  if (report.approvals.present) {
    console.log(
      line(
        "approvals:",
        `${report.approvals.satisfied}/${report.approvals.checked} quorums satisfied`,
      ),
    );
  }
  if (report.errors.length > 0) {
    console.log("");
    for (const e of report.errors) console.error(`  ! ${e}`);
  }
  console.log("");
  console.log(`RESULT: ${report.valid ? "VALID" : "INVALID"}`);
}

async function main(): Promise<number> {
  const opts = parseArgs(process.argv.slice(2));
  if (opts.help) {
    console.log(USAGE);
    return EXIT_VALID;
  }
  if (opts.mode === "bundle") {
    const report = await runBundle(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printBundleText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "erasure-receipt") {
    const report = await runErasureReceipt(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printErasureReceiptText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "release-receipt") {
    const report = await runReleaseReceipt(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReleaseReceiptText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "policy-proof") {
    const report = await runPolicyProof(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printPolicyProofText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "citation-impact") {
    const report = await runCitationImpact(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printCitationImpactText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "aibom") {
    const report = await runAibom(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printAibomText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "reference-pack") {
    const report = await runReferencePack(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printReferencePackText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "ifc-proof") {
    const report = await runIfcProof(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printIfcProofText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "oscal") {
    const report = await runOscal(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printOscalText(report);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "c2pa") {
    const report = await runC2pa(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printC2paText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  if (opts.mode === "audit-export") {
    const report = await runAuditExport(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      printAuditExportText(report, opts);
    }
    return report.valid ? EXIT_VALID : EXIT_INVALID;
  }
  const report = await run(opts);
  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    printText(report, opts);
  }
  return report.valid ? EXIT_VALID : EXIT_INVALID;
}

try {
  process.exit(await main());
} catch (err) {
  if (err instanceof UsageError) {
    console.error(`atf-verify: ${err.message}`);
    process.exit(EXIT_USAGE);
  }
  throw err;
}
