// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { InMemoryMediaStore } from "../../../graph/media-store.js";
import { inlineLocalMediaUrls, localMediaId } from "../inline-media.js";

describe("inlineLocalMediaUrls (N-10)", () => {
  test("embeds a relative /v1/media upload as data URL", () => {
    const store = new InMemoryMediaStore();
    const id = store.put(new Uint8Array([1, 2, 3]), "image/png");
    expect(id).toBeDefined();
    const messages: unknown[] = [
      {
        role: "user",
        content: [
          { type: "text", text: "Was steht hier?" },
          { type: "image_url", image_url: { url: `/v1/media/${id}.png` } },
        ],
      },
    ];
    const res = inlineLocalMediaUrls(messages, store);
    expect(res).toEqual({ inlined: 1, missing: 0 });
    const part = (messages[0] as { content: Array<{ image_url?: { url: string } }> }).content[1];
    expect(part?.image_url?.url).toBe("data:image/png;base64,AQID");
  });

  test("accepts absolute MEDIA_BASE_URL links and leaves foreign URLs alone", () => {
    const id = "45e1dab0-1111-2222-3333-444455556666";
    expect(localMediaId(`https://aiperator.example/v1/media/${id}.png`, "https://aiperator.example/")).toBe(id);
    expect(localMediaId(`https://other.example/v1/media/${id}.png`, "https://aiperator.example")).toBeUndefined();
    expect(localMediaId("data:image/png;base64,AAAA")).toBeUndefined();
  });

  test("replaces an expired upload by a text note instead of a dead link", () => {
    const store = new InMemoryMediaStore();
    const messages: unknown[] = [
      { role: "user", content: [{ type: "image_url", image_url: { url: "/v1/media/45e1dab0-1111-2222-3333-444455556666.png" } }] },
    ];
    expect(inlineLocalMediaUrls(messages, store)).toEqual({ inlined: 0, missing: 1 });
    expect((messages[0] as { content: Array<{ type: string }> }).content[0]?.type).toBe("text");
  });
});
