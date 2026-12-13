// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Runner server + client end-to-end over a real Unix socket (ADR 0064,
 * WS08-T06/T08/T09).
 *
 * A scripted fake {@link SandboxBackend} stands in for the container backend
 * (no daemon in unit tests), so the assertions cover the parts that carry the
 * security properties: the token gate (a mismatch closes the connection with
 * no response — nothing about the runner leaks to an unauthenticated peer),
 * the workspace containment gate (a path outside the root never reaches the
 * backend), and the code-mode RPC tunnel — a program making two tool calls
 * over the stdin channel, frames round-tripping host→runner→program→runner→
 * host unchanged (WS08-T09).
 *
 * Transport failures are asserted too: an unreachable runner is a
 * `runtime-error` result, `probe()` is false, `probeRuntimes()` is undefined
 * (unknown, not empty) — the same shapes the container backend produces.
 */
import { describe, expect, test } from "bun:test";
import { connect, type Socket } from "node:net";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { startRunnerServer } from "../runner-server.js";
import { RunnerSandboxBackend } from "../runner-client.js";
import { encodeRunnerFrame, type RunnerRequest } from "../runner-protocol.js";
import type { SandboxBackend } from "../backend.js";
import type {
  SandboxRpcHandle,
  SandboxRpcRunRequest,
  SandboxRunRequest,
  SandboxRunResult,
} from "../docker-backend.js";
import { DEFAULT_SANDBOX_LIMITS } from "../policy.js";
import {
  encodeAnswerFrame,
  encodeToolsHandshake,
  parseProgramFrame,
  type ProgramFrame,
} from "../tool-program.js";

// ---------------------------------------------------------------------------
// Fake backend
// ---------------------------------------------------------------------------

function completedResult(stdout: string): SandboxRunResult {
  return {
    status: "completed",
    exitCode: 0,
    stdout,
    stderr: "",
    truncated: false,
    durationMs: 5,
    summary: "fake run completed",
  };
}

/**
 * A backend that records what it was asked to do and answers from a script.
 * `holdRpc` keeps RPC runs alive until killed, for the cleanup tests.
 */
class FakeBackend implements SandboxBackend {
  runs: SandboxRunRequest[] = [];
  rpcRequests: SandboxRpcRunRequest[] = [];
  rpcFrames: string[] = [];
  kills = 0;
  holdRpc = false;
  probeOk = true;
  runtimes: Set<string> | undefined = new Set(["runc", "runsc"]);

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    this.runs.push(request);
    return completedResult(`ran ${request.interpreter}`);
  }

  runRpc(request: SandboxRpcRunRequest): SandboxRpcHandle {
    this.rpcRequests.push(request);
    let resolveDone!: (result: SandboxRunResult) => void;
    const done = new Promise<SandboxRunResult>((resolve) => {
      resolveDone = resolve;
    });
    const handle: SandboxRpcHandle = {
      writeFrame: (line: string): void => {
        this.rpcFrames.push(line);
        // Two answer frames complete the scripted two-call program.
        if (this.rpcFrames.length === 2) {
          resolveDone(completedResult("tunneled"));
        }
      },
      closeStdin: (): void => {
        resolveDone(completedResult("stdin closed"));
      },
      kill: (): void => {
        this.kills += 1;
        resolveDone({
          status: "runtime-error",
          stdout: "",
          stderr: "killed",
          truncated: false,
          durationMs: 0,
          summary: "killed by host",
        });
      },
      done,
    };
    if (!this.holdRpc) {
      // The program starts: it received the handshake on stdin and emits
      // two tool-call frames, exactly as a built code-mode program would.
      queueMicrotask(() => {
        request.onLine(
          JSON.stringify({ id: 1, call: "crm_create_task", args: { n: 1 } }),
        );
        request.onLine(
          JSON.stringify({ id: 2, call: "crm_create_task", args: { n: 2 } }),
        );
      });
    }
    return handle;
  }

  async probe(): Promise<boolean> {
    return this.probeOk;
  }

  async probeRuntimes(): Promise<Set<string> | undefined> {
    return this.runtimes;
  }
}

// ---------------------------------------------------------------------------
// Harness
// ---------------------------------------------------------------------------

interface Harness {
  dir: string;
  workspaceRoot: string;
  workspacePath: string;
  socketPath: string;
  backend: FakeBackend;
  close: () => Promise<void>;
}

async function startHarness(token?: string): Promise<Harness> {
  // Short prefix on purpose: Unix socket paths are capped (~104 bytes on
  // macOS/BSD) and os.tmpdir() on macOS is already long.
  const dir = mkdtempSync("/tmp/atf-runner-");
  const workspaceRoot = join(dir, "ws");
  const workspacePath = join(workspaceRoot, "assistant-1");
  mkdirSync(join(workspacePath, "scripts"), { recursive: true });
  writeFileSync(join(workspacePath, "scripts", "report.py"), "print(1)\n");
  const socketPath = join(dir, "runner.sock");
  const backend = new FakeBackend();
  const server = await startRunnerServer({
    socketPath,
    workspaceRoot,
    backend,
    ...(token !== undefined ? { token } : {}),
  });
  return {
    dir,
    workspaceRoot,
    workspacePath,
    socketPath,
    backend,
    close: async () => {
      await server.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

function runRequest(
  harness: Harness,
  overrides: Partial<SandboxRunRequest> = {},
): SandboxRunRequest {
  return {
    workspacePath: harness.workspacePath,
    relativeScriptPath: "scripts/report.py",
    interpreter: "python",
    args: [],
    limits: DEFAULT_SANDBOX_LIMITS,
    network: "none",
    ...overrides,
  };
}

/** Raw socket that collects frames until closed — for the negative cases. */
function rawConnection(
  socketPath: string,
  onFrame: (frame: unknown) => void,
): { socket: Socket; closed: Promise<void> } {
  const socket = connect({ path: socketPath });
  let buffer = "";
  const closed = new Promise<void>((resolve) => {
    socket.on("close", () => resolve());
  });
  socket.on("data", (chunk: Buffer) => {
    buffer += chunk.toString("utf8");
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (line.length > 0) onFrame(JSON.parse(line));
      idx = buffer.indexOf("\n");
    }
  });
  return { socket, closed };
}

/**
 * Let the server finish its event-loop turn. The client's `close` event
 * fires before the server has necessarily run its data/close handlers, so
 * assertions about backend-side effects (kills) need one settle tick — the
 * assertion itself stays exact.
 */
function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe("runner server/client over a unix socket", () => {
  test("run round-trips through the socket to the backend", async () => {
    const h = await startHarness("secret-token");
    try {
      const client = new RunnerSandboxBackend({
        socketPath: h.socketPath,
        token: "secret-token",
      });
      const result = await client.run(runRequest(h));
      expect(result.status).toBe("completed");
      expect(result.stdout).toBe("ran python");
      expect(h.backend.runs).toHaveLength(1);
      expect(h.backend.runs[0]?.relativeScriptPath).toBe("scripts/report.py");
    } finally {
      await h.close();
    }
  });

  test("a wrong token closes the connection without any response", async () => {
    const h = await startHarness("secret-token");
    try {
      const frames: unknown[] = [];
      const { socket, closed } = rawConnection(h.socketPath, (f) =>
        frames.push(f),
      );
      await new Promise<void>((resolve) => socket.on("connect", resolve));
      socket.write(encodeRunnerFrame({ t: "auth", token: "wrong" }));
      await closed;
      // Silent close: the peer learns nothing about why, and no `ok` frame
      // ever precedes the close.
      expect(frames).toEqual([]);
      expect(h.backend.runs).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  test("a request before auth is dropped without schema feedback", async () => {
    const h = await startHarness("secret-token");
    try {
      const frames: unknown[] = [];
      const { socket, closed } = rawConnection(h.socketPath, (f) =>
        frames.push(f),
      );
      await new Promise<void>((resolve) => socket.on("connect", resolve));
      socket.write(
        encodeRunnerFrame({ t: "probe", id: 1 } satisfies RunnerRequest),
      );
      await closed;
      // Not even an error frame naming the missing auth — an
      // unauthenticated peer gets no information about the protocol.
      expect(frames).toEqual([]);
    } finally {
      await h.close();
    }
  });

  test("a workspace outside the runner root never reaches the backend", async () => {
    const h = await startHarness();
    try {
      const client = new RunnerSandboxBackend({ socketPath: h.socketPath });
      const result = await client.run(
        runRequest(h, { workspacePath: h.dir }), // the parent, not inside ws/
      );
      expect(result.status).toBe("runtime-error");
      expect(result.stderr).toContain("outside the runner's configured workspace root");
      expect(h.backend.runs).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  test("a script that does not exist is refused before the backend", async () => {
    const h = await startHarness();
    try {
      const client = new RunnerSandboxBackend({ socketPath: h.socketPath });
      const result = await client.run(
        runRequest(h, { relativeScriptPath: "scripts/missing.py" }),
      );
      expect(result.status).toBe("runtime-error");
      expect(result.stderr).toContain("does not exist");
      expect(h.backend.runs).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  test("a symlinked script escaping the workspace is refused", async () => {
    const h = await startHarness();
    try {
      const outside = join(h.dir, "outside.py");
      writeFileSync(outside, "print('escape')\n");
      const { symlinkSync } = await import("node:fs");
      symlinkSync(outside, join(h.workspacePath, "scripts", "link.py"));
      const client = new RunnerSandboxBackend({ socketPath: h.socketPath });
      const result = await client.run(
        runRequest(h, { relativeScriptPath: "scripts/link.py" }),
      );
      expect(result.status).toBe("runtime-error");
      expect(result.stderr).toContain("outside the workspace");
      expect(h.backend.runs).toHaveLength(0);
    } finally {
      await h.close();
    }
  });

  test("the RPC tunnel carries a two-tool-call program end to end (WS08-T09)", async () => {
    const h = await startHarness("tok");
    try {
      const client = new RunnerSandboxBackend({
        socketPath: h.socketPath,
        token: "tok",
      });
      const calls: Extract<ProgramFrame, { kind: "call" }>[] = [];
      let handleRef!: SandboxRpcHandle;
      handleRef = client.runRpc({
        ...runRequest(h),
        handshake: encodeToolsHandshake(
          new Map([["crm/create_task", "crm_create_task"]]),
        ),
        onLine: (line: string) => {
          const frame = parseProgramFrame(line);
          if (frame.kind === "call") {
            calls.push(frame);
            handleRef.writeFrame(
              encodeAnswerFrame(frame.id, true, { done: frame.id }),
            );
          }
        },
      });
      const result = await handleRef.done;
      expect(result.status).toBe("completed");
      expect(result.stdout).toBe("tunneled");
      // The program's two calls arrived at the host, parsed as real call
      // frames with their args intact…
      expect(calls).toHaveLength(2);
      expect(calls[0]?.toolRef).toBe("crm_create_task");
      expect(calls[1]?.args).toEqual({ n: 2 });
      // …and the host's two answers reached the program through the stdin
      // channel, newline-terminated as the program protocol expects.
      expect(h.backend.rpcFrames).toHaveLength(2);
      const answers = h.backend.rpcFrames.map((line) =>
        JSON.parse(line.trim()) as Record<string, unknown>,
      );
      expect(answers[0]).toEqual({ id: 1, ok: true, result: { done: 1 } });
      expect(answers[1]).toEqual({ id: 2, ok: true, result: { done: 2 } });
      // The handshake crossed the socket and reached the backend.
      const handshake = JSON.parse(
        h.backend.rpcRequests[0]?.handshake.trim() ?? "{}",
      ) as Record<string, unknown>;
      expect(handshake["tools"]).toEqual({ crm_create_task: "crm/create_task" });
    } finally {
      await h.close();
    }
  });

  test("kill() terminates the run on the runner side", async () => {
    const h = await startHarness();
    h.backend.holdRpc = true;
    try {
      const client = new RunnerSandboxBackend({ socketPath: h.socketPath });
      const handle = client.runRpc({
        ...runRequest(h),
        handshake: "{}\n",
        onLine: () => {},
      });
      // Give the server a moment to register the run before killing it.
      await new Promise((resolve) => setTimeout(resolve, 50));
      handle.kill();
      const result = await handle.done;
      expect(result.status).toBe("runtime-error");
      await settle();
      expect(h.backend.kills).toBe(1);
    } finally {
      await h.close();
    }
  });

  test("a client that dies mid-RPC gets its run killed by the server", async () => {
    const h = await startHarness();
    h.backend.holdRpc = true;
    try {
      const { socket, closed } = rawConnection(h.socketPath, () => {});
      await new Promise<void>((resolve) => socket.on("connect", resolve));
      socket.write(
        encodeRunnerFrame({
          t: "run_rpc_open",
          id: 3,
          handshake: "{}\n",
          request: {
            workspacePath: h.workspacePath,
            relativeScriptPath: "scripts/report.py",
            interpreter: "python",
            args: [],
            limits: DEFAULT_SANDBOX_LIMITS,
            network: "none",
          },
        } satisfies RunnerRequest),
      );
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(h.backend.rpcRequests).toHaveLength(1);
      socket.destroy();
      await closed;
      await settle();
      // The connection cleanup must not leave the container running.
      expect(h.backend.kills).toBe(1);
    } finally {
      await h.close();
    }
  });

  test("probe and probe_runtimes round-trip", async () => {
    const h = await startHarness();
    try {
      const client = new RunnerSandboxBackend({ socketPath: h.socketPath });
      expect(await client.probe()).toBe(true);
      expect(await client.probeRuntimes()).toEqual(new Set(["runc", "runsc"]));
      h.backend.probeOk = false;
      h.backend.runtimes = undefined;
      expect(await client.probe()).toBe(false);
      // Unknown, not empty — production treats undefined as unconfirmed.
      expect(await client.probeRuntimes()).toBeUndefined();
    } finally {
      await h.close();
    }
  });

  test("an unreachable runner fails like the container backend would", async () => {
    const client = new RunnerSandboxBackend({
      socketPath: "/tmp/atf-runner-does-not-exist.sock",
    });
    const result = await client.run({
      workspacePath: "/work/x",
      relativeScriptPath: "s.py",
      interpreter: "python",
      args: [],
      limits: DEFAULT_SANDBOX_LIMITS,
      network: "none",
    });
    expect(result.status).toBe("runtime-error");
    expect(result.summary).toContain("infrastructure problem");
    expect(await client.probe()).toBe(false);
    expect(await client.probeRuntimes()).toBeUndefined();
  });
});
