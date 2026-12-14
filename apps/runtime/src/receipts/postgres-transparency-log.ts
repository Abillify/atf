// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Shared Decision_Receipt transparency log on Postgres (ADR 0039).
 *
 * `InMemoryTransparencyLog` numbers leaves per process, so two replicas build
 * two different trees and an inclusion proof from one does not verify against
 * a head sealed by the other. Here the `receipt_log` table is the source of
 * truth for leaf order:
 *
 *   - `append` inserts under `pg_advisory_xact_lock(hashtext('atf:receipt_log'))`
 *     in one transaction — the audit-chain discipline of ADR 0026 — so commits
 *     happen in `seq` order across all replicas.
 *   - The leaf index is the row's RANK in `ORDER BY seq`, not `seq` itself: a
 *     sequence value is consumed even by an insert that ends in a conflict or
 *     a rollback, so `seq` can have gaps while the tree must not.
 *   - Every replica keeps a mirror of the table, extended by `refresh()` with
 *     the rows committed since its last read. Because commits are serialised
 *     by the lock, `seq > last` never skips a row a later refresh would miss.
 *   - Sealed heads are read back from `receipt_tree_heads` and adopted only
 *     when their root matches the shared tree at their size. Heads sealed by
 *     the per-process logs before the switch cover a different ordering; they
 *     stay valid for the proofs issued with them (immutable artifacts), but
 *     this log never proves against them.
 *
 * Formats are unchanged — leaf hash, tree-head encoding, COSE envelope and
 * proof shape are the ones `atf-verify` already accepts (docs/STABILITY.md).
 *
 * Limitation, stated in the upgrade notes: a replica still running the
 * pre-0039 write-behind sink appends WITHOUT the lock, so during a rolling
 * upgrade its rows can commit out of `seq` order. Upgrade receipt-issuing
 * replicas together.
 */

import type { Database } from "../db/database.js";
import { cborDecodeSign1 } from "@atf/security-kit";
import {
  bytesToHex,
  decodeTreeHead,
  equalBytes,
  hexToBytes,
  isAuditAnchorEntry,
  auditAnchorEntryId,
  MerkleTree,
  merkleLeafHash,
  parseHeadTimestamps,
  signAuditAnchorLeaf,
  signTreeHead,
  stampSealedHead,
  type AuditAnchorLeafData,
  type InclusionProofResult,
  type MerkleTreeHeadData,
  type ReceiptLogPosition,
  type SignedTreeHead,
  type TransparencyLog,
  type TreeHeadStamper,
} from "./transparency-log.js";

/** Advisory-lock key that serialises appends across replicas. */
export const RECEIPT_LOG_LOCK_KEY = "atf:receipt_log";

/** Rows read per query while catching up. */
const LOAD_PAGE = 10_000;
/** Receipts committed in one transaction at most. */
const APPEND_BATCH = 100;

interface PendingAppend {
  receiptId: string;
  leafHash: Uint8Array;
  coseBytes: Uint8Array;
  done: () => void;
  failed: (err: unknown) => void;
}

interface LogRow {
  seq: string | number;
  receipt_id: string;
  leaf_hash: string;
  appended_at: string | Date | null;
}

interface HeadRow {
  id: string | number;
  tree_size: string | number;
  cose_bytes: string;
  /** JSON array of `AnchorTimestamp` (migration 700); NULL = unstamped. */
  timestamps_json?: string | null;
}

export class PostgresTransparencyLog implements TransparencyLog {
  private readonly byReceiptId = new Map<string, ReceiptLogPosition>();
  private readonly heads: SignedTreeHead[] = [];
  /** Logged entries in the anchor id namespace (ADR 0068 (b)). */
  private anchors = 0;
  /** Highest `receipt_log.seq` mirrored so far. */
  private lastSeq = 0;
  /** Highest `receipt_tree_heads.id` examined so far. */
  private lastHeadId = 0;
  private readonly tree = new MerkleTree();
  private readonly queue: PendingAppend[] = [];
  private flushing = false;
  /** Serialises refreshes within this process. */
  private refreshing: Promise<void> = Promise.resolve();

  constructor(
    private readonly db: Database,
    private readonly privateKey: CryptoKey,
    private readonly kid: string,
    /** RFC 3161 stamping of sealed heads (WS13-T08); undefined = off. */
    private readonly stamper?: TreeHeadStamper,
  ) {}

  /** Runs `cb` on one pinned connection so BEGIN … COMMIT share a session. */
  private pinned<T>(cb: (db: Database) => Promise<T>): Promise<T> {
    return this.db.withConnection !== undefined
      ? this.db.withConnection(cb)
      : cb(this.db);
  }

  /**
   * Catch up with rows and heads committed by any replica since the last
   * read. Cheap when nothing changed (two indexed range scans).
   */
  async refresh(): Promise<void> {
    const run = this.refreshing.then(() => this.load());
    // A failed refresh must not poison the chain for the next caller.
    this.refreshing = run.catch(() => {});
    await run;
  }

  private async load(): Promise<void> {
    // Only positions and leaf hashes are mirrored; the receipts stay in the
    // table. A tampered `cose_bytes` still shows: it no longer hashes to the
    // leaf the proof is about.
    for (;;) {
      const rows = await this.db.query<LogRow>(
        `SELECT seq, receipt_id, leaf_hash, appended_at
           FROM receipt_log WHERE seq > $1 ORDER BY seq ASC LIMIT ${LOAD_PAGE}`,
        [this.lastSeq],
      );
      for (const row of rows) {
        if (!this.byReceiptId.has(row.receipt_id)) {
          const entry: ReceiptLogPosition = {
            seq: this.tree.size,
            receiptId: row.receipt_id,
            leafHash: hexToBytes(row.leaf_hash),
            appendedAt:
              row.appended_at instanceof Date
                ? row.appended_at.toISOString()
                : (row.appended_at ?? ""),
          };
          await this.tree.append(entry.leafHash);
          this.byReceiptId.set(entry.receiptId, entry);
          if (isAuditAnchorEntry(entry.receiptId)) this.anchors += 1;
        }
        this.lastSeq = Math.max(this.lastSeq, Number(row.seq));
      }
      if (rows.length < LOAD_PAGE) break;
    }

    const headRows = await this.db.query<HeadRow>(
      `SELECT id, tree_size, cose_bytes, timestamps_json
         FROM receipt_tree_heads WHERE id > $1 ORDER BY id ASC`,
      [this.lastHeadId],
    );
    for (const row of headRows) {
      const id = Number(row.id);
      if (id > this.lastHeadId) this.lastHeadId = id;
      const head: SignedTreeHead = {
        treeSize: Number(row.tree_size),
        coseBytes: hexToBytes(row.cose_bytes),
      };
      const timestamps = parseHeadTimestamps(row.timestamps_json);
      if (timestamps !== undefined) head.timestamps = timestamps;
      if (await this.matchesSharedTree(head)) this.heads.push(head);
    }
  }

  /**
   * A sealed head is usable only if its signed root is the root of THIS
   * tree at its size. The signature itself is not checked here: it was made
   * with this deployment's key when the head was written, and the proof
   * consumer verifies it anyway; what matters is the ordering it covers.
   */
  private async matchesSharedTree(head: SignedTreeHead): Promise<boolean> {
    if (head.treeSize < 1 || head.treeSize > this.tree.size) return false;
    let decoded: MerkleTreeHeadData;
    try {
      decoded = decodeTreeHead(cborDecodeSign1(head.coseBytes).payload);
    } catch {
      return false;
    }
    if (decoded.treeSize !== head.treeSize) return false;
    return equalBytes(decoded.rootHash, await this.tree.root(head.treeSize));
  }

  async append(
    receiptId: string,
    coseBytes: Uint8Array,
  ): Promise<ReceiptLogPosition> {
    const known = this.byReceiptId.get(receiptId);
    if (known !== undefined) return known;
    const leafHash = await merkleLeafHash(coseBytes);
    await new Promise<void>((done, failed) => {
      this.queue.push({ receiptId, leafHash, coseBytes, done, failed });
      void this.flush();
    });
    await this.refresh();
    const entry = this.byReceiptId.get(receiptId);
    if (entry === undefined) {
      throw new Error(
        `receipt ${receiptId} was appended but is not visible in receipt_log`,
      );
    }
    return entry;
  }

  /**
   * Audit anchors share the receipt append path (ADR 0068 (b)): same lock,
   * same table, reserved `audit-anchor:` id — no schema change.
   */
  async appendAuditAnchor(leaf: AuditAnchorLeafData): Promise<ReceiptLogPosition> {
    const coseBytes = await signAuditAnchorLeaf(leaf, this.privateKey, this.kid);
    return this.append(auditAnchorEntryId(leaf.uptoId), coseBytes);
  }

  /**
   * Group commit: receipts that arrive while a transaction runs go into the
   * next one together, so a busy replica takes the cluster-wide lock once per
   * batch instead of once per tool call.
   */
  private async flush(): Promise<void> {
    if (this.flushing) return;
    this.flushing = true;
    try {
      while (this.queue.length > 0) {
        const batch = this.queue.splice(0, APPEND_BATCH);
        try {
          await this.commit(batch);
          for (const item of batch) item.done();
        } catch (err) {
          for (const item of batch) item.failed(err);
        }
      }
    } finally {
      this.flushing = false;
    }
  }

  private commit(batch: readonly PendingAppend[]): Promise<void> {
    return this.pinned(async (db) => {
      await db.query("BEGIN");
      try {
        // Serialises receipt appends across all replicas until COMMIT, so
        // rows commit in `seq` order and the mirror's `seq > last` read
        // never skips one.
        await db.query(`SELECT pg_advisory_xact_lock(hashtext($1))`, [
          RECEIPT_LOG_LOCK_KEY,
        ]);
        const rows = batch.map(
          (_, i) => `($${i * 3 + 1}, $${i * 3 + 2}, $${i * 3 + 3})`,
        );
        await db.query(
          `INSERT INTO receipt_log (receipt_id, leaf_hash, cose_bytes)
           VALUES ${rows.join(", ")}
           ON CONFLICT (receipt_id) DO NOTHING`,
          batch.flatMap((b) => [
            b.receiptId,
            bytesToHex(b.leafHash),
            bytesToHex(b.coseBytes),
          ]),
        );
        await db.query("COMMIT");
      } catch (err) {
        try {
          await db.query("ROLLBACK");
        } catch {
          /* the rollback error must not mask the original error */
        }
        throw err;
      }
    });
  }

  async receiptBytes(receiptId: string): Promise<Uint8Array | undefined> {
    const rows = await this.db.query<{ cose_bytes: string }>(
      `SELECT cose_bytes FROM receipt_log WHERE receipt_id = $1`,
      [receiptId],
    );
    const row = rows[0];
    return row === undefined ? undefined : hexToBytes(row.cose_bytes);
  }

  size(): number {
    return this.tree.size;
  }

  anchorCount(): number {
    return this.anchors;
  }

  entryByReceiptId(receiptId: string): ReceiptLogPosition | undefined {
    return this.byReceiptId.get(receiptId);
  }

  async currentHead(): Promise<MerkleTreeHeadData> {
    await this.refresh();
    const treeSize = this.tree.size;
    return {
      treeSize,
      rootHash: await this.tree.root(treeSize),
      timestamp: new Date().toISOString(),
    };
  }

  async sealTreeHead(): Promise<SignedTreeHead> {
    const head = await this.currentHead();
    const coseBytes = await signTreeHead(head, this.privateKey, this.kid);
    const sealed: SignedTreeHead = { treeSize: head.treeSize, coseBytes };
    // Stamped before the INSERT so the tokens are part of the same
    // append-only row (WS13-T08). A TSA failure never blocks the seal.
    await stampSealedHead(sealed, this.stamper);
    // Several replicas may seal the same size; the content is identical up to
    // the timestamp, and extra rows are harmless.
    await this.db.query(
      `INSERT INTO receipt_tree_heads (tree_size, root_hash, cose_bytes, timestamps_json)
       VALUES ($1, $2, $3, $4)`,
      [
        head.treeSize,
        bytesToHex(head.rootHash),
        bytesToHex(coseBytes),
        sealed.timestamps !== undefined ? JSON.stringify(sealed.timestamps) : null,
      ],
    );
    // Picked up (and verified against the tree) by the next refresh; adding
    // it here as well keeps `latestTreeHead()` current for the caller.
    this.heads.push(sealed);
    await this.refresh();
    return sealed;
  }

  latestTreeHead(): SignedTreeHead | undefined {
    let latest: SignedTreeHead | undefined;
    for (const head of this.heads) {
      if (latest === undefined || head.treeSize >= latest.treeSize) latest = head;
    }
    return latest;
  }

  treeHeads(): readonly SignedTreeHead[] {
    return this.heads;
  }

  async proofForReceipt(
    receiptId: string,
    treeSize?: number,
  ): Promise<InclusionProofResult | undefined> {
    await this.refresh();
    const entry = this.byReceiptId.get(receiptId);
    if (entry === undefined) return undefined;
    const size =
      treeSize ?? this.latestTreeHead()?.treeSize ?? this.tree.size;
    if (size <= entry.seq || size > this.tree.size) return undefined;
    const proof = await this.tree.inclusion(entry.seq, size);
    return {
      leafIndex: entry.seq,
      treeSize: size,
      nodeHashes: proof.map(bytesToHex),
    };
  }

  async consistency(first: number, second: number): Promise<string[] | undefined> {
    await this.refresh();
    return this.tree.consistency(first, second);
  }
}
