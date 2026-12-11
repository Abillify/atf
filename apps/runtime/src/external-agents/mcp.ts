// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The MCP side of an external agent's session (ADR 0049): one request, one
 * server and transport (a stateless transport serves exactly one). The tools
 * come from the session; this module only translates.
 */

import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { WebStandardStreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema, type Tool } from "@modelcontextprotocol/sdk/types.js";
import { AgentSessionError, type AgentSessions } from "./session.js";
import type { RequestContext } from "../types/monitoring.js";

export async function handleAgentMcp(
  sessions: AgentSessions,
  session: { id: string; owner: string; ctx: RequestContext },
  request: Request,
): Promise<Response> {
  const { id, owner, ctx } = session;
  const server = new Server({ name: "atf-agent-session", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: (await sessions.tools(id, owner, ctx)) as Tool[],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    try {
      const result = await sessions.call(id, owner, ctx, req.params.name, req.params.arguments ?? {});
      const text = typeof result.content === "string" ? result.content : JSON.stringify(result.content ?? null);
      return { isError: result.isError, content: [{ type: "text" as const, text }] };
    } catch (err) {
      if (!(err instanceof AgentSessionError)) throw err;
      return { isError: true, content: [{ type: "text" as const, text: err.message }] };
    }
  });
  // JSON, not a stream: the answer is complete before the pair is closed.
  const transport = new WebStandardStreamableHTTPServerTransport({
    sessionIdGenerator: undefined,
    enableJsonResponse: true,
  });
  await server.connect(transport);
  try {
    return await transport.handleRequest(request);
  } finally {
    void server.close().catch(() => {});
  }
}
