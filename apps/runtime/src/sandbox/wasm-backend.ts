// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Wasm-backed code-mode execution (`src/sandbox/wasm-backend.ts`)
 *
 * Runs generated tool programs (ADR-0048) inside a QuickJS WebAssembly engine,
 * in this process, with no container and no daemon access (ADR 0064, WS08-T14).
 * It exists so a production Runtime container can execute code mode while
 * holding no Docker socket at all: the isolation is the Wasm engine, the
 * file system and network simply are not present.
 *
 * ## Same program, same frames
 *
 * The *identical* prelude from `tool-program.ts` runs unmodified. A small shim
 * provides `process.stdout.write`, `process.stdin` (`setEncoding`/`on`/
 * `pause`) and `console`, so the prelude cannot tell the difference — but the
 * "pipes" are host callbacks, not OS pipes ("Host-Funktion statt stdio").
 * Frame validation stays exactly where it is: host-side in `code-mode.ts`
 * (`parseProgramFrame`), one complete stdout line at a time, exactly like the
 * container backend's stdout stream. A second, weaker validation path is the
 * failure mode this backend must not introduce.
 *
 * ## One fresh WASM module per run
 *
 * Not one shared module, deliberately. QuickJS asserts (`list_empty(&rt_gc_list)`
 * in `JS_FreeRuntime`) when the runtime is freed after an out-of-memory error
 * was raised inside an async continuation — the GC lists are not empty and the
 * Emscripten build turns that into a hard abort. The abort is catchable in JS,
 * but it permanently poisons the WASM module, so a shared module would take
 * every concurrent and later run down with it. A fresh module per run bounds
 * the blast radius to the run that died, at a measured cost of ~4 ms. It also
 * makes the isolation stronger than WS08-T16 requires: fresh module, fresh
 * runtime, fresh context — no state can cross runs by construction.
 *
 * ## Limits (WS08-T15), taken from `policy.ts`
 *
 * - `memoryMb` → `rt.setMemoryLimit` (verified to apply in module context).
 * - `timeoutMs` → interrupt-handler deadline plus a host timer for the idle
 *   case (a program awaiting a host answer runs no JS, so the interrupt alone
 *   would never fire).
 * - `maxOutputChars` → `boundSandboxOutput`, same as the container backend,
 *   plus the same 8 MB raw-retention cap. Forwarding to `onLine` is never
 *   capped; only the retained copy is.
 * - `cpus`, `pids`, `tmpfs` are meaningless in-process (single-threaded engine,
 *   no processes, no file system) and are documented as such rather than
 *   silently dropped.
 * - The tool-call budget (`CODE_MODE_MAX_CALLS`) stays host-side in
 *   `code-mode.ts`; the backend transports frames, it does not police them.
 *
 * ## Status classification uses host flags first
 *
 * The prelude catches every error — including QuickJS's `interrupted` and
 * `out of memory` InternalErrors — and emits them as ordinary error frames,
 * so the JS-level run looks "completed". After an OOM the module promise can
 * also reject with an opaque `TypeError` from inside a host callback. Frame
 * content and JS error text are therefore never authoritative: `timedOut`,
 * `killed` and a failed teardown (`disposeAborted`, the OOM-abort case) are
 * host-side facts and take precedence.
 *
 * No `any` at module boundaries.
 */

import { readFile } from "node:fs/promises";
import path from "node:path";
import {
  newQuickJSWASMModule,
  type QuickJSContext,
  type QuickJSHandle,
  type QuickJSRuntime,
  type QuickJSWASMModule,
} from "quickjs-emscripten";
import type { Logger } from "../observability/logger.js";
import type { SandboxBackend } from "./backend.js";
import type {
  SandboxRpcHandle,
  SandboxRpcRunRequest,
  SandboxRunRequest,
  SandboxRunResult,
  SandboxRunStatus,
} from "./docker-backend.js";
import { boundSandboxOutput, type SandboxLimits } from "./policy.js";

/** Raw stdout/stderr retained per run before the cap kicks in (mirrors docker-backend). */
const RAW_CAP = 8 * 1024 * 1024;

export interface WasmSandboxBackendConfig {
  logger?: Logger;
}

/** Mutable per-run state, shared between the handle and the async pump. */
interface RunState {
  readonly startedAt: number;
  readonly limits: SandboxLimits;
  killed: boolean;
  timedOut: boolean;
  /** Epoch ms at which the interrupt handler starts refusing to run JS. */
  deadline: number;
  /** Host→program stdin chunks, newline included, FIFO. */
  readonly inputQueue: string[];
  endRequested: boolean;
  endDelivered: boolean;
  /** Set while the pump is parked waiting for the host; woken by handle/timer. */
  wake: (() => void) | null;
}

function wakeUp(state: RunState): void {
  const wake = state.wake;
  state.wake = null;
  if (wake !== null) wake();
}

function newState(request: SandboxRunRequest): RunState {
  const startedAt = Date.now();
  return {
    startedAt,
    limits: request.limits,
    killed: false,
    timedOut: false,
    deadline: startedAt + request.limits.timeoutMs,
    inputQueue: [],
    endRequested: false,
    endDelivered: false,
    wake: null,
  };
}

/**
 * The process/console shim, installed before the program is evaluated.
 *
 * Bare engine otherwise: QuickJS provides no `process`, no `console`, no
 * `require`, no `fetch` — the program cannot reach the host except through
 * the callbacks wired onto this object. `console` is a real stream-backed
 * console for plain scripts (`run`); the tool-program prelude replaces it
 * with its frame-emitting version, so RPC runs are unaffected.
 */
const SHIM_SOURCE = `
globalThis.process = {
  stdout: { write: function (c) { return true; } },
  stderr: { write: function (c) { return true; } },
  stdin: {
    setEncoding: function () {},
    on: function () {},
    pause: function () {},
    read: function () { return null; },
  },
  argv: [],
  env: {},
};
globalThis.console = {
  log: function (m) { process.stdout.write(String(m) + "\\n"); },
  info: function (m) { process.stdout.write(String(m) + "\\n"); },
  debug: function (m) { process.stdout.write(String(m) + "\\n"); },
  warn: function (m) { process.stderr.write(String(m) + "\\n"); },
  error: function (m) { process.stderr.write(String(m) + "\\n"); },
};
`;

/** Best-effort message text from a dumped QuickJS value. */
function errorText(dumped: unknown): string {
  if (typeof dumped === "string") return dumped;
  if (dumped !== null && typeof dumped === "object") {
    const message = (dumped as { message?: unknown }).message;
    if (typeof message === "string") return message;
  }
  try {
    return JSON.stringify(dumped) ?? String(dumped);
  } catch {
    return String(dumped);
  }
}

/** Exit codes mirror the container contract: SIGKILL is 137 there, so it is 137 here. */
function exitCodeFor(status: SandboxRunStatus): { exitCode?: number } {
  switch (status) {
    case "completed":
      return { exitCode: 0 };
    case "failed":
      return { exitCode: 1 };
    case "timeout":
    case "out-of-memory":
      return { exitCode: 137 };
    case "runtime-error":
      return {};
  }
}

/**
 * Model-facing summaries, mirroring the container backend's advice so a run
 * that moved to Wasm reads the same to the model. Only the runtime-error case
 * differs: there is no container here to blame.
 */
function summarizeWasm(
  status: SandboxRunStatus,
  limits: SandboxLimits,
  truncated: boolean,
): string {
  const truncationNote = truncated
    ? " Output was truncated; the middle is missing, so do not assume the omitted part was empty."
    : "";
  switch (status) {
    case "completed":
      return `The script completed successfully.${truncationNote}`;
    case "failed":
      return (
        `The script exited with code 1. Read stderr for the cause, fix the ` +
        `script, and run it again.${truncationNote}`
      );
    case "timeout":
      return (
        `The script was stopped after ${limits.timeoutMs / 1000} seconds. Any output above is what it ` +
        "produced before being stopped. Split the work into smaller steps or process less data per run." +
        truncationNote
      );
    case "out-of-memory":
      return (
        `The script was killed, most likely for exceeding the ${limits.memoryMb} MB memory limit. ` +
        "Process the data in chunks instead of loading it all at once." +
        truncationNote
      );
    case "runtime-error":
      return (
        "The Wasm sandbox could not run the script (the engine failed to load or a sandbox " +
        "fault occurred). This is an infrastructure problem, not a problem with your script: " +
        "report it to the user instead of rewriting the script."
      );
  }
}

function runtimeErrorResult(
  limits: SandboxLimits,
  startedAt: number,
  stderr: string,
): SandboxRunResult {
  return {
    status: "runtime-error",
    stdout: "",
    stderr,
    truncated: false,
    durationMs: Date.now() - startedAt,
    summary: summarizeWasm("runtime-error", limits, false),
  };
}

/** Executes code-mode programs in QuickJS Wasm, one fresh module per run. */
export class WasmSandboxBackend implements SandboxBackend {
  constructor(private readonly config: WasmSandboxBackendConfig = {}) {}

  /**
   * Whether the Wasm engine can be instantiated at all.
   *
   * Called once at startup, like the container probe. The instance created
   * for the probe is discarded rather than cached — runs use their own
   * module (see the module-per-run note above), and the WASM blob itself is
   * cached by the loader, so a real run does not re-download or re-compile it.
   */
  async probe(): Promise<boolean> {
    try {
      await newQuickJSWASMModule();
      return true;
    } catch {
      return false;
    }
  }

  /**
   * There is no OCI runtime to report: this backend is in-process and the
   * daemon question does not arise. `undefined` means "unknown", which is the
   * honest answer — production isolation confirmation belongs to the
   * container/runner backend and must not be faked from here.
   */
  async probeRuntimes(): Promise<Set<string> | undefined> {
    return undefined;
  }

  /**
   * Runs a plain script to completion (no RPC).
   *
   * Only JavaScript is supported: the Wasm engine is a JS engine. Python and
   * bash scripts answer `runtime-error` — an infrastructure answer, not a
   * script verdict — so callers route them to the container backend instead
   * of being told their script is wrong.
   */
  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const state = newState(request);
    if (request.interpreter !== "node") {
      return runtimeErrorResult(
        request.limits,
        state.startedAt,
        `The Wasm sandbox executes JavaScript only; interpreter "${request.interpreter}" needs the container backend.`,
      );
    }
    // No interactive stdin for a plain run: it is closed from the start.
    state.endRequested = true;
    this.config.logger?.debug("Wasm sandbox run starting", {
      script: request.relativeScriptPath,
    });
    const result = await this.execute(state, request, undefined);
    this.config.logger?.info("Wasm sandbox run finished", {
      status: result.status,
      durationMs: result.durationMs,
    });
    return result;
  }

  /**
   * Runs an RPC tool program (ADR-0048) in Wasm.
   *
   * Structurally identical to the container backend's `runRpc`: the handshake
   * is the first stdin chunk, stdout lines go to `onLine` as they complete,
   * the handle answers frames / closes stdin / kills, and `done` never
   * rejects. The difference is only where the bytes travel: host callbacks
   * instead of OS pipes.
   */
  runRpc(request: SandboxRpcRunRequest): SandboxRpcHandle {
    const state = newState(request);
    if (request.interpreter !== "node") {
      const result = runtimeErrorResult(
        request.limits,
        state.startedAt,
        `The Wasm sandbox executes JavaScript only; interpreter "${request.interpreter}" needs the container backend.`,
      );
      return {
        writeFrame: () => {},
        closeStdin: () => {},
        kill: () => {},
        done: Promise.resolve(result),
      };
    }
    // The handshake names the bridged functions; the program waits for it,
    // exactly as it waits for the first line on a real stdin pipe.
    state.inputQueue.push(request.handshake);
    this.config.logger?.debug("Wasm sandbox RPC run starting", {
      script: request.relativeScriptPath,
    });
    const done = this.execute(state, request, request.onLine).then((result) => {
      this.config.logger?.info("Wasm sandbox RPC run finished", {
        status: result.status,
        durationMs: result.durationMs,
      });
      return result;
    });
    return {
      writeFrame: (line: string): void => {
        state.inputQueue.push(line);
        wakeUp(state);
      },
      closeStdin: (): void => {
        state.endRequested = true;
        wakeUp(state);
      },
      kill: (): void => {
        // Mirrors SIGKILL: the host no longer trusts the stream. The
        // interrupt handler refuses to run more JS and a parked pump wakes.
        state.killed = true;
        state.deadline = 0;
        wakeUp(state);
      },
      done,
    };
  }

  /**
   * The engine pump: load a fresh module, install the shim, evaluate the
   * program as an ES module, and drive it until it settles, dies, or runs
   * out of time — then tear everything down and classify from host facts.
   *
   * Never rejects; every failure path produces a `SandboxRunResult`.
   */
  private async execute(
    state: RunState,
    request: SandboxRunRequest,
    onLine: ((line: string) => void) | undefined,
  ): Promise<SandboxRunResult> {
    let status: SandboxRunStatus = "completed";
    let failureMessage = "";
    let stdout = "";
    let stderr = "";
    let rawCapped = false;
    let lineBuf = "";
    let disposeAborted = false;
    // A fault in the sandbox machinery itself (shim, pump), as opposed to a
    // script error. Host facts still outrank it: a kill or timeout that hits
    // during setup is a kill or timeout, not an infrastructure answer.
    let engineFault = false;

    const emitLine = (line: string): void => {
      if (onLine === undefined) return;
      try {
        onLine(line);
      } catch {
        // A host-side handler error must not kill the run mid-flight; the
        // bridge reports its own failures through answer frames.
      }
    };
    const appendStdout = (text: string): void => {
      if (!rawCapped) {
        if (stdout.length + text.length > RAW_CAP) {
          rawCapped = true;
        } else {
          stdout += text;
        }
      }
      lineBuf += text;
      let nl = lineBuf.indexOf("\n");
      while (nl >= 0) {
        const line = lineBuf.slice(0, nl);
        lineBuf = lineBuf.slice(nl + 1);
        nl = lineBuf.indexOf("\n");
        if (line.length > 0) emitLine(line);
      }
    };
    const appendStderr = (text: string): void => {
      if (stderr.length < RAW_CAP) stderr += text;
    };

    // The host timer covers the idle case: a program awaiting a host answer
    // runs no JS, so the interrupt handler alone would never notice.
    const timer = setTimeout(() => {
      state.timedOut = true;
      wakeUp(state);
    }, state.limits.timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    const onAbort = (): void => {
      state.killed = true;
      wakeUp(state);
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });

    let mod: QuickJSWASMModule;
    try {
      mod = await newQuickJSWASMModule();
    } catch (err) {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      return runtimeErrorResult(
        state.limits,
        state.startedAt,
        err instanceof Error ? err.message : String(err),
      );
    }

    let scriptSource: string;
    try {
      scriptSource = await readFile(
        path.join(request.workspacePath, request.relativeScriptPath),
        "utf8",
      );
    } catch (err) {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      return runtimeErrorResult(
        state.limits,
        state.startedAt,
        err instanceof Error ? err.message : String(err),
      );
    }

    let rt: QuickJSRuntime | undefined;
    let ctx: QuickJSContext | undefined;
    let dataCb: QuickJSHandle | null = null;
    let endCb: QuickJSHandle | null = null;
    const disposables: QuickJSHandle[] = [];

    try {
      rt = mod.newRuntime();
      rt.setMemoryLimit(state.limits.memoryMb * 1024 * 1024);
      rt.setInterruptHandler(() => {
        if (state.killed) return true;
        if (Date.now() >= state.deadline) {
          state.timedOut = true;
          return true;
        }
        return false;
      });
      ctx = rt.newContext();
      // Non-null alias for use inside host callbacks, where control-flow
      // narrowing of the outer `let` does not apply.
      const context = ctx;

      const shim = ctx.evalCode(SHIM_SOURCE, "shim.js");
      if (shim.error !== undefined) {
        engineFault = true;
        failureMessage = errorText(ctx.dump(shim.error));
        shim.error.dispose();
      } else {
        shim.value.dispose();

        const proc = ctx.getProp(ctx.global, "process");
        disposables.push(proc);
        const stdoutObj = ctx.getProp(proc, "stdout");
        disposables.push(stdoutObj);
        const stderrObj = ctx.getProp(proc, "stderr");
        disposables.push(stderrObj);
        const stdinObj = ctx.getProp(proc, "stdin");
        disposables.push(stdinObj);

        const writeFn = ctx.newFunction("write", (chunkH) => {
          try {
            appendStdout(context.getString(chunkH));
          } catch {
            // Allocation can fail inside a host callback under memory
            // pressure; dropping the chunk is safer than throwing through
            // the WASM boundary.
          }
        });
        disposables.push(writeFn);
        ctx.setProp(stdoutObj, "write", writeFn);

        const stderrWriteFn = ctx.newFunction("write", (chunkH) => {
          try {
            appendStderr(context.getString(chunkH));
          } catch {
            // As above.
          }
        });
        disposables.push(stderrWriteFn);
        ctx.setProp(stderrObj, "write", stderrWriteFn);

        const onFn = ctx.newFunction("on", (eventH, cbH) => {
          try {
            const event = context.getString(eventH);
            if (event === "data") dataCb = cbH.dup();
            else if (event === "end") endCb = cbH.dup();
          } catch {
            // No handler retained; input is dropped like an abandoned pipe.
          }
        });
        disposables.push(onFn);
        ctx.setProp(stdinObj, "on", onFn);

        const pauseFn = ctx.newFunction("pause", () => {});
        disposables.push(pauseFn);
        ctx.setProp(stdinObj, "pause", pauseFn);
        const setEncodingFn = ctx.newFunction("setEncoding", () => {});
        disposables.push(setEncodingFn);
        ctx.setProp(stdinObj, "setEncoding", setEncodingFn);

        // Module evaluation, mirroring how node runs the generated .mjs —
        // including top-level await, which the prelude relies on.
        const ev = ctx.evalCode(scriptSource, "program.mjs", {
          type: "module",
        });
        if (ev.error !== undefined) {
          // A parse/eval failure is what node would report on stderr with
          // exit code 1.
          failureMessage = errorText(ctx.dump(ev.error));
          ev.error.dispose();
        } else {
          const moduleHandleFreed = await this.pump(state, rt, ctx, ev.value, {
            getDataCb: () => dataCb,
            getEndCb: () => endCb,
            onJobError: (message) => {
              failureMessage = message;
            },
            onRejection: (message) => {
              failureMessage = message;
            },
          });
          // `getPromiseState` hands back the *same* handle for a settled
          // promise (verified against 0.32), so the pump disposes it there
          // and only the early-exit paths leave it alive for us.
          if (!moduleHandleFreed) ev.value.dispose();
        }
      }
    } catch (err) {
      // An unexpected host-side fault in the pump machinery itself. The
      // program did not cause it, so it is an infrastructure answer.
      engineFault = true;
      failureMessage = err instanceof Error ? err.message : String(err);
    } finally {
      clearTimeout(timer);
      request.signal?.removeEventListener("abort", onAbort);
      // Typed annotation: control-flow analysis would otherwise narrow the
      // closure-assigned callbacks to `null` here.
      const callbackHandles: (QuickJSHandle | null)[] = [dataCb, endCb];
      for (const handle of callbackHandles) {
        try {
          handle?.dispose();
        } catch {
          /* already gone */
        }
      }
      for (let i = disposables.length - 1; i >= 0; i -= 1) {
        try {
          disposables[i]?.dispose();
        } catch {
          /* already gone */
        }
      }
      try {
        ctx?.dispose();
        rt?.dispose();
      } catch {
        // The known QuickJS OOM hard abort (GC lists non-empty at
        // JS_FreeRuntime). Catchable here, fatal for this module only —
        // which is why every run gets its own.
        disposeAborted = true;
      }
    }

    if (lineBuf.length > 0) emitLine(lineBuf);

    // Host facts first: the prelude catches QuickJS's own `interrupted` and
    // `out of memory` errors into ordinary error frames, and after an OOM the
    // module promise can reject with an opaque TypeError from a host callback.
    // Only the host knows which of these actually happened.
    if (state.killed) status = "out-of-memory";
    else if (state.timedOut || failureMessage === "interrupted") status = "timeout";
    else if (failureMessage === "out of memory") status = "out-of-memory";
    else if (engineFault) status = "runtime-error";
    else if (failureMessage !== "") status = "failed";
    else status = "completed";
    // A failed teardown is the async-OOM signature (see module-per-run).
    if (disposeAborted) status = "out-of-memory";
    if (failureMessage !== "" && status === "failed" && !stderr.includes(failureMessage)) {
      stderr += `${stderr.length > 0 ? "\n" : ""}${failureMessage}`;
    }

    const bounded = boundSandboxOutput({
      stdout,
      stderr,
      maxChars: state.limits.maxOutputChars,
    });
    return {
      status,
      ...exitCodeFor(status),
      stdout: bounded.stdout,
      stderr: bounded.stderr,
      truncated: bounded.truncated || rawCapped,
      durationMs: Date.now() - state.startedAt,
      summary: summarizeWasm(status, state.limits, bounded.truncated),
    };
  }

  /**
   * Drives the runtime until the module promise settles or the run dies.
   *
   * Jobs are drained before the promise state is inspected (a continuation
   * must run first), and host input is only fed when the engine has nothing
   * left to do — the same ordering a real pipe imposes on a node process.
   * When there is neither work nor input, the pump parks on the host waker
   * instead of spinning; `writeFrame`, `closeStdin`, `kill`, the abort signal
   * and the timeout timer are the only things that wake it, and each of them
   * re-checks state on the next iteration.
   */
  private async pump(
    state: RunState,
    rt: QuickJSRuntime,
    ctx: QuickJSContext,
    modulePromise: QuickJSHandle,
    callbacks: {
      getDataCb(): QuickJSHandle | null;
      getEndCb(): QuickJSHandle | null;
      onJobError(message: string): void;
      onRejection(message: string): void;
    },
  ): Promise<boolean> {
    for (;;) {
      if (state.killed) return false;
      const jobs = rt.executePendingJobs();
      if (jobs.error !== undefined) {
        callbacks.onJobError(errorText(ctx.dump(jobs.error)));
        jobs.error.dispose();
        return false;
      }
      const st = ctx.getPromiseState(modulePromise);
      if (st.type === "fulfilled") {
        // quickjs-emscripten 0.32 returns the *same* handle for a module
        // that settled synchronously, and a *distinct* one when settlement
        // went through top-level await. Disposing the shared handle twice
        // throws; leaking the distinct one aborts the runtime on teardown.
        const sameHandle = st.value === modulePromise;
        st.value.dispose();
        return sameHandle;
      }
      if (st.type === "rejected") {
        callbacks.onRejection(errorText(ctx.dump(st.error)));
        st.error.dispose();
        return false;
      }
      if (rt.hasPendingJob()) continue;

      if (state.timedOut) return false;
      if (state.inputQueue.length > 0) {
        const dataCb = callbacks.getDataCb();
        if (dataCb === null) {
          // The program never registered a stdin handler; unread input is
          // dropped, exactly like a pipe nobody reads from.
          state.inputQueue.length = 0;
          continue;
        }
        const chunk = state.inputQueue.shift();
        if (chunk === undefined) continue;
        const chunkHandle = ctx.newString(chunk);
        const result = ctx.callFunction(dataCb, ctx.undefined, chunkHandle);
        chunkHandle.dispose();
        if (result.error !== undefined) {
          result.error.dispose();
          callbacks.onJobError("the program's stdin handler failed");
          return false;
        }
        result.value.dispose();
        continue;
      }

      if (state.endRequested && !state.endDelivered) {
        state.endDelivered = true;
        const endCb = callbacks.getEndCb();
        if (endCb !== null) {
          const result = ctx.callFunction(endCb, ctx.undefined);
          if (result.error !== undefined) result.error.dispose();
          else result.value?.dispose();
        }
        continue;
      }

      // Nothing runnable and nothing to deliver: park until the host acts.
      // Single-threaded JS makes this race-free — the wake can only arrive
      // after this synchronous section yields.
      let woken = false;
      const parked = new Promise<void>((resolve) => {
        state.wake = () => {
          woken = true;
          resolve();
        };
      });
      // A wake may have been requested between the checks above and parking;
      // re-check the queue once before actually awaiting.
      if (
        state.killed ||
        state.timedOut ||
        state.inputQueue.length > 0 ||
        (state.endRequested && !state.endDelivered) ||
        woken
      ) {
        continue;
      }
      await parked;
    }
  }
}
