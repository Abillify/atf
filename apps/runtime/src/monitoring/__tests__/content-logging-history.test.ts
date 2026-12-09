// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * T14.12: content logging "metadata-only" on the execution history.
 *
 * The monitoring service is the single write point for node events (persist
 * at the origin + live fan-out). For a metadata-only tenant every text field
 * must be emptied BEFORE both — the durable history and the live dashboard
 * must show exactly the same (content-free) event.
 */

import { describe, test, expect } from "bun:test";
import {
  MonitoringService,
  stripEventContentForMode,
  type MonitoringClient,
} from "../monitoring-service.js";
import { InMemoryExecutionStore } from "../execution-store.js";
import type { NodeExecutionEvent } from "../../types/monitoring.js";

function contentEvent(): NodeExecutionEvent {
  return {
    execution_id: "exec-1",
    node_id: "answer",
    status: "completed",
    start_time: new Date().toISOString(),
    end_time: new Date().toISOString(),
    latency_ms: 12,
    model: "openai/gpt-test",
    input_tokens: 10,
    output_tokens: 5,
    cost: 0.01,
    prompt: "SYSTEM: secret instructions\nUSER: geheime Frage",
    response: "vertrauliche Antwort",
    user_name: "Erika Mustermann",
    user_prompt: "geheime Frage",
    tool_calls: [
      { id: "tc-1", name: "crm/get", args_json: "{\"id\":42}", exec_time_seconds: 0.1 },
    ],
  };
}

function capturingClient(): { client: MonitoringClient; received: NodeExecutionEvent[] } {
  const received: NodeExecutionEvent[] = [];
  return {
    received,
    client: { send: (event) => void received.push(event) },
  };
}

describe("stripEventContentForMode", () => {
  test("full mode (and absent meta): event unchanged", () => {
    const event = contentEvent();
    expect(stripEventContentForMode(event)).toBe(event);
    expect(stripEventContentForMode(event, { contentLogging: "full" })).toBe(event);
  });

  test("metadata-only: text fields emptied, metadata kept", () => {
    const stripped = stripEventContentForMode(contentEvent(), {
      contentLogging: "metadata-only",
    });
    expect(stripped.prompt).toBeUndefined();
    expect(stripped.response).toBeUndefined();
    expect(stripped.user_prompt).toBeUndefined();
    const call = stripped.tool_calls?.[0];
    expect(call?.args_json).toBe("");
    expect(call?.id).toBe("tc-1");
    expect(call?.name).toBe("crm/get");
    // Structural metadata survives — history stays operational.
    expect(stripped.user_name).toBe("Erika Mustermann");
    expect(stripped.model).toBe("openai/gpt-test");
    expect(stripped.input_tokens).toBe(10);
    expect(stripped.cost).toBe(0.01);
    expect(stripped.latency_ms).toBe(12);
  });
});

describe("MonitoringService metadata-only enforcement", () => {
  test("persisted history and live broadcast carry no content", async () => {
    const store = new InMemoryExecutionStore();
    const service = new MonitoringService("sse", undefined, undefined, store);
    const { client, received } = capturingClient();
    service.subscribe(client);

    service.emitNodeEvent("exec-1", contentEvent(), {
      flowId: "helpdesk",
      contentLogging: "metadata-only",
    });

    const broadcast = received[0];
    if (broadcast === undefined) throw new Error("expected a broadcast event");
    expect(broadcast.prompt).toBeUndefined();
    expect(broadcast.response).toBeUndefined();
    expect(broadcast.user_prompt).toBeUndefined();
    expect(broadcast.tool_calls?.[0]?.args_json).toBe("");

    const stored = await store.listEvents("exec-1");
    const stored0 = stored[0];
    if (stored0 === undefined) throw new Error("expected a stored event");
    expect(stored0.prompt).toBeUndefined();
    expect(stored0.response).toBeUndefined();
    expect(stored0.user_prompt).toBeUndefined();
    expect(stored0.tool_calls?.[0]?.args_json).toBe("");
  });

  test("default (no meta): content flows through unchanged", async () => {
    const store = new InMemoryExecutionStore();
    const service = new MonitoringService("sse", undefined, undefined, store);
    const { client, received } = capturingClient();
    service.subscribe(client);

    service.emitNodeEvent("exec-2", contentEvent());

    const broadcast = received[0];
    if (broadcast === undefined) throw new Error("expected a broadcast event");
    expect(broadcast.prompt).toContain("geheime Frage");
    const stored = await store.listEvents("exec-2");
    expect(stored[0]?.response).toBe("vertrauliche Antwort");
  });
});
