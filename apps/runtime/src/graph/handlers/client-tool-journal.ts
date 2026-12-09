// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Durable journal rows for CLIENT tools (N-30).
 *
 * Client tools (e.g. embedded-assistant UI actions such as `navigate_to_page`,
 * `filter_list`, `build_report`) have no server-side execute: the engine
 * hands the call to the client in the SSE stream, the browser runs it, and the
 * result arrives as a `role: "tool"` message in the NEXT chat request. They
 * were therefore missing from `assistant_tool_journal`, so tool-usage metrics
 * undercounted and UI actions were not auditable.
 *
 *  - dispatch  → `beforeTool` with status `pending`, tool `client/<name>`,
 *                tool_call_id `client:<id>` (own namespace; server rows use
 *                `<executionId>:<invocationId>`).
 *  - next turn → every trailing tool result whose id has such a row settles it
 *                as `completed` or `failed` (`{ok:false}` / `{error}` payloads).
 *
 * Bookkeeping only: never blocks or fails the request path. Journal recovery
 * never re-executes rows, so a client row that is never answered just stays
 * `pending` (the client went away).
 */

import { resolveAssistantScope } from "../../assistants/types.js";
import type {
  AssistantScope,
} from "../../assistants/types.js";
import type { AssistantToolJournal } from "../../assistants/session-store.js";
import type { ExecRuntime } from "../exec-runtime.js";

/** Journal key prefix for client-tool rows. */
export const CLIENT_TOOL_CALL_PREFIX = "client:";
/** Tool-name prefix that marks the origin in the journal. */
export const CLIENT_TOOL_NAME_PREFIX = "client/";
/** A user may take a while to act on a UI call; bounded by the journal (15 min). */
const CLIENT_TOOL_LEASE_MS = 15 * 60_000;

export interface ClientToolJournalBinding {
  journal: AssistantToolJournal;
  scope: AssistantScope;
  conversationId: string;
  executionId: string;
}

/** Same scope resolution as the server-tool journal in `llm-tool-setup.ts`. */
export function clientToolJournalBinding(
  runtime: Pick<ExecRuntime, "assistants" | "ctx">,
): ClientToolJournalBinding | undefined {
  const journal = runtime.assistants?.stores.toolJournal;
  if (journal === undefined) return undefined;
  const ctx = runtime.ctx;
  const resolution = resolveAssistantScope({
    tenantId: ctx.clientId,
    userId: ctx.userId ?? ctx.userEmail,
    assistantId:
      typeof ctx.requestParams?.assistant_id === "string"
        ? ctx.requestParams.assistant_id
        : undefined,
  });
  if (!resolution.ok) return undefined;
  return {
    journal,
    scope: resolution.scope,
    conversationId: ctx.chatId ?? ctx.sessionId ?? ctx.executionId,
    executionId: ctx.executionId,
  };
}

/** Records a client tool call handed to the client (status `pending`). */
export async function journalClientToolDispatch(
  binding: ClientToolJournalBinding | undefined,
  toolCallId: string,
  toolName: string,
  input: unknown,
): Promise<void> {
  if (binding === undefined || toolCallId === "") return;
  const args =
    input !== null && typeof input === "object" && !Array.isArray(input)
      ? (input as Record<string, unknown>)
      : { value: input };
  try {
    await binding.journal.beforeTool({
      scope: binding.scope,
      conversationId: binding.conversationId,
      executionId: binding.executionId,
      toolCallId: CLIENT_TOOL_CALL_PREFIX + toolCallId,
      tool: CLIENT_TOOL_NAME_PREFIX + toolName,
      args,
      leaseMs: CLIENT_TOOL_LEASE_MS,
    });
  } catch {
    /* bookkeeping only */
  }
}

/** Minimal view of an incoming tool-result message. */
export interface ClientToolResultMessage {
  toolCallId: string;
  content: unknown;
}

/**
 * Whether a client tool result reports failure. An embedded client typically answers
 * `{ok:false, error}`; a top-level `error`/`isError` counts as failure too.
 */
export function clientToolResultFailed(content: unknown): boolean {
  let value: unknown = content;
  if (typeof value === "string") {
    const text = value.trim();
    if (!text.startsWith("{")) return false;
    try {
      value = JSON.parse(text);
    } catch {
      return false;
    }
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const obj = value as Record<string, unknown>;
  return obj.ok === false || obj.isError === true || (obj.error !== undefined && obj.error !== null && obj.ok !== true);
}

/**
 * Settles the journal rows of the client tool results this request carries.
 * Rows that do not exist (server tools, other clients, journal off) or are
 * already settled are skipped silently.
 */
export async function settleClientToolResults(
  binding: ClientToolJournalBinding | undefined,
  results: readonly ClientToolResultMessage[],
): Promise<number> {
  if (binding === undefined || results.length === 0) return 0;
  let settled = 0;
  for (const r of results) {
    if (r.toolCallId === "") continue;
    const failed = clientToolResultFailed(r.content);
    try {
      await binding.journal.completeTool({
        scope: binding.scope,
        conversationId: binding.conversationId,
        toolCallId: CLIENT_TOOL_CALL_PREFIX + r.toolCallId,
        succeeded: !failed,
        result: r.content,
        ...(failed ? { error: r.content } : {}),
      });
      settled++;
    } catch {
      /* no such row / already settled — expected for non-client results */
    }
  }
  return settled;
}

/**
 * Tool results since the SECOND-TO-LAST user message: a client loop sends the
 * previous step's results after the last user message, but a clarification
 * answered with free text puts its tool result just BEFORE the new user
 * message. Older results are already settled (their update is a no-op).
 */
export function trailingToolResults(
  messages: ReadonlyArray<{ _getType(): string; content: unknown; tool_call_id?: unknown }>,
): ClientToolResultMessage[] {
  let start = 0;
  let humans = 0;
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i]?._getType() === "human" && ++humans === 2) {
      start = i + 1;
      break;
    }
  }
  const out: ClientToolResultMessage[] = [];
  for (const m of messages.slice(start)) {
    if (m._getType() !== "tool") continue;
    const id = typeof m.tool_call_id === "string" ? m.tool_call_id : "";
    if (id !== "") out.push({ toolCallId: id, content: m.content });
  }
  return out;
}
