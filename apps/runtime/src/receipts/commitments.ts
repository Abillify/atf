// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Erasable receipts. A receipt is evidence and is never deleted, so nothing
 * personal may be readable or guessable from it. A plain SHA-256 of a short
 * value ("yes", a date, an IBAN) is guessable.
 *
 * Every content hash and name in a receipt is therefore a commitment:
 * `HMAC-SHA256(salt, value)`, where `value` is the SHA-256 hex of the content,
 * or the name itself. One salt per execution, kept outside the receipt in a
 * row that erasure deletes ({@link ReceiptSaltStore}). With the salt anyone
 * can check the receipt against the content; without it the commitments mean
 * nothing, while signature and inclusion proof stay valid.
 */

import { createHmac, randomBytes } from "node:crypto";
import type { Database } from "../db/database.js";
import type { ResearchDocument } from "../graph/agent-harness/research-coverage.js";
import type { DecisionReceiptPayload } from "./types.js";

/** Value of the payload's `commitment` field. */
export const RECEIPT_COMMITMENT = "hmac-sha256";

/** What makes the commitments of one execution checkable. */
export interface ReceiptDisclosure {
  /** Hex. */
  salt: string;
  /** Commitment → the name it stands for (approvers, evidence sources). */
  names: Record<string, string>;
  /** Node id → its research documents, the content of `documents_hash`. */
  research?: Record<string, ResearchDocument[]>;
}

export function newReceiptSalt(): string {
  return randomBytes(32).toString("hex");
}

/** `value`: the SHA-256 hex of a content, or a name. */
export function receiptCommitment(salt: string, value: string): string {
  return createHmac("sha256", Buffer.from(salt, "hex")).update(value, "utf8").digest("hex");
}

/** Replaces every content hash and name of `payload` by its commitment. */
export function commitReceiptPayload(
  payload: DecisionReceiptPayload,
  salt: string,
): { payload: DecisionReceiptPayload; names: Record<string, string> } {
  const names: Record<string, string> = {};
  // "" marks "there was no content"; it stays readable.
  const hash = (h: string): string => (h === "" ? "" : receiptCommitment(salt, h));
  // Identity digests (approval subjects, hashed ids, credential ids) are
  // committed WITHOUT registering them in `names`: a disclosure must never
  // hand back who decided, only what the approver display name already said.
  // Commitment is deterministic, so equality and dedup — everything the
  // quorum re-check in `atf-verify` needs — survive it.
  const commit = (v: string): string => receiptCommitment(salt, v);
  const name = <T extends string | null>(value: T): string | T => {
    if (value === null) return value;
    const c = receiptCommitment(salt, value);
    names[c] = value;
    return c;
  };
  return {
    payload: {
      ...payload,
      commitment: RECEIPT_COMMITMENT,
      response_hash: hash(payload.response_hash),
      approvals: payload.approvals.map((a) => ({
        ...a,
        approver: name(a.approver),
        evidence_hash: hash(a.evidence_hash),
        ...(a.requester !== undefined
          ? {
              requester: {
                subject:
                  a.requester.subject === null
                    ? null
                    : commit(a.requester.subject),
                ids: a.requester.ids.map(commit),
                tenant: a.requester.tenant,
              },
            }
          : {}),
        ...(a.decisions !== undefined
          ? {
              decisions: a.decisions.map((v) => ({
                ...v,
                subject: v.subject === null ? null : commit(v.subject),
                ids: v.ids.map(commit),
                ...(v.credential_id !== undefined
                  ? { credential_id: commit(v.credential_id) }
                  : {}),
              })),
            }
          : {}),
      })),
      ...(payload.research !== undefined
        ? {
            research: payload.research.map((r) => ({
              ...r,
              documents_hash: hash(r.documents_hash),
            })),
          }
        : {}),
      tool_calls: payload.tool_calls.map((t) => ({
        ...t,
        argument_hash: hash(t.argument_hash),
        result_hash: hash(t.result_hash),
      })),
      grounding:
        payload.grounding === null
          ? null
          : {
              ...payload.grounding,
              claims: payload.grounding.claims.map((c) => ({
                ...c,
                claim_hash: hash(c.claim_hash),
                evidence_hash: c.evidence_hash === null ? null : hash(c.evidence_hash),
                evidence_ref:
                  c.evidence_ref === null
                    ? null
                    : {
                        ...c.evidence_ref,
                        source: name(c.evidence_ref.source),
                        document_id: name(c.evidence_ref.document_id),
                      },
              })),
            },
      information_flow:
        payload.information_flow?.map((entry) => ({
          ...entry,
          args: entry.args.map((a) => ({
            ...a,
            sources_hashes: a.sources_hashes.map(hash),
          })),
        })) ?? null,
    },
    names,
  };
}

/** Where the salts live: deletable, unlike the receipts. */
export interface ReceiptSaltStore {
  put(entry: {
    executionId: string;
    tenantId: string | null;
    /** Identifiers of everyone the execution is about: requester, approvers. */
    subjects: readonly string[];
    disclosure: ReceiptDisclosure;
  }): Promise<void>;
  get(executionId: string): Promise<ReceiptDisclosure | undefined>;
}

/** For deployments without a database; as short-lived as their receipts. */
export class InMemoryReceiptSaltStore implements ReceiptSaltStore {
  private readonly rows = new Map<string, ReceiptDisclosure>();

  constructor(private readonly max = 2000) {}

  async put(entry: Parameters<ReceiptSaltStore["put"]>[0]): Promise<void> {
    this.rows.set(entry.executionId, entry.disclosure);
    const oldest = this.rows.keys().next().value;
    if (this.rows.size > this.max && oldest !== undefined) this.rows.delete(oldest);
  }

  async get(executionId: string): Promise<ReceiptDisclosure | undefined> {
    return this.rows.get(executionId);
  }
}

/** `receipt_salts` (migration 60). */
export class PostgresReceiptSaltStore implements ReceiptSaltStore {
  constructor(private readonly db: Database) {}

  async put(entry: Parameters<ReceiptSaltStore["put"]>[0]): Promise<void> {
    await this.db.query(
      `INSERT INTO receipt_salts (execution_id, tenant_id, subjects, disclosure)
       VALUES ($1, $2, $3::text::jsonb, $4::text::jsonb)
       ON CONFLICT (execution_id) DO NOTHING`,
      [
        entry.executionId,
        entry.tenantId,
        JSON.stringify(entry.subjects),
        JSON.stringify(entry.disclosure),
      ],
    );
  }

  async get(executionId: string): Promise<ReceiptDisclosure | undefined> {
    const rows = await this.db.query<{ disclosure: string }>(
      `SELECT disclosure::text AS disclosure FROM receipt_salts WHERE execution_id = $1`,
      [executionId],
    );
    const raw = rows[0]?.disclosure;
    return raw === undefined ? undefined : (JSON.parse(raw) as ReceiptDisclosure);
  }
}
