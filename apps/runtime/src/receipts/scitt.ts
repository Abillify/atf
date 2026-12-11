// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision receipts in the IETF's formats (ADR 0059): a receipt as a
 * Transparent Statement of RFC 9943 (SCITT), its place in the transparency log
 * as COSE Receipts of RFC 9942.
 *
 * ATF's word "receipt" is SCITT's *Signed Statement*. SCITT's *Receipt* is the
 * proof that the statement is in the log. Here it is called a log receipt.
 *
 * With a post-quantum key the log signs its root twice, with Ed25519 and with
 * ML-DSA-65 (RFC 9964). The hashes of the tree withstand a quantum computer,
 * so that second signature covers every statement in the log, also those that
 * were signed with Ed25519 long before.
 *
 * Pure WebCrypto: also used by the offline `atf-verify`.
 */

import {
  cborDecode,
  cborEncode,
  cborMap,
  cborTagged,
  decodeProtectedHeader,
  encodeSigStructure,
  type CborMap,
  type CborValue,
} from "@atf/security-kit";
import {
  bytesToHex,
  hexToBytes,
  merkleLeafHash,
  merkleNodeHash,
  rootFromInclusionProof,
  type InclusionProofResult,
} from "./transparency-log.js";

/** Media type of a Transparent Statement (RFC 9943 §10). */
export const STATEMENT_MEDIA_TYPE = "application/scitt-statement+cose";

const ALG_EDDSA = -8;
const ALG_ML_DSA_65 = -49;
const COSE_SIGN1_TAG = 18;

const LABEL_ALG = 1;
const LABEL_CONTENT_TYPE = 3;
const LABEL_KID = 4;
const LABEL_CWT_CLAIMS = 15;
const LABEL_RECEIPTS = 394;
const LABEL_VDS = 395;
const LABEL_VDP = 396;
const VDS_RFC9162_SHA256 = 1;
const VDP_INCLUSION = -1;
const CLAIM_ISS = 1;
const CLAIM_SUB = 2;

function claims(kid: string, executionId: string): CborMap {
  return cborMap([
    [CLAIM_ISS, `urn:atf:key:${kid}`],
    [CLAIM_SUB, `urn:atf:execution:${executionId}`],
  ]);
}

/** What a receipt needs in its protected header to be a Signed Statement. */
export function statementHeader(
  kid: string,
  executionId: string,
): readonly (readonly [number, CborValue])[] {
  return [
    [LABEL_CONTENT_TYPE, "application/cbor"],
    [LABEL_CWT_CLAIMS, claims(kid, executionId)],
  ];
}

/** A key the log signs its root with. */
export interface LogSigner {
  alg: "EdDSA" | "ML-DSA-65";
  privateKey: CryptoKey;
  kid: string;
}

async function logReceipt(
  signer: LogSigner,
  root: Uint8Array,
  proof: InclusionProofResult,
  executionId: string,
): Promise<Uint8Array> {
  const protectedBytes = cborEncode(
    cborMap([
      [LABEL_ALG, signer.alg === "EdDSA" ? ALG_EDDSA : ALG_ML_DSA_65],
      [LABEL_KID, new TextEncoder().encode(signer.kid)],
      [LABEL_CWT_CLAIMS, claims(signer.kid, executionId)],
      [LABEL_VDS, VDS_RFC9162_SHA256],
    ]),
  );
  const signature = await crypto.subtle.sign(
    algorithm(signer.alg),
    signer.privateKey,
    encodeSigStructure(protectedBytes, new Uint8Array(0), root).slice(),
  );
  const path = cborEncode([
    proof.treeSize,
    proof.leafIndex,
    proof.nodeHashes.map(hexToBytes),
  ]);
  return cborEncode(
    cborTagged(COSE_SIGN1_TAG, [
      protectedBytes,
      cborMap([[LABEL_VDP, cborMap([[VDP_INCLUSION, [path]]])]]),
      // Detached: a verifier has to compute the root itself.
      null,
      new Uint8Array(signature),
    ]),
  );
}

// TypeScript's WebCrypto types do not know ML-DSA yet.
const algorithm = (name: LogSigner["alg"]): AlgorithmIdentifier =>
  name === "EdDSA" ? "Ed25519" : name;

/** The logged receipt together with proof that it is in the log. */
export async function transparentStatement(
  coseBytes: Uint8Array,
  executionId: string,
  root: Uint8Array,
  proof: InclusionProofResult,
  signers: readonly LogSigner[],
): Promise<Uint8Array> {
  const [protectedBytes, , payload, signature] = sign1(coseBytes);
  const receipts: CborValue[] = [];
  for (const signer of signers) {
    receipts.push(await logReceipt(signer, root, proof, executionId));
  }
  return cborEncode(
    cborTagged(COSE_SIGN1_TAG, [
      protectedBytes,
      cborMap([[LABEL_RECEIPTS, receipts]]),
      payload,
      signature,
    ]),
  );
}

// ── reading ──────────────────────────────────────────────────────────────

type Sign1 = readonly [Uint8Array, CborValue, CborValue, Uint8Array];

function sign1(bytes: Uint8Array): Sign1 {
  let v = cborDecode(bytes);
  if (v !== null && typeof v === "object" && "tag" in v && v.tag === COSE_SIGN1_TAG)
    v = (v as { value: CborValue }).value;
  if (
    !Array.isArray(v) || v.length !== 4 ||
    !(v[0] instanceof Uint8Array) || !(v[3] instanceof Uint8Array)
  ) {
    throw new RangeError("not a COSE_Sign1 message");
  }
  return v as unknown as Sign1;
}

/** The value under an integer label of a map. */
function labelled(map: CborValue | undefined, label: number): CborValue | undefined {
  if (map === null || typeof map !== "object" || !("entries" in map)) return undefined;
  const entries = (map as CborMap).entries;
  return Array.isArray(entries) ? entries.find(([k]) => k === label)?.[1] : undefined;
}

export interface OpenedStatement {
  /** The receipt as it stands in the log: without anything unprotected. */
  coseBytes: Uint8Array;
  logReceipts: Uint8Array[];
}

/**
 * Takes a Transparent Statement apart; undefined when the bytes are none. The
 * entry of the log is the untagged message with an empty unprotected header.
 */
export function openStatement(bytes: Uint8Array): OpenedStatement | undefined {
  try {
    const [protectedBytes, unprotected, payload, signature] = sign1(bytes);
    const receipts = labelled(unprotected, LABEL_RECEIPTS);
    if (!Array.isArray(receipts)) return undefined;
    return {
      coseBytes: cborEncode([protectedBytes, {}, payload, signature]),
      logReceipts: receipts.filter((r): r is Uint8Array => r instanceof Uint8Array),
    };
  } catch {
    return undefined;
  }
}

export interface LogReceiptCheck {
  valid: boolean;
  alg: string;
  kid: string | null;
  treeSize: number | null;
  leafIndex: number | null;
  leafHash: string | null;
  rootHash: string | null;
  error?: string;
}

/** Verifies a log receipt for `entry`. Never throws. */
export async function verifyLogReceipt(
  receipt: Uint8Array,
  entry: Uint8Array,
  keyFor: (kid: string | undefined) => JsonWebKey | undefined,
): Promise<LogReceiptCheck> {
  const out: LogReceiptCheck = {
    valid: false, alg: "?", kid: null, treeSize: null, leafIndex: null,
    leafHash: null, rootHash: null,
  };
  try {
    const [protectedBytes, unprotected, payload, signature] = sign1(receipt);
    const header = decodeProtectedHeader(protectedBytes);
    out.kid = header.kid ?? null;
    const name =
      header.alg === ALG_EDDSA ? "EdDSA" : header.alg === ALG_ML_DSA_65 ? "ML-DSA-65" : undefined;
    out.alg = name ?? String(header.alg);
    if (name === undefined) return { ...out, error: "unsupported algorithm" };
    if (header.rest.find(([k]) => k === LABEL_VDS)?.[1] !== VDS_RFC9162_SHA256)
      return { ...out, error: "unsupported kind of log" };
    if (payload !== null) return { ...out, error: "the root must be detached" };
    const proofs = labelled(labelled(unprotected, LABEL_VDP), VDP_INCLUSION);
    const encoded = Array.isArray(proofs) ? (proofs[0] as CborValue) : undefined;
    const proof = encoded instanceof Uint8Array ? cborDecode(encoded) : undefined;
    if (!Array.isArray(proof)) return { ...out, error: "no inclusion proof" };
    const [treeSize, leafIndex, path] = proof as [CborValue, CborValue, CborValue];
    if (
      typeof treeSize !== "number" || typeof leafIndex !== "number" || !Array.isArray(path) ||
      !path.every((p) => p instanceof Uint8Array)
    ) {
      return { ...out, error: "malformed inclusion proof" };
    }
    out.treeSize = treeSize;
    out.leafIndex = leafIndex;
    const leaf = await merkleLeafHash(entry);
    out.leafHash = bytesToHex(leaf);
    const root = await rootFromInclusionProof(
      leaf, leafIndex, treeSize, path as Uint8Array[], merkleNodeHash,
    );
    if (root === undefined) return { ...out, error: "the inclusion proof does not fit the tree" };
    out.rootHash = bytesToHex(root);
    const jwk = keyFor(header.kid);
    if (jwk === undefined) return { ...out, error: "unknown key" };
    const key = await importLogKey(jwk, name);
    out.valid = await crypto.subtle.verify(
      algorithm(name), key, signature.slice(),
      encodeSigStructure(protectedBytes, new Uint8Array(0), root).slice(),
    );
    return out.valid ? out : { ...out, error: "the signature does not match" };
  } catch (err) {
    return { ...out, error: err instanceof Error ? err.message : "malformed receipt" };
  }
}

function importLogKey(jwk: JsonWebKey, name: LogSigner["alg"]): Promise<CryptoKey> {
  // Only what makes the key: `use`, `key_ops` and our own fields can clash
  // with what is asked for here.
  const { kty, crv, x, pub } = jwk as JsonWebKey & { pub?: string };
  const key =
    name === "EdDSA" ? { kty, crv, x } : { kty, alg: "ML-DSA-65", pub };
  return crypto.subtle.importKey("jwk", key as JsonWebKey, algorithm(name), false, ["verify"]);
}

/** A public key as it stands in the JWKS (RFC 9964 §3). */
export interface MlDsaPublicJwk { kty: "AKP"; alg: "ML-DSA-65"; pub: string }

/** Imports the log's post-quantum key from its 32-byte seed, as base64. */
export async function parsePqSigningKey(
  value: string,
): Promise<LogSigner & { jwk: MlDsaPublicJwk }> {
  const seed = Uint8Array.from(Buffer.from(value.trim(), "base64"));
  if (seed.length !== 32)
    throw new Error("RECEIPT_PQ_SIGNING_KEY must be a base64-encoded 32-byte seed");
  const privateKey = await crypto.subtle.importKey(
    "raw-seed" as never, seed, "ML-DSA-65", true, ["sign"],
  );
  const { pub } = (await crypto.subtle.exportKey("jwk", privateKey)) as { pub?: string };
  if (pub === undefined) throw new Error("RECEIPT_PQ_SIGNING_KEY: this runtime does not know ML-DSA-65");
  const digest = await crypto.subtle.digest("SHA-256", Buffer.from(pub, "base64url"));
  return {
    alg: "ML-DSA-65",
    privateKey,
    kid: Buffer.from(digest).toString("base64url"),
    jwk: { kty: "AKP", alg: "ML-DSA-65", pub },
  };
}

