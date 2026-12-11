// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import type { McpWrapperService } from "../mcp/wrapper/client-service.js";
import type { ToolResult } from "../mcp/wrapper/tool-proxy.js";
import { currentDurableRun, type DurableRun } from "./durable-run.js";

/** The part of a result that can be replayed. */
function plain(result: ToolResult): ToolResult {
  return {
    content: result.content,
    ...(result.isError !== undefined ? { isError: result.isError } : {}),
    ...(result.structuredContent !== undefined
      ? { structuredContent: result.structuredContent }
      : {}),
    ...(result._meta !== undefined ? { _meta: result._meta } : {}),
  };
}

async function settle(
  run: DurableRun,
  key: string,
  label: string,
  result: ToolResult,
): Promise<ToolResult> {
  if (result.resultType !== "input_required") {
    await run.record(key, label, plain(result));
    return result;
  }
  // The server asked a question and has done nothing yet.
  await run.store.dropStep(run.runId, key);
  const resolveApproval = result.resolveApproval;
  if (resolveApproval === undefined) return result;
  return {
    ...result,
    resolveApproval: async (request, resolution) => {
      if (resolution.decision !== "approved")
        return resolveApproval(request, resolution);
      if (!(await run.store.startStep(run.runId, { key, label })))
        return { isError: true, content: `"${label}" is already running in another attempt.` };
      const resumed = await resolveApproval(request, resolution);
      return resumed === undefined ? undefined : settle(run, key, label, resumed);
    },
  };
}

/** MCP tools that remember, inside a durable run, what they already did. */
export function journaledTools<W extends McpWrapperService>(wrapper: W): W {
  const callTool: McpWrapperService["callTool"] = async (server, tool, args, ctx, opts) => {
    const call = () => wrapper.callTool(server, tool, args, ctx, opts);
    const run = currentDurableRun();
    if (run === undefined) return call();
    const label = `${server}/${tool}`;
    const input = [label, args];
    const readOnly = await wrapper
      .getFilteredToolSchema(server, tool, {
        authToken: ctx.ssoToken,
        ...(ctx.requestParams !== undefined ? { requestParams: ctx.requestParams } : {}),
      })
      .then((schema) => schema.annotations?.readOnlyHint === true)
      .catch(() => false);
    if (readOnly) {
      const key = run.key("tool", input);
      const known = run.recorded(key);
      if (known !== undefined) return known.result as ToolResult;
      const result = await call();
      if (result.isError !== true) await run.record(key, label, plain(result));
      return result;
    }
    const verdict = await run.beforeWrite(label, input);
    if (verdict.kind === "recorded") return verdict.result as ToolResult;
    if (verdict.kind === "refused") return { isError: true, content: verdict.message };
    // A throw leaves the step without a result: its effect is unknown.
    return settle(run, verdict.key, label, await call());
  };
  return new Proxy(wrapper, {
    get(target, property) {
      if (property === "callTool") return callTool;
      const value: unknown = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}
