// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS05-T25: the durable-run dispatcher must surface tool approvals in the
 * Rocket.Chat room — including partial quorums — with the T10 link semantics
 * (a one-click link satisfies `self` only). Fakes only; no Postgres, no Redis.
 */

import { describe, expect, test } from "bun:test";
import type { AssistantRun } from "../../assistants/run-store.js";
import type { RocketChatChannel } from "../../assistants/rocketchat-channel.js";
import { approvalMessages } from "../../graph/approval-messages.js";
import type { GraphEngineService } from "../../graph/graph-engine.js";
import type { JwtVerifier } from "../../middleware/jwt-verifier.js";
import type { MonitoringServiceInterface } from "../../monitoring/monitoring-service.js";
import type { Logger } from "../../observability/logger.js";
import type { ChatCompletionChunk } from "../../types/openai.js";
import {
  registerAssistantRunDispatcher,
  type AssistantRunDispatchDeps,
} from "../assistant-run-dispatch.js";
import type { AssistantsResult } from "../assistants.js";

const en = approvalMessages("en");
const APPROVE_URL =
  "https://control.example.test/monitoring/approvals/appr-1/decide?decision=approved&token=abc";
const DENY_URL =
  "https://control.example.test/monitoring/approvals/appr-1/decide?decision=denied&token=abc";

function fakeRun(delivery?: string): AssistantRun {
  return {
    id: "22222222-2222-2222-2222-222222222222",
    scope: {
      tenantId: "acme",
      userId: "alice@acme.test",
      assistantId: "assistant-1",
    },
    origin: "rocket-chat",
    status: "queued",
    attempt: 1,
    maxAttempts: 3,
    resumePayload: {
      flowId: "flow-1",
      message: "Refund order 42",
      ...(delivery !== undefined ? { delivery } : {}),
    },
    createdAt: "2026-03-01T00:00:00.000Z",
    updatedAt: "2026-03-01T00:00:00.000Z",
  };
}

function chunk(partial: Partial<ChatCompletionChunk>): ChatCompletionChunk {
  return {
    id: "chunk-1",
    object: "chat.completion.chunk",
    created: 0,
    model: "test",
    choices: [{ index: 0, delta: {}, finish_reason: null }],
    ...partial,
  };
}

/** Logger fake collecting warnings; `child()` returns itself. */
function fakeLogger(warnings: string[]): Logger {
  const logger: Logger = {
    debug: () => {},
    info: () => {},
    warn: (message: string) => {
      warnings.push(message);
    },
    error: () => {},
    child: () => logger,
  };
  return logger;
}

interface Harness {
  deps: AssistantRunDispatchDeps;
  approvalTexts: { approvalId: string; text: string }[];
  flushes: number;
  warnings: string[];
  runDispatcher: ((run: AssistantRun) => Promise<void>) | undefined;
}

function harness(options: {
  chunks: ChatCompletionChunk[];
  rocketChat?: boolean;
  failEnqueue?: boolean;
}): Harness {
  const approvalTexts: { approvalId: string; text: string }[] = [];
  const warnings: string[] = [];
  let flushes = 0;
  let runDispatcher: ((run: AssistantRun) => Promise<void>) | undefined;

  const rocketChat = options.rocketChat
    ? ({
        outbox: {
          enqueueApprovalMessage: async (
            _run: AssistantRun,
            approvalId: string,
            text: string,
          ) => {
            if (options.failEnqueue === true)
              throw new Error("outbox unavailable");
            approvalTexts.push({ approvalId, text });
            return { messageId: `m-${approvalId}`, roomId: "room-1", text };
          },
          enqueueRunProgress: async () => undefined,
          enqueueRunResult: async () => ({
            messageId: "m-final",
            roomId: "room-1",
            text: "done",
          }),
        },
        flushOutbox: async () => {
          flushes += 1;
          return 1;
        },
      }) as unknown as RocketChatChannel
    : undefined;

  const assistantsResult = {
    setRunDispatcher: (d: (run: AssistantRun) => Promise<void>) => {
      runDispatcher = d;
    },
    resolveRunAuthority: async () => ({ token: "" }),
    resolveScheduledAuthority: async () => ({ token: "" }),
    rocketChat,
    shutdown: () => {},
  } as unknown as AssistantsResult;

  const graphEngine = {
    executeFlow: async (
      _flowId: string,
      _messages: unknown,
      _ctx: unknown,
      onChunk: (c: ChatCompletionChunk) => Promise<void>,
      _onDone: unknown,
      _monitoring: unknown,
      _guardrailOverride: unknown,
      onFinalResponse?: (r: string) => void | Promise<void>,
    ) => {
      for (const c of options.chunks) await onChunk(c);
      await onFinalResponse?.("done");
    },
  } as unknown as GraphEngineService;

  const deps: AssistantRunDispatchDeps = {
    assistantsResult,
    graphEngine,
    monitoringService: {
      emitNodeEvent: () => {},
    } as unknown as MonitoringServiceInterface,
    jwtVerifier: {
      verify: async () => true,
      decodePayload: () => ({}),
    } as unknown as JwtVerifier,
    getExecutionAdmission: () =>
      ({ admit: async () => ({ allowed: true }) }) as never,
    logger: fakeLogger(warnings),
  };
  return {
    deps,
    approvalTexts,
    get flushes() {
      return flushes;
    },
    warnings,
    get runDispatcher() {
      return runDispatcher;
    },
  } as Harness;
}

describe("assistant run dispatcher — Rocket.Chat approval notifications (WS05-T25)", () => {
  test("approval_required under `self` posts the one-click links", async () => {
    const h = harness({
      rocketChat: true,
      chunks: [
        chunk({
          approval_required: {
            id: "appr-1",
            execution_id: "run-1",
            node_id: "node-1",
            tool: "payments/refund",
            args: {},
            requested_at: "2026-03-01T00:00:00.000Z",
            required: { approvers: "self", scopes: [] },
            needed: 1,
            received: 0,
            approve_url: APPROVE_URL,
            deny_url: DENY_URL,
          },
        }),
      ],
    });
    registerAssistantRunDispatcher(h.deps);
    await h.runDispatcher?.(fakeRun("rocket-chat"));
    expect(h.approvalTexts).toHaveLength(1);
    expect(h.approvalTexts[0]?.approvalId).toBe("appr-1");
    expect(h.approvalTexts[0]?.text).toContain(`[${en.approve}](${APPROVE_URL})`);
    expect(h.approvalTexts[0]?.text).toContain(`[${en.deny}](${DENY_URL})`);
    expect(h.flushes).toBeGreaterThan(0);
  });

  test("approval_progress revises the same message and keeps cached links", async () => {
    const h = harness({
      rocketChat: true,
      chunks: [
        chunk({
          approval_required: {
            id: "appr-1",
            execution_id: "run-1",
            node_id: "node-1",
            tool: "payments/refund",
            args: {},
            requested_at: "2026-03-01T00:00:00.000Z",
            required: { approvers: { min: 2 }, scopes: [] },
            needed: 2,
            received: 0,
            approve_url: APPROVE_URL,
            deny_url: DENY_URL,
          },
        }),
        chunk({
          approval_progress: {
            id: "appr-1",
            execution_id: "run-1",
            node_id: "node-1",
            tool: "payments/refund",
            needed: 2,
            received: 1,
            updated_at: "2026-03-01T00:01:00.000Z",
            required: { approvers: { min: 2 }, scopes: [] },
          },
        }),
      ],
    });
    registerAssistantRunDispatcher(h.deps);
    await h.runDispatcher?.(fakeRun("rocket-chat"));
    expect(h.approvalTexts).toHaveLength(2);
    // Same approval id → the outbox upserts the same Rocket.Chat message.
    expect(h.approvalTexts[1]?.approvalId).toBe("appr-1");
    // The progress chunk carries no URLs; the cached deny link must survive.
    expect(h.approvalTexts[1]?.text).toContain("1 of 2");
    expect(h.approvalTexts[1]?.text).toContain(`[${en.deny}](${DENY_URL})`);
    // Rule {min:2}: a capability link cannot approve (T10) — no approve link.
    expect(h.approvalTexts[0]?.text).not.toContain(APPROVE_URL);
    expect(h.approvalTexts[1]?.text).not.toContain(APPROVE_URL);
    expect(h.approvalTexts[1]?.text).toContain(en.signInRequired);
  });

  test("notification failure never breaks the durable run", async () => {
    const h = harness({
      rocketChat: true,
      failEnqueue: true,
      chunks: [
        chunk({
          approval_required: {
            id: "appr-1",
            execution_id: "run-1",
            node_id: "node-1",
            tool: "payments/refund",
            args: {},
            requested_at: "2026-03-01T00:00:00.000Z",
            required: { approvers: "self", scopes: [] },
            needed: 1,
            received: 0,
          },
        }),
      ],
    });
    registerAssistantRunDispatcher(h.deps);
    // The enqueue for the notification throws; the run must still complete
    // (the final result delivery is unaffected) and only log a warning.
    await h.runDispatcher?.(fakeRun("rocket-chat"));
    expect(h.approvalTexts).toHaveLength(0);
    expect(h.warnings.some((w) => w.includes("approval notification failed"))).toBe(
      true,
    );
  });

  test("non-Rocket.Chat runs ignore approval chunks entirely", async () => {
    const h = harness({
      rocketChat: true,
      chunks: [
        chunk({
          approval_required: {
            id: "appr-1",
            execution_id: "run-1",
            node_id: "node-1",
            tool: "payments/refund",
            args: {},
            requested_at: "2026-03-01T00:00:00.000Z",
            required: { approvers: "self", scopes: [] },
            needed: 1,
            received: 0,
            approve_url: APPROVE_URL,
            deny_url: DENY_URL,
          },
        }),
      ],
    });
    registerAssistantRunDispatcher(h.deps);
    // No `delivery: "rocket-chat"` in the payload → no channel, no enqueue.
    await h.runDispatcher?.(fakeRun());
    expect(h.approvalTexts).toHaveLength(0);
  });
});
