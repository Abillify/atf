// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Fuzz / property tests for the frame parsers (WS08-T18).
 *
 * The invariant under test is the one both sandbox paths rest on: the parsers
 * turn untrusted output into control, so arbitrary bytes must never become a
 * tool call or an execution request. "Never" here means: whenever a parse
 * *does* produce a call or a request, the input provably had the exact
 * well-formed shape — random input cannot stumble into one, and it can never
 * crash the parser either (a throw other than the protocol error would take
 * the host down instead of the peer).
 */
import { describe, expect, test } from "bun:test";
import fc from "fast-check";
import { parseProgramFrame, MAX_FRAME_BYTES } from "../tool-program.js";
import {
  DEFAULT_RUNNER_LIMIT_MAXIMA,
  parseRunnerRequest,
  RunnerFrameDecoder,
  RunnerProtocolError,
} from "../runner-protocol.js";

/** The exact shape a `call` frame requires — the fuzz oracle. */
function isWellFormedCallObject(line: string): boolean {
  let parsed: unknown;
  try {
    parsed = JSON.parse(line.trim());
  } catch {
    return false;
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return false;
  }
  const o = parsed as Record<string, unknown>;
  if (o.result !== undefined || o.error !== undefined) return false;
  return (
    Number.isSafeInteger(o.id) &&
    (o.id as number) >= 1 &&
    typeof o.call === "string" &&
    o.call.length > 0 &&
    o.call.length <= 512 &&
    (o.args === undefined ||
      (typeof o.args === "object" && o.args !== null && !Array.isArray(o.args)))
  );
}

describe("parseProgramFrame (property, WS08-T18)", () => {
  test("arbitrary text never parses as a call frame unless it is exactly well-formed", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 4_000 }), (line) => {
        let frame: ReturnType<typeof parseProgramFrame>;
        try {
          frame = parseProgramFrame(line);
        } catch (err) {
          // The parser itself must never throw on hostile input.
          throw new Error(`parseProgramFrame threw on input: ${String(err)}`);
        }
        if (frame.kind === "call") {
          expect(isWellFormedCallObject(line)).toBe(true);
        }
      }),
      { numRuns: 2_000 },
    );
  });

  test("random bytes, however decoded, never yield a call frame", () => {
    fc.assert(
      fc.property(
        fc.uint8Array({ minLength: 1, maxLength: 2_000 }),
        (bytes) => {
          // Both decodings a hostile peer could aim at: UTF-8 and latin-1.
          for (const line of [
            Buffer.from(bytes).toString("utf8"),
            Buffer.from(bytes).toString("latin1"),
          ]) {
            const frame = parseProgramFrame(line);
            if (frame.kind === "call") {
              expect(isWellFormedCallObject(line)).toBe(true);
            }
          }
        },
      ),
      { numRuns: 2_000 },
    );
  });

  test("objects that miss the call shape are never calls", () => {
    fc.assert(
      fc.property(
        fc.dictionary(fc.string(), fc.jsonValue()),
        (obj) => {
          const o = obj as Record<string, unknown>;
          const exactCallShape =
            Number.isSafeInteger(o.id) &&
            (o.id as number) >= 1 &&
            typeof o.call === "string" &&
            o.call.length > 0 &&
            o.call.length <= 512 &&
            o.result === undefined &&
            o.error === undefined &&
            (o.args === undefined ||
              (typeof o.args === "object" &&
                o.args !== null &&
                !Array.isArray(o.args)));
          const frame = parseProgramFrame(JSON.stringify(o));
          if (!exactCallShape) expect(frame.kind).not.toBe("call");
        },
      ),
      { numRuns: 2_000 },
    );
  });

  test("truncating a valid call frame never yields a call", () => {
    const full = JSON.stringify({ id: 1, call: "demo/greet", args: { a: 1 } });
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: full.length - 1 }),
        (cut) => {
          // Any strict prefix is either invalid JSON (→ log) or a partial
          // object (→ invalid); neither may be a call.
          expect(parseProgramFrame(full.slice(0, cut)).kind).not.toBe("call");
        },
      ),
      { numRuns: 200 },
    );
  });

  test("oversized lines are rejected before parsing", () => {
    fc.assert(
      fc.property(
        fc.string({ minLength: MAX_FRAME_BYTES + 1, maxLength: MAX_FRAME_BYTES + 50 }),
        (line) => {
          expect(parseProgramFrame(line)).toEqual({
            kind: "invalid",
            reason: `a frame exceeds the ${MAX_FRAME_BYTES}-byte frame limit`,
          });
        },
      ),
      // Each run builds a >1 MB string; the check itself is O(1), so a few
      // runs cover the branch without dominating the suite.
      { numRuns: 5 },
    );
  });
});

describe("RunnerFrameDecoder + parseRunnerRequest (property, WS08-T18)", () => {
  test("arbitrary bytes never become an execution request", () => {
    fc.assert(
      fc.property(
        fc.array(fc.uint8Array({ minLength: 1, maxLength: 500 }), {
          minLength: 1,
          maxLength: 8,
        }),
        (chunks) => {
          const decoder = new RunnerFrameDecoder(4_096);
          let lines: string[];
          try {
            lines = chunks.flatMap((c) => decoder.push(Buffer.from(c)));
          } catch (err) {
            // The only acceptable failure mode of the decoder.
            expect(err).toBeInstanceOf(RunnerProtocolError);
            return;
          }
          for (const line of lines) {
            // Framing guarantee: no returned line exceeds the ceiling.
            expect(Buffer.byteLength(line, "utf8")).toBeLessThanOrEqual(4_096);
            let request: unknown;
            try {
              request = parseRunnerRequest(line, DEFAULT_RUNNER_LIMIT_MAXIMA);
            } catch (err) {
              expect(err).toBeInstanceOf(RunnerProtocolError);
              continue;
            }
            // A request from random bytes is only possible if the bytes were
            // exactly a valid JSON request — prove the precondition held.
            expect(() => JSON.parse(line)).not.toThrow();
            const t = (request as { t: string }).t;
            expect([
              "auth",
              "run",
              "run_rpc_open",
              "run_rpc_frame",
              "run_rpc_close",
              "run_rpc_kill",
              "probe",
              "probe_runtimes",
            ]).toContain(t);
          }
        },
      ),
      { numRuns: 2_000 },
    );
  });

  test("random JSON objects are never valid run requests", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string(), fc.jsonValue()), (obj) => {
        const o = obj as Record<string, unknown>;
        // The minimum a `run` request needs before deep validation even starts.
        const couldBeRun =
          o.t === "run" && Number.isInteger(o.id) && typeof o.request === "object";
        let parsed = true;
        try {
          parseRunnerRequest(JSON.stringify(o), DEFAULT_RUNNER_LIMIT_MAXIMA);
        } catch (err) {
          expect(err).toBeInstanceOf(RunnerProtocolError);
          parsed = false;
        }
        if (!couldBeRun) expect(parsed).toBe(false);
      }),
      { numRuns: 2_000 },
    );
  });
});
