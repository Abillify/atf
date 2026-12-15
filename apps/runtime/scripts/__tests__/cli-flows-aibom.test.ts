// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * `cli.ts flows aibom`: builds the CycloneDX 1.6 AI-BOM of a flow revision
 * from a flows directory (ADR-0069, WS14-T09). The CLI runs as a child
 * process; no server is involved, so a synchronous-style spawn suffices.
 */
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomBytes } from "node:crypto";
import {
  aibomContentDigest,
  FlowAibomSchema,
  verifyFlowAibomSignature,
} from "../../src/compliance/aibom.js";
import { approverRulesDigest } from "../../src/graph/approval-rule-scan.js";
import { parseEvidenceSigningKey } from "../../src/observability/evidence-key.js";

const cli = join(import.meta.dir, "..", "cli.ts");

async function runCli(...argv: string[]) {
  const proc = Bun.spawn(["bun", "run", cli, ...argv], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { stdout, stderr, exitCode };
}

const aibom = (...args: string[]) => runCli("flows", "aibom", ...args);
const aibomTopLevel = (...args: string[]) => runCli("aibom", ...args);

const FLOW = [
  "id: demo",
  "name: Demo",
  "metadata:",
  "  version: 1.0.0",
  "nodes:",
  "  - id: answer",
  "    type: llm",
  "    llm: { provider: openai, model: gpt-4o-mini }",
  "    systemPrompt: '#[[file:prompts/answer.md]]'",
  "  - id: search",
  "    type: retrieval",
  "    config: { collection: kb-example }",
  "edges: []",
  "",
].join("\n");

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "aibom-cli-"));
  writeFileSync(join(dir, "demo.yaml"), FLOW, "utf8");
  mkdirSync(join(dir, "prompts"), { recursive: true });
  writeFileSync(join(dir, "prompts", "answer.md"), "Answer briefly.\n", "utf8");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("cli flows aibom", () => {
  test("prints a CycloneDX 1.6 AI-BOM for the flow", async () => {
    const { stdout, stderr, exitCode } = await aibom("demo", "--flows-dir", dir);
    expect(exitCode).toBe(0);
    expect(stderr).toContain("content digest sha256:");
    const doc = JSON.parse(stdout) as Record<string, unknown>;
    expect(FlowAibomSchema.safeParse(doc).success).toBe(true);
    expect(doc["bomFormat"]).toBe("CycloneDX");
    const components = doc["components"] as Array<Record<string, unknown>>;
    expect(
      components.some((c) => (c["bom-ref"] as string) === "atf:collection:kb-example"),
    ).toBe(true);
    const prompt = components.find((c) => (c["bom-ref"] as string) === "atf:prompt:answer");
    if (prompt === undefined) throw new Error("the prompt component is missing");
    expect(
      (prompt.properties as Array<{ name: string; value: string }>).find(
        (p) => p.name === "atf:prompt_file",
      )?.value,
    ).toBe("prompts/answer.md");
  });

  test("--out writes the document and --signing-key-file signs it", async () => {
    const keyFile = join(dir, "ed.key");
    writeFileSync(keyFile, Buffer.from(randomBytes(32)).toString("base64"), "utf8");
    const outFile = join(dir, "demo.aibom.json");
    const { exitCode, stdout } = await aibom(
      "demo",
      "--flows-dir",
      dir,
      "--signing-key-file",
      keyFile,
      "--out",
      outFile,
    );
    expect(exitCode).toBe(0);
    expect(stdout.trim()).toBe(""); // --out suppresses the document on stdout
    const doc = JSON.parse(readFileSync(outFile, "utf8")) as Record<string, unknown>;
    expect(FlowAibomSchema.safeParse(doc).success).toBe(true);
    const signature = doc["signature"] as { algorithm: string; value: string };
    expect(signature.algorithm).toBe("Ed25519");
    const key = parseEvidenceSigningKey(readFileSync(keyFile, "utf8").trim());
    if (key === undefined) throw new Error("the test signing key failed to parse");
    expect(verifyFlowAibomSignature(doc, key.publicKeyRaw)).toBe(true);
    expect(aibomContentDigest(doc)).toMatch(/^sha256:[0-9a-f]{64}$/);
  });

  test("the top-level form `aibom <flowId>` is the same command", async () => {
    const nested = await aibom("demo", "--flows-dir", dir);
    const topLevel = await aibomTopLevel("demo", "--flows-dir", dir);
    expect(topLevel.exitCode).toBe(0);
    // The two invocations build the same document; only the generation
    // timestamp may differ, so the stable content digest is compared.
    expect(aibomContentDigest(JSON.parse(topLevel.stdout))).toBe(
      aibomContentDigest(JSON.parse(nested.stdout)),
    );
  });

  test("an unreadable signing key fails with exit 1", async () => {
    const { stderr, exitCode } = await aibom(
      "demo",
      "--flows-dir",
      dir,
      "--signing-key-file",
      join(dir, "missing.key"),
    );
    expect(exitCode).toBe(1);
    expect(stderr).toContain("signing key");
  });

  test("an unknown flow id fails with exit 1", async () => {
    const { stderr, exitCode } = await aibom("nope", "--flows-dir", dir);
    expect(exitCode).toBe(1);
    expect(stderr).toContain("not found");
  });

  test("a missing --flows-dir fails with exit 1", async () => {
    const { stderr, exitCode } = await aibom("demo");
    expect(exitCode).toBe(1);
    expect(stderr).toContain("--flows-dir");
  });

  test("approver-rules digests the WS-05 identity view of the directory (WS14-T07)", async () => {
    writeFileSync(
      join(dir, "tool-authz.json"),
      JSON.stringify({
        rules: [
          {
            id: "gate-refund",
            tool: "billing/refund",
            action: "allow",
            approval: { approvers: "other", scope: "finance" },
          },
        ],
      }),
      "utf8",
    );
    const { stdout, exitCode } = await aibom("demo", "--flows-dir", dir);
    expect(exitCode).toBe(0);
    const doc = JSON.parse(stdout) as Record<string, unknown>;
    const components = doc["components"] as Array<Record<string, unknown>>;
    const approver = components.find(
      (c) => c["bom-ref"] === "atf:policy:approver-rules",
    );
    if (approver === undefined) throw new Error("the approver-rules component is missing");
    // The digest is the WS-05 effective resolution over the directory — the
    // same view the server's monitoring report and receipt binding fold from
    // flows + global list + tool-authz rules + service default.
    const expected = approverRulesDigest({
      flows: [{ id: "demo", nodes: [] }],
      globalPatterns: [],
      toolAuthzRules: [
        {
          ruleId: "gate-refund",
          tool: "billing/refund",
          approval: { approvers: "other", scope: "finance" },
        },
      ],
      serviceDefault: { approvers: "self" },
    });
    expect(
      (approver.hashes as Array<{ content: string }>)[0]?.content,
    ).toBe(expected);
  });

  test("a broken tool-authz.json keeps approver-rules unresolved (fail closed)", async () => {
    writeFileSync(join(dir, "tool-authz.json"), "{ not json", "utf8");
    const { stdout, stderr, exitCode } = await aibom("demo", "--flows-dir", dir);
    expect(exitCode).toBe(0);
    expect(stderr).toContain("tool-authz.json unreadable");
    const doc = JSON.parse(stdout) as Record<string, unknown>;
    const components = doc["components"] as Array<Record<string, unknown>>;
    const approver = components.find(
      (c) => c["bom-ref"] === "atf:policy:approver-rules",
    );
    if (approver === undefined) throw new Error("the approver-rules component is missing");
    expect(approver["hashes"]).toBeUndefined();
    expect(
      (approver.properties as Array<{ name: string; value: string }>).find(
        (p) => p.name === "atf:digest",
      )?.value,
    ).toBe("unresolved");
  });
});
