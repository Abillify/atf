// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { afterEach, describe, expect, it, mock } from "bun:test";

import { BertNerDetector, inferenceThreads } from "../pii-detector-ner.js";

describe("NER inference threads", () => {
  afterEach(() => {
    mock.restore();
  });

  it("follows the CPU limit and stays between 1 and 4", () => {
    expect(inferenceThreads(1)).toBe(1);
    expect(inferenceThreads(2)).toBe(2);
    expect(inferenceThreads(128)).toBe(4);
    expect(inferenceThreads(0)).toBe(1);
  });

  it("hands a fixed thread count to the model runtime", async () => {
    let options: unknown;
    await mock.module("@huggingface/transformers", () => ({
      env: {},
      pipeline: async (_task: string, _model: string, received: unknown) => {
        options = received;
        return async () => [];
      },
    }));

    await new BertNerDetector().detect("Anna Schmidt");

    expect(options).toMatchObject({
      session_options: { intraOpNumThreads: inferenceThreads(), interOpNumThreads: 1 },
    });
  });
});
