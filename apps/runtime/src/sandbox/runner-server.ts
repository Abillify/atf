// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The sandbox runner (`src/sandbox/runner-server.ts`)
 *
 * The listening half of the runner sidecar (ADR 0064, WS08-T06). It exists so
 * the Docker socket — the single most powerful handle on the host — lives in a
 * small process whose only job is to start hardened sandbox containers, while
 * the Runtime, which holds the API tokens and the database credentials, runs
 * without it (decision D-08: in production, code execution happens only
 * through this sidecar).
 *
 * The security property of this file is *independent re-validation*. Nothing
 * trusted crosses the socket: the client is another process, and a compromised
 * Runtime must not be able to ask the runner for a run the Runtime itself
 * would have refused. So every request is validated here from scratch —
 *
 *   1. token      — the first frame must present the shared secret (when one
 *                   is configured); a mismatch closes the connection silently
 *   2. schema     — `parseRunnerRequest`: closed interpreter set, limits
 *                   within the runner's own maxima, no NUL bytes, no newline
 *                   smuggling (runner-protocol.ts)
 *   3. workspace  — the requested workspace must resolve, via realpath, to a
 *                   location inside the configured workspace root; the script
 *                   must exist under it and must not escape it through a
 *                   symlink
 *
 * and only then reaches the existing `ContainerSandboxBackend`, which adds the
 * container hardening flags. The policy, autonomy and approval layers stay in
 * the Runtime on purpose: the runner is infrastructure, not a decision-maker —
 * it decides *whether it can safely run what it was asked to run*, never
 * whether the assistant was allowed to ask.
 *
 * Deliberately absent:
 *
 *  - Any model-facing text. The runner answers frames; how a refusal reads to
 *    the assistant is the Runtime's job, and duplicating it here would let the
 *    two drift.
 *  - Any persistence. Runs are throw-away; the audit record is written by the
 *    Runtime that requested the run.
 *
 * No `any` at module boundaries.
 */

import { createServer, type Server, type Socket } from "node:net";
import fs from "node:fs";
import path from "node:path";
import {
  DEFAULT_RUNNER_LIMIT_MAXIMA,
  encodeRunnerFrame,
  parseRunnerRequest,
  RunnerFrameDecoder,
  RunnerProtocolError,
  type RunnerLimitMaxima,
  type RunnerRequest,
  type RunnerResponse,
  type RunnerRunParams,
} from "./runner-protocol.js";
import type {
  SandboxRpcHandle,
  SandboxRpcRunRequest,
  SandboxRunRequest,
} from "./docker-backend.js";
import type { SandboxBackend } from "./backend.js";
import type { Logger } from "../observability/logger.js";

export interface RunnerServerOptions {
  /** Unix socket to listen on. Its parent directory is created if missing. */
  socketPath: string;
  /**
   * Absolute real path of the assistant workspace root. Every request's
   * `workspacePath` must be this directory or inside it. The runner and the
   * Runtime mount the same volume at the same location.
   */
  workspaceRoot: string;
  /**
   * Shared token every connection must present as its first frame. `undefined`
   * disables the token — the socket's filesystem permissions are then the only
   * boundary, which is the development stance (ADR 0064); production always
   * supplies one (enforced by the config layer, not here).
   */
  token?: string;
  /**
   * Backend that performs the actual runs — normally the container backend,
   * typed as the interface so tests (and future backends, e.g. Wasm) can
   * substitute a fake without a daemon.
   */
  backend: SandboxBackend;
  /** Per-request ceilings; defaults to the schema-compatible maxima. */
  maxima?: RunnerLimitMaxima;
  logger?: Logger;
}

/** Per-connection state: auth, then requests; RPC runs keyed by request id. */
interface ConnectionState {
  authenticated: boolean;
  rpcRuns: Map<number, SandboxRpcHandle>;
}

/** realpath containment: `candidate` must be `root` or below it. */
function isInsideRoot(realRoot: string, candidate: string): boolean {
  const rel = path.relative(realRoot, candidate);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * The workspace gate (check 3). Throws with a model-neutral reason.
 *
 * realpath on both sides, so a symlinked workspace or a symlinked script that
 * points outside the root is refused rather than followed — the same reasoning
 * as `WorkspacePathError` in the Runtime, applied independently because this
 * process may not trust what the client asserted.
 */
function assertWorkspaceAllowed(
  realRoot: string,
  params: RunnerRunParams,
): void {
  let realWorkspace: string;
  try {
    realWorkspace = fs.realpathSync(params.workspacePath);
  } catch {
    throw new RunnerProtocolError("workspace path does not exist");
  }
  if (!isInsideRoot(realRoot, realWorkspace)) {
    throw new RunnerProtocolError(
      "workspace path is outside the runner's configured workspace root",
    );
  }
  const script = path.resolve(realWorkspace, params.relativeScriptPath);
  if (!isInsideRoot(realWorkspace, script)) {
    throw new RunnerProtocolError("script path escapes the workspace");
  }
  let realScript: string;
  try {
    realScript = fs.realpathSync(script);
  } catch {
    throw new RunnerProtocolError("script file does not exist");
  }
  if (!isInsideRoot(realWorkspace, realScript)) {
    throw new RunnerProtocolError("script resolves outside the workspace");
  }
}

function send(socket: Socket, frame: RunnerResponse): void {
  if (!socket.destroyed) socket.write(encodeRunnerFrame(frame));
}

function fail(socket: Socket, id: number, message: string): void {
  send(socket, { t: "error", id, message });
}

function toRunRequest(params: RunnerRunParams): SandboxRunRequest {
  return {
    workspacePath: params.workspacePath,
    relativeScriptPath: params.relativeScriptPath,
    interpreter: params.interpreter as SandboxRunRequest["interpreter"],
    args: params.args,
    limits: params.limits,
    network: params.network,
  };
}

function handleRequest(
  socket: Socket,
  state: ConnectionState,
  request: RunnerRequest,
  options: RunnerServerOptions,
  realRoot: string,
): void {
  const { backend } = options;
  switch (request.t) {
    case "run": {
      try {
        assertWorkspaceAllowed(realRoot, request.request);
      } catch (err) {
        fail(socket, request.id, err instanceof Error ? err.message : String(err));
        return;
      }
      void backend
        .run(toRunRequest(request.request))
        .then(
          (result) => send(socket, { t: "result", id: request.id, result }),
          (err: unknown) =>
            fail(socket, request.id, err instanceof Error ? err.message : String(err)),
        );
      return;
    }
    case "run_rpc_open": {
      try {
        assertWorkspaceAllowed(realRoot, request.request);
      } catch (err) {
        fail(socket, request.id, err instanceof Error ? err.message : String(err));
        return;
      }
      const id = request.id;
      const rpcRequest: SandboxRpcRunRequest = {
        ...toRunRequest(request.request),
        handshake: request.handshake,
        onLine: (line) => send(socket, { t: "rpc_line", id, line }),
      };
      const handle = backend.runRpc(rpcRequest);
      state.rpcRuns.set(id, handle);
      void handle.done.then(
        (result) => {
          state.rpcRuns.delete(id);
          send(socket, { t: "rpc_done", id, result });
        },
        (err: unknown) => {
          state.rpcRuns.delete(id);
          fail(socket, id, err instanceof Error ? err.message : String(err));
        },
      );
      return;
    }
    case "run_rpc_frame": {
      state.rpcRuns.get(request.id)?.writeFrame(`${request.line}\n`);
      return;
    }
    case "run_rpc_close": {
      state.rpcRuns.get(request.id)?.closeStdin();
      return;
    }
    case "run_rpc_kill": {
      // Remove from the map before killing: the connection-cleanup handler
      // must not kill the same run a second time when the killing client
      // closes right after the frame.
      const handle = state.rpcRuns.get(request.id);
      if (handle !== undefined) {
        state.rpcRuns.delete(request.id);
        handle.kill();
      }
      return;
    }
    case "probe": {
      void backend.probe().then((ok) => send(socket, { t: "probe_result", id: request.id, ok }));
      return;
    }
    case "probe_runtimes": {
      void backend.probeRuntimes().then((runtimes) =>
        send(socket, {
          t: "runtimes",
          id: request.id,
          runtimes: runtimes === undefined ? null : [...runtimes],
        }),
      );
      return;
    }
    case "auth": {
      // Handled before dispatch; a second auth frame is ignored.
      return;
    }
  }
}

function handleConnection(
  socket: Socket,
  options: RunnerServerOptions,
  realRoot: string,
): void {
  const state: ConnectionState = { authenticated: options.token === undefined, rpcRuns: new Map() };
  const decoder = new RunnerFrameDecoder();
  const { logger } = options;

  socket.on("data", (chunk: Buffer) => {
    let lines: string[];
    try {
      lines = decoder.push(chunk);
    } catch (err) {
      logger?.warn("sandbox runner: dropping connection, framing violation", {
        error: err instanceof Error ? err.message : String(err),
      });
      socket.destroy();
      return;
    }
    for (const line of lines) {
      let request: RunnerRequest;
      try {
        request = parseRunnerRequest(line, options.maxima ?? DEFAULT_RUNNER_LIMIT_MAXIMA);
      } catch (err) {
        if (!state.authenticated) {
          // An unauthenticated peer gets no schema feedback — nothing about
          // the runner's expectations leaks before the token matches.
          socket.destroy();
          return;
        }
        fail(socket, 0, err instanceof Error ? err.message : String(err));
        continue;
      }
      if (request.t === "auth") {
        if (options.token === undefined) {
          send(socket, { t: "ok", id: 0 });
          continue;
        }
        // Constant-time-ish compare: length first is unavoidable, but the
        // token never leaves this process and timing here is a weak signal
        // behind the socket-permission boundary.
        if (request.token === options.token) {
          state.authenticated = true;
          send(socket, { t: "ok", id: 0 });
        } else {
          logger?.warn("sandbox runner: connection refused, token mismatch");
          socket.destroy();
          return;
        }
        continue;
      }
      if (!state.authenticated) {
        logger?.warn("sandbox runner: request before auth, dropping connection");
        socket.destroy();
        return;
      }
      handleRequest(socket, state, request, options, realRoot);
    }
  });

  const cleanup = (): void => {
    // A client that dies must not leave a container running: every live RPC
    // on this connection is killed. Plain runs need nothing — they are
    // bounded by their own timeout inside the backend.
    for (const handle of state.rpcRuns.values()) handle.kill();
    state.rpcRuns.clear();
  };
  socket.on("close", cleanup);
  socket.on("error", (err: NodeJS.ErrnoException) => {
    if (err.code !== "ECONNRESET" && err.code !== "EPIPE") {
      logger?.warn("sandbox runner: connection error", { code: err.code });
    }
    cleanup();
  });
}

/**
 * Start the runner. Resolves once the socket is accepting connections.
 *
 * The socket file is created 0o600 and its stale predecessor removed, for the
 * same reason the converter removes its own: a crashed container's socket
 * would otherwise block the restart forever. Group/other bits stay off because
 * the file mode IS the first boundary — in a shared-PVC Kubernetes setup the
 * pod's containers share a user, and anything beyond that is the token's job.
 */
export async function startRunnerServer(
  options: RunnerServerOptions,
): Promise<{ close: () => Promise<void> }> {
  const realRoot = fs.realpathSync(options.workspaceRoot);
  await fs.promises.mkdir(path.dirname(options.socketPath), { recursive: true });
  await fs.promises.rm(options.socketPath, { force: true });

  const server: Server = createServer((socket) => handleConnection(socket, options, realRoot));
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(options.socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  await fs.promises.chmod(options.socketPath, 0o600);
  options.logger?.info("Sandbox runner listening", {
    socket: options.socketPath,
    workspaceRoot: realRoot,
    tokenRequired: options.token !== undefined,
  });

  return {
    close: async () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => {
          void fs.promises.rm(options.socketPath, { force: true });
          if (err !== undefined && err !== null) reject(err);
          else resolve();
        });
      }),
  };
}
