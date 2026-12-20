// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Reference evidence pack manifest (ADR 0074).
 *
 * A reference pack is a directory of artifacts a production-profile deployment
 * serves at one point in time — posture report, compliance dossier, per-flow
 * AI-BOMs, version/compatibility info — bound together by a signed manifest so
 * a third party (auditor, regulator) can verify the SET offline without
 * trusting the operator. The collection side (`scripts/reference-pack.ts`)
 * does the I/O; this module is pure: every input is a parameter, so the same
 * inputs always produce the same manifest bytes.
 *
 * Signing mirrors the AI-BOM pattern exactly (`compliance/aibom.ts`,
 * ADR 0069 decision 5): Ed25519 over the canonical JSON of the manifest
 * without its `signature` member. The *content digest* — canonical JSON
 * without `createdAt` and `signature`, mirroring `aibomContentDigest` — is
 * the stable binding published alongside measured numbers in
 * `docs/BENCHMARKS.md`: `createdAt` records when the pack was collected but
 * never enters the content digest, so re-collecting identical artifacts always
 * hashes to the same value.
 *
 * Honesty rule (ADR 0074 decision 1): a part the server did not return is
 * recorded with `missing: true` instead of bytes. A partial pack is still a
 * valid, verifiable statement about what was absent — collection never fails
 * closed on a 404, verification never invents bytes for a missing part.
 */
import { createHash } from "node:crypto";

import { z } from "zod";

import { canonicalJson } from "@atf/canonical-json";

import {
  signEvidenceBytes,
  verifyEvidenceBytes,
  type Ed25519EvidenceKey,
} from "../observability/evidence-key.js";
import {
  signHybrid,
  verifyHybrid,
  type EvidenceSignature,
  type MlDsaEvidenceKey,
} from "../observability/evidence-key-pq.js";
import { sha256Hex } from "../receipts/receipt-builder.js";

/** Schema identifier of the manifest format (ADR 0074 decision 1). */
export const REFERENCE_PACK_SCHEMA = "atf.reference-pack/1";

/**
 * One artifact slot in the pack. `bytes` is the raw artifact content; exactly
 * one of `bytes` / `missing` applies — a missing part carries no hash, so a
 * verifier can never mistake absence for a zero-byte file.
 */
export interface ReferencePackFileInput {
  /** Artifact filename inside the pack directory (e.g. `posture.json`). */
  name: string;
  /** Raw artifact bytes; omit (or set `missing`) when the server had none. */
  bytes?: Uint8Array | string;
  /** True when the deployment did not serve this part (endpoint 404 etc.). */
  missing?: boolean;
}
/** SHA-256 hex over raw artifact bytes. */
function sha256HexBytes(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}
/** The unsigned manifest shape, as it appears in `manifest.json`. */
export interface ReferencePackManifest {
  schema: typeof REFERENCE_PACK_SCHEMA;
  /** ISO-8601 collection time. Never part of the content digest. */
  createdAt: string;
  /** ATF version of the deployment the pack was collected from. */
  atfVersion: string;
  /** Present parts carry `sha256`/`bytes`; absent parts only `missing: true`. */
  files: Array<{
    name: string;
    sha256?: string;
    bytes?: number;
    missing?: true;
  }>;
  /** Posture score of the deployment at collection time (0–100). */
  postureScore: number;
  /** Failing critical posture check ids (empty = D-11 bar met). */
  criticalFailures: string[];
  signature?: { algorithm: "Ed25519"; keyId?: string; value: string };
  /**
   * Hybrid post-quantum envelope (ADR 0080): EdDSA + ML-DSA-65 over the SAME
   * canonical bytes as `signature`. Present only when the collector was given
   * a PQ signing key; absent otherwise, so pre-PQ manifests stay
   * byte-identical. Neither field ever enters the content digest.
   */
  signatures?: EvidenceSignature[];
}

/** Signature member shape — same shape as the AI-BOM signature (ADR 0069). */
const SignatureSchema = z
  .object({
    algorithm: z.literal("Ed25519"),
    keyId: z.string().min(1).optional(),
    value: z.string().min(1),
  })
  .strict();

/**
 * Verification gate for untrusted manifests (mirrors `FlowAibomSchema`):
 * `atf-verify --reference-pack` parses every pack through this before
 * trusting any field. `additionalProperties: false` throughout.
 */
export const ReferencePackManifestSchema = z
  .object({
    schema: z.literal(REFERENCE_PACK_SCHEMA),
    createdAt: z.string().min(1),
    atfVersion: z.string().min(1),
    files: z
      .array(
        z
          .object({
            name: z.string().min(1),
            sha256: z.string().regex(/^[0-9a-f]{64}$/).optional(),
            bytes: z.number().int().nonnegative().optional(),
            missing: z.literal(true).optional(),
          })
          .strict()
          .superRefine((f, ctx) => {
            // Exactly one of (sha256 + bytes) / missing — absence is explicit
            // and never disguised as a hashed empty file.
            const hasDigest = f.sha256 !== undefined && f.bytes !== undefined;
            if (f.missing === true ? hasDigest : !hasDigest) {
              ctx.addIssue({
                code: z.ZodIssueCode.custom,
                message: `file ${f.name}: exactly one of sha256+bytes / missing must be set`,
              });
            }
          }),
      )
      .min(1),
    postureScore: z.number().min(0).max(100),
    criticalFailures: z.array(z.string().min(1)),
    signature: SignatureSchema.optional(),
    // Generic ADR 0080 envelope. The alg stays a free string so a future
    // third algorithm parses; verification ignores unknown entries (rule 5).
    signatures: z
      .array(
        z
          .object({
            alg: z.string().min(1),
            kid: z.string().min(1),
            sig: z.string().min(1),
          })
          .strict(),
      )
      .min(1)
      .optional(),
  })
  .strict();

/** Normalize an artifact name: reject paths, keep flat pack filenames. */
function assertArtifactName(name: string): string {
  if (
    name.length === 0 ||
    name.includes("/") ||
    name.includes("\\") ||
    name === "." ||
    name === ".."
  ) {
    throw new Error(
      `reference-pack: artifact name must be a flat filename, got ${JSON.stringify(name)}`,
    );
  }
  return name;
}

/**
 * Build the unsigned manifest from collected artifacts (pure).
 *
 * File entries are sorted by name so the manifest bytes depend only on the
 * artifact set, not on the order the collector happened to fetch them in.
 * `createdAt` is injected by the caller for the same reason `aibom.ts`
 * injects its timestamp: determinism.
 */
export function buildReferencePackManifest(input: {
  createdAt: string;
  atfVersion: string;
  postureScore: number;
  criticalFailures: string[];
  files: ReferencePackFileInput[];
}): ReferencePackManifest {
  const names = new Set<string>();
  const files = input.files
    .map((f) => {
      const name = assertArtifactName(f.name);
      if (names.has(name)) {
        throw new Error(`reference-pack: duplicate artifact name ${name}`);
      }
      names.add(name);
      if (f.missing === true) {
        // A missing part carries no hash and no size — absence is explicit
        // (ADR 0074 decision 1), never a hashed empty placeholder.
        return { name, missing: true as const };
      }
      const bytes =
        typeof f.bytes === "string" ? Buffer.from(f.bytes, "utf8") : Buffer.from(f.bytes ?? []);
      return { name, sha256: sha256HexBytes(bytes), bytes: bytes.length };
    })
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  return {
    schema: REFERENCE_PACK_SCHEMA,
    createdAt: input.createdAt,
    atfVersion: input.atfVersion,
    files,
    postureScore: input.postureScore,
    criticalFailures: [...input.criticalFailures].sort(),
  };
}

/**
 * Canonical bytes covered by the signature: the manifest without its
 * `signature` member (mirrors `aibomSigningBytes`).
 */
export function referencePackSigningBytes(
  manifest: ReferencePackManifest | Record<string, unknown>,
): string {
  const { signature: _signature, signatures: _signatures, ...unsigned } =
    manifest;
  return canonicalJson(unsigned);
}

/**
 * Stable content digest (`sha256:<hex>`): canonical JSON without `createdAt`
 * and without `signature`. This is the value published next to measured
 * numbers in `docs/BENCHMARKS.md` (ADR 0074 decision 2) — mirroring
 * `aibomContentDigest`, the two fields that may differ between re-collects of
 * identical artifacts are excluded.
 */
export function referencePackContentDigest(
  manifest: ReferencePackManifest | Record<string, unknown>,
): string {
  const {
    signature: _signature,
    signatures: _signatures,
    createdAt: _createdAt,
    ...rest
  } = manifest;
  return `sha256:${sha256Hex(canonicalJson(rest))}`;
}

/**
 * Add the Ed25519 signature member (mirrors `signFlowAibom`). With a
 * post-quantum companion key the manifest additionally carries the additive
 * `signatures[]` envelope of ADR 0080 over the same canonical bytes; without
 * one it stays byte-identical to the Ed25519-only form.
 */
export function signReferencePackManifest(
  manifest: ReferencePackManifest,
  key: Ed25519EvidenceKey,
  pqKey?: MlDsaEvidenceKey,
): ReferencePackManifest {
  const bytes = referencePackSigningBytes(manifest);
  return {
    ...manifest,
    signature: {
      algorithm: "Ed25519",
      keyId: key.kid,
      value: signEvidenceBytes(key, bytes),
    },
    ...(pqKey !== undefined
      ? { signatures: signHybrid(bytes, { ed25519: key, pq: pqKey }) }
      : {}),
  };
}

/**
 * Verify the manifest signature against a raw public key. Never throws.
 *
 * When the manifest carries the hybrid `signatures[]` envelope it is verified
 * too, fail-closed (ADR 0080): a present-but-invalid ML-DSA-65 entry — or one
 * without a PQ verification key — fails the manifest even though the legacy
 * Ed25519 member is valid. The envelope's EdDSA entry is pinned to
 * `signature.keyId`. `requirePq` demands a valid PQ entry.
 */
export function verifyReferencePackSignature(
  manifest: ReferencePackManifest | Record<string, unknown>,
  publicKey: Uint8Array,
  options: {
    pqPublicKey?: Uint8Array;
    pqKid?: string;
    requirePq?: boolean;
  } = {},
): boolean {
  const parsed = ReferencePackManifestSchema.safeParse(manifest);
  if (!parsed.success) return false;
  const signature = parsed.data.signature;
  if (signature === undefined) return false;
  const bytes = referencePackSigningBytes(manifest);
  if (!verifyEvidenceBytes(publicKey, bytes, signature.value)) return false;
  return verifyHybrid(bytes, parsed.data.signatures, {
    ed25519: {
      publicKey,
      ...(signature.keyId !== undefined ? { kid: signature.keyId } : {}),
    },
    ...(options.pqPublicKey !== undefined
      ? {
          pq: {
            publicKey: options.pqPublicKey,
            ...(options.pqKid !== undefined ? { kid: options.pqKid } : {}),
          },
        }
      : {}),
    ...(options.requirePq !== undefined ? { requirePq: options.requirePq } : {}),
  }).valid;
}
