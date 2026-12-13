// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Runner wire-format tests (ADR 0064, WS08-T07).
 *
 * The load-bearing assertions: the decoder bounds a peer that never sends a
 * newline (not just one that sends a long frame), the request parser refuses
 * everything the runner must never hand to `spawn` — unknown interpreters,
 * limits above the runner's own ceiling, path escapes, NUL bytes, newline
 * smuggling — and the client-side result parser refuses a status the
 * model-facing renderer does not know.
 */
import { describe, expect, test } from "bun:test";
import {
  DEFAULT_RUNNER_LIMIT_MAXIMA,
  encodeRunnerFrame,
  parseRunnerRequest,
  parseRunnerResult,
  RunnerFrameDecoder,
  RunnerProtocolError,
} from "../runner-protocol.js";
import { DEFAULT_SANDBOX_LIMITS } from "../policy.js";

function validRunParams(overrides: Record<string, unknown> = {}): unknown {
  return {
    workspacePath: "/work/assistants/assistant-1",
    relativeScriptPath: "scripts/report.py",
    interpreter: "python",
    args: ["--quiet"],
    limits: DEFAULT_SANDBOX_LIMITS,
    network: "none",
    ...overrides,
  };
}

function requestFrame(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    t: "run",
    id: 7,
    request: validRunParams(),
    ...overrides,
  });
}

describe("RunnerFrameDecoder", () => {
  test("reassembles frames split across chunks", () => {
    const decoder = new RunnerFrameDecoder();
    const frame = encodeRunnerFrame({ t: "probe", id: 1 });
    const half = Math.floor(frame.length / 2);
    expect(decoder.push(Buffer.from(frame.slice(0, half)))).toEqual([]);
    const out = decoder.push(Buffer.from(frame.slice(half)));
    expect(out).toEqual([JSON.stringify({ t: "probe", id: 1 })]);
  });

  test("tolerates blank lines between frames", () => {
    const decoder = new RunnerFrameDecoder();
    const out = decoder.push(Buffer.from('\n\n{"t":"probe","id":1}\n\n'));
    expect(out).toEqual(['{"t":"probe","id":1}']);
  });

  test("a completed line over the ceiling is a violation", () => {
    const decoder = new RunnerFrameDecoder(32);
    expect(() => decoder.push(Buffer.from(`${"x".repeat(40)}\n`))).toThrow(
      RunnerProtocolError,
    );
  });

  test("a growing buffer without any newline is dropped at the ceiling", () => {
    // The peer that never terminates a frame must not make the reader grow
    // without bound — the check runs on the buffer, not only on lines.
    const decoder = new RunnerFrameDecoder(64);
    expect(() => decoder.push(Buffer.from("y".repeat(65)))).toThrow(
      RunnerProtocolError,
    );
  });
});

describe("parseRunnerRequest", () => {
  test("accepts a well-formed run frame", () => {
    const parsed = parseRunnerRequest(requestFrame());
    expect(parsed.t).toBe("run");
    if (parsed.t !== "run") return; // narrowing guard for the assertions below
    expect(parsed.id).toBe(7);
    // Compared as unknown: the fixture is deliberately loosely typed so the
    // negative cases can override any field.
    expect(parsed.request as unknown).toEqual(validRunParams());
  });

  test("rejects non-JSON, non-objects and unknown types", () => {
    expect(() => parseRunnerRequest("not json")).toThrow(RunnerProtocolError);
    expect(() => parseRunnerRequest("[1,2]")).toThrow(RunnerProtocolError);
    expect(() => parseRunnerRequest('{"t":"exec","id":1}')).toThrow(
      /unknown request type/,
    );
  });

  test("rejects a non-integer id", () => {
    expect(() => parseRunnerRequest(requestFrame({ id: 1.5 }))).toThrow(/id/);
    expect(() => parseRunnerRequest(requestFrame({ id: "7" }))).toThrow(/id/);
  });

  test("the interpreter set stays closed", () => {
    expect(() =>
      parseRunnerRequest(
        requestFrame({ request: validRunParams({ interpreter: "ruby" }) }),
      ),
    ).toThrow(/interpreter/);
    for (const ok of ["python", "bash", "node"]) {
      expect(
        parseRunnerRequest(
          requestFrame({ request: validRunParams({ interpreter: ok }) }),
        ).t,
      ).toBe("run");
    }
  });

  test("limits above the runner's own ceiling are refused", () => {
    // The client's configuration is not authority here: the runner's maxima
    // are the second, independent clamp (WS08-T07).
    const over = {
      ...DEFAULT_SANDBOX_LIMITS,
      memoryMb: DEFAULT_RUNNER_LIMIT_MAXIMA.memoryMb + 1,
    };
    expect(() =>
      parseRunnerRequest(requestFrame({ request: validRunParams({ limits: over }) })),
    ).toThrow(/limits\.memoryMb/);
    const tight = { ...DEFAULT_RUNNER_LIMIT_MAXIMA, timeoutMs: 5_000 };
    expect(() =>
      parseRunnerRequest(
        requestFrame({
          request: validRunParams({
            limits: { ...DEFAULT_SANDBOX_LIMITS, timeoutMs: 60_000 },
          }),
        }),
        tight,
      ),
    ).toThrow(/limits\.timeoutMs/);
    // Within the tightened maxima it passes.
    expect(
      parseRunnerRequest(
        requestFrame({
          request: validRunParams({
            limits: { ...DEFAULT_SANDBOX_LIMITS, timeoutMs: 4_000 },
          }),
        }),
        tight,
      ).t,
    ).toBe("run");
  });

  test("non-finite limits are refused", () => {
    const bad = { ...DEFAULT_SANDBOX_LIMITS, cpus: "1" };
    expect(() =>
      parseRunnerRequest(requestFrame({ request: validRunParams({ limits: bad }) })),
    ).toThrow(/limits\.cpus/);
  });

  test("path escapes are refused lexically", () => {
    expect(() =>
      parseRunnerRequest(
        requestFrame({
          request: validRunParams({ relativeScriptPath: "../secret/run.py" }),
        }),
      ),
    ).toThrow(/relativeScriptPath/);
    expect(() =>
      parseRunnerRequest(
        requestFrame({
          request: validRunParams({ relativeScriptPath: "/etc/passwd" }),
        }),
      ),
    ).toThrow(/relativeScriptPath/);
    expect(() =>
      parseRunnerRequest(
        requestFrame({
          request: validRunParams({ relativeScriptPath: "a/../../b.py" }),
        }),
      ),
    ).toThrow(/relativeScriptPath/);
    expect(() =>
      parseRunnerRequest(
        requestFrame({ request: validRunParams({ workspacePath: "relative/x" }) }),
      ),
    ).toThrow(/workspacePath/);
  });

  test("NUL bytes in paths and args are refused", () => {
    expect(() =>
      parseRunnerRequest(
        requestFrame({
          request: validRunParams({ relativeScriptPath: "a\0b.py" }),
        }),
      ),
    ).toThrow(/relativeScriptPath/);
    expect(() =>
      parseRunnerRequest(
        requestFrame({ request: validRunParams({ args: ["--x\0y"] }) }),
      ),
    ).toThrow(/args/);
  });

  test("network is the closed two-value set", () => {
    expect(() =>
      parseRunnerRequest(requestFrame({ request: validRunParams({ network: "host" }) })),
    ).toThrow(/network/);
  });

  test("run_rpc_frame lines may not smuggle newlines", () => {
    expect(() =>
      parseRunnerRequest('{"t":"run_rpc_frame","id":1,"line":"a\\nb"}'),
    ).toThrow(/line/);
    expect(parseRunnerRequest('{"t":"run_rpc_frame","id":1,"line":"a b"}')).toEqual({
      t: "run_rpc_frame",
      id: 1,
      line: "a b",
    });
  });

  test("auth frames need a string token", () => {
    expect(parseRunnerRequest('{"t":"auth","token":"t"}')).toEqual({
      t: "auth",
      token: "t",
    });
    expect(() => parseRunnerRequest('{"t":"auth"}')).toThrow(/token/);
  });
});

describe("parseRunnerResult", () => {
  const okResult = {
    status: "completed" as const,
    exitCode: 0,
    stdout: "hi",
    stderr: "",
    truncated: false,
    durationMs: 12,
    summary: "ok",
  };

  test("accepts a known result and keeps exitCode", () => {
    expect(parseRunnerResult(okResult)).toEqual(okResult);
  });

  test("an unknown status never reaches the renderer", () => {
    expect(() => parseRunnerResult({ ...okResult, status: "exploded" })).toThrow(
      /result\.status/,
    );
  });

  test("missing or mistyped fields are refused", () => {
    expect(() => parseRunnerResult({ ...okResult, truncated: "yes" })).toThrow(
      /truncated/,
    );
    expect(() => parseRunnerResult({ ...okResult, durationMs: NaN })).toThrow(
      /durationMs/,
    );
    expect(() => parseRunnerResult({ ...okResult, exitCode: 1.5 })).toThrow(
      /exitCode/,
    );
    expect(parseRunnerResult({ ...okResult, exitCode: undefined }).exitCode).toBeUndefined();
  });
});
