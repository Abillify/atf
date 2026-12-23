// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The tool calls of one execution as receipts in the formats of two IETF
 * drafts (ADR 0081): `noa` (draft-noa-scitt-ai-agent-receipt) and `acta`
 * (draft-farley-acta-signed-receipts). One execution is one chain.
 *
 * The source is the signed Decision_Receipt, so an export can say no more than
 * that. It is made afterwards by the same issuer with the same key: the time in
 * it is the time of the Decision_Receipt, not of the export.
 */

import {
  type ActaReceipt,
  actionRef,
  createCheckpoint,
  createReceipt,
  envelopeReceipt,
  issueDecision,
  type NoaCheckpoint,
  type NoaReceipt,
} from "@atf/agent-receipts";
import { childReceiptId } from "./receipt-builder.js";
import type { ReceiptSigningKey } from "./signing-key.js";
import type { DecisionReceiptPayload, ReceiptToolCallRef } from "./types.js";

export const AGENT_RECEIPT_FORMATS = ["noa", "acta"] as const;

export type AgentReceiptExport = { execution_id: string } & (
  | {
      format: "noa";
      receipts: NoaReceipt[];
      /** Shows a reader that the end of the chain was not cut off. */
      checkpoint: NoaCheckpoint;
      /** The same receipts as SCITT Signed Statements, base64. */
      statements_base64: string[];
    }
  | { format: "acta"; receipts: ActaReceipt[] }
);

/**
 * ATF's risk table. It has no per-tool risk classes, so everything that may
 * change something outside is HIGH and not reversible: a receipt must not play
 * down a risk that nobody assessed.
 */
function riskOf(tool: string): Pick<NoaReceipt["action"], "canonical" | "riskClass" | "reversible"> {
  return tool.startsWith("retrieval/")
    ? { canonical: "atf.retrieval", riskClass: "LOW", reversible: false }
    : { canonical: "atf.tool", riskClass: "HIGH", reversible: false };
}

function verdictOf(call: ReceiptToolCallRef): NoaReceipt["governance"]["verdict"] {
  if (call.refused === true) return "BLOCKED";
  if (call.is_error) return "FAILED";
  // No result was recorded: allowed is all that is known.
  return call.result_hash === "" ? "ALLOWED" : "EXECUTED";
}

/** Exports a receipt with at least one tool call. */
export async function exportAgentReceipts(
  payload: DecisionReceiptPayload,
  format: (typeof AGENT_RECEIPT_FORMATS)[number],
  key: ReceiptSigningKey,
): Promise<AgentReceiptExport> {
  const execution_id = payload.execution_id;
  return format === "noa"
    ? { execution_id, format, ...(await noaChain(payload, key)) }
    : { execution_id, format, receipts: await actaChain(payload, key) };
}

async function noaChain(payload: DecisionReceiptPayload, key: ReceiptSigningKey) {
  const { policy_hashes: policies, models, tenant_id: tenant } = payload;
  const text = (value: string): string => value.normalize("NFC");
  const receipts: NoaReceipt[] = [];
  for (const call of payload.tool_calls) {
    const previous = receipts.at(-1);
    const [model] = models;
    receipts.push(
      await createReceipt(
        {
          id: childReceiptId(payload.receipt_id, call.id),
          ts: payload.finished_at,
          scope: {
            ...(tenant === null ? {} : { tenant: text(tenant) }),
            chain: text(payload.execution_id),
          },
          agent: {
            id: text(payload.flow_id),
            model: models.length === 1 && model !== undefined ? text(model.model) : null,
            principal: "SERVICE",
          },
          action: {
            id: text(call.name),
            ...riskOf(call.name),
            paramsHash: `${payload.commitment ?? "sha256"}:${call.argument_hash}`,
          },
          governance: {
            mode: policies.tool_authz === "atf:tool-authz:noop" ? "off" : "on",
            verdict: verdictOf(call),
            sandboxed: false,
          },
          chain: {
            seq: receipts.length,
            prevHash: previous?.chain.hash ?? null,
          },
        },
        key,
      ),
    );
  }
  const issuer = `urn:atf:key:${key.kid}`;
  const statements = await Promise.all(
    receipts.map((receipt) => envelopeReceipt(receipt, key, { issuer, contentType: "application/json" })),
  );
  return {
    receipts,
    checkpoint: await createCheckpoint(receipts.at(-1) as NoaReceipt, payload.finished_at, key),
    statements_base64: statements.map((bytes) => bytes.toBase64()),
  };
}

async function actaChain(payload: DecisionReceiptPayload, key: ReceiptSigningKey): Promise<ActaReceipt[]> {
  const receipts: ActaReceipt[] = [];
  for (const call of payload.tool_calls) {
    receipts.push(
      await issueDecision(
        {
          tool_name: call.name,
          decision: call.refused === true ? "deny" : "allow",
          issued_at: payload.finished_at,
          agent_id: payload.flow_id,
          action_ref: await actionRef({
            agentId: payload.flow_id,
            actionType: call.name,
            scopeRequired: [],
            timestamp: call.called_at,
          }),
          decision_receipt_id: childReceiptId(payload.receipt_id, call.id),
        },
        key,
        receipts.at(-1),
      ),
    );
  }
  return receipts;
}
