// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type {
  LanguageModelV4CallOptions,
  LanguageModelV4GenerateResult,
  LanguageModelV4StreamPart,
  LanguageModelV4Usage,
} from "@ai-sdk/provider";
import { type LanguageModel, wrapLanguageModel } from "ai";
import { currentDurableRun } from "./durable-run.js";

/** A replayed answer costs nothing; its tokens were billed the first time. */
const FREE: LanguageModelV4Usage = {
  inputTokens: { total: 0, noCache: 0, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 0, text: 0, reasoning: 0 },
};

/** What decides the answer; not the abort signal or per-request headers. */
function question(modelId: string, kind: string, params: LanguageModelV4CallOptions): unknown {
  const { abortSignal: _signal, headers: _headers, ...rest } = params;
  return [modelId, kind, rest];
}

/** A model that repeats, inside a durable run, the answers it already gave. */
export function journaledModel(model: LanguageModel): LanguageModel {
  if (typeof model === "string" || model.specificationVersion === "v2") return model;
  return wrapLanguageModel({
    model,
    middleware: {
      specificationVersion: "v4",
      async wrapGenerate({ doGenerate, params, model: inner }) {
        const run = currentDurableRun();
        if (run === undefined) return doGenerate();
        const key = run.key("model", question(inner.modelId, "generate", params));
        const known = run.recorded(key);
        if (known !== undefined)
          return { ...(known.result as LanguageModelV4GenerateResult), usage: FREE };
        const answer = await doGenerate();
        const { request: _request, response, ...rest } = answer;
        await run.record(key, inner.modelId, {
          ...rest,
          ...(response !== undefined
            ? { response: { id: response.id, timestamp: response.timestamp, modelId: response.modelId } }
            : {}),
        });
        return answer;
      },
      async wrapStream({ doStream, params, model: inner }) {
        const run = currentDurableRun();
        if (run === undefined) return doStream();
        const key = run.key("model", question(inner.modelId, "stream", params));
        const known = run.recorded(key);
        if (known !== undefined) {
          const parts = known.result as LanguageModelV4StreamPart[];
          return {
            stream: new ReadableStream<LanguageModelV4StreamPart>({
              start(controller) {
                for (const part of parts)
                  controller.enqueue(part.type === "finish" ? { ...part, usage: FREE } : part);
                controller.close();
              },
            }),
          };
        }
        const answer = await doStream();
        const parts: LanguageModelV4StreamPart[] = [];
        let failed = false;
        return {
          ...answer,
          stream: answer.stream.pipeThrough(
            new TransformStream<LanguageModelV4StreamPart, LanguageModelV4StreamPart>({
              transform(part, controller) {
                if (part.type === "error") failed = true;
                if (part.type !== "raw") parts.push(part);
                controller.enqueue(part);
              },
              async flush() {
                const finished = parts.some((p) => p.type === "finish");
                if (finished && !failed) await run.record(key, inner.modelId, parts);
              },
            }),
          ),
        };
      },
    },
  });
}
