// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Graph Engine — span naming after the OpenTelemetry GenAI conventions.
 *
 * GenAI-aware backends (Langfuse, Datadog LLM Observability, Grafana AI
 * Observability) recognise agent, workflow, tool and retrieval spans by their
 * name prefix and `gen_ai.operation.name`. The ATF flow engine used generic
 * `flow <id>` / `node <id>` names, which those backends cannot group.
 * ADR 0076 maps every ATF node type to a conventional name; this module is
 * the single pure implementation of that mapping so the engine, tests and
 * future producers cannot drift apart.
 *
 * Pure: no I/O, no tracer dependency beyond the attribute-name constants.
 */

import { GEN_AI_ATTRS } from "../../observability/gen-ai-semconv.js";

/** What the naming needs to know about a node; both are optional lookups. */
export interface NodeSpanInfo {
  /** Node handler type (`llm`, `tool`, `retrieval`, …). Unknown types and
   *  missing entries fall back to the structural `node <nodeId>` name. */
  nodeType?: string;
  /** MCP tool refs declared on the node (`tools` in the flow file). Used for
   *  `llm`-with-tools detection and the `tool` node's tool ref. */
  tools?: readonly string[];
}

/** A computed span name plus the GenAI attributes that belong on it. */
export interface SpanNaming {
  name: string;
  attributes: Record<string, string>;
}

/**
 * Flow span name per ADR 0076: the flow engine's control flow is defined by
 * the application (a compiled state graph), not by an LLM, so the flow span
 * is an `invoke_workflow` span, not `invoke_agent`.
 */
export function flowSpanNaming(flowId: string): SpanNaming {
  return {
    name: `invoke_workflow ${flowId}`,
    attributes: {
      [GEN_AI_ATTRS.operationName]: "invoke_workflow",
      [GEN_AI_ATTRS.agentName]: flowId,
    },
  };
}

function agentNaming(flowId: string, nodeId: string): SpanNaming {
  const agentName = `${flowId}/${nodeId}`;
  return {
    name: `invoke_agent ${agentName}`,
    attributes: {
      [GEN_AI_ATTRS.operationName]: "invoke_agent",
      [GEN_AI_ATTRS.agentName]: agentName,
    },
  };
}

/**
 * Node span name per the ADR 0076 table. Deviations from the plan sketch,
 * both reasoned in the ADR: a plain `llm`/`classifier` node stays a
 * structural container (`<type> <nodeId>`, no `gen_ai.operation.name`) so
 * GenAI backends do not double-count it as a model call — the real provider
 * calls are `chat <model>` CLIENT children; and `retrieval` uses the spec's
 * own operation name as the span name.
 */
export function nodeSpanNaming(
  flowId: string,
  nodeId: string,
  info: NodeSpanInfo,
): SpanNaming {
  const hasTools = info.tools !== undefined && info.tools.length > 0;
  switch (info.nodeType) {
    case "agent-harness":
      return agentNaming(flowId, nodeId);
    case "llm":
      // An llm node with tools is an LLM-driven tool loop → agent span.
      // Without tools it is a structural container (see ADR 0076).
      return hasTools
        ? agentNaming(flowId, nodeId)
        : { name: `llm ${nodeId}`, attributes: {} };
    case "tool": {
      // A tool node calls its refs deterministically; the first ref names the
      // span (nodes with several refs are rare and the id stays in
      // aiperator.node_id). Falls back to the node id when none is declared.
      const toolRef = info.tools?.[0] ?? nodeId;
      return {
        name: `execute_tool ${toolRef}`,
        attributes: {
          [GEN_AI_ATTRS.operationName]: "execute_tool",
          [GEN_AI_ATTRS.toolName]: toolRef,
        },
      };
    }
    case "retrieval":
      return {
        name: "retrieval",
        attributes: { [GEN_AI_ATTRS.operationName]: "retrieval" },
      };
    case "plan":
      return {
        name: `plan ${nodeId}`,
        attributes: { [GEN_AI_ATTRS.operationName]: "plan" },
      };
    default:
      // router, parallel, transform, memory, trigger, classifier, plugin
      // types: structural `<type> <nodeId>`; an unknown/missing type keeps a
      // stable fallback rather than an empty prefix.
      return {
        name:
          info.nodeType !== undefined
            ? `${info.nodeType} ${nodeId}`
            : `node ${nodeId}`,
        attributes: {},
      };
  }
}
