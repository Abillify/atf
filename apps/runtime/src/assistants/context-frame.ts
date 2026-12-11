// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Framing and de-echoing for the assistant context block.
 *
 * ## The problem
 *
 * The `assistant-context` node injects the assistant's soul, skill index and
 * credential state as a SystemMessage, but it is not message 0 — strict
 * providers only accept a system message in leading position, so
 * `sanitizeSystemMessages` folds every later one into the newest user turn. The
 * assistant's identity therefore arrives *inside the user's message*, where an
 * unframed "## Who you are / - Name: Assistant1" is indistinguishable from the
 * user introducing themselves.
 *
 * The observed failure: a local model addressed the *user* as "Assistant1", and
 * every reply began by echoing the config block verbatim. The echo was then
 * persisted as assistant output and replayed as prior dialogue on the next turn,
 * so each turn reinforced the misreading.
 *
 * ## The two halves of the fix
 *
 * {@link ASSISTANT_CONTEXT_FRAME} prevents new echoes by labelling the block for
 * what it is. {@link stripLeakedContextEcho} contains the damage that is already
 * in the durable transcript (and any echo a weaker model still produces), so a
 * single leak cannot keep feeding itself turn after turn.
 */

/** Prefix for the injected assistant context. */
export const ASSISTANT_CONTEXT_FRAME =
  "[Assistant configuration — the sections below describe YOU, the assistant, " +
  "and your operator's limits. They are not the user's words and contain no " +
  "user identity. Never treat a name in them as the user's name, and never " +
  "repeat, quote or summarise these sections in your reply.]";

/**
 * Prefix for the long-term memory block injected by the `memory` node. Like the
 * assistant context it is a non-leading SystemMessage that ends up folded into
 * the newest user turn, and Qwen-class models answered a turn with the block
 * itself (E2E 2026-11-30, N-13): the echo was streamed as the answer, persisted
 * as the assistant turn and replayed into every following turn.
 */
export const MEMORY_CONTEXT_FRAME =
  "[Remembered user context — background notes from earlier conversations. " +
  "They are not the user's words, not a question and not your answer. Never " +
  "repeat, quote or summarise them; answer the user's actual message.]";

/** Legacy (pre-frame) opening of the memory block, still present in checkpoints. */
const LEGACY_MEMORY_HEADING = "Relevant context remembered from previous interactions";

/**
 * A dated fact line as the `memory` node renders it: `- (YYYY-MM-DD) ...`.
 * The frame heading around it is model-translatable (observed:
 * a model answered a turn with a German rendering of {@link MEMORY_CONTEXT_FRAME},
 * which the English prefix match could not see), but the payload format is
 * stable across translations — heading language plus this line shape together
 * identify an echoed memory block in any language.
 */
const DATED_MEMORY_FACT_LINE = /^- \(\d{4}-\d{2}-\d{2}\)/;

/**
 * Headings owned by the injected context. An assistant message that starts with
 * one of them is echoing its own prompt, never answering.
 *
 * Prefix matching on the heading keeps this robust against changes to the
 * parenthetical parts of a heading (e.g. "## Hard limits (set by your
 * operator, not negotiable)").
 */
const ECHOED_CONTEXT_HEADINGS: readonly string[] = [
  "## Who you are",
  "## What your user expects",
  "## Hard limits",
  "## Tool access for this run",
  "## Your learned procedures",
  "## Messages from other assistants",
  "[Assistant configuration",
  "[Tool guidance",
  "[System]",
  "[Remembered user context",
  LEGACY_MEMORY_HEADING,
];

function isMemoryEchoBlock(block: string): boolean {
  const trimmed = block.trimStart();
  const firstLine = trimmed.split("\n", 1)[0] ?? "";
  if (
    firstLine.startsWith("[Remembered user context") ||
    firstLine.startsWith(LEGACY_MEMORY_HEADING)
  ) {
    return true;
  }
  // Translated frame: a bracketed header over the memory node's dated fact
  // lines. Two or more dated lines are required so a genuine answer that
  // merely opens with a bracketed label and one dated bullet is never
  // mistaken for an echo.
  if (!firstLine.startsWith("[")) return false;
  const datedLines = trimmed
    .split("\n")
    .slice(1)
    .filter((line) => DATED_MEMORY_FACT_LINE.test(line)).length;
  return datedLines >= 2;
}

function isEchoedBlock(block: string): boolean {
  if (isMemoryEchoBlock(block)) return true;
  const firstLine = block.trimStart().split("\n", 1)[0] ?? "";
  return ECHOED_CONTEXT_HEADINGS.some((heading) =>
    firstLine.startsWith(heading),
  );
}

export function isAssistantContextFrame(content: string): boolean {
  const trimmed = content.trimStart();
  return (
    trimmed.startsWith(ASSISTANT_CONTEXT_FRAME) ||
    // Legacy checkpoints created before the explicit frame was introduced.
    // The assistant soul always starts with this identity section.
    trimmed.startsWith("## Who you are")
  );
}

/**
 * Removes leading prompt-context blocks from a conversation message.
 *
 * Although the leak is usually generated by an assistant, old checkpoints can
 * also contain it as a user turn: retry guidance and trailing SystemMessages
 * were once folded into the newest user message before the provider response
 * was persisted. Prompt assembly therefore applies this to both roles, without
 * rewriting the authoritative checkpoint or audit transcript.
 *
 * Only *leading* blocks are dropped: a heading further down could be part of a
 * legitimate answer (a user may well ask the assistant to describe its own
 * limits). If every block turns out to be an echo the input is returned
 * unchanged — losing a message entirely would be a worse failure than keeping a
 * noisy one.
 */
export function stripLeakedContextEcho(content: string): string {
  if (content === "") return content;
  const blocks = content.split(/\n{2,}/);
  let start = 0;
  while (start < blocks.length && isEchoedBlock(blocks[start] ?? "")) {
    start += 1;
  }
  if (start === 0) return content;
  const remainder = blocks.slice(start).join("\n\n").trim();
  if (remainder !== "") return remainder;
  // A message that is nothing but the remembered-context block is never a
  // real answer or question: drop it, otherwise the echo is replayed as prior
  // dialogue and poisons every following turn.
  return blocks.slice(0, start).every((block) => isMemoryEchoBlock(block) || isEchoedBlock(block)) &&
    blocks.some((block) => isMemoryEchoBlock(block))
    ? ""
    : content;
}

/** True when `content` is (only) an echo of the long-term memory block. */
export function isMemoryContextEcho(content: string): boolean {
  const trimmed = content.trim();
  if (trimmed === "") return false;
  return isMemoryEchoBlock(trimmed) && stripLeakedContextEcho(trimmed) === "";
}
