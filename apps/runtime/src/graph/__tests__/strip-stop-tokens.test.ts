// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, test, expect } from "bun:test";
import { stripTrailingStopTokens } from "../handlers/llm-attempt-postprocess.js";

describe("stripTrailingStopTokens (N-35)", () => {
  test("removes a trailing </s> and chat-template end tokens", () => {
    expect(stripTrailingStopTokens("Das Bild ist fertig.</s>")).toBe("Das Bild ist fertig.");
    expect(stripTrailingStopTokens("Fertig.\n\n</s>\n")).toBe("Fertig.");
    expect(stripTrailingStopTokens("Ok<|im_end|>")).toBe("Ok");
    expect(stripTrailingStopTokens("Ok <|eot_id|><|endoftext|>")).toBe("Ok");
  });
  test("leaves tokens inside the text and real strikethrough alone", () => {
    expect(stripTrailingStopTokens("a </s> b")).toBe("a </s> b");
    expect(stripTrailingStopTokens("Preis <s>alt</s>")).toBe("Preis <s>alt</s>");
    expect(stripTrailingStopTokens("plain")).toBe("plain");
  });
});
