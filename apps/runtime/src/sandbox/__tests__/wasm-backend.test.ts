// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Wasm backend tests (WS08-T14..T16).
 *
 * These run the real QuickJS engine — the isolation, limits and protocol
 * behaviour under test is exactly what production gets, so there is no fake
 * here to drift from the engine. The RPC tests drive the *generated* prelude
 * from `tool-program.ts` unmodified, which is the point of the backend: the
 * same program, the same frames, host callbacks instead of pipes.
 */

import { describe, expect, test } from "bun:test";
import { mkdtempSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  encodeAnswerFrame,
  encodeToolsHandshake,
  buildToolProgramScript,
} from "../tool-program.js";
import { DEFAULT_SANDBOX_LIMITS, type SandboxLimits } from "../policy.js";
import type {
  SandboxRpcRunRequest,
  SandboxRunRequest,
} from "../docker-backend.js";
import { WasmSandboxBackend } from "../wasm-backend.js";

function limits(overrides: Partial<SandboxLimits> = {}): SandboxLimits {
  return { ...DEFAULT_SANDBOX_LIMITS, ...overrides };
}

/** A workspace directory containing one plain script, run via `run()`. */
function plainRequest(source: string, overrides: Partial<SandboxLimits> = {}): SandboxRunRequest {
  const workspacePath = mkdtempSync(path.join(os.tmpdir(), "atf-wasm-"));
  writeFileSync(path.join(workspacePath, "program.mjs"), source, "utf8");
  return {
    workspacePath,
    relativeScriptPath: "program.mjs",
    interpreter: "node",
    args: [],
    limits: limits(overrides),
    network: "none",
  };
}

/** An RPC request running the generated prelude around `source`. */
function rpcRequest(
  source: string,
  onLine: (line: string) => void,
  overrides: Partial<SandboxLimits> = {},
): SandboxRpcRunRequest {
  const workspacePath = mkdtempSync(path.join(os.tmpdir(), "atf-wasm-"));
  const { script, functionByRef } = buildToolProgramScript({
    toolRefs: ["demo/greet"],
    source,
  });
  writeFileSync(path.join(workspacePath, "program.mjs"), script, "utf8");
  return {
    workspacePath,
    relativeScriptPath: "program.mjs",
    interpreter: "node",
    args: [],
    limits: limits(overrides),
    network: "none",
    handshake: encodeToolsHandshake(functionByRef),
    onLine,
  };
}

describe("WasmSandboxBackend probe", () => {
  test("the engine instantiates", async () => {
    expect(await new WasmSandboxBackend().probe()).toBe(true);
  });

  test("there is no OCI runtime to report (unknown, not empty)", async () => {
    expect(await new WasmSandboxBackend().probeRuntimes()).toBeUndefined();
  });
});

describe("WasmSandboxBackend run (plain scripts)", () => {
  test("console output lands on stdout and the run completes", async () => {
    const backend = new WasmSandboxBackend();
    const result = await backend.run(
      plainRequest(`console.log("hello"); console.warn("careful");`),
    );
    expect(result.status).toBe("completed");
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toContain("hello");
    expect(result.stderr).toContain("careful");
    expect(result.truncated).toBe(false);
  });

  test("a throwing script fails with exit code 1 and never rejects", async () => {
    const backend = new WasmSandboxBackend();
    const result = await backend.run(plainRequest(`throw new Error("boom");`));
    expect(result.status).toBe("failed");
    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain("boom");
  });

  test("top-level await works (module evaluation, like node .mjs)", async () => {
    const backend = new WasmSandboxBackend();
    const result = await backend.run(
      plainRequest(`await null; console.log("after");`),
    );
    expect(result.status).toBe("completed");
    expect(result.stdout).toContain("after");
  });

  test("python and bash are refused as runtime-errors, not script failures", async () => {
    const backend = new WasmSandboxBackend();
    for (const interpreter of ["python", "bash"] as const) {
      const result = await backend.run({
        ...plainRequest("print(1)"),
        interpreter,
      });
      expect(result.status).toBe("runtime-error");
      expect(result.summary).toContain("infrastructure problem");
    }
  });

  test("a missing script file is a runtime-error, never a rejection", async () => {
    const backend = new WasmSandboxBackend();
    const result = await backend.run({
      ...plainRequest(""),
      relativeScriptPath: "does-not-exist.mjs",
    });
    expect(result.status).toBe("runtime-error");
  });
});

describe("WasmSandboxBackend isolation (WS08-T16)", () => {
  test("a global set in run 1 is not visible in run 2", async () => {
    const backend = new WasmSandboxBackend();
    const first = await backend.run(
      plainRequest(`globalThis.planted = "leak"; console.log("set");`),
    );
    expect(first.status).toBe("completed");
    const second = await backend.run(
      plainRequest(`console.log(typeof globalThis.planted);`),
    );
    expect(second.status).toBe("completed");
    expect(second.stdout.trim()).toBe("undefined");
  });

  test("the host environment is not reachable from the program", async () => {
    const backend = new WasmSandboxBackend();
    const result = await backend.run(
      plainRequest(
        `console.log([typeof require, typeof fetch, typeof process.env.HOME].join(","));`,
      ),
    );
    expect(result.status).toBe("completed");
    // Bare engine: no module loader, no network API, and the env shim is empty
    // even though the host process certainly has HOME set.
    expect(result.stdout.trim()).toBe("undefined,undefined,undefined");
  });
});

describe("WasmSandboxBackend limits (WS08-T15)", () => {
  test("a spinning program hits the wall-clock timeout", async () => {
    const backend = new WasmSandboxBackend();
    const started = Date.now();
    const result = await backend.run(
      plainRequest(`while (true) {}`, { timeoutMs: 400 }),
    );
    const elapsed = Date.now() - started;
    expect(result.status).toBe("timeout");
    expect(result.exitCode).toBe(137);
    // Generous upper bound: the interrupt fires at the deadline, this only
    // guards against the limit silently not being applied at all.
    expect(elapsed).toBeLessThan(10_000);
  });

  test("a timeout also stops a program parked on an unresolved promise", async () => {
    const backend = new WasmSandboxBackend();
    // Awaiting a promise that never settles runs no JS, so the interrupt
    // handler alone cannot stop it — the host timer must.
    const result = await backend.run(
      plainRequest(`await new Promise(() => {}); console.log("never");`, {
        timeoutMs: 400,
      }),
    );
    expect(result.status).toBe("timeout");
    expect(result.stdout).toBe("");
  });

  test("a memory bomb is stopped as out-of-memory and the backend survives", async () => {
    const backend = new WasmSandboxBackend();
    // Doubling strings kept in an array: QuickJS reaches its memory limit in
    // well under a second this way. (A single huge string instead trips the
    // engine's "string too long" limit, and byte-per-step allocation takes
    // seconds to fill even a 16 MB heap — measured, quickjs-emscripten 0.32.)
    const result = await backend.run(
      plainRequest(
        `const a = []; let s = "x"; while (true) { s += s.length < 50000 ? s : "y"; a.push(s); }`,
        { memoryMb: 16, timeoutMs: 20_000 },
      ),
    );
    expect(result.status).toBe("out-of-memory");
    expect(result.exitCode).toBe(137);
    // The OOM teardown can hard-abort the WASM module (see the backend's
    // module-per-run note). The blast radius must be that one run: the next
    // run on the same backend works.
    const after = await backend.run(plainRequest(`console.log("alive");`));
    expect(after.status).toBe("completed");
    expect(after.stdout.trim()).toBe("alive");
  });

  test("output beyond maxOutputChars is bounded and flagged", async () => {
    const backend = new WasmSandboxBackend();
    const result = await backend.run(
      plainRequest(`for (let i = 0; i < 2000; i++) console.log("line " + i);`, {
        maxOutputChars: 500,
      }),
    );
    expect(result.status).toBe("completed");
    expect(result.truncated).toBe(true);
    expect(result.stdout.length).toBeLessThanOrEqual(1_000);
  });

  test("an abort signal stops the run", async () => {
    const backend = new WasmSandboxBackend();
    const controller = new AbortController();
    const request = {
      ...plainRequest(`await new Promise(() => {});`, { timeoutMs: 60_000 }),
      signal: controller.signal,
    };
    const done = backend.run(request);
    setTimeout(() => controller.abort(), 100);
    const result = await done;
    expect(result.status).toBe("out-of-memory");
  });
});

describe("WasmSandboxBackend RPC (WS08-T14)", () => {
  test("emit() round-trips as a result frame", async () => {
    const backend = new WasmSandboxBackend();
    const lines: string[] = [];
    const handle = backend.runRpc(
      rpcRequest(`emit({ ok: 42 });`, (line) => lines.push(line)),
    );
    const result = await handle.done;
    expect(result.status).toBe("completed");
    expect(lines).toContain(JSON.stringify({ result: { ok: 42 } }));
  });

  test("a tool call travels over host frames and the answer resumes it", async () => {
    const backend = new WasmSandboxBackend();
    const lines: string[] = [];
    const request = rpcRequest(
      `const g = await demo_greet({ name: "world" }); emit({ got: g });`,
      (line) => lines.push(line),
    );
    const handle = backend.runRpc({
      ...request,
      onLine: (line) => {
        lines.push(line);
        const frame = JSON.parse(line) as { id?: number };
        if (typeof frame.id === "number") {
          handle.writeFrame(encodeAnswerFrame(frame.id, true, "hi world"));
        }
      },
    });
    const result = await handle.done;
    expect(result.status).toBe("completed");
    expect(lines).toContain(
      JSON.stringify({ id: 1, call: "demo/greet", args: { name: "world" } }),
    );
    expect(lines).toContain(JSON.stringify({ result: { got: "hi world" } }));
  });

  test("a failing tool answer surfaces as the program's error frame", async () => {
    const backend = new WasmSandboxBackend();
    const lines: string[] = [];
    const request = rpcRequest(
      `await demo_greet({}); emit({ never: true });`,
      (line) => lines.push(line),
    );
    const handle = backend.runRpc({
      ...request,
      onLine: (line) => {
        lines.push(line);
        const frame = JSON.parse(line) as { id?: number };
        if (typeof frame.id === "number") {
          handle.writeFrame(encodeAnswerFrame(frame.id, false, "tool exploded"));
        }
      },
    });
    const result = await handle.done;
    // The prelude catches the thrown answer error into an error frame and the
    // JS run itself finishes — same as the container backend, where node
    // exits 0 and the verdict lives in the frames.
    expect(result.status).toBe("completed");
    expect(lines).toContain(JSON.stringify({ error: "tool exploded" }));
  });

  test("kill() ends the run as out-of-memory (SIGKILL contract)", async () => {
    const backend = new WasmSandboxBackend();
    const request = rpcRequest(
      `await demo_greet({}); emit({ never: true });`,
      () => {},
    );
    const handle = backend.runRpc(request);
    handle.kill();
    const result = await handle.done;
    expect(result.status).toBe("out-of-memory");
    expect(result.exitCode).toBe(137);
  });

  test("a host handler that throws does not kill the run", async () => {
    const backend = new WasmSandboxBackend();
    const handle = backend.runRpc(
      rpcRequest(`emit({ fine: true });`, () => {
        throw new Error("host handler bug");
      }),
    );
    const result = await handle.done;
    expect(result.status).toBe("completed");
  });

  test("python over RPC is a runtime-error handle whose done still resolves", async () => {
    const backend = new WasmSandboxBackend();
    const handle = backend.runRpc({
      ...rpcRequest(`emit({});`, () => {}),
      interpreter: "python",
    });
    const result = await handle.done;
    expect(result.status).toBe("runtime-error");
  });

  test("a program that never emits reports the prelude's own error frame", async () => {
    const backend = new WasmSandboxBackend();
    const lines: string[] = [];
    const handle = backend.runRpc(
      rpcRequest(`const unused = 1;`, (line) => lines.push(line)),
    );
    const result = await handle.done;
    expect(result.status).toBe("completed");
    expect(lines.length).toBe(1);
    expect(JSON.parse(lines[0] ?? "").error).toContain("without calling emit");
  });
});
