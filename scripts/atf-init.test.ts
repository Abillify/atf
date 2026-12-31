// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
import { describe, expect, test } from "bun:test";
import { createPrivateKey } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseManifest, parseYamlSubset } from "../packages/deployment-manifest/src/index.ts";
import {
  buildInitPlan,
  DEFAULTS,
  EXIT_OK,
  EXIT_USAGE,
  type InitAnswers,
  localManifest,
  main,
  parseArgs,
  validateAnswers,
} from "./atf-init.ts";

const answers = (over: Partial<InitAnswers> = {}): InitAnswers => ({
  ...DEFAULTS,
  publicUrl: "https://atf.example.com",
  oidcIssuer: "https://id.example.com/realms/atf",
  providerUrl: "https://llm.example.com/v1",
  embedUrl: "https://embed.example.com",
  visionUrl: "https://llm.example.com/v1",
  visionModel: "vision-model",
  ...over,
});

const flags = [
  "--non-interactive",
  "--public-url", "https://atf.example.com",
  "--oidc-issuer", "https://id.example.com/realms/atf",
  "--provider-url", "https://llm.example.com/v1",
  "--embed-url", "https://embed.example.com",
  "--vision-url", "https://llm.example.com/v1",
  "--vision-model", "vision-model",
];

describe("atf-init plan", () => {
  const plan = buildInitPlan(answers());
  const file = (p: string) => plan.find((f) => f.path === p);

  test("the manifest validates and carries no secret value", () => {
    const yaml = file("atf.yaml")?.content ?? "";
    expect(() => parseManifest(parseYamlSubset(yaml))).not.toThrow();
    for (const f of plan.filter((x) => x.secret && x.path.startsWith("secrets/"))) {
      expect(yaml).not.toContain(f.content.trim().slice(0, 40));
    }
    expect(yaml).toContain("file:/run/secrets/atf/evidence-signing-key.pem");
  });

  test("signing keys are Ed25519 PKCS8 and unique", () => {
    const keys = ["evidence", "receipt", "transaction"].map((k) => file(`secrets/${k}-signing-key.pem`)?.content ?? "");
    for (const pem of keys) expect(createPrivateKey(pem).asymmetricKeyType).toBe("ed25519");
    expect(new Set(keys).size).toBe(3);
  });

  test("rendered env files use *_FILE pointers, never raw database URLs", () => {
    for (const f of plan.filter((x) => x.path.startsWith("rendered/"))) {
      expect(f.content).not.toMatch(/postgres:\/\/[^\s]*:[^\s]*@/);
      expect(f.content).not.toContain("BEGIN PRIVATE KEY");
    }
    expect(file("rendered/env/runtime.env")?.content).toContain("TRANSACTION_SIGNING_KEY_FILE=/run/secrets/atf/transaction-signing-key.pem");
    expect(file("rendered/env/control.env")?.content).toContain("CONTROL_SESSION_MODE=bff");
    expect(file("rendered/env/search.env")?.content).toContain("OPERATOR_READ_ENABLED=false");
    expect(file("rendered/env/extract.env")?.content).toContain("OPERATOR_READ_ENABLED=false");
    expect(file("rendered/env/runtime.env")?.content).not.toContain("KNOWLEDGE_SEARCH_URL");
  });

  test("targets select the rendered fragments", () => {
    expect(buildInitPlan(answers({ target: "compose" })).some((f) => f.path.startsWith("rendered/helm/"))).toBe(false);
    expect(buildInitPlan(answers({ target: "helm" })).some((f) => f.path.startsWith("rendered/compose/"))).toBe(false);
  });

  test("db-roles.sql sets a password for every least-privilege role and is a secret", () => {
    const sql = file("db-roles.sql");
    expect(sql?.secret).toBe(true);
    for (const role of ["aiperator_app", "atf_search_app", "atf_extract_app"]) {
      expect(sql?.content).toMatch(new RegExp(`ALTER ROLE ${role} WITH LOGIN PASSWORD '`));
    }
  });

  test("localManifest rewrites only secret references", () => {
    const out = localManifest("a: file:/run/secrets/atf/x\nb: /run/secrets/other", "/run/secrets/atf", "/tmp/s/");
    expect(out).toBe("a: file:/tmp/s/x\nb: /run/secrets/other");
  });
});

describe("atf-init validation", () => {
  test("production needs https", () => {
    expect(validateAnswers(answers({ publicUrl: "http://atf.example.com" })).join()).toContain("https");
    expect(validateAnswers(answers({ profile: "dev", publicUrl: "http://localhost:3000" }))).toEqual([]);
  });
  test("multi tenancy needs tenants", () => {
    expect(validateAnswers(answers({ tenancy: "multi" })).join()).toContain("--tenants");
    expect(validateAnswers(answers({ tenancy: "multi", tenants: ["acme"] }))).toEqual([]);
  });
  test("unknown flags are usage errors", () => {
    expect(() => parseArgs(["--nope"])).toThrow();
  });
});

describe("atf-init CLI", () => {
  test("writes the plan with secret permissions and passes atf-doctor", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-init-test-"));
    try {
      const out = join(dir, "out");
      const code = await main([...flags, "--out", out]);
      expect(code).toBe(EXIT_OK);
      expect(statSync(join(out, "secrets")).mode & 0o777).toBe(0o700);
      expect(statSync(join(out, "secrets", "transaction-signing-key.pem")).mode & 0o777).toBe(0o600);
      expect(statSync(join(out, "db-roles.sql")).mode & 0o777).toBe(0o600);
      expect(readFileSync(join(out, "NEXT-STEPS.md"), "utf8")).toContain("Identity provider");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  test("refuses a non-empty output directory without --force", async () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-init-test-"));
    try {
      writeFileSync(join(dir, "keep.txt"), "x");
      expect(await main([...flags, "--out", dir, "--skip-doctor"])).toBe(EXIT_USAGE);
      expect(readFileSync(join(dir, "keep.txt"), "utf8")).toBe("x");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a missing required answer is a usage error in non-interactive mode", async () => {
    expect(await main(["--non-interactive", "--out", join(tmpdir(), "never")])).toBe(EXIT_USAGE);
  });
});
