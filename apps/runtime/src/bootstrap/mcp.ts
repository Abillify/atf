// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * MCP builder (`src/bootstrap/mcp.ts`)
 *
 * Connects to all configured MCP servers, collects tool IDs, and wires the
 * periodic-reconnect timer and the tool-group summariser:
 *   - McpWrapper (connection + tool dispatch)
 *   - knownToolIds (pre-populated at startup)
 *   - ToolGroupSummarizer (LLM summaries of each server's instructions)
 *   - Periodic 10-minute reconnect timer
 *
 * Extracted from index.ts so the MCP lifecycle (connect → collect → summarise
 * → reconnect) is self-contained and testable.
 */

import type { AppConfig } from "../config/index.js";
import type { Logger } from "../observability/logger.js";
import {
  createMcpWrapper,
  type McpWrapperService,
} from "../mcp/mcp-wrapper.js";
import {
  createToolGroupSummarizer,
  type ToolGroupSummarizer,
} from "../graph/tool-group-summary.js";
import { createLlmProvider } from "../graph/llm-factory.js";
import type { ScannableTool } from "../graph/approval-rule-scan.js";
import type { ToolAnnotations } from "../mcp/wrapper/schema.js";
import { declaredToolMismatch } from "../compliance/ifc/declared-tools.js";
import type { CompliancePolicy } from "../compliance/policy-schema.js";

export interface McpResult {
  mcpWrapper: McpWrapperService;
  knownToolIds: Set<string>;
  toolGroupSummarizer: ToolGroupSummarizer | undefined;
  /**
   * Discovered tools with their annotations (`readOnlyHint`, …) — the
   * inventory the approver-rule production scan judges (ADR 0060 point 8).
   * Caller-authenticated (`forwardAuthToken`) servers are caller-scoped and
   * cannot be listed at startup, so their tools are absent here and the scan
   * treats them fail-safe (as writes).
   */
  toolInventory: ScannableTool[];
}

export async function buildMcp(
  config: AppConfig,
  logger: Logger,
  options: {
    /** The policy in force when a tool is called; it loads after MCP and can reload. */
    compliancePolicy?: () => CompliancePolicy | undefined;
  } = {},
): Promise<McpResult> {
  /** Tools already reported, so a busy tool does not flood the log. */
  const reportedMismatches = new Set<string>();
  const mcpWrapper: McpWrapperService = createMcpWrapper({
    logger,
    schemaCompatibilityMode: config.mcpSchemaCompatibilityMode ?? "report",
    onSchemaCompatibility: ({ serverName, toolName, mode, diff }) => {
      logger.warn("MCP tool schema compatibility findings", {
        server: serverName,
        tool: toolName,
        mode,
        breaking: diff.breaking,
        unknown: diff.unknown,
      });
    },
    checkToolAnnotations: (toolId, annotations) => {
      const mismatch = declaredToolMismatch(
        options.compliancePolicy?.(),
        toolId,
        annotations,
      );
      if (mismatch === undefined) return;
      if (!reportedMismatches.has(toolId)) {
        reportedMismatches.add(toolId);
        logger.warn("Declared tool annotations do not match the server", {
          tool: toolId,
          refused: mismatch.refuse,
          reason: mismatch.message,
        });
      }
      if (mismatch.refuse) throw new Error(`${mismatch.message} The call was refused.`);
    },
  });
  const knownToolIds = new Set<string>();
  const toolInventory: ScannableTool[] = [];

  // ── Connect + collect tool IDs ─────────────────────────────────────────────
  //
  // A failed connect used to call `process.exit(1)`, so ONE unreachable MCP
  // server prevented the entire platform from starting — in Kubernetes this is
  // a crash-loop, not a degraded-but-running deployment, even though every
  // OTHER configured server (and every flow that does not use the down one)
  // would have worked fine. The periodic reconnect timer below already treats
  // a post-startup connection loss as recoverable (it retries every 10
  // minutes and logs a warning); startup now gets the SAME treatment instead
  // of a stricter one. The server stays configured: its tools are registered
  // as `<server>/*` (runtime-resolved) so dependent flows still compile, and
  // the MCP wrapper connects on demand on the first tool call (single-flight,
  // with backoff) instead of reporting the server as not found.
  await Promise.all(
    config.mcpServers.map(async (serverConfig) => {
      try {
        await mcpWrapper.connect(serverConfig);
        const hasBootstrapAuthorization = Object.entries(
          serverConfig.headers ?? {},
        ).some(
          ([name, value]) =>
            name.toLowerCase() === "authorization" && value.trim().length > 0,
        );
        if (
          serverConfig.forwardAuthToken === true &&
          !hasBootstrapAuthorization
        ) {
          logger.info("Registered caller-authenticated MCP server", {
            server: serverConfig.name,
            auth:
              serverConfig.tokenExchange !== undefined
                ? serverConfig.tokenExchange.actor !== undefined
                  ? "token-exchange-delegation"
                  : "token-exchange"
                : "passthrough",
          });
        } else {
          logger.info("Connected to MCP server", { server: serverConfig.name });
        }
      } catch (err) {
        logger.error(
          "Failed to connect to MCP server at startup — continuing without it. " +
            "Tools from this server connect on demand on first use (with backoff) " +
            "and via the periodic reconnect (every 10 min). Set up alerting on " +
            "this log line if this server is required for the deployment.",
          {
            server: serverConfig.name,
            error: err instanceof Error ? err.message : String(err),
          },
        );
        // The server stays configured in the wrapper. Mark its tools as
        // runtime-resolved so flows that use them still compile; the first call
        // connects on demand. The periodic reconnect replaces this marker with
        // the concrete tool list once listTools succeeds.
        knownToolIds.add(`${serverConfig.name}/*`);
        return; // Skip listTools below — there is no connection to list from.
      }
      if (serverConfig.forwardAuthToken === true) {
        // The globally compiled flow can validate only that this server is
        // configured. Its actual tool surface is caller-specific and is
        // discovered fail-closed at request time with the user's bearer.
        knownToolIds.add(`${serverConfig.name}/*`);
        return;
      }
      try {
        // One listing with annotations: the names feed `knownToolIds`, the
        // annotations feed the approver-rule production scan (ADR 0060 p8).
        const toolInfos: Array<{
          name: string;
          annotations?: ToolAnnotations;
        }> =
          (await mcpWrapper.listToolInfos?.(serverConfig.name)) ??
          (await mcpWrapper.listTools(serverConfig.name)).map((name) => ({
            name,
          }));
        for (const info of toolInfos) {
          knownToolIds.add(`${serverConfig.name}/${info.name}`);
          knownToolIds.add(info.name);
          toolInventory.push({
            id: `${serverConfig.name}/${info.name}`,
            ...(info.annotations !== undefined
              ? { annotations: info.annotations }
              : {}),
          });
        }
      } catch (err) {
        logger.warn("Could not list tools for MCP server", {
          server: serverConfig.name,
          error: err instanceof Error ? err.message : String(err),
        });
      }
    }),
  );

  // ── Tool-group summariser ──────────────────────────────────────────────────
  let toolGroupSummarizer: ToolGroupSummarizer | undefined;
  if (config.mcpServers.length > 0 && config.defaultLlm !== undefined) {
    try {
      const summaryModel = createLlmProvider(config.defaultLlm, config);
      toolGroupSummarizer = createToolGroupSummarizer(summaryModel, logger);
      for (const serverConfig of config.mcpServers) {
        toolGroupSummarizer.update(
          serverConfig.name,
          mcpWrapper.getInstructions(serverConfig.name),
        );
      }
    } catch (err) {
      logger.warn("Failed to build tool-group summariser", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  // ── Periodic reconnect (every 10 min) ─────────────────────────────────────
  if (config.mcpServers.length > 0) {
    const MCP_RECONNECT_INTERVAL_MS = 10 * 60_000;
    const reconnectTimer = setInterval(() => {
      void (async () => {
        for (const serverConfig of config.mcpServers) {
          try {
            await mcpWrapper.reconnect(serverConfig.name);
            if (serverConfig.forwardAuthToken === true) {
              // Tool discovery remains caller-scoped; retain the configured
              // server marker used only for compile-time reference validation.
              knownToolIds.add(`${serverConfig.name}/*`);
              toolGroupSummarizer?.update(serverConfig.name, undefined);
              continue;
            }
            const toolNames = await mcpWrapper.listTools(serverConfig.name);
            // Also drops a `<server>/*` marker left by a failed startup connect.
            const oldBareNames = [...knownToolIds]
              .filter((id) => id.startsWith(`${serverConfig.name}/`))
              .map((id) => id.slice(serverConfig.name.length + 1));
            for (const name of oldBareNames) {
              knownToolIds.delete(`${serverConfig.name}/${name}`);
              knownToolIds.delete(name);
            }
            for (const name of toolNames) {
              knownToolIds.add(`${serverConfig.name}/${name}`);
              knownToolIds.add(name);
            }
            toolGroupSummarizer?.update(
              serverConfig.name,
              mcpWrapper.getInstructions(serverConfig.name),
            );
          } catch (err) {
            logger.warn("Periodic MCP reconnect failed", {
              server: serverConfig.name,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }
      })();
    }, MCP_RECONNECT_INTERVAL_MS);
    reconnectTimer.unref?.();
  }

  return { mcpWrapper, knownToolIds, toolGroupSummarizer, toolInventory };
}
