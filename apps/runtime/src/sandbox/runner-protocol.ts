// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Runner wire format (`src/sandbox/runner-protocol.ts`)
 *
 * The frames the Runtime sends to the sandbox runner sidecar and the answers it
 * gets back (ADR 0064, WS08-T07). One JSON object per line in both directions,
 * the same shape the Extract converter uses and for the same reasons:
 * `JSON.stringify` escapes every newline inside a string, so `\n` is an
 * unambiguous frame boundary, and the format stays inspectable with `socat`
 * when a socket misbehaves — worth more during an outage than the bytes a
 * length prefix saves.
 *
 * What crosses the boundary is a run request (paths, an interpreter name from
 * the closed set, numeric limits) and the program's stdout lines. Script bytes
 * never cross it: both containers mount the workspace root, so a request names
 * a file rather than carrying one. That keeps every frame small enough to
 * validate cheaply.
 *
 * Every request carries an `id` echoed by its response, so one connection can
 * carry several runs. `run_rpc_open` is the exception in one respect: its
 * answer arrives as a stream of `rpc_line` frames and ends with `rpc_done`.
 *
 * Validation lives here, on the server side, and is total: nothing from the
 * socket reaches `spawn` unchecked. A compromised Runtime must not be able to
 * ask the runner for a run the Runtime itself would have refused, which is the
 * entire reason the sidecar exists.
 *
 * No `any` at module boundaries.
 */

import { MAX_FRAME_BYTES } from "./tool-program.js";
import {
  isSandboxInterpreter,
  type SandboxLimits,
  type SandboxNetwork,
} from "./policy.js";
import type { SandboxRunResult, SandboxRunStatus } from "./docker-backend.js";

/**
 * Ceiling on one inbound frame.
 *
 * The same discipline as the program protocol (`MAX_FRAME_BYTES` there bounds
 * a tool-call frame). A runner frame is a path list plus six numbers, or one
 * stdout line, so the limit is never reached by honest traffic — it exists so
 * a wedged or hostile peer cannot make the reader grow without bound.
 */
export const RUNNER_MAX_FRAME_BYTES = MAX_FRAME_BYTES;

/** Raised on a framing or schema violation; the connection is dropped or refused. */
export class RunnerProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "RunnerProtocolError";
  }
}

// ---------------------------------------------------------------------------
// Frames
// ---------------------------------------------------------------------------

/**
 * The subset of `SandboxRunRequest` that crosses the socket.
 *
 * `signal` is deliberately absent: an abort is local to the Runtime process
 * and translates into a `run_rpc_kill` / connection close on the wire.
 */
export interface RunnerRunParams {
  /** Canonical host path of the workspace to mount. Validated against the root. */
  workspacePath: string;
  /** Script path relative to the workspace root. Validated: no escape. */
  relativeScriptPath: string;
  /** Name from the closed interpreter set. */
  interpreter: string;
  args: string[];
  limits: SandboxLimits;
  network: SandboxNetwork;
}

export type RunnerRequest =
  /** Proves the caller holds the shared token. Must be the first frame. */
  | { t: "auth"; token: string }
  | { t: "run"; id: number; request: RunnerRunParams }
  | ({ t: "run_rpc_open"; id: number; request: RunnerRunParams } & {
      /** Host→program handshake, newline-terminated. */
      handshake: string;
    })
  | { t: "run_rpc_frame"; id: number; line: string }
  | { t: "run_rpc_close"; id: number }
  | { t: "run_rpc_kill"; id: number }
  | { t: "probe"; id: number }
  | { t: "probe_runtimes"; id: number };

export type RunnerResponse =
  | { t: "ok"; id: number }
  | { t: "result"; id: number; result: SandboxRunResult }
  | { t: "rpc_line"; id: number; line: string }
  | { t: "rpc_done"; id: number; result: SandboxRunResult }
  | { t: "probe_result"; id: number; ok: boolean }
  | { t: "runtimes"; id: number; runtimes: string[] | null }
  | { t: "error"; id: number; message: string };

/** Encode one frame: compact JSON terminated by a newline. */
export function encodeRunnerFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/**
 * Incremental newline-delimited frame reader.
 *
 * Structurally the converter's decoder: a frame over the ceiling is a
 * violation rather than an allocation, and the check runs both on a completed
 * line and on the growing buffer, so a peer that never sends a newline still
 * gets dropped.
 */
export class RunnerFrameDecoder {
  #buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes: number = RUNNER_MAX_FRAME_BYTES) {}

  /** Append a chunk and return every complete frame it completed. */
  push(chunk: Buffer): string[] {
    this.#buffer =
      this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const frames: string[] = [];
    let newline = this.#buffer.indexOf(0x0a);
    while (newline !== -1) {
      const line = this.#buffer.subarray(0, newline);
      this.#buffer = this.#buffer.subarray(newline + 1);
      if (line.length > this.maxFrameBytes) {
        throw new RunnerProtocolError(
          `frame of ${line.length} bytes exceeds the ${this.maxFrameBytes} byte limit`,
        );
      }
      // Blank lines between frames are tolerated; they carry no information.
      if (line.length > 0) frames.push(line.toString("utf8"));
      newline = this.#buffer.indexOf(0x0a);
    }
    if (this.#buffer.length > this.maxFrameBytes) {
      throw new RunnerProtocolError(
        `inbound frame exceeds the ${this.maxFrameBytes} byte limit`,
      );
    }
    return frames;
  }
}

// ---------------------------------------------------------------------------
// Validation (server side)
// ---------------------------------------------------------------------------

/**
 * The ceilings a runner grants, whatever the request asks for (WS08-T07).
 *
 * The Runtime clamps limits through its own policy; this is the second,
 * independent clamp. A runner configured with 1 CPU of headroom must not run a
 * 16-CPU request because the client's configuration said so — the operator set
 * these numbers on the runner precisely because the runner is the process that
 * holds the Docker socket.
 */
export interface RunnerLimitMaxima {
  timeoutMs: number;
  memoryMb: number;
  cpus: number;
  pids: number;
  maxOutputChars: number;
  tmpfsMb: number;
}

/**
 * Defaults mirror the outer bounds the Runtime's own config schema accepts, so
 * a correctly configured Runtime is never refused; tightening them is an
 * operator act on the runner.
 */
export const DEFAULT_RUNNER_LIMIT_MAXIMA: RunnerLimitMaxima = {
  timeoutMs: 600_000,
  memoryMb: 16_384,
  cpus: 16,
  pids: 4_096,
  maxOutputChars: 200_000,
  tmpfsMb: 4_096,
};

function bad(field: string, want: string): never {
  throw new RunnerProtocolError(`${field} must be ${want}`);
}

function parseFiniteNumber(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    bad(field, "a finite number");
  }
  return value;
}

function parseLimits(value: unknown, maxima: RunnerLimitMaxima): SandboxLimits {
  if (typeof value !== "object" || value === null) bad("limits", "an object");
  const o = value as Record<string, unknown>;
  const spec: [keyof SandboxLimits, number, number][] = [
    ["timeoutMs", 1, maxima.timeoutMs],
    ["memoryMb", 1, maxima.memoryMb],
    ["cpus", 0.1, maxima.cpus],
    ["pids", 1, maxima.pids],
    ["maxOutputChars", 1, maxima.maxOutputChars],
    ["tmpfsMb", 1, maxima.tmpfsMb],
  ];
  const limits = {} as SandboxLimits;
  for (const [key, min, max] of spec) {
    const raw = parseFiniteNumber(o[key], `limits.${key}`);
    if (raw < min) bad(`limits.${key}`, `at least ${min}`);
    if (raw > max) {
      bad(`limits.${key}`, `at most ${max} (the runner's configured ceiling)`);
    }
    limits[key] = raw;
  }
  return limits;
}

/** Characters in a path that a workspace-relative script path never contains. */
function isSafeRelativeScriptPath(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0) return false;
  // Absolute or parent-escaping paths are refused lexically here; the runner
  // additionally resolves the real path against the workspace before spawning.
  if (value.startsWith("/") || value.startsWith("\\")) return false;
  if (value.includes("\0")) return false;
  return !value
    .split(/[/\\]/)
    .some((segment) => segment === ".." );
}

/** A workspace root the runner may mount from: absolute, no trailing slash noise. */
function isAbsoluteWorkspacePath(value: unknown): value is string {
  return typeof value === "string" && value.startsWith("/") && !value.includes("\0");
}

function parseRunParams(value: unknown, maxima: RunnerLimitMaxima): RunnerRunParams {
  if (typeof value !== "object" || value === null) bad("request", "an object");
  const o = value as Record<string, unknown>;
  if (!isAbsoluteWorkspacePath(o["workspacePath"])) {
    bad("request.workspacePath", "an absolute path");
  }
  if (!isSafeRelativeScriptPath(o["relativeScriptPath"])) {
    bad("request.relativeScriptPath", "a workspace-relative path without '..'");
  }
  if (!isSandboxInterpreter(String(o["interpreter"]))) {
    bad("request.interpreter", "one of python, bash, node");
  }
  if (
    !Array.isArray(o["args"]) ||
    !o["args"].every((arg) => typeof arg === "string" && !arg.includes("\0"))
  ) {
    bad("request.args", "an array of strings");
  }
  if (o["network"] !== "none" && o["network"] !== "egress") {
    bad("request.network", '"none" or "egress"');
  }
  return {
    workspacePath: o["workspacePath"],
    relativeScriptPath: o["relativeScriptPath"],
    interpreter: String(o["interpreter"]),
    args: [...(o["args"] as string[])],
    limits: parseLimits(o["limits"], maxima),
    network: o["network"],
  };
}

/**
 * Validate one inbound request frame.
 *
 * Throws {@link RunnerProtocolError} on anything malformed. The caller decides
 * whether that means "answer with an error frame" (a bad request on an
 * authenticated connection) or "drop the connection" (a framing violation).
 */
export function parseRunnerRequest(
  line: string,
  maxima: RunnerLimitMaxima = DEFAULT_RUNNER_LIMIT_MAXIMA,
): RunnerRequest {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new RunnerProtocolError("request frame is not valid JSON");
  }
  if (typeof value !== "object" || value === null) {
    throw new RunnerProtocolError("request frame is not an object");
  }
  const o = value as Record<string, unknown>;
  switch (o["t"]) {
    case "auth":
      if (typeof o["token"] !== "string") bad("token", "a string");
      return { t: "auth", token: o["token"] };
    case "run":
      if (typeof o["id"] !== "number" || !Number.isInteger(o["id"])) {
        bad("id", "an integer");
      }
      return { t: "run", id: o["id"], request: parseRunParams(o["request"], maxima) };
    case "run_rpc_open":
      if (typeof o["id"] !== "number" || !Number.isInteger(o["id"])) {
        bad("id", "an integer");
      }
      if (typeof o["handshake"] !== "string") bad("handshake", "a string");
      if (Buffer.byteLength(o["handshake"], "utf8") > RUNNER_MAX_FRAME_BYTES) {
        bad("handshake", `at most ${RUNNER_MAX_FRAME_BYTES} bytes`);
      }
      return {
        t: "run_rpc_open",
        id: o["id"],
        handshake: o["handshake"],
        request: parseRunParams(o["request"], maxima),
      };
    case "run_rpc_frame":
    case "run_rpc_close":
    case "run_rpc_kill":
    case "probe":
    case "probe_runtimes":
      if (typeof o["id"] !== "number" || !Number.isInteger(o["id"])) {
        bad("id", "an integer");
      }
      if (o["t"] === "run_rpc_frame") {
        if (typeof o["line"] !== "string") bad("line", "a string");
        if (o["line"].includes("\n")) bad("line", "free of newlines");
        return { t: "run_rpc_frame", id: o["id"], line: o["line"] };
      }
      return { t: o["t"], id: o["id"] };
    default:
      throw new RunnerProtocolError(`unknown request type ${String(o["t"])}`);
  }
}

// ---------------------------------------------------------------------------
// Result serialisation
// ---------------------------------------------------------------------------

const RUN_STATUSES: readonly SandboxRunStatus[] = [
  "completed",
  "failed",
  "timeout",
  "out-of-memory",
  "runtime-error",
];

/**
 * Re-validate a `SandboxRunResult` on the client side.
 *
 * The runner is a separate process and its answer is untrusted input like any
 * other: a result whose `status` is not one of the five known values must not
 * reach the model-facing renderer, which switches on the status and would
 * otherwise print `undefined`.
 */
export function parseRunnerResult(value: unknown): SandboxRunResult {
  if (typeof value !== "object" || value === null) {
    throw new RunnerProtocolError("result is not an object");
  }
  const o = value as Record<string, unknown>;
  if (
    typeof o["status"] !== "string" ||
    !RUN_STATUSES.includes(o["status"] as SandboxRunStatus)
  ) {
    bad("result.status", "a known run status");
  }
  if (typeof o["stdout"] !== "string" || typeof o["stderr"] !== "string") {
    bad("result.stdout/stderr", "strings");
  }
  if (typeof o["truncated"] !== "boolean") bad("result.truncated", "a boolean");
  if (typeof o["durationMs"] !== "number" || !Number.isFinite(o["durationMs"])) {
    bad("result.durationMs", "a finite number");
  }
  if (typeof o["summary"] !== "string") bad("result.summary", "a string");
  const exitCode = o["exitCode"];
  if (
    exitCode !== undefined &&
    (typeof exitCode !== "number" || !Number.isInteger(exitCode))
  ) {
    bad("result.exitCode", "an integer or absent");
  }
  return {
    status: o["status"] as SandboxRunStatus,
    ...(exitCode !== undefined ? { exitCode } : {}),
    stdout: o["stdout"],
    stderr: o["stderr"],
    truncated: o["truncated"],
    durationMs: o["durationMs"],
    summary: o["summary"],
  };
}
