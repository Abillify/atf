// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The runner client (`src/sandbox/runner-client.ts`)
 *
 * The Runtime's half of the runner sidecar (ADR 0064, WS08-T08). It
 * implements {@link SandboxBackend} — the same contract
 * `ContainerSandboxBackend` does — by talking NDJSON to
 * `runner-server.ts` over a Unix socket, so `SandboxService` runs scripts
 * through it without knowing the daemon lives in another container
 * (`SANDBOX_MODE=runner`, decision D-08).
 *
 * Connection strategy: one connection per operation. A plain `run` is
 * request/response and short-lived; an RPC run holds its connection open for
 * the life of the program because its stdout lines stream back on it. A
 * pool would add multiplexing complexity the workload does not need —
 * concurrent sandbox runs are already bounded by the assistant runtime, and
 * each connection is one `connect()` on a local socket.
 *
 * Failure semantics mirror the container backend so the service cannot tell
 * the two apart: a transport failure is a `runtime-error` result (the model
 * is told to report infrastructure problems, not retry), never a rejection;
 * `probe()` answers `false` when the runner is unreachable.
 *
 * No `any` at module boundaries.
 */

import { connect, type Socket } from "node:net";
import {
  encodeRunnerFrame,
  parseRunnerResult,
  RunnerFrameDecoder,
  type RunnerRequest,
  type RunnerResponse,
  type RunnerRunParams,
} from "./runner-protocol.js";
import type {
  SandboxRpcHandle,
  SandboxRpcRunRequest,
  SandboxRunRequest,
  SandboxRunResult,
} from "./docker-backend.js";
import type { SandboxBackend } from "./backend.js";
import type { Logger } from "../observability/logger.js";

export interface RunnerClientOptions {
  /** Unix socket of the runner server. */
  socketPath: string;
  /** Shared token presented as the first frame; `undefined` = socket-only. */
  token?: string;
  logger?: Logger;
}

const INFRA_SUMMARY =
  "The sandbox runner could not be reached. This is an infrastructure problem, " +
  "not a problem with your code. Report it to the user rather than retrying.";

function runtimeError(message: string, durationMs: number): SandboxRunResult {
  return {
    status: "runtime-error",
    stdout: "",
    stderr: message,
    truncated: false,
    durationMs,
    summary: INFRA_SUMMARY,
  };
}

function toWireParams(request: SandboxRunRequest): RunnerRunParams {
  return {
    workspacePath: request.workspacePath,
    relativeScriptPath: request.relativeScriptPath,
    interpreter: request.interpreter,
    args: [...request.args],
    limits: request.limits,
    network: request.network,
  };
}

/** Executes scripts through the runner sidecar. */
export class RunnerSandboxBackend implements SandboxBackend {
  constructor(private readonly options: RunnerClientOptions) {}

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    try {
      return await new Promise<SandboxRunResult>((resolve, reject) => {
        this.#singleAnswer(
          encodeRunnerFrame({
            t: "run",
            id: 1,
            request: toWireParams(request),
          } satisfies RunnerRequest),
          (frame) => {
            if (frame.t === "result") {
              try {
                resolve(parseRunnerResult(frame.result));
              } catch (err) {
                reject(err);
              }
              return true;
            }
            return false;
          },
          reject,
        );
      });
    } catch (err) {
      return runtimeError(
        err instanceof Error ? err.message : String(err),
        Date.now() - startedAt,
      );
    }
  }

  /**
   * Connect, send one pre-encoded request, resolve on the first frame
   * `onFrame` accepts. Shared by run/probe/probe_runtimes.
   */
  #singleAnswer(
    wire: string,
    onFrame: (frame: RunnerResponse) => boolean,
    reject: (err: Error) => void,
  ): void {
    let done = false;
    const finish = (fn: () => void): void => {
      if (done) return;
      done = true;
      fn();
    };
    const socket = connect({ path: this.options.socketPath });
    const decoder = new RunnerFrameDecoder();
    let authAnswered = this.options.token === undefined;
    const handleLine = (line: string): void => {
      let frame: RunnerResponse;
      try {
        frame = JSON.parse(line) as RunnerResponse;
      } catch {
        finish(() => {
          socket.destroy();
          reject(new Error("runner sent a non-JSON frame"));
        });
        return;
      }
      if (!authAnswered) {
        authAnswered = true;
        if (frame.t !== "ok") {
          finish(() => {
            socket.destroy();
            reject(new Error("runner rejected the auth frame"));
          });
        }
        return;
      }
      if (frame.t === "error") {
        finish(() => {
          socket.destroy();
          reject(new Error(frame.message));
        });
        return;
      }
      if (onFrame(frame)) {
        finish(() => socket.destroy());
      }
    };
    socket.on("error", (err) => finish(() => reject(err)));
    socket.on("close", () => finish(() => reject(new Error("runner closed the connection"))));
    socket.on("connect", () => {
      if (!authAnswered) socket.write(encodeRunnerFrame({ t: "auth", token: this.options.token }));
      socket.on("data", (chunk: Buffer) => {
        let lines: string[];
        try {
          lines = decoder.push(chunk);
        } catch (err) {
          finish(() => {
            socket.destroy();
            reject(err instanceof Error ? err : new Error(String(err)));
          });
          return;
        }
        for (const line of lines) handleLine(line);
      });
      socket.write(wire);
    });
  }

  runRpc(request: SandboxRpcRunRequest): SandboxRpcHandle {
    const startedAt = Date.now();
    let childGone = false;
    const pendingLines: string[] = [];
    let socket: Socket | undefined;
    let lineSink: ((line: string) => void) | undefined;

    // Frames arriving before the caller's onLine is wired (it is wired
    // synchronously below) are buffered; after that they are forwarded.
    const deliver = (line: string): void => {
      if (lineSink !== undefined) lineSink(line);
      else pendingLines.push(line);
    };

    // Every failure path resolves with a runtime-error result rather than
    // rejecting: a code-mode run always ends in a result the caller can
    // report, the same contract as ContainerSandboxBackend.runRpc.
    const done = new Promise<SandboxRunResult>((resolve) => {
      const wire = encodeRunnerFrame({
        t: "run_rpc_open",
        id: 1,
        handshake: request.handshake,
        request: toWireParams(request),
      } satisfies RunnerRequest);
      const decoder = new RunnerFrameDecoder();
      const sock = connect({ path: this.options.socketPath });
      socket = sock;
      let authAnswered = this.options.token === undefined;
      const handleLine = (line: string): void => {
        let frame: RunnerResponse;
        try {
          frame = JSON.parse(line) as RunnerResponse;
        } catch {
          sock.destroy();
          resolve(
            runtimeError("runner sent a non-JSON frame", Date.now() - startedAt),
          );
          return;
        }
        if (!authAnswered) {
          authAnswered = true;
          if (frame.t !== "ok") {
            sock.destroy();
            resolve(runtimeError("runner rejected the auth frame", Date.now() - startedAt));
          }
          return;
        }
        switch (frame.t) {
          case "rpc_line":
            deliver(frame.line);
            return;
          case "rpc_done":
            childGone = true;
            // The run is over — release the connection so a runner that
            // shuts down can finish its own close() without waiting for us.
            sock.destroy();
            try {
              resolve(parseRunnerResult(frame.result));
            } catch (err) {
              resolve(
                runtimeError(
                  err instanceof Error ? err.message : String(err),
                  Date.now() - startedAt,
                ),
              );
            }
            return;
          case "error":
            childGone = true;
            sock.destroy();
            resolve(runtimeError(frame.message, Date.now() - startedAt));
            return;
          default:
            return;
        }
      };
      sock.on("error", (err) => {
        if (!childGone) {
          childGone = true;
          resolve(runtimeError(err.message, Date.now() - startedAt));
        }
      });
      sock.on("close", () => {
        if (!childGone) {
          childGone = true;
          resolve(
            runtimeError("runner closed the connection mid-run", Date.now() - startedAt),
          );
        }
      });
      sock.on("connect", () => {
        if (!authAnswered) {
          sock.write(encodeRunnerFrame({ t: "auth", token: this.options.token }));
        }
        sock.on("data", (chunk: Buffer) => {
          let lines: string[];
          try {
            lines = decoder.push(chunk);
          } catch {
            sock.destroy();
            return;
          }
          for (const line of lines) handleLine(line);
        });
        sock.write(wire);
        // Flush anything the server sent before the sink existed (it cannot,
        // the sink is wired synchronously after this promise starts — kept as
        // a guard against future reordering).
        for (const buffered of pendingLines.splice(0)) deliver(buffered);
      });
    });

    const sendFrame = (frame: RunnerRequest): void => {
      if (socket !== undefined && !socket.destroyed) {
        socket.write(encodeRunnerFrame(frame));
      }
    };

    const handle: SandboxRpcHandle = {
      writeFrame: (line: string): void => {
        sendFrame({ t: "run_rpc_frame", id: 1, line: line.replace(/\n$/, "") });
      },
      closeStdin: (): void => sendFrame({ t: "run_rpc_close", id: 1 }),
      kill: (): void => {
        sendFrame({ t: "run_rpc_kill", id: 1 });
        if (socket !== undefined && !socket.destroyed) socket.destroy();
      },
      done,
    };
    lineSink = request.onLine;
    for (const buffered of pendingLines.splice(0)) lineSink(buffered);
    return handle;
  }

  async probe(): Promise<boolean> {
    try {
      return await new Promise<boolean>((resolve, reject) => {
        this.#singleAnswer(
          encodeRunnerFrame({ t: "probe", id: 1 } satisfies RunnerRequest),
          (frame) => {
            if (frame.t === "probe_result") {
              resolve(frame.ok);
              return true;
            }
            return false;
          },
          reject,
        );
      });
    } catch {
      return false;
    }
  }

  async probeRuntimes(): Promise<Set<string> | undefined> {
    try {
      return await new Promise<Set<string> | undefined>((resolve, reject) => {
        this.#singleAnswer(
          encodeRunnerFrame({ t: "probe_runtimes", id: 1 } satisfies RunnerRequest),
          (frame) => {
            if (frame.t === "runtimes") {
              resolve(frame.runtimes === null ? undefined : new Set(frame.runtimes));
              return true;
            }
            return false;
          },
          reject,
        );
      });
    } catch {
      // Unknown, not empty — production treats this as unconfirmed (ADR 0064).
      return undefined;
    }
  }
}
