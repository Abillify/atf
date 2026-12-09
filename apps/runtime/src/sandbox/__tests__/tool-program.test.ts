// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { mkdtemp } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  buildToolProgramScript,
  CODE_MODE_MAX_CALLS,
  encodeAnswerFrame,
  encodeToolsHandshake,
  MAX_FRAME_BYTES,
  parseProgramFrame,
  toolFunctionNames,
} from "../tool-program.js";

describe("parseProgramFrame", () => {
  test("parses a well-formed call frame", () => {
    const frame = parseProgramFrame(
      JSON.stringify({ id: 3, call: "crm/create_task", args: { title: "x" } }),
    );
    expect(frame).toEqual({
      kind: "call",
      id: 3,
      toolRef: "crm/create_task",
      args: { title: "x" },
    });
  });

  test("a call frame without args defaults to an empty object", () => {
    const frame = parseProgramFrame(JSON.stringify({ id: 1, call: "s/t" }));
    expect(frame.kind).toBe("call");
    if (frame.kind === "call") expect(frame.args).toEqual({});
  });

  test("parses result, error and framed log lines", () => {
    expect(parseProgramFrame(JSON.stringify({ result: { a: 1 } }))).toEqual({
      kind: "result",
      value: { a: 1 },
    });
    expect(parseProgramFrame(JSON.stringify({ result: null }))).toEqual({
      kind: "result",
      value: null,
    });
    expect(parseProgramFrame(JSON.stringify({ error: "boom" }))).toEqual({
      kind: "error",
      message: "boom",
    });
    expect(
      parseProgramFrame(JSON.stringify({ log: "hello", level: "warn" })),
    ).toEqual({ kind: "log", level: "warn", text: "hello" });
  });

  test("unframed stdout is a log line, never control", () => {
    expect(parseProgramFrame("plain text")).toEqual({
      kind: "log",
      level: "info",
      text: "plain text",
    });
    // A `{`-prefixed string that is not valid JSON is still a log: only
    // well-formed JSON objects can be control frames.
    expect(parseProgramFrame("{not json").kind).toBe("log");
    expect(parseProgramFrame("[1,2]").kind).toBe("log");
  });

  test("malformed control-shaped frames are invalid, not logs", () => {
    expect(parseProgramFrame(JSON.stringify({ id: 0, call: "s/t" })).kind).toBe(
      "invalid",
    );
    expect(parseProgramFrame(JSON.stringify({ id: -1, call: "s/t" })).kind).toBe(
      "invalid",
    );
    expect(parseProgramFrame(JSON.stringify({ id: 1.5, call: "s/t" })).kind).toBe(
      "invalid",
    );
    expect(parseProgramFrame(JSON.stringify({ call: "" })).kind).toBe("invalid");
    expect(
      parseProgramFrame(JSON.stringify({ id: 1, call: "s/t", args: [1] })).kind,
    ).toBe("invalid");
    expect(parseProgramFrame(JSON.stringify({ error: 42 }))).toEqual({
      kind: "invalid",
      reason: "an error frame's error must be a string",
    });
    expect(parseProgramFrame(JSON.stringify({ nonsense: true }))).toEqual({
      kind: "invalid",
      reason: "an unrecognised frame shape",
    });
  });

  test("a JSON array line is a log, never control", () => {
    // Only lines starting with `{` can be control frames; an array line is
    // display data by protocol.
    expect(parseProgramFrame(JSON.stringify(["array"]))).toEqual({
      kind: "log",
      level: "info",
      text: '["array"]',
    });
  });

  test("an oversized line is invalid without being parsed", () => {
    const frame = parseProgramFrame(`{${"a".repeat(MAX_FRAME_BYTES + 10)}}`);
    expect(frame.kind).toBe("invalid");
    if (frame.kind === "invalid") {
      expect(frame.reason).toContain("frame limit");
    }
  });

  test("a JSON array result value is accepted", () => {
    // { result: [...] } — the ENVELOPE is an object, the value is arbitrary.
    expect(parseProgramFrame(JSON.stringify({ result: [1, 2] }))).toEqual({
      kind: "result",
      value: [1, 2],
    });
  });
});

describe("encodeHostFrame / handshake / answers", () => {
  test("handshake names the functions per tool ref", () => {
    const line = encodeToolsHandshake(
      new Map([
        ["crm/create_task", "crm_create_task"],
        ["search/search_documents", "search_search_documents"],
      ]),
    );
    expect(line.endsWith("\n")).toBe(true);
    expect(JSON.parse(line)).toEqual({
      tools: {
        crm_create_task: "crm/create_task",
        search_search_documents: "search/search_documents",
      },
    });
  });

  test("answer frames carry ok/result or ok/error", () => {
    expect(JSON.parse(encodeAnswerFrame(4, true, { a: 1 }))).toEqual({
      id: 4,
      ok: true,
      result: { a: 1 },
    });
    expect(JSON.parse(encodeAnswerFrame(4, false, "nope"))).toEqual({
      id: 4,
      ok: false,
      error: "nope",
    });
  });
});

describe("toolFunctionNames", () => {
  test("sanitises refs into legal identifiers", () => {
    const names = toolFunctionNames(["crm/create-task", "2nd/server", "ok/tool"]);
    expect(names.get("crm/create-task")).toBe("crm_create_task");
    expect(names.get("2nd/server")).toBe("_2nd_server");
    expect(names.get("ok/tool")).toBe("ok_tool");
  });

  test("reserved prelude names and collisions get suffixes", () => {
    const names = toolFunctionNames(["x/emit", "x/fail", "a/b", "a-b"]);
    expect(names.get("x/emit")).toBe("x_emit");
    expect(names.get("x/fail")).toBe("x_fail");
    // a/b and a-b sanitise to the same identifier — the second gets a suffix.
    expect(names.get("a/b")).toBe("a_b");
    expect(names.get("a-b")).toBe("a_b_2");
    // The prelude's own names are never handed to a tool.
    const all = new Set(names.values());
    expect(all.has("emit")).toBe(false);
    expect(all.has("fail")).toBe(false);
  });

  test("JS keywords are made legal", () => {
    const names = toolFunctionNames(["s/class", "s/function"]);
    expect(names.get("s/class")).toBe("s_class");
    expect(names.get("s/function")).toBe("s_function");
  });
});

describe("buildToolProgramScript", () => {
  test("generates a prelude with the tool functions and the model body", () => {
    const { script, functionByRef } = buildToolProgramScript({
      toolRefs: ["crm/create_task"],
      source: "const r = await crm_create_task({});\nemit(r);",
    });
    expect(functionByRef.get("crm/create_task")).toBe("crm_create_task");
    expect(script).toContain("async function crm_create_task(args)");
    expect(script).toContain("const emit = (value) => {");
    expect(script).toContain("const fail = (message) => {");
    expect(script).toContain("await __started;");
    // The model body runs inside an async IIFE so top-level await works.
    expect(script).toContain("const r = await crm_create_task({});");
    // Exactly one final-frame guarantee on the no-emit path.
    expect(script).toContain("without calling emit(value)");
    expect(CODE_MODE_MAX_CALLS).toBe(32);
  });

  test("the generated script is syntactically valid JavaScript", () => {
    const { script } = buildToolProgramScript({
      toolRefs: ["a/b", "c/d"],
      source: "emit(1);",
    });
    // Bun's transpiler parses the whole module; a syntax error throws here
    // instead of only at container run time.
    const transpiler = new Bun.Transpiler({ loader: "js" });
    expect(() => transpiler.scanImports(script)).not.toThrow();
  });

  test("the generated program runs end to end over real stdio", async () => {
    // The strongest cheap proof the prelude works: run the generated script
    // as a child process, answer its call frames on stdin, and read the
    // result frame from stdout — the same protocol the container uses.
    const { script, functionByRef } = buildToolProgramScript({
      toolRefs: ["crm/create_task"],
      source: [
        "console.log('starting');",
        "const a = await crm_create_task({ title: 'one' });",
        "const b = await crm_create_task({ title: 'two' });",
        "emit({ titles: [a.title, b.title] });",
      ].join("\n"),
    });
    const file = path.join(
      await mkdtemp(path.join(os.tmpdir(), "atf-code-mode-")),
      "program.mjs",
    );
    await Bun.write(file, script);
    try {
      const child = Bun.spawn([process.execPath, file], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      const reader = child.stdout.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      const readLine = async (): Promise<string | undefined> => {
        for (;;) {
          const idx = buffer.indexOf("\n");
          if (idx >= 0) {
            const line = buffer.slice(0, idx);
            buffer = buffer.slice(idx + 1);
            if (line.length > 0) return line;
            continue;
          }
          const chunk = await reader.read();
          if (!chunk.done) {
            buffer += decoder.decode(chunk.value, { stream: true });
            continue;
          }
          if (buffer.length > 0) {
            const rest = buffer;
            buffer = "";
            return rest;
          }
          return undefined;
        }
      };
      const write = (text: string): void => {
        child.stdin.write(text);
      };

      write(encodeToolsHandshake(functionByRef));
      const seen: string[] = [];
      let finalValue: unknown;
      for (;;) {
        const line = await readLine();
        if (line === undefined) break;
        const frame = parseProgramFrame(line);
        seen.push(frame.kind);
        if (frame.kind === "call") {
          write(
            encodeAnswerFrame(frame.id, true, { title: (frame.args as { title: string }).title }),
          );
        } else if (frame.kind === "result") {
          finalValue = frame.value;
          break;
        } else if (frame.kind === "error") {
          finalValue = { programError: frame.message };
          break;
        }
      }
      child.stdin.end();
      await child.exited;
      expect(seen).toContain("log");
      expect(seen.filter((k) => k === "call").length).toBe(2);
      expect(finalValue).toEqual({ titles: ["one", "two"] });
    } finally {
      await Bun.file(file).delete();
    }
  });

  test("a program that never emits ends with a readable error frame", async () => {
    const { script, functionByRef } = buildToolProgramScript({
      toolRefs: [],
      source: "const x = 1 + 1;",
    });
    const file = path.join(
      await mkdtemp(path.join(os.tmpdir(), "atf-code-mode-")),
      "silent.mjs",
    );
    await Bun.write(file, script);
    try {
      const child = Bun.spawn([process.execPath, file], {
        stdin: "pipe",
        stdout: "pipe",
        stderr: "pipe",
      });
      child.stdin.write(encodeToolsHandshake(functionByRef));
      child.stdin.end();
      const out = await new Response(child.stdout).text();
      await child.exited;
      const frames = out
        .split("\n")
        .filter((l) => l.length > 0)
        .map((l) => parseProgramFrame(l));
      const errorFrame = frames.find((f) => f.kind === "error");
      expect(errorFrame?.kind).toBe("error");
      if (errorFrame?.kind === "error") {
        expect(errorFrame.message).toContain("without calling emit");
      }
    } finally {
      await Bun.file(file).delete();
    }
  });
});
