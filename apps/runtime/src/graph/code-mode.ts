// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Code mode: the `run_tool_program` tool (ADR-0048, task T5.2).
 *
 * Lets a model run a short JavaScript program in the sandbox that calls
 * bridged MCP tools through an NDJSON RPC protocol instead of spending one
 * model turn per call. The bridge owns exactly one thing: every bridged call
 * goes through the SAME enforcement chain as a tool call made by the `tool`
 * node handler (`graph/handlers/tool.ts`) — approval, authorization, argument
 * policies, taint, egress DLP, external guardrails, grounding, provenance,
 * injection scanning, PII tokenization, budget. A program is a different way
 * of SEQUENCING calls, never a way of skipping what a call must pass.
 *
 * What this module deliberately does NOT do:
 * - It does not re-implement any guardrail. Every helper here is the same
 *   export the tool handler imports. A copy would drift, and drift in a
 *   guardrail chain is the failure mode that matters.
 * - It does not decide whether code mode exists. That is `config.codeMode`
 *   on the node (validated in flow-parser) plus the availability check in
 *   `llm-tool-setup`. Without the field this tool is never built.
 * - It does not widen anything. The allow-list in `config.codeMode.tools` is
 *   checked BEFORE the chain (a non-member never reaches it), the network is
 *   pinned to `none` in `SandboxService.executeProgram`, and only the final
 *   `emit(value)` reaches the model — intermediate results stay out of context.
 *
 * Frame handling is sequential: stdout lines are queued and processed in
 * arrival order, so two bridged calls can never interleave their approvals or
 * taint updates.
 *
 * No `any` at module boundaries.
 */

import crypto from "node:crypto";
import { tool, jsonSchema } from "ai";
import type { ToolSet } from "ai";
import type { FlowNode } from "../types/flow.js";
import type { AssistantAutonomy, AssistantScope } from "../assistants/types.js";
import type { ExecRuntime } from "./exec-runtime.js";
import { approvalOwnerKey, approvalRequestedBy } from "./approval-gate.js";
import { policyRequiresToolApproval } from "../compliance/policy-evaluator.js";
import {
  argumentPolicyGuardForRuntime,
  enforceArgumentPolicies,
  policyForbidsCall,
} from "./provenance/enforce.js";
import { labelToolResult, registerToolResult } from "./provenance/collect.js";
import {
  enforceTaintApproval,
  taintGuardForNode,
} from "./execution-taint.js";
import { enrichToolArguments, groundToolResult } from "./tool-context.js";
import {
  markTaintFromSearchLabels,
  markTaintFromUntrustedSource,
  reportingValidator,
} from "./injection-findings.js";
import { checkExternalStructured } from "./external-guardrails.js";
import { hasFindings } from "./output-guardrails.js";
import { isExecutionBudgetExceededError } from "./execution-budget.js";
import { getPiiContextScope, getPiiToolBoundary } from "./pii-tool-boundary.js";
import { toolFailureClass } from "./handlers/tool.js";
import { uniqueMediaToolKey } from "./agent-tools-media.js";
import type { SandboxService, SandboxCallContext } from "../sandbox/sandbox-service.js";
import { MAX_SCRIPT_BYTES } from "../sandbox/sandbox-service.js";
import type { SandboxRpcHandle } from "../sandbox/docker-backend.js";
import { DEFAULT_SANDBOX_LIMITS } from "../sandbox/policy.js";
import {
  buildToolProgramScript,
  CODE_MODE_MAX_CALLS,
  CODE_MODE_MAX_LOG_CHARS,
  CODE_MODE_MAX_LOG_LINES,
  encodeAnswerFrame,
  encodeToolsHandshake,
  MAX_FRAME_BYTES,
  parseProgramFrame,
  type ProgramFrame,
} from "../sandbox/tool-program.js";

/** Default tool name for the code-mode entry point. */
export const CODE_MODE_TOOL_NAME = "run_tool_program";

/**
 * Same public fallback the tool handler uses: an MCP error envelope may carry
 * credentials or peer detail and must never reach the program, the trace, or
 * the model verbatim.
 */
const MCP_ERROR_FALLBACK = "MCP tool reported an error";

/** Parsed `config.codeMode` on an `llm` node. */
export interface CodeModeConfig {
  enabled: true;
  /** Tool refs the program may call, exactly as written (e.g. `crm/create_task`). */
  tools: string[];
}

/**
 * Reads `config.codeMode`, returning undefined unless it is an explicit
 * opt-in with a non-empty allow-list. Anything else — absent, `enabled`
 * false, malformed — behaves exactly as if the field did not exist.
 */
export function parseCodeModeConfig(
  config: Record<string, unknown> | undefined,
): CodeModeConfig | undefined {
  const raw = config?.["codeMode"];
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const record = raw as Record<string, unknown>;
  if (record["enabled"] !== true) return undefined;
  const tools = record["tools"];
  if (!Array.isArray(tools) || tools.length === 0) return undefined;
  const list = tools.filter(
    (entry): entry is string => typeof entry === "string" && entry.trim().length > 0,
  );
  if (list.length === 0) return undefined;
  return { enabled: true, tools: list };
}

/** Everything the bridge needs from the engine to build the tool. */
export interface CodeModeToolHooks {
  runtime: ExecRuntime;
  /** Node carrying `config.codeMode` — approval and diagnostics attribute to it. */
  node: FlowNode;
  sandbox: SandboxService;
  /** Assistant workspace the program runs in. */
  scope: AssistantScope;
  autonomy: AssistantAutonomy;
  assistantActive: boolean;
  /** The node's allow-list; membership is checked before the chain. */
  allowedTools: readonly string[];
  /** Existing model tools, used to choose a non-colliding tool key. */
  existingTools?: ToolSet;
}

/** Split a `server/tool` ref the way the tool node handler does. */
function splitToolRef(toolRef: string): { serverName: string; bareName: string } {
  const parts = toolRef.split("/");
  return parts.length >= 2
    ? { serverName: parts[0] ?? toolRef, bareName: parts.slice(1).join("/") }
    : { serverName: toolRef, bareName: toolRef };
}

/**
 * JSON for the model-facing `emitted` value, bounded by the sandbox output
 * limit. A program that emits a megabyte gets a truncated string, not a
 * context-window incident; `undefined`/unserialisable values degrade to
 * `String()`.
 */
function boundEmitted(value: unknown): string {
  const max = DEFAULT_SANDBOX_LIMITS.maxOutputChars;
  let text: string;
  try {
    text = JSON.stringify(value) ?? String(value);
  } catch {
    text = String(value);
  }
  return text.length > max ? `${text.slice(0, max)}… [truncated]` : text;
}

/**
 * Builds the code-mode tool set. Returns an empty ToolSet unless the caller
 * has already established that a sandbox, an assistant binding, and an MCP
 * wrapper exist — same shape as the context-offload and figure-embedding
 * builders, so the wiring in `llm-tool-setup` reads the same for all three.
 */
export function buildCodeModeTools(hooks: CodeModeToolHooks): ToolSet {
  const { runtime, node, allowedTools } = hooks;
  const key = uniqueMediaToolKey(
    (hooks.existingTools ?? {}) as Record<string, unknown>,
    CODE_MODE_TOOL_NAME,
  );
  const allowedSet = new Set(allowedTools);
  const tools: ToolSet = {};

  // The function names the program will see — computed once so the tool
  // description can name them. The handshake repeats the same mapping; both
  // come from buildToolProgramScript, so they cannot disagree.
  const { functionByRef } = buildToolProgramScript({
    toolRefs: allowedTools,
    source: "",
  });
  const functionList = [...functionByRef.entries()]
    .map(([toolRef, fn]) => `${fn}() → ${toolRef}`)
    .join(", ");

  tools[key] = tool<{ language: string; source: string }, unknown, never>({
    description:
      "Runs a short JavaScript program that calls several of your tools in sequence, " +
      "so a multi-step job does not need one conversation turn per call. " +
      `Available tool functions: ${functionList}. ` +
      "Each call is async and returns the tool result; a failed call throws. " +
      "Finish by calling emit(value) with the single result your caller needs — " +
      "only that value is returned, intermediate results never reach the conversation. " +
      "Call fail(message) to abort with a reason. console.log output is collected " +
      `as diagnostics (max ${CODE_MODE_MAX_LOG_LINES} lines). ` +
      `At most ${CODE_MODE_MAX_CALLS} tool calls per program. ` +
      "Every tool call still goes through the same approvals, authorization and " +
      "guardrails as a direct tool call — a program cannot bypass them. " +
      'Input: { language: "javascript", source: "<program body>" }.',
    inputSchema: jsonSchema<{ language: string; source: string }>({
      type: "object",
      properties: {
        language: { type: "string", enum: ["javascript"] },
        source: {
          type: "string",
          description:
            "Program body. May await the named tool functions, and must end by " +
            "calling emit(value) or fail(message).",
        },
      },
      required: ["language", "source"],
    }),
    execute: async (input): Promise<unknown> => {
      try {
        return await runCodeModeProgram(hooks, allowedSet, input);
      } catch (err) {
        // A bridge-internal failure must read as a failed run, not a broken
        // tool — the same reasoning as the tool node handler's catch.
        runtime.onNodeDiagnostic?.(node.id, {
          level: "error",
          code: "code_mode_failed",
          message: "The code-mode run threw before returning. The result is withheld.",
          details: toolFailureClass(err),
        });
        return {
          status: "error",
          message: "The tool program could not be run. Do not retry it unchanged.",
        };
      }
    },
  }) as ToolSet[string];

  return tools;
}

/** Per-run state collected from the program's frames. */
interface ProgramRunState {
  calls: number;
  logs: string[];
  logChars: number;
  logsTruncated: boolean;
  emitted: unknown;
  emittedSet: boolean;
  programError: string | undefined;
  protocolError: string | undefined;
  runFinished: boolean;
}

/**
 * One code-mode run: write the generated program, start it, answer its calls
 * through the enforcement chain, and return the bounded result.
 */
async function runCodeModeProgram(
  hooks: CodeModeToolHooks,
  allowedSet: Set<string>,
  input: { language: string; source: string },
): Promise<unknown> {
  const { runtime, node, sandbox, scope, autonomy, assistantActive } = hooks;

  if (input.language !== "javascript") {
    return {
      status: "rejected",
      message: `Language "${String(input.language)}" is not supported. Use "javascript".`,
    };
  }
  const source = typeof input.source === "string" ? input.source : "";
  if (source.trim().length === 0) {
    return { status: "rejected", message: "The program body is empty." };
  }
  const bytes = Buffer.byteLength(source, "utf8");
  if (bytes > MAX_SCRIPT_BYTES) {
    return {
      status: "rejected",
      message:
        `The program is ${bytes} bytes, over the ${MAX_SCRIPT_BYTES} limit. ` +
        "Split the work into smaller programs.",
    };
  }
  const mcpWrapper = runtime.mcpWrapper;
  if (mcpWrapper === undefined) {
    return {
      status: "unavailable",
      message: "No MCP tools are connected on this run, so a tool program has nothing to call.",
    };
  }

  const { script, functionByRef } = buildToolProgramScript({
    toolRefs: [...allowedSet],
    source,
  });
  const scriptPath = `.code-mode/${crypto.randomUUID()}.mjs`;
  try {
    await sandbox.writeScript({ scope, relativePath: scriptPath, content: script });
  } catch (err) {
    return {
      status: "rejected",
      message:
        `The program could not be written to the workspace: ${err instanceof Error ? err.message : String(err)}`,
    };
  }

  const state: ProgramRunState = {
    calls: 0,
    logs: [],
    logChars: 0,
    logsTruncated: false,
    emitted: undefined,
    emittedSet: false,
    programError: undefined,
    protocolError: undefined,
    runFinished: false,
  };

  // Assigned right after executeProgram returns; stdout events cannot fire
  // before then, because the container is spawned synchronously inside it.
  let handle: SandboxRpcHandle | undefined;

  // Sequential frame processing: each line's work chains onto the previous,
  // so approvals and taint updates from two calls never interleave.
  let queue: Promise<void> = Promise.resolve();
  const onLine = (line: string): void => {
    const frame = parseProgramFrame(line);
    queue = queue
      .then(() => handleFrame(frame))
      .catch(() => {
        // handleFrame answers its own failures; a rejected chain here would
        // silently drop every later frame.
      });
  };

  const answer = (id: number, ok: boolean, payload: unknown): void => {
    if (ok) {
      // The program's parser caps inbound frames too; sending more than it
      // can read would kill a working run on a technicality.
      let size = 0;
      try {
        size = JSON.stringify(payload).length;
      } catch {
        size = Number.MAX_SAFE_INTEGER;
      }
      if (size > MAX_FRAME_BYTES) {
        handle?.writeFrame(
          encodeAnswerFrame(
            id,
            false,
            "The tool result is too large to return to the program. " +
              "Ask the tool for less data (a narrower query or smaller limit).",
          ),
        );
        return;
      }
      handle?.writeFrame(encodeAnswerFrame(id, true, payload));
      return;
    }
    handle?.writeFrame(encodeAnswerFrame(id, false, String(payload)));
  };

  const handleFrame = async (frame: ProgramFrame): Promise<void> => {
    switch (frame.kind) {
      case "log": {
        if (
          state.logs.length >= CODE_MODE_MAX_LOG_LINES ||
          state.logChars >= CODE_MODE_MAX_LOG_CHARS
        ) {
          state.logsTruncated = true;
          return;
        }
        const line = `[${frame.level}] ${frame.text}`;
        state.logs.push(line);
        state.logChars += line.length;
        return;
      }
      case "result": {
        state.emitted = frame.value;
        state.emittedSet = true;
        return;
      }
      case "error": {
        state.programError = frame.message;
        return;
      }
      case "invalid": {
        // A frame that resembles control but fails validation is a protocol
        // error, never a log: silently ignoring it could hide a forged or
        // truncated call. End the run — the host can no longer trust the stream.
        state.protocolError = frame.reason;
        handle?.kill();
        return;
      }
      case "call": {
        if (state.runFinished) return;
        state.calls += 1;
        if (state.calls > CODE_MODE_MAX_CALLS) {
          runtime.metrics.recordCounter("aiperator_code_mode_bridge_total", {
            outcome: "budget",
          });
          answer(
            frame.id,
            false,
            `The program may make at most ${CODE_MODE_MAX_CALLS} tool calls. ` +
              "Call emit(value) with what you have.",
          );
          return;
        }
        await bridgedCall(frame.id, frame.toolRef, frame.args);
        return;
      }
    }
  };

  const recordBridge = (outcome: string): void => {
    runtime.metrics.recordCounter("aiperator_code_mode_bridge_total", { outcome });
  };

  /**
   * One bridged call, in the order `graph/handlers/tool.ts` applies them.
   * Always answers the frame; never throws to the frame queue.
   */
  const bridgedCall = async (
    id: number,
    toolRef: string,
    args: Record<string, unknown>,
  ): Promise<void> => {
    // Allow-list BEFORE everything else: a non-member never reaches the
    // chain, the trace, or the server. The chain is not consulted as a
    // fallback — membership is the node author's decision, not the model's.
    if (!allowedSet.has(toolRef)) {
      recordBridge("not_allowed");
      runtime.onNodeDiagnostic?.(node.id, {
        level: "warn",
        code: "code_mode_tool_not_allowed",
        message:
          `A tool program tried to call ${toolRef}, which is not in this node's ` +
          "config.codeMode.tools allow-list. The call was refused at the bridge.",
      });
      answer(
        id,
        false,
        `"${toolRef}" is not available to this program. Available: ${[...allowedSet].join(", ")}.`,
      );
      return;
    }

    const toolCallId = crypto.randomUUID();
    const startMs = Date.now();
    try {
      await runtime.onToolCall(toolCallId, toolRef, JSON.stringify(args));

      // Human-in-the-loop gate — identical inputs to the tool node handler,
      // so a consequential tool pauses here exactly as it would there.
      const approvalGate = runtime.approvalGate;
      const policyApproval =
        approvalGate !== undefined
          ? policyRequiresToolApproval(runtime.compliancePolicy, toolRef, {
              ...(runtime.flowId !== undefined ? { flowId: runtime.flowId } : {}),
              ...(runtime.ctx.role !== undefined ? { role: runtime.ctx.role } : {}),
              ...(runtime.ctx.clientId !== undefined
                ? { tenantId: runtime.ctx.clientId }
                : {}),
            })
          : undefined;
      const needsApproval =
        runtime.authorizationEnabled !== false &&
        approvalGate !== undefined &&
        (approvalGate.requires(toolRef, node.config) ||
          policyApproval?.required === true) &&
        // Nobody is asked about a call the policy below refuses anyway.
        !policyForbidsCall(runtime, toolRef, args);
      if (needsApproval && approvalGate !== undefined) {
        const requestedBy = approvalRequestedBy(runtime.ctx);
        const ownerKey = approvalOwnerKey(runtime.ctx);
        const decision = await approvalGate.request(
          {
            executionId: runtime.ctx.executionId,
            nodeId: node.id,
            tool: toolRef,
            args,
            ...(runtime.ctx.clientId !== undefined
              ? { tenantId: runtime.ctx.clientId }
              : {}),
            ...(requestedBy !== undefined ? { requestedBy } : {}),
            ...(ownerKey !== undefined ? { ownerKey } : {}),
            ...(policyApproval?.timeoutMs !== undefined
              ? { timeoutMs: policyApproval.timeoutMs }
              : {}),
          },
          runtime.onApprovalRequired,
        );
        runtime.metrics.recordCounter("aiperator_approvals_total", {
          decision: decision.approved ? "approved" : "denied",
          tool: toolRef,
        });
        if (!decision.approved) {
          const reason = decision.reason ?? "denied by reviewer";
          recordBridge("denied");
          await runtime.onToolError?.(toolCallId, `not approved: ${reason}`, 0);
          answer(
            id,
            false,
            `The call to ${toolRef} was not approved: ${reason}. Do not retry it.`,
          );
          return;
        }
      }

      // Tool authorization policy (machine-level).
      if (runtime.authorizationEnabled !== false && runtime.toolAuthzEngine?.active) {
        const decision = runtime.toolAuthzEngine.evaluate(toolRef, args, runtime.ctx);
        if (!decision.allowed) {
          recordBridge("denied");
          await runtime.onToolError?.(
            toolCallId,
            `denied by policy rule ${decision.ruleId}`,
            0,
          );
          answer(
            id,
            false,
            `The call to ${toolRef} was denied by the authorization policy (rule: ${decision.ruleId}). Do not retry it.`,
          );
          return;
        }
      }

      // Argument policies (ADR-0047).
      const argumentGuard = argumentPolicyGuardForRuntime(runtime, node.id);
      if (argumentGuard !== undefined) {
        const argDecision = await enforceArgumentPolicies(argumentGuard, {
          toolRef,
          nodeId: node.id,
          args,
          toolCallId,
          ctx: runtime.ctx,
        });
        if (!argDecision.allowed) {
          recordBridge("denied");
          await runtime.onToolError?.(toolCallId, `not allowed: ${argDecision.reason}`, 0);
          answer(
            id,
            false,
            `The call to ${toolRef} was not allowed: ${argDecision.reason}. Do not retry it.`,
          );
          return;
        }
      }

      // Taint: after an injection finding, a non-read-only tool needs approval.
      const taintGuard = taintGuardForNode(runtime, node.id);
      if (taintGuard?.taint.tainted === true) {
        const { serverName, bareName } = splitToolRef(toolRef);
        const annotations = await mcpWrapper
          .getFilteredToolSchema(serverName, bareName, {
            authToken: runtime.ctx.ssoToken,
            requestParams: runtime.ctx.requestParams,
          })
          .then((schema) => schema.annotations)
          .catch(() => undefined);
        const taintDecision = await enforceTaintApproval(taintGuard, {
          toolRef,
          nodeId: node.id,
          args,
          annotations,
          ctx: runtime.ctx,
        });
        if (!taintDecision.allowed) {
          recordBridge("denied");
          await runtime.onToolError?.(toolCallId, `not approved: ${taintDecision.reason}`, 0);
          answer(
            id,
            false,
            `The call to ${toolRef} was not approved: ${taintDecision.reason}. Do not retry it.`,
          );
          return;
        }
      }

      // Egress DLP on the arguments — same shape as the agent tool path.
      // `runtime.toolEgressGuardrail` is the guardrail itself (the agent path
      // wraps it in AgentEgressHooks for its own callback; the runtime field
      // is unwrapped, as in the tool node handler).
      let outboundArgs = args;
      const egress = runtime.toolEgressGuardrail;
      if (egress !== undefined) {
        const scrubbed = egress.scrub(args);
        if (hasFindings(scrubbed.findings)) {
          runtime.metrics.recordCounter("aiperator_tool_egress_findings_total", {
            tool: toolRef,
            mode: egress.mode,
          });
          if (egress.mode === "block") {
            recordBridge("denied");
            answer(
              id,
              false,
              "The call was blocked because its arguments contained sensitive data " +
                "(PII or secrets) that may not leave the platform.",
            );
            return;
          }
          outboundArgs = scrubbed.args;
        }
      }

      // External `tool_input` guardrail.
      const externalInput = await checkExternalStructured(
        runtime.externalGuardrails,
        "tool_input",
        outboundArgs,
        {
          ...(runtime.flowId !== undefined ? { flow: runtime.flowId } : {}),
          ...(runtime.ctx.clientId !== undefined
            ? { tenant: runtime.ctx.clientId }
            : {}),
          metadata: { tool: toolRef, node: node.id },
        },
      );
      if (externalInput.blocked) {
        recordBridge("denied");
        answer(
          id,
          false,
          `The call to ${toolRef} was blocked by an external guardrail provider.`,
        );
        return;
      }
      outboundArgs = externalInput.value as Record<string, unknown>;

      const contextualized = await enrichToolArguments(
        mcpWrapper,
        undefined,
        toolRef,
        outboundArgs,
        runtime.ctx,
        runtime.signal,
      );
      const callArgs = contextualized.args;
      await runtime.onToolEffectiveArgs?.(
        toolCallId,
        toolRef,
        JSON.stringify(callArgs),
      );
      // PII vault (ADR 0036): detokenize only for the wire, same as the tool
      // handler — the trace above keeps the placeholder form.
      const piiBoundary = getPiiToolBoundary();
      const wireCallArgs =
        piiBoundary !== undefined
          ? await piiBoundary.detokenizeArgs(
              toolRef,
              runtime.ctx.executionId,
              callArgs,
            )
          : callArgs;

      // Per-execution budget: throws at the limit. Inside a program the
      // honest answer is an error frame, not a crashed run — the program can
      // still emit what it has.
      try {
        runtime.executionBudget?.check("toolCalls");
        runtime.executionBudget?.check("wallMs");
        runtime.executionBudget?.addToolCall();
      } catch (err) {
        if (isExecutionBudgetExceededError(err)) {
          recordBridge("budget");
          answer(
            id,
            false,
            `The run's ${err.kind} budget is exhausted (${err.used}/${err.limit}). ` +
              "Call emit(value) with what you have collected.",
          );
          return;
        }
        throw err;
      }

      const { serverName, bareName } = splitToolRef(toolRef);
      const result = await mcpWrapper.callTool(
        serverName,
        bareName,
        wireCallArgs,
        runtime.ctx,
        runtime.signal !== undefined
          ? { signal: runtime.signal, invocationId: toolCallId }
          : { invocationId: toolCallId },
      );
      const execTimeSec = (Date.now() - startMs) / 1000;

      if (result.isError === true) {
        recordBridge("error");
        await runtime.onToolError?.(
          toolCallId,
          MCP_ERROR_FALLBACK,
          execTimeSec,
          undefined,
        );
        answer(id, false, MCP_ERROR_FALLBACK);
        return;
      }

      const groundedContent = await groundToolResult(
        mcpWrapper,
        undefined,
        toolRef,
        callArgs,
        result.content,
        runtime.ctx,
        runtime.signal,
      );
      markTaintFromSearchLabels(runtime, node.id, toolRef, groundedContent);
      markTaintFromUntrustedSource(
        runtime,
        node.id,
        toolRef,
        groundedContent,
        result._meta,
      );
      registerToolResult(
        runtime.provenance,
        groundedContent,
        labelToolResult(toolRef, result._meta, runtime.contentTrustOf),
      );
      const validator = reportingValidator(runtime, node.id);
      const scannedContent =
        validator !== undefined
          ? validator.validate(groundedContent, toolRef).content
          : groundedContent;
      const externalOutput = await checkExternalStructured(
        runtime.externalGuardrails,
        "tool_output",
        scannedContent,
        {
          ...(runtime.flowId !== undefined ? { flow: runtime.flowId } : {}),
          ...(runtime.ctx.clientId !== undefined
            ? { tenant: runtime.ctx.clientId }
            : {}),
          metadata: { tool: toolRef, node: node.id },
        },
      );
      if (externalOutput.blocked) {
        recordBridge("error");
        await runtime.onToolError?.(
          toolCallId,
          "withheld by an external guardrail provider",
          execTimeSec,
          undefined,
        );
        answer(
          id,
          false,
          `The result from ${toolRef} was withheld by an external guardrail provider.`,
        );
        return;
      }
      const piiScope = getPiiContextScope();
      const safeContent =
        piiScope !== undefined
          ? await piiScope.tokenizeValue(runtime.ctx, externalOutput.value)
          : externalOutput.value;
      await runtime.onToolResult(toolCallId, safeContent, execTimeSec, {
        streamDetails: true,
      });
      recordBridge("ok");
      answer(id, true, safeContent);
    } catch (err) {
      // Same anonymization rule as the tool node handler: the program (and
      // through it the model) gets a generic message; the trace gets the
      // structural failure class, never the free-text error.
      recordBridge("error");
      const failure = toolFailureClass(err);
      runtime.onNodeDiagnostic?.(node.id, {
        level: "error",
        code: "tool_execution_failed",
        message:
          "A bridged tool call threw before returning a result. The result is " +
          "anonymized; this diagnostic carries the structural failure class.",
        details: { tool: toolRef, tool_call_id: toolCallId, ...failure },
      });
      await runtime.onToolError?.(toolCallId, "Tool execution failed.", 0, failure);
      answer(id, false, "Tool execution failed.");
    }
  };

  const context: SandboxCallContext = {
    scope,
    autonomy,
    assistantActive,
    // The node opted in via config.codeMode; per-assistant enablement is the
    // sandbox service's own flag, checked there.
    enabledForAssistant: true,
    executionId: runtime.ctx.executionId,
    nodeId: node.id,
    ...(runtime.signal !== undefined ? { signal: runtime.signal } : {}),
  };

  const started = await sandbox.executeProgram({
    context,
    relativeScriptPath: scriptPath,
    handshake: encodeToolsHandshake(functionByRef),
    onLine,
  });
  if (started.kind !== "executed") {
    runtime.onNodeDiagnostic?.(node.id, {
      level: started.kind === "refused" ? "info" : "warn",
      code: started.kind === "refused" ? "code_mode_refused" : "code_mode_denied",
      message: started.detail,
    });
    return { status: started.kind, message: started.detail };
  }
  handle = started.handle;

  const result = await started.handle.done;
  state.runFinished = true;
  // Drain frames that were queued before the exit: the last answer frames are
  // moot once the container is gone, and handleFrame skips them.
  await queue;

  runtime.onNodeDiagnostic?.(node.id, {
    level: result.status === "completed" ? "info" : "warn",
    code: "code_mode_run_finished",
    message: `Code-mode program finished with status ${result.status}.`,
    details: {
      status: result.status,
      calls: state.calls,
      duration_ms: result.durationMs,
      ...(state.protocolError !== undefined ? { protocol_error: true } : {}),
    },
  });

  if (state.protocolError !== undefined) {
    return {
      status: "protocol_error",
      message:
        `The program violated the tool-call protocol (${state.protocolError}), so the run ` +
        "was stopped. Rewrite it using only the provided tool functions, emit(value) and " +
        "fail(message).",
    };
  }
  if (state.programError !== undefined) {
    return {
      status: "program_error",
      message: state.programError,
      ...(state.logs.length > 0 ? { logs: state.logs } : {}),
      ...(state.logsTruncated ? { logs_truncated: true } : {}),
    };
  }
  if (!state.emittedSet) {
    return {
      status: result.status === "completed" ? "no_result" : result.status,
      message:
        result.status === "completed"
          ? "The program finished without calling emit(value), so there is no result. " +
            "Call emit(value) with the answer, or fail(message) with the reason."
          : result.summary,
      ...(state.logs.length > 0 ? { logs: state.logs } : {}),
      ...(state.logsTruncated ? { logs_truncated: true } : {}),
    };
  }
  return {
    status: result.status === "completed" ? "completed" : result.status,
    emitted: boundEmitted(state.emitted),
    calls: state.calls,
    ...(state.logs.length > 0 ? { logs: state.logs } : {}),
    ...(state.logsTruncated ? { logs_truncated: true } : {}),
    ...(result.status === "completed"
      ? {}
      : { summary: result.summary }),
  };
}
