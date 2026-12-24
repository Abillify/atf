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
import { approvalForCall } from "./call-approval.js";
import { approvalOwnerKey, approvalRequestedBy, approvalRequesterIds } from "./approval-gate.js";
import {
  approverRuleTrace,
  normalizeNodeApprovalEntries,
  resolveEffectiveRule,
} from "./approver-rule.js";
import { actionProofSource, buildActionProof } from "../transaction/action-proof.js";
import { shouldIssueTransaction } from "../transaction/capabilities.js";
import {
  getTransactionOrchestrator,
  thrownToolOutcome,
  type TransactionInvocation,
} from "../transaction/orchestrator.js";
import { policyRequiresToolApproval } from "../compliance/policy-evaluator.js";
import { TOOL_REFUSED } from "./message-mapping.js";
import {
  argumentPolicyGuardForRuntime,
  argumentApprovalNotice,
  enforceArgumentPolicies,
  policyForbidsCall,
} from "./provenance/enforce.js";
import { labelToolResult, registerToolResult } from "./provenance/collect.js";
import { labelFor, type ProvenanceLabel } from "./provenance/labels.js";
import type { OriginInfo, ProvenanceRegistry } from "./provenance/registry.js";
import { runDataflowProgram, type DataflowAnswer, type DataflowOutcome } from "./dataflow/interpret.js";
import { ProgramSyntaxError } from "./dataflow/parse.js";
import {
  enforceTaintApproval,
  taintApprovalNotice,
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
  toolFunctionNames,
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
  /**
   * `sandbox` (default): JavaScript in a container (ADR 0048). `dataflow`: a
   * subset of JavaScript in process, with an origin on every value (ADR 0054).
   */
  engine?: "sandbox" | "dataflow";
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
  return {
    enabled: true,
    tools: list,
    ...(record["engine"] === "dataflow" ? { engine: "dataflow" as const } : {}),
  };
}

/** Everything the bridge needs from the engine to build the tool. */
export interface CodeModeToolHooks {
  runtime: ExecRuntime;
  /** Node carrying `config.codeMode` — approval and diagnostics attribute to it. */
  node: FlowNode;
  /** What runs the program; default `sandbox`. */
  engine?: CodeModeConfig["engine"];
  /** Sandbox engine only, like the three fields below. */
  sandbox?: SandboxService;
  /** Assistant workspace the program runs in. */
  scope?: AssistantScope;
  autonomy?: AssistantAutonomy;
  assistantActive?: boolean;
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
      (hooks.engine === "dataflow"
        ? "The program is limited to variables, functions, if, for...of, try/catch, " +
          "template strings and the usual list, text and Object methods: no classes, " +
          "regular expressions or imports. Pass values on as they are: one put " +
          "together from parts may need an approval. "
        : "") +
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

/** What one bridged call came to. */
export type BridgeAnswer =
  | { ok: true; content: unknown; label: ProvenanceLabel }
  | { ok: false; error: string };

/**
 * The one way from a program to a tool, in the order `graph/handlers/tool.ts`
 * applies its checks. Both engines of code mode use it. Never throws.
 */
export function createToolBridge(deps: {
  runtime: ExecRuntime;
  node: FlowNode;
  mcpWrapper: NonNullable<ExecRuntime["mcpWrapper"]>;
  allowedSet: ReadonlySet<string>;
}): (
  toolRef: string,
  args: Record<string, unknown>,
  originAt?: (path: string) => OriginInfo | undefined,
) => Promise<BridgeAnswer> {
  const { runtime, node, mcpWrapper, allowedSet } = deps;
  const refuse = (error: string): BridgeAnswer => ({ ok: false, error });
  const toolAnnotations = async (toolRef: string) => {
    const { serverName, bareName } = splitToolRef(toolRef);
    return mcpWrapper
      .getFilteredToolSchema(serverName, bareName, {
        authToken: runtime.ctx.ssoToken,
        requestParams: runtime.ctx.requestParams,
      })
      .then((schema) => schema.annotations)
      .catch(() => undefined);
  };
  const recordBridge = (outcome: string): void => {
    runtime.metrics.recordCounter("aiperator_code_mode_bridge_total", { outcome });
  };

  return async (toolRef, args, originAt): Promise<BridgeAnswer> => {
    // With the dataflow engine, argument policies see where each value really
    // came from; everything else about the run stays the same.
    const policyRuntime =
      originAt !== undefined && runtime.provenance !== undefined
        ? withOrigins(runtime, runtime.provenance, originAt)
        : runtime;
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
      return refuse(`"${toolRef}" is not available to this program. Available: ${[...allowedSet].join(", ")}.`);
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
      // One call gets one card, with every reason a human is asked for.
      const argumentGuard =
        argumentPolicyGuardForRuntime(policyRuntime, node.id);
      // Before the taint rule, so an unusual call is itself held back.
      runtime.behaviour?.observe(toolRef, node.id);
      const taintGuard = taintGuardForNode(runtime, node.id);
      const annotations =
        taintGuard?.taint.tainted === true
          ? await toolAnnotations(toolRef)
          : undefined;
      const callApproval = approvalForCall(
        () => [
          argumentApprovalNotice(argumentGuard, toolRef, args, runtime.ctx),
          taintApprovalNotice(taintGuard, toolRef, annotations),
        ],
        policyApproval?.timeoutMs,
      );
      const needsApproval =
        runtime.authorizationEnabled !== false &&
        approvalGate !== undefined &&
        (approvalGate.requires(toolRef, node.config) ||
          policyApproval?.required === true) &&
        // Nobody is asked about a call the policy below refuses anyway.
        !policyForbidsCall(policyRuntime, toolRef, args);
      if (needsApproval && approvalGate !== undefined) {
        const requestedBy = approvalRequestedBy(runtime.ctx);
        const ownerKey = approvalOwnerKey(runtime.ctx);
        // Effective approver rule (ADR 0060) — same inputs as the tool node
        // handler, so a code-mode call is decided under the same rule.
        const effective = resolveEffectiveRule(toolRef, {
          nodeEntries: normalizeNodeApprovalEntries(
            node.config?.requiresApproval,
          ),
          globalPatterns: approvalGate.globalPatterns,
          toolAuthzRules:
            runtime.authorizationEnabled !== false &&
            runtime.toolAuthzEngine?.active
              ? runtime.toolAuthzEngine.approvalRules(
                  toolRef,
                  args,
                  runtime.ctx,
                )
              : [],
          serviceDefault:
            approvalGate.serviceDefaultRule ?? { approvers: "self" },
        });
        // ADR 0060 point 7: same rule evidence on the code-mode
        // tool step as on the tool node handler.
        runtime.onToolApprovalRule?.(toolCallId, approverRuleTrace(effective));
        const decision = await callApproval.gate(approvalGate).request(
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
            ...approvalRequesterIds(runtime.ctx),
            ...(policyApproval?.timeoutMs !== undefined
              ? { timeoutMs: policyApproval.timeoutMs }
              : {}),
            rule: effective.rule,
            ruleSources: effective.sources,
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
          await runtime.onToolError?.(toolCallId, `not approved: ${reason}`, 0, TOOL_REFUSED);
          return refuse(`The call to ${toolRef} was not approved: ${reason}. Do not retry it.`);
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
            TOOL_REFUSED,
          );
          return refuse(`The call to ${toolRef} was denied by the authorization policy (rule: ${decision.ruleId}). Do not retry it.`);
        }
      }

      // Argument policies (ADR-0047).
      if (argumentGuard !== undefined) {
        const argDecision = await enforceArgumentPolicies(
          callApproval.guard(argumentGuard), {
          toolRef,
          nodeId: node.id,
          args,
          toolCallId,
          ctx: runtime.ctx,
        });
        if (!argDecision.allowed) {
          recordBridge("denied");
          await runtime.onToolError?.(toolCallId, `not allowed: ${argDecision.reason}`, 0, TOOL_REFUSED);
          return refuse(`The call to ${toolRef} was not allowed: ${argDecision.reason}. Do not retry it.`);
        }
      }

      // Taint: after an injection finding, a non-read-only tool needs approval.
      if (taintGuard?.taint.tainted === true) {
        const taintDecision = await enforceTaintApproval(
          callApproval.guard(taintGuard), {
          toolRef,
          nodeId: node.id,
          args,
          annotations: annotations ?? (await toolAnnotations(toolRef)),
          ctx: runtime.ctx,
        });
        if (!taintDecision.allowed) {
          recordBridge("denied");
          await runtime.onToolError?.(toolCallId, `not approved: ${taintDecision.reason}`, 0, TOOL_REFUSED);
          return refuse(`The call to ${toolRef} was not approved: ${taintDecision.reason}. Do not retry it.`);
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
            await runtime.onToolError?.(toolCallId, "blocked by egress DLP", 0, TOOL_REFUSED);
            return refuse("The call was blocked because its arguments contained sensitive data " +
                "(PII or secrets) that may not leave the platform.");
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
        await runtime.onToolError?.(toolCallId, "blocked by an external guardrail", 0, TOOL_REFUSED);
        return refuse(`The call to ${toolRef} was blocked by an external guardrail provider.`);
      }
      outboundArgs = externalInput.value as Record<string, unknown>;

      const contextualized = await enrichToolArguments(
        mcpWrapper,
        undefined,
        toolRef,
        outboundArgs,
        runtime.ctx,
        runtime.signal,
        runtime.toolSpan,
        node.id,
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
              runtime.ctx.clientId,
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
          return refuse(`The run's ${err.kind} budget is exhausted (${err.used}/${err.limit}). ` +
              "Call emit(value) with what you have collected.");
        }
        throw err;
      }

      const { serverName, bareName } = splitToolRef(toolRef);
      const transaction = await beginProgramTransaction(policyRuntime, {
        mcpWrapper,
        serverName,
        toolRef,
        toolCallId,
        judged: callArgs,
        wire: wireCallArgs,
      });
      // One `execute_tool` span per bridge call (WS-22 / ADR 0076), parented
      // to the node span — the code-mode bridge is one of the four span-less
      // MCP dispatch paths the ADR closes.
      const callOnce = async () =>
        await mcpWrapper.callTool(
          serverName,
          bareName,
          wireCallArgs,
          runtime.ctx,
          {
            ...(runtime.signal !== undefined ? { signal: runtime.signal } : {}),
            invocationId: toolCallId,
            ...(transaction?.transaction !== undefined
              ? { transaction: transaction.transaction }
              : {}),
          },
        );
      let result: Awaited<ReturnType<typeof callOnce>>;
      try {
        result =
          runtime.toolSpan !== undefined
            ? await runtime.toolSpan.run(
                { toolRef, nodeId: node.id, callId: toolCallId },
                callOnce,
              )
            : await callOnce();
      } catch (err) {
        await transaction?.complete(thrownToolOutcome(bareName), err);
        throw err;
      }
      await transaction?.complete(
        result.isError === true ? "failed" : "committed",
        result.isError === true ? result.content : undefined,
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
        return refuse(MCP_ERROR_FALLBACK);
      }

      const groundedContent = await groundToolResult(
        mcpWrapper,
        undefined,
        toolRef,
        callArgs,
        result.content,
        runtime.ctx,
        runtime.signal,
        runtime.toolSpan,
        node.id,
      );
      markTaintFromSearchLabels(runtime, node.id, toolRef, groundedContent);
      markTaintFromUntrustedSource(
        runtime,
        node.id,
        toolRef,
        groundedContent,
        result._meta,
      );
      const resultLabel = labelToolResult(
        toolRef,
        groundedContent,
        runtime.contentTrustOf,
      );
      // The dataflow engine carries the label itself, and registers what the
      // program hands to the model. Registering the result as well would
      // distrust values the user stated only because a tool repeated them.
      if (originAt === undefined) {
        registerToolResult(runtime.provenance, groundedContent, resultLabel);
      }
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
        return refuse(`The result from ${toolRef} was withheld by an external guardrail provider.`);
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
      return { ok: true, content: safeContent, label: resultLabel };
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
      return refuse("Tool execution failed.");
    }
  };
}

/**
 * The transaction token of one program call — the same protocol an agent call
 * or a `tool` node uses, so a Gate that requires tokens accepts programs too.
 * `runtime` answers argument origins the way the program's policies saw them.
 */
async function beginProgramTransaction(
  runtime: ExecRuntime,
  call: {
    mcpWrapper: NonNullable<ExecRuntime["mcpWrapper"]>;
    serverName: string;
    toolRef: string;
    toolCallId: string;
    judged: Record<string, unknown>;
    wire: Record<string, unknown>;
  },
): Promise<TransactionInvocation | undefined> {
  const { mcpWrapper, serverName, toolCallId } = call;
  const { ctx } = runtime;
  const enabled = await shouldIssueTransaction(mcpWrapper, serverName, process.env, {
    authToken: ctx.ssoToken,
    requestParams: ctx.requestParams,
  });
  if (!enabled) return undefined;
  const userId = await mcpWrapper.targetSubject?.(
    serverName,
    ctx.ssoToken,
    ctx.requestParams,
  );
  const actionProof = buildActionProof(actionProofSource(runtime), {
    invocationId: toolCallId,
    judged: call.judged,
    wire: call.wire,
  });
  return await getTransactionOrchestrator()?.begin(
    ctx,
    serverName,
    call.toolRef,
    toolCallId,
    {
      payload: call.wire,
      bindSession: mcpWrapper.forwardsCallerSession?.(serverName) ?? true,
      ...(userId !== undefined ? { userId } : {}),
      ...(actionProof !== undefined ? { actionProof } : {}),
    },
  );
}

/** The run, with argument origins answered by `originAt`. */
function withOrigins(
  runtime: ExecRuntime,
  registry: ProvenanceRegistry,
  originAt: (path: string) => OriginInfo | undefined,
): ExecRuntime {
  const provenance: ProvenanceRegistry = {
    register: (text, label) => registry.register(text, label),
    registerNumber: (value, label) => registry.registerNumber(value, label),
    originOf: (candidate) => registry.originOf(candidate),
    originOfNumber: (value) => registry.originOfNumber(value),
    originAt,
    get size() {
      return registry.size;
    },
  };
  return Object.create(runtime, { provenance: { value: provenance } }) as ExecRuntime;
}

/** A function of the host a program may call besides its tools. */
export type ProgramFunction = (args: Record<string, unknown>) => Promise<DataflowAnswer>;

/** What became of a dataflow program. */
export interface DataflowRun {
  /** For the model that gets to read the outcome. */
  result: { status: string; message?: string; emitted?: string; calls?: number; logs?: string[] };
  /** Tool calls in order, refused ones included. */
  calls: { tool: string; ok: boolean }[];
  /**
   * The error, when it consists of nothing but our own words: a mistake in the
   * program, as opposed to a text a tool or a document had a part in.
   */
  programError?: string;
}

/** One run of the dataflow engine (ADR 0054): in process, no container. */
export async function runDataflow(
  hooks: Pick<CodeModeToolHooks, "runtime" | "node">,
  allowedSet: ReadonlySet<string>,
  source: string,
  functions: ReadonlyMap<string, ProgramFunction> = new Map(),
): Promise<DataflowRun> {
  const { runtime, node } = hooks;
  const mcpWrapper = runtime.mcpWrapper;
  if (mcpWrapper === undefined) {
    return {
      result: { status: "unavailable", message: "No MCP tools are connected on this run." },
      calls: [],
    };
  }
  const bridge = createToolBridge({ runtime, node, mcpWrapper, allowedSet });
  const tools = new Map<string, string>();
  for (const [toolRef, fn] of toolFunctionNames([...allowedSet])) tools.set(fn, toolRef);
  const own = new Map<string, ProgramFunction>();
  for (const [name, run] of functions) {
    // No tool ref contains a colon in front: the two cannot be mixed up.
    own.set(`:${name}`, run);
    tools.set(name, `:${name}`);
  }
  const made: DataflowRun["calls"] = [];
  let calls = 0;
  let outcome: DataflowOutcome;
  try {
    outcome = await runDataflowProgram({
      source,
      tools,
      ...(runtime.provenance !== undefined ? { registry: runtime.provenance } : {}),
      ...(runtime.signal !== undefined ? { signal: runtime.signal } : {}),
      call: async ({ toolRef, args, originAt }) => {
        calls += 1;
        if (calls > CODE_MODE_MAX_CALLS) {
          runtime.metrics.recordCounter("aiperator_code_mode_bridge_total", {
            outcome: "budget",
          });
          return {
            ok: false,
            error: `The program may make at most ${CODE_MODE_MAX_CALLS} tool calls.`,
          };
        }
        const run = own.get(toolRef);
        if (run !== undefined) return run(args);
        const out = await bridge(toolRef, args, originAt);
        made.push({ tool: toolRef, ok: out.ok });
        return out.ok
          ? { ok: true, content: out.content, label: { origin: out.label.trust, sources: out.label.sources } }
          : out;
      },
    });
  } catch (err) {
    if (!(err instanceof ProgramSyntaxError)) throw err;
    return {
      result: { status: "program_error", message: err.message },
      calls: made,
      programError: err.message,
    };
  }
  runtime.onNodeDiagnostic?.(node.id, {
    level: outcome.error === undefined ? "info" : "warn",
    code: "code_mode_run_finished",
    message: "Code-mode program finished (dataflow engine).",
    details: { engine: "dataflow", failed: outcome.error !== undefined, calls },
  });
  // From here on the model knows these texts, so their origin goes on record.
  const logs: string[] = [];
  let logChars = 0;
  const told = [...(outcome.emitted?.texts ?? [])];
  if (outcome.error !== undefined) told.push(outcome.error);
  for (const log of outcome.logs) {
    if (logChars + log.text.length > CODE_MODE_MAX_LOG_CHARS) break;
    logChars += log.text.length;
    logs.push(log.text);
    told.push(log);
  }
  for (const { text, label } of told) {
    if (label.origin !== "untrusted") continue;
    const untrusted = labelFor("untrusted", label.sources);
    runtime.provenance?.register(text, untrusted);
  }
  const extra = logs.length > 0 ? { logs } : {};
  if (outcome.error !== undefined) {
    return {
      result: { status: "program_error", message: outcome.error.text, ...extra },
      calls: made,
      ...(outcome.error.label.origin === "trusted" ? { programError: outcome.error.text } : {}),
    };
  }
  if (outcome.emitted === undefined) {
    const message = "The program finished without calling emit(value), so there is no result.";
    return {
      result: { status: "no_result", message, ...extra },
      calls: made,
      programError: message,
    };
  }
  return {
    result: { status: "completed", emitted: boundEmitted(outcome.emitted.value), calls, ...extra },
    calls: made,
  };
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
  const { runtime, node } = hooks;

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
  if (hooks.engine === "dataflow") {
    return (await runDataflow(hooks, allowedSet, source)).result;
  }
  const { sandbox, scope, autonomy, assistantActive } = hooks;
  if (
    sandbox === undefined || scope === undefined || autonomy === undefined
  ) {
    return { status: "unavailable", message: "Tool programs need a sandbox on this deployment." };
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

  const bridge = createToolBridge({ runtime, node, mcpWrapper, allowedSet });
  /** Always answers the frame; never throws to the frame queue. */
  const bridgedCall = async (
    id: number,
    toolRef: string,
    args: Record<string, unknown>,
  ): Promise<void> => {
    const out = await bridge(toolRef, args);
    if (out.ok) answer(id, true, out.content);
    else answer(id, false, out.error);
  };

  const context: SandboxCallContext = {
    scope,
    autonomy,
    assistantActive: assistantActive === true,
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
