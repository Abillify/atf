// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Plugin Sandbox Host (`src/graph/plugin-sandbox.ts`)
 *
 * Runs a plugin module inside a Bun Worker thread and returns registrations
 * whose handlers forward every call to it. The Worker receives no process.env
 * and no shared application state. Calls are serialised as JSON messages with a
 * configurable timeout.
 *
 * There is no in-process fallback: when the Worker cannot be started, this
 * throws and the plugin is not loaded. The host never imports the plugin.
 *
 * Usage: called by `loadHandlerPlugins` when `PLUGINS_SANDBOX=true`.
 *
 * No `any` at module boundaries.
 */

import * as fs from "node:fs";
import * as path from "node:path";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import type { FlowNode } from "../types/flow.js";
import type { NodeHandler, NodeHandlerRegistration } from "./node-handler-registry.js";
import type { AgentState } from "./graph-engine.js";
import type { Logger } from "../observability/logger.js";
import type { SandboxRequest, SandboxResponse } from "./plugin-sandbox-worker.js";

// ---------------------------------------------------------------------------
// Bun Worker type (minimal surface we use)
// ---------------------------------------------------------------------------

interface BunWorker {
  postMessage(msg: SandboxRequest): void;
  terminate(): void;
  // Bun Workers use addEventListener for "message" / "error"
  addEventListener(
    event: "message",
    handler: (ev: { data: SandboxResponse }) => void,
  ): void;
  addEventListener(event: "error", handler: (ev: { message: string }) => void): void;
  addEventListener(event: "close", handler: () => void): void;
}

/** A running plugin Worker and the node types it provides. */
export interface SandboxedPlugin {
  registrations: NodeHandlerRegistration[];
  /** Stops the Worker, for a plugin of which no node type could be registered. */
  terminate(): void;
}

/**
 * The Worker entry sits beside this file in the source tree and under `graph/`
 * beside the bundled `index.js` (see the `build` script in package.json).
 */
function resolveWorkerPath(): string {
  const candidates = [
    "./plugin-sandbox-worker.ts",
    "./plugin-sandbox-worker.js",
    "./graph/plugin-sandbox-worker.js",
  ].map((relative) => fileURLToPath(new URL(relative, import.meta.url)));
  const found = candidates.find((candidate) => fs.existsSync(candidate));
  if (found === undefined) {
    throw new Error("Plugin sandbox worker is missing from this build");
  }
  return found;
}

// ---------------------------------------------------------------------------
// Sandboxed handler wrapper
// ---------------------------------------------------------------------------

/**
 * Loads a plugin module in a Bun Worker and returns one registration per node
 * type it provides. Throws when the Worker cannot be started or the plugin
 * cannot be loaded; the Worker is stopped in that case.
 */
export async function createSandboxedPlugin(
  pluginPath: string,
  timeoutMs: number,
  logger?: Logger,
): Promise<SandboxedPlugin> {
  // Bun Worker is only available in Bun runtime
  const BunWorkerClass = (globalThis as Record<string, unknown>).Worker as
    | (new (path: string, opts?: Record<string, unknown>) => BunWorker)
    | undefined;

  if (BunWorkerClass === undefined) {
    throw new Error("Bun Worker API not available");
  }

  // Spawn the worker with an empty env so it cannot read secrets
  const worker = new BunWorkerClass(resolveWorkerPath(), {
    env: { BUN_WORKER: "1" },
    smol: true,
  });

  // Pending call map: id → { resolve, reject, timer }
  const pending = new Map<
    string,
    { resolve: (patch: Record<string, unknown>) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }
  >();

  let closed = false;
  const rejectPending = (reason: string): void => {
    for (const { reject, timer } of pending.values()) {
      clearTimeout(timer);
      reject(new Error(reason));
    }
    pending.clear();
  };

  // Load the plugin. Only the first answer counts as the answer to INIT.
  const nodeTypes = await new Promise<string[]>((resolve, reject) => {
    let settled = false;
    const settle = (finish: () => void): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      finish();
    };
    const fail = (reason: string): void =>
      settle(() => {
        worker.terminate();
        reject(new Error(reason));
      });
    const timer = setTimeout(() => fail("Sandbox init timed out"), timeoutMs);

    worker.addEventListener("message", (ev) => {
      const msg = ev.data;
      if (!settled) {
        if (msg.type === "READY") settle(() => resolve(msg.nodeTypes));
        else if (msg.type === "ERROR") fail(msg.message);
        else fail("Unexpected answer from the sandbox worker");
        return;
      }
      if (msg.type === "READY" || msg.id === undefined) return;
      const entry = pending.get(msg.id);
      if (entry === undefined) return;
      clearTimeout(entry.timer);
      pending.delete(msg.id);
      if (msg.type === "OK") entry.resolve(msg.patch);
      else entry.reject(new Error(msg.message));
    });
    worker.addEventListener("error", (ev) => {
      logger?.error("Sandboxed plugin worker uncaught error", { plugin: pluginPath, message: ev.message });
      fail(`Sandbox worker failed: ${ev.message}`);
    });
    worker.addEventListener("close", () => {
      closed = true;
      fail("Sandbox worker stopped");
      rejectPending("Sandboxed plugin worker stopped");
    });
    worker.postMessage({ type: "INIT", pluginPath } satisfies SandboxRequest);
  });

  logger?.info("Sandboxed plugin worker ready", { plugin: path.basename(pluginPath), nodeTypes });

  // The graph engine calls this factory once per compiled node with the real
  // FlowNode. We capture that node and forward it (serialised) on every CALL so
  // the plugin's own factory can build its handler inside the worker.
  const factory = (node: FlowNode): NodeHandler => {
    const serialisedNode = {
      id: node.id,
      type: node.type,
      ...(node.label !== undefined ? { label: node.label } : {}),
      ...(node.config !== undefined ? { config: node.config } : {}),
      ...(node.tools !== undefined ? { tools: node.tools } : {}),
    };
    return async (state: AgentState): Promise<Partial<AgentState>> => {
      return new Promise<Partial<AgentState>>((resolve, reject) => {
        if (closed) {
          reject(new Error("Sandboxed plugin worker stopped"));
          return;
        }
        const id = crypto.randomUUID();
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`Sandboxed plugin handler timed out after ${timeoutMs}ms`));
        }, timeoutMs);

        pending.set(id, {
          resolve: (patch) => resolve(patch as Partial<AgentState>),
          reject,
          timer,
        });

        // Serialise state — only JSON-safe fields survive the structured clone.
        const stateSnapshot = JSON.parse(JSON.stringify(state)) as Record<string, unknown>;

        worker.postMessage({
          type: "CALL",
          id,
          node: serialisedNode,
          state: stateSnapshot,
        } satisfies SandboxRequest);
      });
    };
  };

  return {
    registrations: nodeTypes.map((type) => ({ type, emitsLifecycle: true, factory })),
    terminate: () => worker.terminate(),
  };
}
