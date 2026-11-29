// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Contradicting memories must not be handed to the model as an unordered list.
 *
 * Recall ranks by cosine similarity, so when a user corrects an earlier fact
 * ("Kürzel ALPHA-1" → later "Kürzel BETA-2") the stale entry can easily score
 * highest. With no dates and no ordering in the injected block, the model merged
 * the two into a third, invented fact — measured in production on 2026-11-29,
 * where a report code and a report format noted separately came back as one
 * hybrid code. Auto-Capture then stored that hybrid as a new fact, so the error
 * fed on itself.
 *
 * The node now sorts by `createdAt` (newest first), labels each entry with its
 * day, and tells the model the newest entry wins.
 */

import { describe, test, expect } from "bun:test";

type Recalled = {
  id: string;
  text: string;
  score: number;
  createdAt?: string;
};

/** Run the memory handler over a fixed recall result and return the injected block. */
const inject = async (memories: Recalled[]): Promise<string> => {
  const { nodeType } = await import("../../graph/handlers/memory.js");

  const runtime = {
    appConfig: {},
    ctx: { ssoToken: "a.b.c", executionId: "e1", userEmail: "u@example.com" },
    onNodeStart: () => {},
    onNodeIo: () => {},
    memoryStore: { recall: async (): Promise<Recalled[]> => memories },
  };

  const handler = nodeType.factory(
    { id: "recall", type: "memory" } as never,
    { nodeMap: new Map() } as never,
  );

  const result = await handler(
    {
      messages: [{ _getType: () => "human", content: "Welches Kürzel gilt?" }],
      context: {},
    } as never,
    { configurable: { runtime } } as never,
  );

  const messages = (result as { messages?: { content: string }[] }).messages;
  expect(messages?.length).toBe(1);
  return messages?.[0].content ?? "";
};

describe("memory node — recency of injected facts", () => {
  test("newest fact is listed first even when an older one scored higher", async () => {
    const content = await inject([
      {
        id: "old",
        text: "Der Nutzer nutzt das Kürzel ALPHA-1.",
        score: 0.62,
        createdAt: "2026-11-01T10:00:00.000Z",
      },
      {
        id: "new",
        text: "Der Nutzer nutzt das Kürzel BETA-2.",
        score: 0.58,
        createdAt: "2026-11-20T09:30:00.000Z",
      },
    ]);

    const posNew = content.indexOf("BETA-2");
    const posOld = content.indexOf("ALPHA-1");
    expect(posNew).toBeGreaterThan(-1);
    expect(posOld).toBeGreaterThan(-1);
    expect(posNew).toBeLessThan(posOld);
  });

  test("each entry is labelled with the day it was noted", async () => {
    const content = await inject([
      {
        id: "m1",
        text: "Der Nutzer heißt Muster.",
        score: 0.7,
        createdAt: "2026-11-29T00:07:55.311Z",
      },
    ]);
    expect(content).toContain("- (2026-11-29) Der Nutzer heißt Muster.");
  });

  test("the block forbids merging two entries and names the newest as authoritative", async () => {
    const content = await inject([
      {
        id: "m1",
        text: "Berichte im Format BETA-2.",
        score: 0.7,
        createdAt: "2026-11-28T22:20:11.014Z",
      },
    ]);
    expect(content).toContain("most recent first");
    expect(content).toContain("newest entry wins");
    expect(content).toContain("Never combine");
  });

  test("an entry without a timestamp is still injected, unlabelled", async () => {
    const content = await inject([
      { id: "m1", text: "Ohne Zeitstempel.", score: 0.7 },
      {
        id: "m2",
        text: "Mit Zeitstempel.",
        score: 0.6,
        createdAt: "2026-11-29T00:00:00.000Z",
      },
    ]);
    expect(content).toContain("- Ohne Zeitstempel.");
    expect(content).toContain("- (2026-11-29) Mit Zeitstempel.");
    // The dated entry sorts first; the undated one must not be dropped.
    expect(content.indexOf("Mit Zeitstempel")).toBeLessThan(
      content.indexOf("Ohne Zeitstempel"),
    );
  });
});
