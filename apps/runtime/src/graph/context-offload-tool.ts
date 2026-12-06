// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The `retrieve_content` tool (T14.8): hands an offloaded original back.
 *
 * `context-offload.ts` parks large content items in the run store and leaves
 * a `[content offloaded … (key ctx-…)]` placeholder in the model-facing copy.
 * This tool is the way back: the model passes the key, the tool returns the
 * ORIGINAL bytes — provenance label included, because the label is part of the
 * stored text and was never stripped.
 *
 * Security: returning parked content re-introduces third-party text into the
 * prompt, so the retrieval path runs the same injection marking as a fresh
 * tool result (`reportingValidator` + `markTaintFromUntrustedSource` with the
 * ORIGINAL source ref). A payload that would have tainted the run arriving
 * directly from its source taints it arriving through the offload store too —
 * the store is a detour, not a launder.
 *
 * An unknown or evicted key fails closed with an honest message: the model is
 * told the content is gone for this run, never given wrong bytes.
 */

import { tool, jsonSchema } from "ai";
import type { ToolSet, ToolExecutionOptions } from "ai";
import type { ContextOffloadStore } from "./context-offload.js";
import {
  markTaintFromUntrustedSource,
  reportingValidator,
} from "./injection-findings.js";
import { uniqueMediaToolKey } from "./agent-tools-media.js";
import type { ExecRuntime } from "./exec-runtime.js";

/** Default tool name models use to fetch an offloaded item back. */
export const CONTEXT_RETRIEVAL_TOOL_NAME = "retrieve_content";

/** Hooks the engine wires when a node enables `config.contextOffload`. */
export interface ContextOffloadToolHooks {
  /** Existing model tools, used to choose a non-colliding tool key. */
  existingTools?: ToolSet;
  /** Node the tool is built for — trace/diagnostic attribution. */
  nodeId: string;
  /** The run store the offload stage parked items in. */
  store: ContextOffloadStore;
  /** Runtime subset for injection marking on retrieval. */
  runtime: Pick<
    ExecRuntime,
    | "toolOutputValidator"
    | "onNodeDiagnostic"
    | "metrics"
    | "taint"
    | "taintMode"
    | "contentTrustOf"
  >;
  /** Surfaces the effective (audited) tool arguments. */
  onEffectiveArgs?: (
    toolCallId: string,
    toolName: string,
    argsJson: string,
  ) => void;
}

/**
 * Builds the `retrieve_content` tool. Returns an empty ToolSet when the node
 * did not opt in or no store exists, so a flow without `config.contextOffload`
 * never sees the tool (no schema cost, no behaviour change).
 */
export function buildContextOffloadTools(
  hooks: ContextOffloadToolHooks,
): ToolSet {
  const key = uniqueMediaToolKey(
    (hooks.existingTools ?? {}) as Record<string, unknown>,
    CONTEXT_RETRIEVAL_TOOL_NAME,
  );
  const tools: ToolSet = {};
  tools[key] = tool<{ key: string }, unknown, never>({
    description:
      "Reads back content that was offloaded from this conversation to keep " +
      "the context small. Offloaded content appears in tool results or " +
      "history as a line like [content offloaded for this run (key ctx-…) …] " +
      "— pass that key exactly as shown to get the original text back, " +
      "byte-for-byte including its provenance label. Keys live only for this " +
      "run; an unknown or expired key is reported as such.",
    inputSchema: jsonSchema<{ key: string }>({
      type: "object",
      properties: {
        key: {
          type: "string",
          description:
            'The offload key exactly as shown in the placeholder, e.g. "ctx-1a2b3c4d5e6f".',
        },
      },
      required: ["key"],
    }),
    execute: async (
      args: { key: string },
      opts: ToolExecutionOptions<never>,
    ): Promise<unknown> => {
      const wanted = String(args?.key ?? "");
      await hooks.onEffectiveArgs?.(
        opts.toolCallId,
        key,
        JSON.stringify({ key: wanted }),
      );
      const item = hooks.store.get(wanted);
      if (item === undefined) {
        hooks.runtime.onNodeDiagnostic?.(hooks.nodeId, {
          level: "info",
          code: "context_offload_miss",
          message: `retrieve_content was called with the unknown or expired key "${wanted.slice(0, 80)}".`,
        });
        hooks.runtime.metrics?.recordCounter(
          "aiperator_context_offload_retrieval_total",
          { outcome: "miss" },
        );
        return {
          status: "unknown_key",
          message:
            "No content is stored under this key for this run. It was either " +
            "never offloaded, the key was mistyped, or it expired. Do not " +
            "guess its content — re-run the original tool call instead.",
        };
      }
      // The original re-enters the prompt: mark taint exactly as a direct
      // delivery from the same source would (validator scan + untrusted-source
      // rule, both keyed by the ORIGINAL source ref).
      const validator = reportingValidator(hooks.runtime, hooks.nodeId);
      validator?.validate(item.text, item.sourceRef);
      markTaintFromUntrustedSource(
        hooks.runtime,
        hooks.nodeId,
        item.sourceRef,
        item.text,
      );
      hooks.runtime.metrics?.recordCounter(
        "aiperator_context_offload_retrieval_total",
        { outcome: "hit" },
      );
      return item.text;
    },
  }) as ToolSet[string];
  return tools;
}
