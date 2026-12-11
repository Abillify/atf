// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** The completeness attestation of a research (ADR 0057). */

import { describe, expect, test } from "bun:test";
import { researchCoverage } from "../../graph/agent-harness/research-coverage.js";
import type { CoverageDocument, CoverageLedger } from "../../graph/agent-harness/coverage-types.js";
import type { DebugTrace } from "../../types/debug-trace.js";
import { commitReceiptPayload, newReceiptSalt, receiptCommitment } from "../commitments.js";
import { buildReceiptPayloads, cborEncodeReceiptPayload, sha256Canonical } from "../receipt-builder.js";

const doc = (ref: string, more: Partial<CoverageDocument>): CoverageDocument => ({
  ref,
  title: ref,
  summary: "",
  status: "open",
  windows: [],
  searches: [],
  ...more,
});

function ledger(documents: CoverageDocument[], more: Partial<CoverageLedger> = {}): CoverageLedger {
  return {
    sourceTool: "s/list",
    total: documents.length,
    documents,
    assignmentsIssued: 0,
    discoveryRounds: 0,
    discoveryAttempts: 0,
    discoverySearches: [],
    globalDiscoveryQueries: [],
    phase: "complete",
    discoveryGeneration: 0,
    expansionRoundsCompleted: 0,
    candidateRefs: [],
    freezes: [],
    usedExpansionSeeds: [],
    activeExpansionSeeds: [],
    overflowRefs: [],
    ...more,
  };
}

const read = { totalChars: 10, windows: [{ offset: 0, end: 10 }] };
const done = { reason: "completed" as const, verified: true };

describe("research coverage", () => {
  test("says what each decision rests on", () => {
    const { documents, ...counts } = researchCoverage(
      ledger([
        doc("/a", { status: "reviewed", ...read, modified: "v1" }),
        doc("/b", { status: "excluded", ...read, reason: "other case" }),
        doc("/c", { status: "excluded", reason: "other year" }),
        doc("/d", { status: "excluded", triageSource: "rerank" }),
      ]),
      undefined,
      done,
    );
    expect(counts).toEqual({
      source_tool: "s/list",
      listed: 4,
      used: 1,
      excluded: 3,
      open: 0,
      complete: true,
      stop_reason: "completed",
    });
    expect(documents?.map((d) => d.basis)).toEqual(["full_text", "full_text", "summary", "score"]);
  });

  test.each([
    ["an undecided document", ledger([doc("/a", {})]), done],
    ["a candidate over budget", ledger([doc("/a", { status: "reviewed", ...read })], { overflowRefs: ["/a"] }), done],
    ["a listing cut short", ledger([doc("/a", { status: "reviewed", ...read })], { total: 2 }), done],
    ["a limit", ledger([doc("/a", { status: "reviewed", ...read })]), { reason: "cost-limit" as const, verified: true }],
    ["a reviewer who disagrees", ledger([doc("/a", { status: "reviewed", ...read })]), { ...done, verified: false }],
  ])("%s makes it incomplete", (_name, l, end) => {
    expect(researchCoverage(l, undefined, end).complete).toBe(false);
  });
});

describe("the receipt of a research", () => {
  const research = researchCoverage(
    ledger([doc("/hr/Smith.pdf", { status: "excluded", reason: "about John Smith" })]),
    undefined,
    done,
  );
  const trace = {
    execution_id: "e",
    flow_id: "f",
    status: "completed",
    started_at: "",
    finished_at: "",
    nodes: [{ node_id: "n", node_type: "agent-harness", research }],
  } as unknown as DebugTrace;
  const payload = buildReceiptPayloads(trace, {
    receiptId: "r",
    tenantId: "t",
    promptTemplateHash: null,
    toolAuthzHash: "x",
    complianceHash: "y",
    piiSummary: undefined,
    approvals: [],
  })[0];
  if (payload === undefined) throw new Error("no receipt");

  test("seals the document list without naming a document", () => {
    const salt = newReceiptSalt();
    const { payload: sealed } = commitReceiptPayload(payload, salt);
    expect(sealed.research).toEqual([
      expect.objectContaining({
        node_id: "n",
        listed: 1,
        complete: true,
        documents_hash: receiptCommitment(salt, sha256Canonical(research.documents)),
      }),
    ]);
    expect(Buffer.from(cborEncodeReceiptPayload(sealed)).toString("latin1")).not.toContain("Smith");
  });

  test("an execution without a research has no such field", () => {
    const [other] = buildReceiptPayloads({ ...trace, nodes: [] }, {
      receiptId: "r", tenantId: "t", promptTemplateHash: null, toolAuthzHash: "x",
      complianceHash: "y", piiSummary: undefined, approvals: [],
    });
    expect(other !== undefined && "research" in other).toBe(false);
  });
});
