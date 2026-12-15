// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Decision_Receipt transparency log (Req 15.3, design.md §Receipts).
 *
 * An append-only Merkle Tree (RFC 6962) over signed Decision_Receipts:
 *
 *   - Leaf hash:   H(0x00 || data)        — data = the COSE_Sign1 bytes
 *   - Node hash:   H(0x01 || left || right)
 *   - Tree head:   MerkleTreeHead { tree_size, root_hash } signed as a
 *                  COSE_Sign1 (SCITT-style Signed Tree Head) with the same
 *                  Ed25519 key that signs the receipts themselves. The signed
 *                  head is the audit anchor: an attacker who rewrites history
 *                  in `receipt_log` cannot produce a new root that still
 *                  matches a previously published, signed head.
 *   - Inclusion:   Proof for leaf `i` is the list of sibling hashes up to the
 *                  root; `verifyInclusionProof` recomputes the root from the
 *                  leaf and checks it against the signed head's root.
 *
 * The in-memory tree is the hot path (routes answer proofs from it); the
 * Postgres table `receipt_log` (migration 46) is the durable, append-only
 * record — triggers + role revocations make UPDATE/DELETE impossible for the
 * application role, mirroring the `audit_log` immutability pattern.
 *
 * Pure WebCrypto/Uint8Array — no Node-only imports — so the verification
 * half can be reused by the offline `atf-verify` CLI.
 */

import {
  coseSign1,
  coseSign1Verify,
  cborEncode,
  cborEncodeSign1,
  cborDecode,
  cborDecodeSign1,
  type CborValue,
} from "@atf/security-kit";
// Type-only: keeps this module free of runtime dependencies on the
// observability layer, so the offline verifier can keep importing it.
import type { AnchorTimestamp } from "../observability/audit-log.js";

// ---------------------------------------------------------------------------
// Hashing primitives (RFC 6962 §2.1)
// ---------------------------------------------------------------------------

const LEAF_PREFIX = 0x00;
const NODE_PREFIX = 0x01;
export const HASH_BYTES = 32;

async function sha256(data: Uint8Array): Promise<Uint8Array> {
  const digest = await crypto.subtle.digest("SHA-256", data.slice());
  return new Uint8Array(digest);
}

/** RFC 6962 leaf hash: H(0x00 || data). */
export async function merkleLeafHash(data: Uint8Array): Promise<Uint8Array> {
  const buf = new Uint8Array(data.length + 1);
  buf[0] = LEAF_PREFIX;
  buf.set(data, 1);
  return sha256(buf);
}

/** RFC 6962 node hash: H(0x01 || left || right). */
export async function merkleNodeHash(
  left: Uint8Array,
  right: Uint8Array,
): Promise<Uint8Array> {
  const buf = new Uint8Array(1 + left.length + right.length);
  buf[0] = NODE_PREFIX;
  buf.set(left, 1);
  buf.set(right, 1 + left.length);
  return sha256(buf);
}

// ---------------------------------------------------------------------------
// RFC 6962 proof path helpers (bit decomposition of indices)
// ---------------------------------------------------------------------------

/**
 * Split a tree of `size` leaves into the two subtrees RFC 6962 defines:
 * the largest perfect binary tree smaller than `size` on the left.
 * Throws a `RangeError` for size <= 1 (a single leaf has no split).
 */
export function splitPoint(size: number): number {
  if (size <= 1) throw new RangeError("split requires size > 1");
  // Largest power of two strictly less than size.
  let k = 1;
  while (k * 2 < size) k *= 2;
  return k;
}

/**
 * Compute the inclusion proof (list of sibling hashes, leaf-to-root order)
 * for leaf `index` of the given leaf-hash list. Purely structural — hashing
 * is done by the caller-supplied `hashFn` so the same code works with the
 * async WebCrypto hash.
 */
export async function inclusionProof(
  leaves: readonly Uint8Array[],
  index: number,
  hashFn: (l: Uint8Array, r: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array[]> {
  if (index < 0 || index >= leaves.length) {
    throw new RangeError(`leaf index ${index} out of range`);
  }
  const proof: Uint8Array[] = [];
  let lo = 0;
  let hi = leaves.length;
  while (hi - lo > 1) {
    const mid = lo + splitPoint(hi - lo);
    if (index < mid) {
      // Leaf is in the left subtree: sibling is the root of the right part.
      proof.push(await subtreeRoot(leaves.slice(mid, hi), hashFn));
      hi = mid;
    } else {
      // Leaf is in the right subtree: sibling is the root of the left part.
      proof.push(await subtreeRoot(leaves.slice(lo, mid), hashFn));
      lo = mid;
    }
  }
  // The walk above descends root-to-leaf, so the collected siblings are in
  // root-to-leaf order; RFC 6962 proofs (and verifyInclusionProof) consume
  // them leaf-to-root.
  proof.reverse();
  return proof;
}

/**
 * RFC 6962 §2.1.2 consistency proof: the hashes that show the tree over the
 * first `first` leaves to be a prefix of the tree over all `leaves`.
 */
export async function consistencyProof(
  leaves: readonly Uint8Array[],
  first: number,
  hashFn: (l: Uint8Array, r: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array[]> {
  if (!Number.isInteger(first) || first < 1 || first > leaves.length) {
    throw new RangeError(`tree size ${first} out of range`);
  }
  const sub = async (
    m: number, lo: number, hi: number, whole: boolean,
  ): Promise<Uint8Array[]> => {
    const n = hi - lo;
    if (m === n) return whole ? [] : [await subtreeRoot(leaves.slice(lo, hi), hashFn)];
    const k = splitPoint(n);
    return m <= k
      ? [...(await sub(m, lo, lo + k, whole)), await subtreeRoot(leaves.slice(lo + k, hi), hashFn)]
      : [...(await sub(m - k, lo + k, hi, false)), await subtreeRoot(leaves.slice(lo, lo + k), hashFn)];
  };
  return sub(first, 0, leaves.length, true);
}

/** Verifies a consistency proof between two tree heads (RFC 9162 §2.1.4.2). */
export async function verifyConsistencyProof(
  first: { treeSize: number; rootHash: Uint8Array },
  second: { treeSize: number; rootHash: Uint8Array },
  proof: readonly Uint8Array[],
  hashFn: (l: Uint8Array, r: Uint8Array) => Promise<Uint8Array>,
): Promise<boolean> {
  const m = first.treeSize;
  const n = second.treeSize;
  if (!Number.isSafeInteger(m) || !Number.isSafeInteger(n) || m < 1 || n < m) return false;
  if (m === n) return proof.length === 0 && equalBytes(first.rootHash, second.rootHash);
  const path = Number.isInteger(Math.log2(m)) ? [first.rootHash, ...proof] : [...proof];
  let fn = m - 1;
  let sn = n - 1;
  const half = (x: number): number => Math.floor(x / 2);
  while (fn % 2 === 1) {
    fn = half(fn);
    sn = half(sn);
  }
  const start = path.shift();
  if (start === undefined) return false;
  let fr = start;
  let sr = start;
  for (const c of path) {
    if (sn === 0) return false;
    if (fn % 2 === 1 || fn === sn) {
      fr = await hashFn(c, fr);
      sr = await hashFn(c, sr);
      while (fn % 2 === 0 && fn !== 0) {
        fn = half(fn);
        sn = half(sn);
      }
    } else sr = await hashFn(sr, c);
    fn = half(fn);
    sn = half(sn);
  }
  return sn === 0 && equalBytes(fr, first.rootHash) && equalBytes(sr, second.rootHash);
}

/** Root hash of a (possibly empty) contiguous leaf range. */
export async function subtreeRoot(
  leaves: readonly Uint8Array[],
  hashFn: (l: Uint8Array, r: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array> {
  if (leaves.length === 0) throw new RangeError("empty subtree");
  if (leaves.length === 1) {
    const only = leaves[0];
    if (only === undefined) throw new RangeError("empty subtree");
    return only;
  }
  const mid = splitPoint(leaves.length);
  const left = await subtreeRoot(leaves.slice(0, mid), hashFn);
  const right = await subtreeRoot(leaves.slice(mid), hashFn);
  return hashFn(left, right);
}

/**
 * RFC 6962 tree that keeps the hash of every complete subtree, so a root or a
 * proof costs O(log n) hashes instead of a walk over all leaves. `levels[k][i]`
 * is the root of the leaves `[i·2^k, (i+1)·2^k)`; memory is about two hashes
 * per leaf.
 */
export class MerkleTree {
  private readonly levels: Uint8Array[][] = [[]];

  get size(): number {
    return this.leafHashes.length;
  }

  private get leafHashes(): Uint8Array[] {
    return this.levels[0] as Uint8Array[];
  }

  /** Calls must not overlap: the caller serialises appends. */
  async append(leafHash: Uint8Array): Promise<void> {
    // Hash first, then publish, so a reader never meets a half-added leaf.
    const added = [leafHash];
    let hash = leafHash;
    for (
      let k = 0, index = this.size;
      index % 2 === 1;
      k += 1, index = (index - 1) / 2
    ) {
      hash = await merkleNodeHash(this.levels[k]?.[index - 1] as Uint8Array, hash);
      added.push(hash);
    }
    added.forEach((h, k) => {
      const level = this.levels[k];
      if (level === undefined) this.levels[k] = [h];
      else level.push(h);
    });
  }

  /** Root of the leaves `[lo, hi)`, a range RFC 6962 splits off. */
  private async range(lo: number, hi: number): Promise<Uint8Array> {
    const n = hi - lo;
    const k = Math.log2(n);
    if (Number.isInteger(k) && lo % n === 0) {
      const complete = this.levels[k]?.[lo / n];
      if (complete !== undefined) return complete;
    }
    const mid = lo + splitPoint(n);
    return merkleNodeHash(await this.range(lo, mid), await this.range(mid, hi));
  }

  async root(size: number = this.size): Promise<Uint8Array> {
    if (!Number.isInteger(size) || size < 0 || size > this.size) {
      throw new RangeError(`tree size ${size} out of range`);
    }
    // RFC 6962 leaves the empty tree undefined; use H(0x00) as a stable
    // sentinel so sealed heads of an empty log still verify.
    return size === 0 ? merkleLeafHash(new Uint8Array(0)) : this.range(0, size);
  }

  /** {@link inclusionProof} for the tree over the first `size` leaves. */
  async inclusion(index: number, size: number): Promise<Uint8Array[]> {
    const proof: Uint8Array[] = [];
    let lo = 0;
    let hi = size;
    while (hi - lo > 1) {
      const mid = lo + splitPoint(hi - lo);
      if (index < mid) {
        proof.push(await this.range(mid, hi));
        hi = mid;
      } else {
        proof.push(await this.range(lo, mid));
        lo = mid;
      }
    }
    return proof.reverse();
  }

  /** {@link consistencyProof} as hex; undefined for sizes the tree never had. */
  async consistency(first: number, second: number): Promise<string[] | undefined> {
    const valid =
      Number.isInteger(first) && Number.isInteger(second) &&
      first >= 1 && second >= first && second <= this.size;
    if (!valid) return undefined;
    const sub = async (m: number, lo: number, hi: number, whole: boolean): Promise<Uint8Array[]> => {
      const n = hi - lo;
      if (m === n) return whole ? [] : [await this.range(lo, hi)];
      const k = splitPoint(n);
      return m <= k
        ? [...(await sub(m, lo, lo + k, whole)), await this.range(lo + k, hi)]
        : [...(await sub(m - k, lo + k, hi, false)), await this.range(lo, lo + k)];
    };
    return (await sub(first, 0, second, true)).map(bytesToHex);
  }
}

/**
 * Verify an inclusion proof: recompute the root from `leaf`, `index` and the
 * proof path, and compare against `root`. `treeSize` bounds the walk exactly
 * like RFC 6962 §2.1.1 (the proof path alone is ambiguous without it).
 * The proof path is consumed leaf-to-root: the first element is the leaf's
 * own sibling, the last element the sibling at the top split.
 */
export async function verifyInclusionProof(
  root: Uint8Array,
  leaf: Uint8Array,
  index: number,
  treeSize: number,
  proof: readonly Uint8Array[],
  hashFn: (l: Uint8Array, r: Uint8Array) => Promise<Uint8Array>,
): Promise<boolean> {
  const computed = await rootFromInclusionProof(leaf, index, treeSize, proof, hashFn);
  return computed !== undefined && equalBytes(computed, root);
}

/** The root an inclusion proof leads to; undefined when it fits no tree. */
export async function rootFromInclusionProof(
  leaf: Uint8Array,
  index: number,
  treeSize: number,
  proof: readonly Uint8Array[],
  hashFn: (l: Uint8Array, r: Uint8Array) => Promise<Uint8Array>,
): Promise<Uint8Array | undefined> {
  if (!Number.isSafeInteger(treeSize) || !Number.isSafeInteger(index)) return undefined;
  if (treeSize <= 0 || index < 0 || index >= treeSize) return undefined;
  const result = await recomputeRoot(leaf, index, treeSize, proof, 0, hashFn);
  // Every proof element must be consumed exactly once — extra or missing
  // hashes mean the proof does not match this (index, treeSize) pair.
  return result?.used === proof.length ? result.hash : undefined;
}

/**
 * Recompute the root from a leaf by walking the RFC 6962 tree structure
 * recursively: the subtree containing `index` is combined with the next
 * proof element (its sibling at that level) on the correct side, bottom-up.
 * Returns `undefined` when the proof runs out of elements mid-walk.
 */
async function recomputeRoot(
  leaf: Uint8Array,
  index: number,
  size: number,
  proof: readonly Uint8Array[],
  used: number,
  hashFn: (l: Uint8Array, r: Uint8Array) => Promise<Uint8Array>,
): Promise<{ hash: Uint8Array; used: number } | undefined> {
  if (size === 1) return { hash: leaf, used };
  const mid = splitPoint(size);
  if (index < mid) {
    // Leaf is in the left subtree: the sibling roots the right part.
    const inner = await recomputeRoot(leaf, index, mid, proof, used, hashFn);
    if (inner === undefined) return undefined;
    const sibling = proof[inner.used];
    if (sibling === undefined) return undefined;
    return { hash: await hashFn(inner.hash, sibling), used: inner.used + 1 };
  }
  // Leaf is in the right subtree: the sibling roots the left part.
  const inner = await recomputeRoot(
    leaf,
    index - mid,
    size - mid,
    proof,
    used,
    hashFn,
  );
  if (inner === undefined) return undefined;
  const sibling = proof[inner.used];
  if (sibling === undefined) return undefined;
  return { hash: await hashFn(sibling, inner.hash), used: inner.used + 1 };
}

export function equalBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

// ---------------------------------------------------------------------------
// Hex helpers (hashes are stored/transmitted as lowercase hex)
// ---------------------------------------------------------------------------

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const b of bytes) out += b.toString(16).padStart(2, "0");
  return out;
}

export function hexToBytes(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || /[^0-9a-fA-F]/.test(hex)) {
    throw new RangeError("invalid hex string");
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = Number.parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

// ---------------------------------------------------------------------------
// Merkle Tree Head (signed audit anchor)
// ---------------------------------------------------------------------------

/**
 * Domain-separation marker for tree-head signatures: it is fed to COSE as
 * `externalAad`, which is part of the Sig_structure — so a receipt signature
 * (empty AAD) can never be replayed as a tree head and vice versa.
 */
const TREE_HEAD_CONTENT_TYPE = "application/atf-merkle-tree-head";
/** A witness signs under its own marker: its signature is never ATF's. */
const WITNESS_CONTENT_TYPE = "application/atf-witnessed-tree-head";

export interface MerkleTreeHeadData {
  /** Number of leaves covered. */
  treeSize: number;
  /** 32-byte Merkle root over the leaves. */
  rootHash: Uint8Array;
  /** ISO-8601 timestamp when the head was computed. */
  timestamp: string;
}

/** Canonical CBOR encoding of a tree head: [tree_size, root_hash, timestamp]. */
export function encodeTreeHead(head: MerkleTreeHeadData): Uint8Array {
  return cborEncode([
    head.treeSize,
    head.rootHash,
    head.timestamp,
  ] as CborValue[]);
}

export function decodeTreeHead(payload: Uint8Array): MerkleTreeHeadData {
  const v = cborDecode(payload);
  if (!Array.isArray(v)) throw new RangeError("tree head payload is not an array");
  const treeSize = v[0];
  const rootHash = v[1];
  const timestamp = v[2];
  if (
    typeof treeSize !== "number" ||
    !(rootHash instanceof Uint8Array) ||
    typeof timestamp !== "string"
  ) {
    throw new RangeError("malformed tree head payload");
  }
  return { treeSize, rootHash, timestamp };
}

/**
 * Sign a tree head as COSE_Sign1 (externalAad = content-type marker so a
 * receipt signature can never be replayed as a tree head and vice versa).
 */
export async function signTreeHead(
  head: MerkleTreeHeadData,
  privateKey: CryptoKey,
  kid: string,
): Promise<Uint8Array> {
  const payload = encodeTreeHead(head);
  const message = await coseSign1(privateKey, payload, {
    kid,
    externalAad: new TextEncoder().encode(TREE_HEAD_CONTENT_TYPE),
  });
  return cborEncodeSign1(message);
}

/**
 * Verify a signed tree head: COSE signature (against the raw Ed25519 key)
 * over the tree-head domain. Returns the decoded head on success,
 * `undefined` on any failure — never throws.
 */
export async function verifySignedTreeHead(
  coseBytes: Uint8Array,
  publicKeyRaw: Uint8Array,
): Promise<MerkleTreeHeadData | undefined> {
  try {
    const msg = cborDecodeSign1(coseBytes);
    const ok = await coseSign1Verify(
      msg,
      publicKeyRaw,
      new TextEncoder().encode(TREE_HEAD_CONTENT_TYPE),
    );
    if (!ok) return undefined;
    return decodeTreeHead(msg.payload);
  } catch {
    return undefined;
  }
}

/**
 * A witness's signature: "I saw this head, and it extends every head of this
 * log I saw before". The payload is the head as ATF sealed it.
 */
export async function witnessTreeHead(
  head: MerkleTreeHeadData,
  privateKey: CryptoKey,
  kid: string,
): Promise<Uint8Array> {
  const message = await coseSign1(privateKey, encodeTreeHead(head), {
    kid,
    externalAad: new TextEncoder().encode(WITNESS_CONTENT_TYPE),
  });
  return cborEncodeSign1(message);
}

/** Verifies {@link witnessTreeHead}; `undefined` on any failure. */
export async function verifyWitnessedTreeHead(
  coseBytes: Uint8Array,
  publicKeyRaw: Uint8Array,
): Promise<MerkleTreeHeadData | undefined> {
  try {
    const msg = cborDecodeSign1(coseBytes);
    const ok = await coseSign1Verify(
      msg,
      publicKeyRaw,
      new TextEncoder().encode(WITNESS_CONTENT_TYPE),
    );
    return ok ? decodeTreeHead(msg.payload) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Audit-chain anchor entries (ADR 0068 (b), WS13-T09)
// ---------------------------------------------------------------------------

/**
 * Reserved id namespace for audit-chain anchors logged as leaves of this
 * tree (ADR 0068 (b)). Receipt ids never collide with it, and the receipt
 * API resolves only non-prefixed ids, so anchor entries stay invisible to
 * receipt consumers while the witness, the sealed heads and the consistency
 * proofs cover them exactly like receipts.
 */
export const AUDIT_ANCHOR_ID_PREFIX = "audit-anchor:";
/** Domain separation: an anchor leaf can never verify as a tree head. */
const AUDIT_ANCHOR_CONTENT_TYPE = "application/atf-audit-chain-anchor";

/** The signed content of an anchor entry — the audit anchor's identity. */
export interface AuditAnchorLeafData {
  /** Id of the last audit record the anchor covers. */
  uptoId: number;
  /** Chain-tip hash (hex) at anchor time. */
  tipHash: string;
  /** ISO-8601 timestamp when the anchor was produced. */
  anchoredAt: string;
}

/** Whether a log id belongs to the reserved anchor namespace. */
export function isAuditAnchorEntry(id: string): boolean {
  return id.startsWith(AUDIT_ANCHOR_ID_PREFIX);
}

/** The reserved log id for the anchor over audit record `uptoId`. */
export function auditAnchorEntryId(uptoId: number): string {
  return `${AUDIT_ANCHOR_ID_PREFIX}${uptoId}`;
}

/** Canonical CBOR encoding of an anchor leaf: {uptoId, tipHash, anchoredAt}. */
export function encodeAuditAnchorLeaf(leaf: AuditAnchorLeafData): Uint8Array {
  return cborEncode({
    uptoId: leaf.uptoId,
    tipHash: leaf.tipHash,
    anchoredAt: leaf.anchoredAt,
  });
}

export function decodeAuditAnchorLeaf(payload: Uint8Array): AuditAnchorLeafData {
  const v = cborDecode(payload);
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new RangeError("anchor leaf payload is not a map");
  }
  const uptoId = (v as Record<string, unknown>).uptoId;
  const tipHash = (v as Record<string, unknown>).tipHash;
  const anchoredAt = (v as Record<string, unknown>).anchoredAt;
  if (
    typeof uptoId !== "number" ||
    typeof tipHash !== "string" ||
    typeof anchoredAt !== "string"
  ) {
    throw new RangeError("malformed anchor leaf payload");
  }
  return { uptoId, tipHash, anchoredAt };
}

/**
 * Sign an anchor leaf as COSE_Sign1 (externalAad = anchor content type, so
 * neither a receipt nor a tree-head signature can be replayed as an anchor
 * entry and vice versa).
 */
export async function signAuditAnchorLeaf(
  leaf: AuditAnchorLeafData,
  privateKey: CryptoKey,
  kid: string,
): Promise<Uint8Array> {
  const message = await coseSign1(privateKey, encodeAuditAnchorLeaf(leaf), {
    kid,
    externalAad: new TextEncoder().encode(AUDIT_ANCHOR_CONTENT_TYPE),
  });
  return cborEncodeSign1(message);
}

/** Verifies {@link signAuditAnchorLeaf}; `undefined` on any failure. */
export async function verifyAuditAnchorLeaf(
  coseBytes: Uint8Array,
  publicKeyRaw: Uint8Array,
): Promise<AuditAnchorLeafData | undefined> {
  try {
    const msg = cborDecodeSign1(coseBytes);
    const ok = await coseSign1Verify(
      msg,
      publicKeyRaw,
      new TextEncoder().encode(AUDIT_ANCHOR_CONTENT_TYPE),
    );
    return ok ? decodeAuditAnchorLeaf(msg.payload) : undefined;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------
// Append-only log (in-memory hot path + pluggable durable sink)
// ---------------------------------------------------------------------------

export interface ReceiptLogEntry {
  /** 0-based position in the tree. */
  seq: number;
  receiptId: string;
  /** The COSE_Sign1 receipt bytes (leaf data). */
  coseBytes: Uint8Array;
  /** H(0x00 || coseBytes). */
  leafHash: Uint8Array;
  appendedAt: string;
}

/** Where a receipt sits in the log, without its bytes. */
export type ReceiptLogPosition = Omit<ReceiptLogEntry, "coseBytes">;

export interface SignedTreeHead {
  treeSize: number;
  /** COSE_Sign1 over encodeTreeHead(...). */
  coseBytes: Uint8Array;
  /**
   * RFC 3161 tokens over SHA-256 of `coseBytes` (ADR 0068, WS13-T08),
   * present only with `TSA_URLS` configured and at least one verifying
   * token. Absent (never empty) otherwise, so an untimestamped deployment
   * stays byte-identical (D-03). `stampedAt` is the TSA's `genTime` — the
   * stamp time, never the seal time.
   */
  timestamps?: AnchorTimestamp[];
}

/**
 * The imprint a tree-head stamp covers: SHA-256 over the signed COSE bytes,
 * so the token attests the exact artifact a witness or `atf-verify` checks.
 */
export async function treeHeadStampHash(coseBytes: Uint8Array): Promise<Uint8Array> {
  return sha256(coseBytes);
}

/**
 * The stamping seam of {@link SignedTreeHead} — the runtime's
 * `TsaStamper` structurally; tests pass a double. Implementations never
 * throw: an empty list means "no stamp", which is always acceptable (D-03).
 */
export interface TreeHeadStamper {
  readonly enabled: boolean;
  stamp(hash: Uint8Array): Promise<AnchorTimestamp[]>;
}

/**
 * Stamp a freshly sealed head in place: absent `timestamps` key when no
 * stamper is wired or stamping yields nothing (D-03 — a missing stamp is
 * never a sealing failure, and an unstamped head is byte-identical to an
 * untimestamped deployment).
 */
export async function stampSealedHead(
  sealed: SignedTreeHead,
  stamper: TreeHeadStamper | undefined,
): Promise<void> {
  if (stamper === undefined || !stamper.enabled) return;
  const timestamps = await stamper.stamp(await treeHeadStampHash(sealed.coseBytes));
  if (timestamps.length > 0) sealed.timestamps = timestamps;
}

/**
 * Read back the `timestamps_json` column (migration 700). Anything that is
 * not a well-formed array of stamp rows — NULL, a legacy row written before
 * the column existed, or a tampered value — reads as "no stamps": the COSE
 * head and its tokens are the artifacts, the column is a convenience copy.
 */
export function parseHeadTimestamps(
  raw: string | null | undefined,
): AnchorTimestamp[] | undefined {
  if (raw === null || raw === undefined || raw === "") return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return undefined;
    const rows = parsed.filter(
      (r): r is AnchorTimestamp =>
        typeof r === "object" &&
        r !== null &&
        typeof (r as AnchorTimestamp).token === "string" &&
        typeof (r as AnchorTimestamp).tsaUrl === "string" &&
        typeof (r as AnchorTimestamp).stampedAt === "string",
    );
    return rows.length > 0 ? rows : undefined;
  } catch {
    return undefined;
  }
}

/** Durable sink — implemented by Postgres (`receipt_log`), optional in tests. */
export interface ReceiptLogSink {
  append(entry: ReceiptLogEntry): Promise<void>;
  /** Persist a signed tree head (audit anchor). */
  saveTreeHead(head: SignedTreeHead): Promise<void>;
  /**
   * Every logged receipt in append order (oldest first). Optional: a sink
   * that implements it lets the in-memory tree be rebuilt after a restart
   * (`InMemoryTransparencyLog.hydrate`).
   */
  loadEntries?(): Promise<{ receiptId: string; coseBytes: Uint8Array }[]>;
}

export interface InclusionProofResult {
  leafIndex: number;
  treeSize: number;
  /** Hex sibling hashes, leaf-to-root. */
  nodeHashes: string[];
}

export interface TransparencyLog {
  /** Append a receipt; returns its leaf entry. Idempotent per receipt id. */
  append(receiptId: string, coseBytes: Uint8Array): Promise<ReceiptLogPosition>;
  /**
   * Log an audit-chain anchor as a leaf (ADR 0068 (b), WS13-T09): signed
   * with this log's key under the anchor content type and keyed under the
   * reserved id `audit-anchor:<uptoId>`. Idempotent per anchor.
   */
  appendAuditAnchor(leaf: AuditAnchorLeafData): Promise<ReceiptLogPosition>;
  /** How many logged entries are audit anchors (0 = receipts-only tree). */
  anchorCount(): number;
  size(): number;
  entryByReceiptId(receiptId: string): ReceiptLogPosition | undefined;
  /** The logged receipt itself. */
  receiptBytes(receiptId: string): Promise<Uint8Array | undefined>;
  /** Current (unsigned) tree head. */
  currentHead(): Promise<MerkleTreeHeadData>;
  /** Sign the current head and remember it as an audit anchor. */
  sealTreeHead(): Promise<SignedTreeHead>;
  /** Latest sealed head, if any. */
  latestTreeHead(): SignedTreeHead | undefined;
  /** All sealed heads (oldest first). */
  treeHeads(): readonly SignedTreeHead[];
  /**
   * Catch up with appends and sealed heads written by other replicas
   * (ADR 0039). Absent on the per-process log, where there is nothing to
   * catch up with. Call it before reading `size`, `entryByReceiptId` or
   * `latestTreeHead` when the answer must cover the whole deployment.
   */
  refresh?(): Promise<void>;
  /** Proof that the tree of size `first` is a prefix of the one of size `second`. */
  consistency(first: number, second: number): Promise<string[] | undefined>;
  /** Inclusion proof for a receipt against a given tree size (default: latest sealed). */
  proofForReceipt(
    receiptId: string,
    treeSize?: number,
  ): Promise<InclusionProofResult | undefined>;
}

/**
 * In-memory RFC-6962 append-only log. Sealed heads are kept for proof
 * verification against historical tree sizes.
 */
export class InMemoryTransparencyLog implements TransparencyLog {
  private readonly entries: ReceiptLogEntry[] = [];
  private readonly byReceiptId = new Map<string, ReceiptLogEntry>();
  private readonly heads: SignedTreeHead[] = [];
  private readonly tree = new MerkleTree();
  /** Serialises appends: a leaf must be in the tree before the next starts. */
  private appending: Promise<unknown> = Promise.resolve();
  private readonly sink: ReceiptLogSink | undefined;
  private readonly privateKey: CryptoKey;
  private readonly kid: string;
  /** RFC 3161 stamping of sealed heads (WS13-T08); undefined = off. */
  private readonly stamper: TreeHeadStamper | undefined;

  constructor(
    privateKey: CryptoKey,
    kid: string,
    sink?: ReceiptLogSink,
    stamper?: TreeHeadStamper,
  ) {
    this.privateKey = privateKey;
    this.kid = kid;
    this.sink = sink;
    this.stamper = stamper;
  }

  append(receiptId: string, coseBytes: Uint8Array): Promise<ReceiptLogEntry> {
    const run = this.appending.then(() => this.appendNow(receiptId, coseBytes));
    this.appending = run.catch(() => {});
    return run;
  }

  appendAuditAnchor(leaf: AuditAnchorLeafData): Promise<ReceiptLogEntry> {
    const run = this.appending.then(async () =>
      this.appendNow(
        auditAnchorEntryId(leaf.uptoId),
        await signAuditAnchorLeaf(leaf, this.privateKey, this.kid),
      ),
    );
    this.appending = run.catch(() => {});
    return run;
  }

  private async appendNow(
    receiptId: string,
    coseBytes: Uint8Array,
  ): Promise<ReceiptLogEntry> {
    const existing = this.byReceiptId.get(receiptId);
    if (existing !== undefined) return existing;
    const leafHash = await merkleLeafHash(coseBytes);
    const entry: ReceiptLogEntry = {
      seq: this.entries.length,
      receiptId,
      coseBytes: coseBytes.slice(),
      leafHash,
      appendedAt: new Date().toISOString(),
    };
    await this.tree.append(leafHash);
    this.entries.push(entry);
    this.byReceiptId.set(receiptId, entry);
    if (this.sink !== undefined) await this.sink.append(entry);
    return entry;
  }

  /**
   * Rebuild the in-memory tree from the durable sink (Req 15.3) so that a
   * restarted replica continues the same log instead of starting a new tree
   * at position 0 while `receipt_log` still holds the earlier receipts. Leaf
   * positions are the 0-based append order of the durable rows; leaf hashes
   * are recomputed from the stored COSE bytes. Sealed heads are not
   * reloaded: the proof route seals a fresh head over the rebuilt tree on
   * demand, and heads sealed before this fix may cover a tree that started
   * mid-log. Must run before the first append; returns the number of
   * entries loaded (0 without a sink or when the sink cannot load).
   */
  async hydrate(): Promise<number> {
    if (this.entries.length > 0) {
      throw new Error("transparency log hydrate() must run before the first append");
    }
    if (this.sink?.loadEntries === undefined) return 0;
    const rows = await this.sink.loadEntries();
    for (const row of rows) {
      if (this.byReceiptId.has(row.receiptId)) continue;
      const entry: ReceiptLogEntry = {
        seq: this.entries.length,
        receiptId: row.receiptId,
        coseBytes: row.coseBytes.slice(),
        leafHash: await merkleLeafHash(row.coseBytes),
        appendedAt: "",
      };
      await this.tree.append(entry.leafHash);
      this.entries.push(entry);
      this.byReceiptId.set(row.receiptId, entry);
    }
    return this.entries.length;
  }

  size(): number {
    return this.entries.length;
  }

  anchorCount(): number {
    let n = 0;
    for (const entry of this.entries) if (isAuditAnchorEntry(entry.receiptId)) n += 1;
    return n;
  }

  entryByReceiptId(receiptId: string): ReceiptLogEntry | undefined {
    return this.byReceiptId.get(receiptId);
  }

  async currentHead(): Promise<MerkleTreeHeadData> {
    const treeSize = this.entries.length;
    return {
      treeSize,
      rootHash: await this.tree.root(treeSize),
      timestamp: new Date().toISOString(),
    };
  }

  async receiptBytes(receiptId: string): Promise<Uint8Array | undefined> {
    return this.byReceiptId.get(receiptId)?.coseBytes;
  }

  async sealTreeHead(): Promise<SignedTreeHead> {
    const head = await this.currentHead();
    const coseBytes = await signTreeHead(head, this.privateKey, this.kid);
    const sealed: SignedTreeHead = {
      treeSize: head.treeSize,
      coseBytes,
    };
    await stampSealedHead(sealed, this.stamper);
    this.heads.push(sealed);
    if (this.sink !== undefined) await this.sink.saveTreeHead(sealed);
    return sealed;
  }

  latestTreeHead(): SignedTreeHead | undefined {
    return this.heads[this.heads.length - 1];
  }

  treeHeads(): readonly SignedTreeHead[] {
    return this.heads;
  }

  async proofForReceipt(
    receiptId: string,
    treeSize?: number,
  ): Promise<InclusionProofResult | undefined> {
    const entry = this.byReceiptId.get(receiptId);
    if (entry === undefined) return undefined;
    const size = treeSize ?? this.latestTreeHead()?.treeSize ?? this.entries.length;
    if (size <= entry.seq || size > this.entries.length) return undefined;
    const proof = await this.tree.inclusion(entry.seq, size);
    return {
      leafIndex: entry.seq,
      treeSize: size,
      nodeHashes: proof.map(bytesToHex),
    };
  }

  consistency(first: number, second: number): Promise<string[] | undefined> {
    return this.tree.consistency(first, second);
  }
}

// ---------------------------------------------------------------------------
// Offline verification (shared by routes and the atf-verify CLI)
// ---------------------------------------------------------------------------

export interface ReceiptInclusionCheck {
  /** The receipt's leaf hash (hex). */
  leafHash: string;
  /** The tree head the proof was checked against. */
  head: MerkleTreeHeadData;
  /** Whether the COSE signature over the tree head verified. */
  headSignatureValid: boolean;
  /** Whether the inclusion proof recomputes the head's root. */
  inclusionValid: boolean;
}

/**
 * Verify that a receipt (COSE_Sign1 bytes) is included in the tree covered
 * by a signed tree head. Fully offline: needs only the raw Ed25519 public
 * key, the receipt bytes, the signed head, and the proof.
 */
export async function verifyReceiptInclusion(
  receiptCoseBytes: Uint8Array,
  signedHead: Uint8Array,
  proof: InclusionProofResult,
  publicKeyRaw: Uint8Array,
): Promise<ReceiptInclusionCheck | undefined> {
  const head = await verifySignedTreeHead(signedHead, publicKeyRaw);
  if (head === undefined) return undefined;
  const leaf = await merkleLeafHash(receiptCoseBytes);
  const inclusionValid = await verifyInclusionProof(
    head.rootHash,
    leaf,
    proof.leafIndex,
    proof.treeSize,
    proof.nodeHashes.map(hexToBytes),
    merkleNodeHash,
  );
  return {
    leafHash: bytesToHex(leaf),
    head,
    headSignatureValid: true,
    inclusionValid,
  };
}
