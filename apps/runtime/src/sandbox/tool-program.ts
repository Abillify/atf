// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tool-program protocol (ADR-0048, T5.2).
 *
 * Code mode runs model-authored JavaScript in the sandbox and lets it call a
 * fixed allow-list of platform tools through a stdio RPC. This module owns the
 * WIRE FORMAT in both directions and the GENERATION of the program script; it
 * deliberately owns no policy — allow-list membership, approvals and budgets
 * are enforced by the bridge (`graph/code-mode.ts`), never here.
 *
 * ## The frames
 *
 * One JSON object per line (NDJSON), program→host on stdout:
 *
 *   { "id": 1, "call": "server/tool", "args": { ... } }  — a tool call
 *   { "log": "...", "level": "info" }                    — a captured log line
 *   { "result": ... }                                    — the final value
 *   { "error": "..." }                                   — the final failure
 *
 * host→program on stdin:
 *
 *   { "tools": { "<function>": "<tool ref>", ... } }     — start handshake
 *   { "id": 1, "ok": true, "result": ... }               — call succeeded
 *   { "id": 1, "ok": false, "error": "..." }             — call refused/failed
 *
 * ## Why unframed stdout is a log line
 *
 * A line that is not a JSON object can never be control: a `console.log` of a
 * plain string, or a library writing to stdout, must not be able to forge a
 * tool answer or a result. Only exact frame shapes are control frames, and a
 * JSON object that ALMOST matches (a call frame with a bad id) is a protocol
 * violation the host reports — it is never repaired by guessing.
 *
 * No `any` at module boundaries.
 */

// ---------------------------------------------------------------------------
// Budgets
// ---------------------------------------------------------------------------

/** Largest single inbound frame the host will parse. */
export const MAX_FRAME_BYTES = 1_000_000;

/** Maximum bridged tool calls one program may make. */
export const CODE_MODE_MAX_CALLS = 32;

/** Cap on retained log lines per run (oldest are dropped first). */
export const CODE_MODE_MAX_LOG_LINES = 200;

/** Cap on one retained log line's text. */
export const CODE_MODE_MAX_LOG_CHARS = 2_000;

// ---------------------------------------------------------------------------
// Inbound frames (program -> host)
// ---------------------------------------------------------------------------

/** A tool call the program wants the host to execute. */
export interface ProgramCallFrame {
  kind: "call";
  id: number;
  toolRef: string;
  args: Record<string, unknown>;
}

/** A captured `console.*` line — display data, never control. */
export interface ProgramLogFrame {
  kind: "log";
  level: string;
  text: string;
}

/** The final value, produced by `emit(value)`. */
export interface ProgramResultFrame {
  kind: "result";
  value: unknown;
}

/** The final failure: a thrown error or an explicit `fail(message)`. */
export interface ProgramErrorFrame {
  kind: "error";
  message: string;
}

/** A line that looks like a frame but is not a valid one. */
export interface ProgramInvalidFrame {
  kind: "invalid";
  /** Short, model-safe reason. Never echoes the offending payload. */
  reason: string;
}

export type ProgramFrame =
  | ProgramCallFrame
  | ProgramLogFrame
  | ProgramResultFrame
  | ProgramErrorFrame
  | ProgramInvalidFrame;

/** Largest accepted tool-ref length (guards against a giant `call` string). */
const MAX_TOOL_REF_CHARS = 512;
/** Largest accepted error/log text kept from the program. */
const MAX_FRAME_TEXT_CHARS = 8_000;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampText(value: string, max: number): string {
  return value.length > max ? `${value.slice(0, max)}…` : value;
}

/**
 * Parses one stdout line into a frame.
 *
 * A line that is not a JSON OBJECT is a log line — unframed stdout is display
 * data by protocol, so ordinary program output can never forge control. A
 * JSON object is validated against the frame shapes exactly; anything that
 * resembles a frame but fails validation is `invalid`, and the host decides
 * how to report it (it is never silently treated as a log).
 */
export function parseProgramFrame(line: string): ProgramFrame {
  if (line.length > MAX_FRAME_BYTES) {
    return {
      kind: "invalid",
      reason: `a frame exceeds the ${MAX_FRAME_BYTES}-byte frame limit`,
    };
  }
  const trimmed = line.trim();
  if (!trimmed.startsWith("{")) {
    return { kind: "log", level: "info", text: clampText(trimmed, MAX_FRAME_TEXT_CHARS) };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    // Starts like a frame but is not valid JSON: a truncated write or a
    // hand-rolled console.log of a `{`-prefixed string. Treat as a log —
    // only well-formed JSON objects can be control frames.
    return { kind: "log", level: "info", text: clampText(trimmed, MAX_FRAME_TEXT_CHARS) };
  }
  if (!isPlainObject(parsed)) {
    return { kind: "invalid", reason: "a frame must be a JSON object" };
  }

  if (typeof parsed.result === "undefined" && typeof parsed.error === "undefined") {
    if (typeof parsed.call === "string" || typeof parsed.id === "number") {
      // Resembles a call frame — validate it exactly.
      if (!Number.isSafeInteger(parsed.id) || (parsed.id as number) < 1) {
        return { kind: "invalid", reason: "a call frame needs a positive integer id" };
      }
      if (typeof parsed.call !== "string" || parsed.call.length === 0) {
        return { kind: "invalid", reason: "a call frame needs a non-empty call name" };
      }
      if (parsed.call.length > MAX_TOOL_REF_CHARS) {
        return { kind: "invalid", reason: "the call name is too long" };
      }
      if (parsed.args !== undefined && !isPlainObject(parsed.args)) {
        return { kind: "invalid", reason: "call args must be a JSON object" };
      }
      return {
        kind: "call",
        id: parsed.id as number,
        toolRef: parsed.call,
        args: (parsed.args ?? {}) as Record<string, unknown>,
      };
    }
    if (typeof parsed.log === "string") {
      return {
        kind: "log",
        level: typeof parsed.level === "string" ? clampText(parsed.level, 32) : "info",
        text: clampText(parsed.log, MAX_FRAME_TEXT_CHARS),
      };
    }
    return { kind: "invalid", reason: "an unrecognised frame shape" };
  }

  if (typeof parsed.error === "string") {
    return { kind: "error", message: clampText(parsed.error, MAX_FRAME_TEXT_CHARS) };
  }
  if (parsed.error !== undefined) {
    return { kind: "invalid", reason: "an error frame's error must be a string" };
  }
  // { result: ... } — the value itself is arbitrary JSON, bounded by size.
  return { kind: "result", value: parsed.result };
}

// ---------------------------------------------------------------------------
// Outbound frames (host -> program)
// ---------------------------------------------------------------------------

/** Serialise a host→program frame as one NDJSON line (newline included). */
export function encodeHostFrame(frame: Record<string, unknown>): string {
  return `${JSON.stringify(frame)}\n`;
}

/** The start handshake naming the bridged functions (ADR-0048 §2). */
export function encodeToolsHandshake(functionByRef: ReadonlyMap<string, string>): string {
  const tools: Record<string, string> = {};
  for (const [toolRef, fn] of functionByRef) {
    tools[fn] = toolRef;
  }
  return encodeHostFrame({ tools });
}

/** The answer to one call frame. */
export function encodeAnswerFrame(
  id: number,
  ok: true,
  result: unknown,
): string;
export function encodeAnswerFrame(id: number, ok: false, error: string): string;
export function encodeAnswerFrame(
  id: number,
  ok: boolean,
  payload: unknown,
): string {
  return ok
    ? encodeHostFrame({ id, ok: true, result: payload })
    : encodeHostFrame({ id, ok: false, error: String(payload).slice(0, MAX_FRAME_TEXT_CHARS) });
}

// ---------------------------------------------------------------------------
// Function naming
// ---------------------------------------------------------------------------

/**
 * Maps tool refs to legal, collision-free JavaScript function names.
 *
 * `crm/create_task` becomes `crm_create_task`. A ref that sanitises to a
 * reserved word or to a name another ref already took gets a numeric suffix;
 * the mapping is returned to the host so the handshake and the diagnostics
 * name exactly what the program can call.
 */
export function toolFunctionNames(
  toolRefs: readonly string[],
): Map<string, string> {
  const used = new Set<string>([
    "emit",
    "fail",
    "console",
    "process",
    "require",
    "module",
    "exports",
    "globalThis",
  ]);
  const out = new Map<string, string>();
  for (const ref of toolRefs) {
    let base = ref
      .replace(/[^a-zA-Z0-9_]+/g, "_")
      .replace(/^([0-9])/, "_$1")
      .replace(/^_+$/, "_tool");
    if (JS_RESERVED_WORDS.has(base)) base = `${base}_`;
    let name = base;
    let n = 2;
    while (used.has(name)) {
      name = `${base}_${n}`;
      n += 1;
    }
    used.add(name);
    out.set(ref, name);
  }
  return out;
}

const JS_RESERVED_WORDS = new Set([
  "break",
  "case",
  "catch",
  "class",
  "const",
  "continue",
  "debugger",
  "default",
  "delete",
  "do",
  "else",
  "enum",
  "export",
  "extends",
  "false",
  "finally",
  "for",
  "function",
  "if",
  "import",
  "in",
  "instanceof",
  "new",
  "null",
  "return",
  "super",
  "switch",
  "this",
  "throw",
  "true",
  "try",
  "typeof",
  "var",
  "void",
  "while",
  "with",
  "yield",
  "let",
  "static",
  "await",
  "async",
]);

// ---------------------------------------------------------------------------
// Program generation
// ---------------------------------------------------------------------------

/**
 * Generates the `.mjs` program: a fixed prelude plus the model's source.
 *
 * The prelude is the ONLY place that touches stdio; the model's code sees
 * plain async functions and `emit`. The program waits for the host's
 * handshake frame before running, so user code never races the first answer.
 * Exactly one final frame (`result` or `error`) is guaranteed on every exit
 * path that reaches the prelude at all; a hard kill is classified by the
 * backend, not here.
 */
export function buildToolProgramScript(params: {
  toolRefs: readonly string[];
  source: string;
}): { script: string; functionByRef: Map<string, string> } {
  const functionByRef = toolFunctionNames(params.toolRefs);
  const declarations: string[] = [];
  for (const [toolRef, fn] of functionByRef) {
    declarations.push(
      `async function ${fn}(args) { return await __call(${JSON.stringify(toolRef)}, args); }`,
    );
  }
  const script = `// Generated by the ATF runtime (code mode, ADR-0048). Do not edit.
const __MAX_FRAME = ${MAX_FRAME_BYTES};
const __pending = new Map();
let __seq = 0;
let __emitted = false;
const __send = (obj) => {
  let text;
  try {
    text = JSON.stringify(obj);
  } catch {
    text = JSON.stringify({ error: "The value could not be serialised to JSON. Return plain data instead." });
  }
  if (typeof text !== "string" || text.length > __MAX_FRAME) {
    text = JSON.stringify({ error: "The emitted value is too large to return. Return a smaller summary instead." });
  }
  process.stdout.write(text + "\\n");
};
const __call = async (ref, args) => {
  const id = ++__seq;
  const answer = await new Promise((resolve) => {
    __pending.set(id, resolve);
    __send({ id, call: ref, args: args === undefined ? {} : args });
  });
  if (answer.ok !== true) {
    throw new Error(typeof answer.error === "string" ? answer.error : "The tool call failed.");
  }
  return answer.result;
};
/** Hand the single final value back to the platform. Later calls are ignored. */
const emit = (value) => {
  if (__emitted) return;
  __emitted = true;
  __send({ result: value === undefined ? null : value });
};
/** End with a readable failure instead of a result. */
const fail = (message) => {
  if (__emitted) return;
  __emitted = true;
  __send({ error: String(message) });
};
for (const level of ["log", "info", "warn", "error", "debug"]) {
  console[level] = (...parts) =>
    __send({
      log: parts.map((p) => (typeof p === "string" ? p : JSON.stringify(p) ?? String(p))).join(" "),
      level,
    });
}
const __started = new Promise((resolve) => {
  let buffer = "";
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk) => {
    buffer += chunk;
    let idx = buffer.indexOf("\\n");
    while (idx >= 0) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\\n");
      if (line.length === 0) continue;
      let frame;
      try {
        frame = JSON.parse(line);
      } catch {
        continue;
      }
      if (frame === null || typeof frame !== "object") continue;
      if (typeof frame.id === "number" && __pending.has(frame.id)) {
        const settle = __pending.get(frame.id);
        __pending.delete(frame.id);
        settle(frame);
      } else if (frame.tools !== undefined) {
        resolve();
      }
    }
  });
  process.stdin.on("end", () => resolve());
});
${declarations.join("\n")}
await __started;
try {
  await (async () => {
${params.source}
  })();
  if (!__emitted) {
    __send({ error: "The program finished without calling emit(value). Call emit with the single result value you want to return." });
  }
} catch (err) {
  __send({ error: err instanceof Error ? err.message : String(err) });
}
process.stdin.pause();
`;
  return { script, functionByRef };
}
