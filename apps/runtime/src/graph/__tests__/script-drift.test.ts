// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { streamText } from "ai";
import type { ExecRuntime } from "../exec-runtime.js";
import {
  parseReplacements,
  ScriptDriftStream,
  scriptDriftSources,
  withScriptDriftGuard,
  type ScriptDriftOutcome,
  type ScriptDriftRepair,
} from "../script-drift.js";

const none = { bypass: false, quotable: "" };

async function run(
  deltas: string[],
  repair: ScriptDriftRepair = async () => undefined,
  sources = none,
) {
  const reports: ScriptDriftOutcome[] = [];
  const s = new ScriptDriftStream(sources, repair, (o) => reports.push(o));
  const out: string[] = [];
  for (const d of deltas) out.push(await s.push(d));
  out.push(await s.flush());
  return { out, text: out.join(""), reports };
}
const fixed = (...words: string[]): ScriptDriftRepair => async () => words;

describe("ScriptDriftStream", () => {
  test("passes clean text on without delay, umlauts and emoji included", async () => {
    const deltas = ["Über ", "größe – „Zitat“ ", "😀 € 100", " ok"];
    const { out, reports } = await run(deltas);
    expect(out).toEqual([...deltas, ""]);
    expect(reports).toEqual([]);
  });

  test("replaces only the fragment, split across deltas", async () => {
    const seen: unknown[] = [];
    const { out, text, reports } = await run(
      ["Die Rechnung ist 已", "经 bezahlt. ", "Danke."],
      async (r) => {
        seen.push(r);
        return ["bereits"];
      },
    );
    expect(text).toBe("Die Rechnung ist bereits bezahlt. Danke.");
    expect(out[0]).toBe("Die Rechnung ist ");
    expect(seen).toEqual([
      { before: "Die Rechnung ist ", sentence: "已经 bezahlt. ", fragments: ["已经"] },
    ]);
    expect(reports).toEqual(["corrected"]);
  });

  test("adds missing spaces", async () => {
    expect((await run(["ist已经bezahlt."], fixed("bereits"))).text).toBe("ist bereits bezahlt.");
  });

  test("removes what cannot be repaired", async () => {
    for (const repair of [
      fixed("已"), fixed("a", "b"),
      async () => { throw new Error("down"); },
    ] as ScriptDriftRepair[]) {
      const { text, reports } = await run(["Das ist 已经 bezahlt."], repair);
      expect(text).toBe("Das ist bezahlt.");
      expect(reports).toEqual(["removed"]);
    }
  });

  test("handles Chinese at the very end and full-width punctuation", async () => {
    expect((await run(["Alles 完成"], fixed("erledigt"))).text).toBe("Alles erledigt");
    expect((await run(["Ja，gut。Ende"])).text).toBe("Ja, gut. Ende");
  });

  test("leaves code blocks and JSON alone", async () => {
    const code = "Text\n```py\nx = '已经'\n```\nEnde";
    expect((await run([...code])).text).toBe(code);
    const json = '{"a":"已经"}';
    const r = await run([...json]);
    expect(r.text).toBe(json);
    expect(r.reports).toEqual(["ignored"]);
  });

  test("cleans prose after a code block and inside think tags", async () => {
    expect((await run([..."<think>好 a</think>```x```\nIst 已经 da."], fixed("schon"))).text)
      .toBe("<think> a</think>```x```\nIst schon da.");
  });

  test("keeps fragments quoted from a source", async () => {
    const { text } = await run(["Die Firma 华为 liefert."], undefined, { bypass: false, quotable: "华为" });
    expect(text).toBe("Die Firma 华为 liefert.");
  });

  test("does not wait forever for a sentence end", async () => {
    const { out } = await run([`已 ${"wort ".repeat(120)}`], fixed("x"));
    expect(out[0]?.length).toBeGreaterThan(100);
  });

  test("stops calling the model after the repair limit", async () => {
    let calls = 0;
    const { text } = await run(["Ist 好 da. ".repeat(30)], async () => { calls++; return ["gut"]; });
    expect(calls).toBe(20);
    expect(text).not.toMatch(/\p{Script=Han}/u);
  });
});

test("scriptDriftSources", () => {
  const u = (text: string) => [{ role: "user", content: [{ type: "text", text }] }];
  expect(scriptDriftSources(u("Übersetze das ins Chinesische: chinesisch bitte")).bypass).toBe(true);
  expect(scriptDriftSources(u("你好")).bypass).toBe(true);
  expect(scriptDriftSources([...u("Hallo"), { role: "assistant", content: "已经" }])).toEqual(none);
  expect(scriptDriftSources([...u("Hallo"), { role: "tool", content: [{ output: "Firma 华为" }] }]).quotable).toContain("华为");
});

test("parseReplacements", () => {
  expect(parseReplacements('<think>[]</think>```json\n["a"]\n```')).toEqual(["a"]);
  expect(parseReplacements("bereits")).toBeUndefined();
});

// --- through the AI SDK -----------------------------------------------------

function fakeModel(parts: unknown[], repairText: string, calls: unknown[]) {
  const usage = { inputTokens: { total: 1 }, outputTokens: { total: 1 } };
  const finishReason = { unified: "stop", raw: "stop" };
  return {
    specificationVersion: "v4", provider: "p", modelId: "m", supportedUrls: {},
    doGenerate: async (o: unknown) => {
      calls.push(o);
      return { content: [{ type: "text", text: repairText }], finishReason, usage, warnings: [] };
    },
    doStream: async () => ({
      stream: new ReadableStream({
        start(c) {
          for (const p of [{ type: "stream-start", warnings: [] }, ...parts, { type: "finish", finishReason, usage }]) c.enqueue(p);
          c.close();
        },
      }),
    }),
  };
}

function fakeRuntime(model: unknown, enabled: boolean) {
  const counters: unknown[] = [];
  const runtime = {
    scriptDrift: { enabled }, flowId: "abby", appConfig: {}, ctx: {},
    usage: { promptTokens: 0, completionTokens: 0, totalTokens: 0 },
    llmProviderFactory: () => model,
    metrics: {
      recordCounter: (...a: unknown[]) => counters.push(a),
      recordLlmCall: () => {},
    },
  } as unknown as ExecRuntime;
  return { runtime, counters };
}

const parts = [
  { type: "reasoning-start", id: "r" },
  { type: "reasoning-delta", id: "r", delta: "denke 思考" },
  { type: "reasoning-end", id: "r" },
  { type: "text-start", id: "t" },
  { type: "text-delta", id: "t", delta: "Alles ist 已" },
  { type: "text-delta", id: "t", delta: "经" },
  { type: "text-end", id: "t" },
];

async function answer(enabled: boolean, repairText = '["bereits"]') {
  const calls: unknown[] = [];
  const model = fakeModel(parts, repairText, calls);
  const { runtime, counters } = fakeRuntime(model, enabled);
  const candidate = { provider: "openai", model: "qwen" };
  const result = streamText({
    model: withScriptDriftGuard(model as never, runtime, "n", candidate as never),
    prompt: "Ist alles da?",
  });
  let streamed = "";
  let reasoning = "";
  for await (const p of result.fullStream) {
    if (p.type === "text-delta") streamed += p.text;
    if (p.type === "reasoning-delta") reasoning += p.text;
  }
  const history = JSON.stringify((await result.response).messages);
  return { streamed, reasoning, history, calls, counters, usage: runtime.usage };
}

describe("withScriptDriftGuard", () => {
  test("cleans stream, reasoning and persisted messages, and accounts the repair", async () => {
    const r = await answer(true);
    expect(r.streamed).toBe("Alles ist bereits");
    expect(r.reasoning).toBe("denke ");
    expect(r.history).not.toMatch(/\p{Script=Han}/u);
    expect(r.usage.totalTokens).toBeGreaterThan(0);
    expect(JSON.stringify(r.calls[0])).toContain("⟦已经⟧");
    expect(r.counters).toEqual([
      ["aiperator_script_drift_total", { flow: "abby", model: "qwen", outcome: "corrected" }, 1],
    ]);
  });

  test("retries once, then removes", async () => {
    const r = await answer(true, "已经");
    expect(r.calls).toHaveLength(2);
    expect(r.streamed).toBe("Alles ist ");
  });

  test("does nothing unless enabled", async () => {
    const r = await answer(false);
    expect(r.streamed).toBe("Alles ist 已经");
    expect(r.calls).toHaveLength(0);
  });
});
