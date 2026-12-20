// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for `flows prove-flow` (WS23-T08, ADR 0077): the CLI contract —
 * exit 0 = holds, 1 = violated, 2 = input error — plus the proof document
 * (fail-safe assumptions, witness), --out, and --signing-key-file.
 * Every flow is synthetic (`crm`, `example.test`).
 */

import { describe, expect, it, beforeEach, afterEach } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  ifcProofContentDigest,
  verifyIfcProofSignature,
} from "../../src/compliance/ifc/sign.js";
import type { IfcProof } from "../../src/compliance/ifc/analyze.js";
import { parseEvidenceSigningKey } from "../../src/observability/evidence-key.js";

const cli = join(import.meta.dir, "..", "cli.ts");

async function runCli(
  ...argv: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  return runCliWithEnv({}, ...argv);
}

async function runCliWithEnv(
  env: Record<string, string>,
  ...argv: string[]
): Promise<{ stdout: string; stderr: string; exitCode: number }> {
  const proc = Bun.spawn(["bun", "run", cli, ...argv], {
    env: { ...process.env, DEFAULT_LLM: "", FALLBACK_LLM: "", FALLBACK_CHAIN: "", ...env },
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = await new Response(proc.stdout).text();
  const stderr = await new Response(proc.stderr).text();
  const exitCode = await proc.exited;
  return { stdout, stderr, exitCode };
}

let flowsDir: string;

beforeEach(() => {
  flowsDir = mkdtempSync(join(tmpdir(), "atf-prove-flow-cli-"));
});

afterEach(() => {
  rmSync(flowsDir, { recursive: true, force: true });
});

/** personal data reaching an ungated write tool via an llm node. */
const FLOW = [
  "id: prove-me",
  "name: Prove me",
  "metadata:",
  "  version: 1.0.0",
  "dataClasses: [personal]",
  "nodes:",
  "  - id: answer",
  "    type: llm",
  "    llm:",
  "      provider: ollama",
  "      model: llama3",
  "    tools:",
  "      - crm/update",
  "edges: []",
  "",
].join("\n");

function writeFlow(name = "prove-me.yaml", content: string = FLOW): void {
  writeFileSync(join(flowsDir, name), content);
}

describe("flows prove-flow: input errors (exit 2)", () => {
  it("rejects a missing flow id", async () => {
    const { exitCode } = await runCli("flows", "prove-flow");
    expect(exitCode).toBe(2);
  });

  it("rejects an unknown flow", async () => {
    const { exitCode } = await runCli("flows", "prove-flow", "nope", "--flows-dir", flowsDir);
    expect(exitCode).toBe(2);
  });

  it("rejects a missing --policy file", async () => {
    writeFlow();
    const { exitCode } = await runCli(
      "flows", "prove-flow", "prove-me",
      "--flows-dir", flowsDir,
      "--policy", join(flowsDir, "missing-policy.yaml"),
    );
    expect(exitCode).toBe(2);
  });

  it("rejects an empty signing key", async () => {
    writeFlow();
    const keyFile = join(flowsDir, "empty.key");
    writeFileSync(keyFile, "");
    const { exitCode } = await runCli(
      "flows", "prove-flow", "prove-me",
      "--flows-dir", flowsDir,
      "--signing-key-file", keyFile,
    );
    expect(exitCode).toBe(2);
  });
});

describe("flows prove-flow: verdicts", () => {
  it("exits 1 on a violation, with the witness and the fail-safe assumption in the document", async () => {
    writeFlow();
    const { stdout, stderr, exitCode } = await runCli(
      "flows", "prove-flow", "prove-me", "--flows-dir", flowsDir,
    );
    expect(exitCode).toBe(1);
    const proof = JSON.parse(stdout) as IfcProof;
    expect(proof.schema).toBe("atf.ifc-proof/1");
    expect(proof.verdict).toBe("violated");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.status).toBe("violated");
    expect(sink?.reachingClasses).toEqual(["personal"]);
    expect(sink?.witness !== undefined).toBe(true);
    expect(sink?.witness?.length).toBeGreaterThan(0);
    expect(
      proof.assumptions.some((a) =>
        a.includes("crm/update is not in the tool inventory"),
      ),
    ).toBe(true);
    // Human-readable summary on stderr, pointing at the violating sink.
    expect(stderr).toContain("crm/update");
  });

  it("exits 0 when the global gating list releases the tool", async () => {
    writeFlow();
    const { stdout, exitCode } = await runCli(
      "flows", "prove-flow", "prove-me",
      "--flows-dir", flowsDir,
      "--approval-require-tools", "crm/update",
    );
    expect(exitCode).toBe(0);
    const proof = JSON.parse(stdout) as IfcProof;
    expect(proof.verdict).toBe("holds");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.status).toBe("declassified");
    expect(sink?.declassifiedBy?.ref).toBe("approval-rule:global:crm/update");
  });

  it("exits 0 when a compliance policy approvalRule releases the tool", async () => {
    writeFlow();
    const policyFile = join(flowsDir, "pol.yaml");
    writeFileSync(
      policyFile,
      [
        'version: "1"',
        "failClosed: true",
        "approvalRules:",
        "  - toolPatterns: [crm/update]",
        "",
      ].join("\n"),
    );
    const { stdout, exitCode } = await runCli(
      "flows", "prove-flow", "prove-me",
      "--flows-dir", flowsDir,
      "--policy", policyFile,
    );
    expect(exitCode).toBe(0);
    const proof = JSON.parse(stdout) as IfcProof;
    expect(proof.verdict).toBe("holds");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.declassifiedBy?.ref).toContain("approval-rule:policy:");
  });

  it("exits 0 when the tool inventory says the tool is read-only", async () => {
    writeFlow();
    const toolsFile = join(flowsDir, "tools.json");
    writeFileSync(
      toolsFile,
      JSON.stringify({
        tools: [{ id: "crm/update", annotations: { readOnlyHint: true } }],
      }),
    );
    const { stdout, exitCode } = await runCli(
      "flows", "prove-flow", "prove-me",
      "--flows-dir", flowsDir,
      "--tools", toolsFile,
    );
    expect(exitCode).toBe(0);
    const proof = JSON.parse(stdout) as IfcProof;
    expect(proof.verdict).toBe("holds");
    const sink = proof.sinks.find((s) => s.sink.kind === "tool");
    expect(sink?.status).toBe("allowed");
  });
});

describe("flows prove-flow: --out and --signing-key-file", () => {
  it("writes the proof to --out and signs it when a key is given", async () => {
    writeFlow();
    const keyBase64 = randomBytes(32).toString("base64");
    const keyFile = join(flowsDir, "signing.key");
    writeFileSync(keyFile, keyBase64);
    const outFile = join(flowsDir, "out", "proof.json");
    const { stdout, exitCode } = await runCli(
      "flows", "prove-flow", "prove-me",
      "--flows-dir", flowsDir,
      "--approval-require-tools", "crm/update",
      "--signing-key-file", keyFile,
      "--out", outFile,
    );
    expect(exitCode).toBe(0);
    expect(stdout).toBe("");
    expect(existsSync(outFile)).toBe(true);
    const proof = JSON.parse(readFileSync(outFile, "utf8")) as IfcProof;
    expect(proof.verdict).toBe("holds");
    expect(proof.signature?.alg).toBe("EdDSA");
    const signingKey = parseEvidenceSigningKey(keyBase64);
    if (signingKey === undefined) throw new Error("signing key did not parse");
    expect(verifyIfcProofSignature(proof, signingKey.publicKeyRaw)).toBe(true);
    // The content digest is computed over the document (WS23-T07): stable
    // across parses and independent of the signature.
    expect(ifcProofContentDigest(proof)).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(ifcProofContentDigest(JSON.parse(readFileSync(outFile, "utf8")))).toBe(
      ifcProofContentDigest(proof),
    );
  });
});

describe("flows prove-flow: models of the deployment", () => {
  const NO_MODEL = [
    "id: prove-me",
    "name: Prove me",
    "dataClasses: [confidential]",
    "nodes:",
    "  - id: answer",
    "    type: llm",
    "edges: []",
    "",
  ].join("\n");
  const CLOUD = '{"provider":"openai","model":"gpt"}';
  const LOCAL = '{"provider":"ollama","model":"local"}';

  function setup(): string {
    writeFlow("prove-me.yaml", NO_MODEL);
    const policy = join(flowsDir, "..", `${basename(flowsDir)}-policy.yaml`);
    writeFileSync(
      policy,
      'version: "1"\ndataRules:\n  - dataClass: confidential\n    allowedProviders:\n      - provider: ollama\n',
    );
    return policy;
  }

  async function verdict(env: Record<string, string>): Promise<{ code: number; refs: string[] }> {
    const policy = setup();
    try {
      const { stdout, exitCode } = await runCliWithEnv(
        env, "flows", "prove-flow", "prove-me", "--flows-dir", flowsDir, "--policy", policy,
      );
      const refs = exitCode === 2
        ? []
        : (JSON.parse(stdout) as IfcProof).sinks
            .filter((s) => s.status === "violated")
            .map((s) => s.sink.ref);
      return { code: exitCode, refs };
    } finally {
      rmSync(policy, { force: true });
    }
  }

  it("uses DEFAULT_LLM for a node without a model", async () => {
    expect(await verdict({ DEFAULT_LLM: CLOUD })).toEqual({ code: 1, refs: ["openai"] });
    expect(await verdict({ DEFAULT_LLM: LOCAL })).toEqual({ code: 0, refs: [] });
  }, 30_000);

  it("includes FALLBACK_LLM and FALLBACK_CHAIN", async () => {
    for (const env of [{ FALLBACK_LLM: CLOUD }, { FALLBACK_CHAIN: `[${CLOUD}]` }]) {
      expect(await verdict({ DEFAULT_LLM: LOCAL, ...env })).toEqual({ code: 1, refs: ["openai"] });
    }
  }, 30_000);

  it("rejects a malformed value instead of ignoring it", async () => {
    expect((await verdict({ DEFAULT_LLM: "{nope" })).code).toBe(2);
  }, 30_000);
});
