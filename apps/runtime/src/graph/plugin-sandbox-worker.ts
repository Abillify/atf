// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Plugin Sandbox Worker (`src/graph/plugin-sandbox-worker.ts`)
 *
 * Runs inside a Bun Worker thread. Loads a single plugin module and exposes
 * its node-type registrations over a structured message protocol.
 *
 * Security guarantees when spawned with `env: {}`:
 *   - No process.env access (no API keys, no DATABASE_URL, no secrets).
 *   - No shared memory with the host process.
 *   - No access to the database pool, Redis, or any live application singleton.
 *
 * Protocol:
 *   Host → Worker: SandboxRequest
 *   Worker → Host: SandboxResponse
 *
 * The Worker loads the plugin once at startup (INIT message), answers with the
 * node types it provides (READY) and then handles CALL messages for the lifetime
 * of the worker. The host never imports the plugin itself, not even to find out
 * which node types it has: importing runs the plugin's code. It never imports the main
 * application bundle.
 *
 * No `any` at module boundaries.
 */

// ---------------------------------------------------------------------------
// Message shapes (shared between host and worker, imported as types only)
// ---------------------------------------------------------------------------

export interface SandboxInitMessage {
  type: "INIT";
  /** Absolute path to the plugin module file. */
  pluginPath: string;
}

export interface SandboxCallMessage {
  type: "CALL";
  /** Correlation id so the host can match async responses. */
  id: string;
  /**
   * The concrete flow node this handler was compiled for (JSON-serialised).
   * Its `type` selects the plugin's factory, which builds the handler from it.
   */
  node: { id: string; type: string; label?: string; config?: Record<string, unknown>; tools?: string[] };
  /** JSON-serialisable snapshot of AgentState passed to the handler. */
  state: Record<string, unknown>;
}

export type SandboxRequest = SandboxInitMessage | SandboxCallMessage;

/** Answer to INIT: the plugin is loaded and provides these node types. */
export interface SandboxReadyResponse {
  type: "READY";
  nodeTypes: string[];
}

export interface SandboxOkResponse {
  type: "OK";
  id: string;
  /** Partial AgentState update returned by the handler. */
  patch: Record<string, unknown>;
}

export interface SandboxErrorResponse {
  type: "ERROR";
  id?: string;
  message: string;
}

export type SandboxResponse =
  | SandboxReadyResponse
  | SandboxOkResponse
  | SandboxErrorResponse;

// ---------------------------------------------------------------------------
// Worker entry point (runs only inside the Worker thread)
// ---------------------------------------------------------------------------

// Bun exposes `self` as the Worker global scope.
declare const self: {
  postMessage(msg: SandboxResponse): void;
  onmessage: ((ev: { data: SandboxRequest }) => void) | null;
};

// Only activate when running as a Worker (not when this file is imported as a
// module for its types).
if (
  typeof self !== "undefined" &&
  typeof self.onmessage !== "undefined" &&
  typeof process !== "undefined" &&
  process.env.BUN_WORKER !== undefined
) {
  type Factory = (node: unknown, ctx: unknown) => (state: unknown) => unknown;
  const factories = new Map<string, Factory>();

  self.onmessage = async (ev) => {
    const msg = ev.data;

    if (msg.type === "INIT") {
      try {
        // Dynamic import — Bun resolves file:// URLs
        const mod = await import(/* @vite-ignore */ `file://${msg.pluginPath}`);

        const candidates: unknown[] = [];
        if (Array.isArray(mod.nodeTypes)) candidates.push(...mod.nodeTypes);
        if (mod.nodeType !== undefined) candidates.push(mod.nodeType);
        if (Array.isArray(mod.default)) candidates.push(...mod.default);
        else if (mod.default !== undefined) candidates.push(mod.default);

        // Same shape check as the in-process loader (handler-loader.ts).
        for (const candidate of candidates) {
          if (typeof candidate !== "object" || candidate === null) continue;
          const reg = candidate as Record<string, unknown>;
          if (
            typeof reg.type === "string" &&
            reg.type.length > 0 &&
            typeof reg.emitsLifecycle === "boolean" &&
            typeof reg.factory === "function" &&
            !factories.has(reg.type)
          ) {
            factories.set(reg.type, reg.factory as Factory);
          }
        }

        self.postMessage({ type: "READY", nodeTypes: [...factories.keys()] });
      } catch (err) {
        self.postMessage({
          type: "ERROR",
          message: `Plugin init failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      }
      return;
    }

    if (msg.type === "CALL") {
      const factory = factories.get(msg.node.type);
      if (factory === undefined) {
        self.postMessage({
          type: "ERROR",
          id: msg.id,
          message: `Plugin provides no node type "${msg.node.type}"`,
        });
        return;
      }
      try {
        // Build the handler from the plugin's factory using the concrete node
        // the graph engine compiled for. The nodeMap context is limited to this
        // single node — sandboxed plugins cannot reach other nodes' state.
        const nodeMap = new Map<string, unknown>([[msg.node.id, msg.node]]);
        const handler = factory(msg.node, { nodeMap });
        const patch = await handler(msg.state);
        const safePatch =
          patch !== null && typeof patch === "object"
            ? (patch as Record<string, unknown>)
            : {};
        self.postMessage({ type: "OK", id: msg.id, patch: safePatch });
      } catch (err) {
        self.postMessage({
          type: "ERROR",
          id: msg.id,
          message: err instanceof Error ? err.message : String(err),
        });
      }
    }
  };
}
