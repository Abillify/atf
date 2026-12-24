// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for src/config/index.ts — loadConfig() validation
 *
 * Feature: ai-agent-orchestration-platform, Property 24: Configuration validation for missing required fields
 * Validates: Requirements 10.5, 11.5
 *
 * Note: loadConfig() reads from process.env directly and calls process.exit(1)
 * on invalid configuration. Tests mock process.exit and process.stderr.write
 * to intercept these behaviors.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { loadConfig } from "../index.js";

// ---------------------------------------------------------------------------
// Env save/restore helpers
// ---------------------------------------------------------------------------

let savedEnv: NodeJS.ProcessEnv;
const TEST_FLOWS_DIR = "/tmp/aiperator-config-test-flows";

beforeEach(() => {
  // Deep-copy all env vars so we can fully restore them
  savedEnv = { ...process.env };

  // Remove all config-relevant vars before each test
  delete process.env.PORT;
  delete process.env.FLOWS_DIR;
  delete process.env.MONITORING_TRANSPORT;
  delete process.env.MCP_SCHEMA_COMPATIBILITY_MODE;
  delete process.env.LLM_STREAM_FALLBACK_POLICY;
  delete process.env.LLM_HTTP_KEEP_ALIVE;
  delete process.env.MCP_SERVERS;
  delete process.env.SERVICE_LINKS;
  delete process.env.PROVIDERS;
  delete process.env.DEFAULT_LLM;
  delete process.env.ATF_PRESET;
  delete process.env.PROFILE;
  delete process.env.AGENT_TRANSACTION_SECRET;
  delete process.env.AUTHN_MODE;
  delete process.env.BYOK_ENABLED;
  delete process.env.BYOK_MODE;
  delete process.env.EXECUTION_TIMEOUT_MS;
  delete process.env.MCP_TX_SECRET;
  delete process.env.MCP_TX_ACTOR_SECRET;
  delete process.env.APP_ENV;
  delete process.env.ATF_PROFILE;
  delete process.env.TRANSACTION_SIGNING_ALG;
  delete process.env.TRANSACTION_SIGNING_KEY;
  delete process.env.INPUT_GUARDRAIL_MODEL_FAIL_MODE;
  delete process.env.INPUT_GUARDRAIL_MAX_CHARS;
  delete process.env.TLS_CERT_FILE;
  delete process.env.TLS_KEY_FILE;
  delete process.env.TLS_CLIENT_CA_FILE;
  delete process.env.TLS_CLIENT_CERT_FILE;
  delete process.env.TLS_CLIENT_KEY_FILE;
  delete process.env.TLS_CA_FILE;
  delete process.env.TLS_ALLOWED_SPIFFE_IDS;
  // Keep configuration tests independent of the repository's flows/mcp.yaml.
  // The loader uses ./flows by default, which is intentionally populated in
  // production and would otherwise add real MCP servers to these env tests.
  process.env.FLOWS_DIR = TEST_FLOWS_DIR;
});

afterEach(() => {
  // Restore original env
  // First remove any keys that were added during the test
  for (const key of Object.keys(process.env)) {
    if (!(key in savedEnv)) {
      delete process.env[key];
    }
  }
  // Then restore the saved values
  Object.assign(process.env, savedEnv);
});

// ---------------------------------------------------------------------------
// Helpers to mock process.exit and process.stderr.write
// ---------------------------------------------------------------------------

/** Runs loadConfig() with mocked exit/stderr, expecting it to call exit(1). */
function expectConfigFailure(envOverrides?: Record<string, string>): {
  stderrOutput: string[];
} {
  if (envOverrides) {
    Object.assign(process.env, envOverrides);
  }

  const stderrOutput: string[] = [];
  let exitCode: number | undefined;

  const originalExit = process.exit.bind(process);
  const originalStderr = process.stderr.write.bind(process.stderr);

  (process as NodeJS.Process).exit = ((code?: number) => {
    exitCode = code;
    throw new Error(`process.exit(${code})`);
  }) as typeof process.exit;

  process.stderr.write = (chunk: unknown) => {
    stderrOutput.push(String(chunk));
    return true;
  };

  try {
    loadConfig();
    // If we get here, loadConfig() didn't call exit — unexpected
    throw new Error("loadConfig() did not call process.exit");
  } catch (err) {
    const msg = (err as Error).message;
    if (!msg.startsWith("process.exit(")) {
      throw err; // Re-throw unexpected errors
    }
  } finally {
    (process as NodeJS.Process).exit = originalExit;
    process.stderr.write = originalStderr;
  }

  expect(exitCode).toBe(1);
  return { stderrOutput };
}

/** Runs loadConfig() expecting success, returns the config. */
function expectConfigSuccess(envOverrides?: Record<string, string>) {
  if (envOverrides) {
    Object.assign(process.env, envOverrides);
  }
  return loadConfig();
}

// ---------------------------------------------------------------------------
// Unit Tests — valid configurations
// ---------------------------------------------------------------------------

describe("loadConfig() — valid configurations", () => {
  test("succeeds with empty env (all defaults)", () => {
    const config = expectConfigSuccess();
    expect(config.port).toBe(3000);
    expect(config.flowsDir).toBe(TEST_FLOWS_DIR);
    expect(config.monitoringTransport).toBe("sse");
    expect(config.mcpServers).toEqual([]);
    expect(config.mcpSchemaCompatibilityMode).toBe("report");
    expect(config.llmStreamFallbackPolicy).toBe("legacy");
    expect(config.defaultLlm).toBeUndefined();
    expect(config.executionTimeoutMs).toBe(120_000);
    expect(config.strictIdentityHeaders).toBe(false);
    expect(config.rateLimitPreAuthPerMinute).toBe(0);
    expect(config.rateLimitPostAuthPerMinute).toBe(0);
  });

  test("parses strict identity and additive rate-limit env values", () => {
    const config = expectConfigSuccess({
      STRICT_IDENTITY_HEADERS: "1",
      RATE_LIMIT_PRE_AUTH_PER_MINUTE: "17",
      RATE_LIMIT_POST_AUTH_PER_MINUTE: "23",
    });
    expect(config.strictIdentityHeaders).toBe(true);
    expect(config.rateLimitPreAuthPerMinute).toBe(17);
    expect(config.rateLimitPostAuthPerMinute).toBe(23);
  });

  // ADR-0047 §6: harness taint enforcement is opt-in.
  test("TAINT_AGENT_HARNESS defaults to off and parses on", () => {
    expect(expectConfigSuccess().taintAgentHarness).toBe("off");
    expect(expectConfigSuccess({ TAINT_AGENT_HARNESS: "on" }).taintAgentHarness).toBe("on");
    expect(expectConfigSuccess({ TAINT_AGENT_HARNESS: "off" }).taintAgentHarness).toBe("off");
  });

  // Requirement 7.9: API_KEY_PEPPER enables peppered HMAC-SHA-256 key hashing.
  test("API_KEY_PEPPER is undefined by default and passed through when set", () => {
    expect(expectConfigSuccess().apiKeyPepper).toBeUndefined();
    expect(
      expectConfigSuccess({ API_KEY_PEPPER: "s3cret-pepper" }).apiKeyPepper,
    ).toBe("s3cret-pepper");
    // Blank/whitespace counts as unset — the legacy SHA-256 form stays active.
    expect(
      expectConfigSuccess({ API_KEY_PEPPER: "   " }).apiKeyPepper,
    ).toBeUndefined();
  });

  // Requirement 7.11: asymmetric transaction-token signing configuration.
  test("TRANSACTION_SIGNING_ALG/KEY are parsed into the config (Req 7.11)", () => {
    expect(expectConfigSuccess().transactionSigningAlg).toBeUndefined();
    expect(expectConfigSuccess().transactionSigningKey).toBeUndefined();
    const config = expectConfigSuccess({
      TRANSACTION_SIGNING_ALG: "ES256",
      // Synthetic PEM, assembled so the public-tree scanner does not flag it.
      TRANSACTION_SIGNING_KEY: [
        "-----BEGIN",
        "PRIVATE KEY-----\nabc\n-----END",
      ].join(" "),
    });
    expect(config.transactionSigningAlg).toBe("ES256");
    expect(config.transactionSigningKey).toContain("BEGIN PRIVATE KEY");
    expect(
      expectConfigSuccess({ TRANSACTION_SIGNING_ALG: "EdDSA" })
        .transactionSigningAlg,
    ).toBe("EdDSA");
    // Blank PEM counts as unset.
    expect(
      expectConfigSuccess({ TRANSACTION_SIGNING_KEY: "   " })
        .transactionSigningKey,
    ).toBeUndefined();
  });

  test("invalid TRANSACTION_SIGNING_ALG is rejected at startup (Req 7.11)", () => {
    const { stderrOutput } = expectConfigFailure({
      TRANSACTION_SIGNING_ALG: "RS512",
    });
    expect(stderrOutput.join("\n")).toContain("TRANSACTION_SIGNING_ALG");
  });

  // Requirement 7.5: the input-guardrail fail mode defaults to `open` in
  // Development and `closed` in Production, with an explicit override.
  test("input guardrail fail mode defaults to open outside production", () => {
    expect(expectConfigSuccess().inputGuardrailModelFailMode).toBe("open");
    expect(
      expectConfigSuccess({ APP_ENV: "development" })
        .inputGuardrailModelFailMode,
    ).toBe("open");
  });

  test("input guardrail fail mode defaults to closed in production", () => {
    expect(
      expectConfigSuccess({ APP_ENV: "production" })
        .inputGuardrailModelFailMode,
    ).toBe("closed");
  });

  test("input guardrail fail mode explicit override wins over APP_ENV", () => {
    expect(
      expectConfigSuccess({
        APP_ENV: "production",
        INPUT_GUARDRAIL_MODEL_FAIL_MODE: "open",
      }).inputGuardrailModelFailMode,
    ).toBe("open");
    expect(
      expectConfigSuccess({
        APP_ENV: "development",
        INPUT_GUARDRAIL_MODEL_FAIL_MODE: "closed",
      }).inputGuardrailModelFailMode,
    ).toBe("closed");
  });

  test("rejects an invalid input guardrail fail mode", () => {
    const { stderrOutput } = expectConfigFailure({
      INPUT_GUARDRAIL_MODEL_FAIL_MODE: "lenient",
    });
    expect(stderrOutput.join("\n")).toContain(
      "INPUT_GUARDRAIL_MODEL_FAIL_MODE",
    );
  });

  // Requirement 12.4: migrations run at boot outside production by default;
  // production defaults to dedicated migration Jobs (`bun run migrate`).
  test("migrateOnStart defaults to true outside production", () => {
    expect(expectConfigSuccess().migrateOnStart).toBe(true);
    expect(expectConfigSuccess({ APP_ENV: "development" }).migrateOnStart).toBe(
      true,
    );
  });

  test("migrateOnStart defaults to false in production", () => {
    expect(expectConfigSuccess({ APP_ENV: "production" }).migrateOnStart).toBe(
      false,
    );
  });

  // Opt-in answer citation index: off unless CITATION_INDEX_ENABLED is true/1.
  test("citationIndexEnabled defaults to false and accepts true/1", () => {
    expect(expectConfigSuccess().citationIndexEnabled).toBe(false);
    expect(expectConfigSuccess({ CITATION_INDEX_ENABLED: "true" }).citationIndexEnabled).toBe(true);
    expect(expectConfigSuccess({ CITATION_INDEX_ENABLED: "1" }).citationIndexEnabled).toBe(true);
    expect(expectConfigSuccess({ CITATION_INDEX_ENABLED: "yes" }).citationIndexEnabled).toBe(false);
  });

  test("MIGRATE_ON_START explicit override wins over APP_ENV", () => {
    expect(
      expectConfigSuccess({ APP_ENV: "production", MIGRATE_ON_START: "true" })
        .migrateOnStart,
    ).toBe(true);
    expect(
      expectConfigSuccess({
        APP_ENV: "development",
        MIGRATE_ON_START: "false",
      }).migrateOnStart,
    ).toBe(false);
  });

  // Operational profile (ATF_PROFILE): platform-wide switch that overrides
  // APP_ENV; unknown values abort the start instead of silently turning the
  // production gates off.
  test("ATF_PROFILE overrides APP_ENV", () => {
    expect(
      expectConfigSuccess({
        ATF_PROFILE: "production",
        APP_ENV: "development",
      }).appEnv,
    ).toBe("production");
    expect(
      expectConfigSuccess({
        ATF_PROFILE: "development",
        APP_ENV: "production",
      }).appEnv,
    ).toBe("development");
  });

  test("ATF_PROFILE drives production-dependent defaults", () => {
    const cfg = expectConfigSuccess({
      ATF_PROFILE: "production",
      APP_ENV: "development",
    });
    expect(cfg.migrateOnStart).toBe(false);
    expect(cfg.inputGuardrailModelFailMode).toBe("closed");
  });

  test("an unknown ATF_PROFILE value aborts startup and names the variable", () => {
    const { stderrOutput } = expectConfigFailure({ ATF_PROFILE: "prod" });
    const output = stderrOutput.join("\n");
    expect(output).toContain("ATF_PROFILE");
    expect(output).toContain("prod");
  });

  test("an unknown APP_ENV value aborts startup instead of falling back", () => {
    const { stderrOutput } = expectConfigFailure({ APP_ENV: "productive" });
    const output = stderrOutput.join("\n");
    expect(output).toContain("APP_ENV");
    expect(output).toContain("productive");
  });

  test("staging is a valid profile (warn mode, not production)", () => {
    const cfg = expectConfigSuccess({ APP_ENV: "staging" });
    expect(cfg.appEnv).toBe("staging");
    // Warn-Modus: staging behandelt die Prod-Gates wie development.
    expect(cfg.migrateOnStart).toBe(true);
    expect(cfg.inputGuardrailModelFailMode).toBe("open");
  });

  test("ATF_PROFILE normalises case and whitespace", () => {
    expect(expectConfigSuccess({ ATF_PROFILE: "  PRODUCTION " }).appEnv).toBe(
      "production",
    );
  });

  // Requirement 7.6: classifier character budget for chunked classification.
  test("input guardrail max chars defaults to 8000 and parses overrides", () => {
    expect(expectConfigSuccess().inputGuardrailMaxChars).toBe(8000);
    expect(
      expectConfigSuccess({ INPUT_GUARDRAIL_MAX_CHARS: "12000" })
        .inputGuardrailMaxChars,
    ).toBe(12000);
  });

  test("parses strict MCP schema compatibility mode", () => {
    expect(
      expectConfigSuccess({ MCP_SCHEMA_COMPATIBILITY_MODE: "strict" })
        .mcpSchemaCompatibilityMode,
    ).toBe("strict");
  });

  test("parses every LLM stream fallback policy", () => {
    for (const policy of [
      "legacy",
      "report",
      "explicit",
      "disabled",
    ] as const) {
      expect(
        expectConfigSuccess({ LLM_STREAM_FALLBACK_POLICY: policy })
          .llmStreamFallbackPolicy,
      ).toBe(policy);
    }
  });

  test("LLM_HTTP_KEEP_ALIVE defaults to true and accepts false/0", () => {
    expect(expectConfigSuccess().llmHttpKeepAlive).toBe(true);
    expect(
      expectConfigSuccess({ LLM_HTTP_KEEP_ALIVE: "true" }).llmHttpKeepAlive,
    ).toBe(true);
    expect(
      expectConfigSuccess({ LLM_HTTP_KEEP_ALIVE: "false" }).llmHttpKeepAlive,
    ).toBe(false);
    expect(
      expectConfigSuccess({ LLM_HTTP_KEEP_ALIVE: "0" }).llmHttpKeepAlive,
    ).toBe(false);
  });
  test("rejects an invalid LLM stream fallback policy", () => {
    const { stderrOutput } = expectConfigFailure({
      LLM_STREAM_FALLBACK_POLICY: "permissive",
    });
    expect(stderrOutput.join("\n")).toContain("LLM_STREAM_FALLBACK_POLICY");
  });

  test("STRICT_IDENTITY_HEADERS keeps boolish false semantics", () => {
    expect(
      expectConfigSuccess({ STRICT_IDENTITY_HEADERS: "false" })
        .strictIdentityHeaders,
    ).toBe(false);
    expect(
      expectConfigSuccess({ STRICT_IDENTITY_HEADERS: "unexpected" })
        .strictIdentityHeaders,
    ).toBe(false);
  });

  test("rejects an invalid MCP schema compatibility mode", () => {
    const { stderrOutput } = expectConfigFailure({
      MCP_SCHEMA_COMPATIBILITY_MODE: "enforce",
    });
    expect(stderrOutput.join("\n")).toContain("MCP_SCHEMA_COMPATIBILITY_MODE");
  });

  test("accepts the bounded six-hour execution timeout", () => {
    const config = expectConfigSuccess({
      EXECUTION_TIMEOUT_MS: "21600000",
    });
    expect(config.executionTimeoutMs).toBe(21_600_000);
  });

  test("succeeds with PORT=8080", () => {
    const config = expectConfigSuccess({ PORT: "8080" });
    expect(config.port).toBe(8080);
  });

  test("succeeds with FLOWS_DIR=/custom/flows", () => {
    const config = expectConfigSuccess({ FLOWS_DIR: "/custom/flows" });
    expect(config.flowsDir).toBe("/custom/flows");
  });

  test("succeeds with MONITORING_TRANSPORT=sse", () => {
    const config = expectConfigSuccess({ MONITORING_TRANSPORT: "sse" });
    expect(config.monitoringTransport).toBe("sse");
  });

  test("succeeds with MONITORING_TRANSPORT=websocket", () => {
    const config = expectConfigSuccess({ MONITORING_TRANSPORT: "websocket" });
    expect(config.monitoringTransport).toBe("websocket");
  });

  test("succeeds with MCP_SERVERS as empty JSON array", () => {
    const config = expectConfigSuccess({ MCP_SERVERS: "[]" });
    expect(config.mcpServers).toEqual([]);
  });

  test("succeeds with valid MCP_SERVERS JSON", () => {
    const servers = JSON.stringify([
      { name: "my-mcp", url: "http://localhost:4000", transport: "http" },
    ]);
    const config = expectConfigSuccess({ MCP_SERVERS: servers });
    expect(config.mcpServers).toHaveLength(1);
    const server0 = config.mcpServers[0];
    if (server0 === undefined) throw new Error("expected an mcp server entry");
    expect(server0.name).toBe("my-mcp");
  });

  test("succeeds with SERVICE_LINKS as empty JSON array", () => {
    const config = expectConfigSuccess({ SERVICE_LINKS: "[]" });
    expect(config.serviceLinks).toEqual([]);
  });

  test("succeeds with valid SERVICE_LINKS JSON", () => {
    const links = JSON.stringify([
      { name: "Search", kind: "search", url: "https://search.example.com" },
      { name: "Gate", kind: "gate", url: "http://localhost:3003" },
    ]);
    const config = expectConfigSuccess({ SERVICE_LINKS: links });
    expect(config.serviceLinks).toHaveLength(2);
    expect(config.serviceLinks?.[0]?.name).toBe("Search");
    expect(config.serviceLinks?.[1]?.kind).toBe("gate");
  });

  test("rejects javascript: service links at startup", () => {
    const links = JSON.stringify([
      { name: "XSS", kind: "other", url: "javascript:alert(1)" },
    ]);
    const { stderrOutput } = expectConfigFailure({ SERVICE_LINKS: links });
    expect(stderrOutput.join("")).toContain("SERVICE_LINKS");
  });

  test("rejects data: service links at startup", () => {
    const links = JSON.stringify([
      { name: "Leak", kind: "other", url: "data:text/html,<script>" },
    ]);
    const { stderrOutput } = expectConfigFailure({ SERVICE_LINKS: links });
    expect(stderrOutput.join("")).toContain("SERVICE_LINKS");
  });

  test("rejects service links that carry credentials", () => {
    const links = JSON.stringify([
      { name: "Search", kind: "search", url: "https://ops:hunter2@search.example.com" },
    ]);
    const { stderrOutput } = expectConfigFailure({ SERVICE_LINKS: links });
    expect(stderrOutput.join("")).toContain("SERVICE_LINKS");
    expect(stderrOutput.join("")).not.toContain("hunter2");
  });

  test("rejects malformed SERVICE_LINKS JSON at startup", () => {
    const { stderrOutput } = expectConfigFailure({
      SERVICE_LINKS: "{not json}",
    });
    expect(stderrOutput.join("")).toContain("SERVICE_LINKS");
  });

  test("rejects unknown service link kinds at startup", () => {
    const links = JSON.stringify([
      { name: "Weird", kind: "printer", url: "https://x.example.com" },
    ]);
    const { stderrOutput } = expectConfigFailure({ SERVICE_LINKS: links });
    expect(stderrOutput.join("")).toContain("SERVICE_LINKS");
  });

  test("reads a secret from NAME_FILE, including connection URLs (ADR 0040)", () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-secret-file-"));
    try {
      const dbFile = join(dir, "database-url");
      const pepperFile = join(dir, "pepper");
      writeFileSync(dbFile, "postgres://app:s3cret@db.internal:5432/atf\n");
      writeFileSync(pepperFile, "pepper-from-file\n");
      delete process.env.DATABASE_URL;
      delete process.env.API_KEY_PEPPER;
      const config = expectConfigSuccess({
        DATABASE_URL_FILE: dbFile,
        API_KEY_PEPPER_FILE: pepperFile,
      });
      expect(config.databaseUrl).toBe(
        "postgres://app:s3cret@db.internal:5432/atf",
      );
      expect(config.apiKeyPepper).toBe("pepper-from-file");
      // The pointer is consumed: later readers see only the resolved value.
      expect(process.env.DATABASE_URL_FILE).toBeUndefined();
    } finally {
      delete process.env.DATABASE_URL;
      delete process.env.API_KEY_PEPPER;
      delete process.env.DATABASE_URL_FILE;
      delete process.env.API_KEY_PEPPER_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("AUDIT_ANCHOR_FILE stays a path next to AUDIT_ANCHOR_SECRET_FILE", () => {
    const dir = mkdtempSync(join(tmpdir(), "atf-secret-file-"));
    try {
      const secretFile = join(dir, "anchor-secret");
      writeFileSync(secretFile, "anchor-secret-value\n");
      delete process.env.AUDIT_ANCHOR_SECRET;
      const config = expectConfigSuccess({
        AUDIT_ANCHOR_SECRET_FILE: secretFile,
        AUDIT_ANCHOR_FILE: "/var/lib/atf/anchors.jsonl",
      });
      expect(config.auditAnchorSecret).toBe("anchor-secret-value");
      expect(process.env.AUDIT_ANCHOR_FILE).toBe("/var/lib/atf/anchors.jsonl");
    } finally {
      delete process.env.AUDIT_ANCHOR_SECRET;
      delete process.env.AUDIT_ANCHOR_SECRET_FILE;
      delete process.env.AUDIT_ANCHOR_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("EVIDENCE_PQ_SIGNING_KEY is off unless configured (ADR 0080)", () => {
    delete process.env.EVIDENCE_PQ_SIGNING_KEY;
    delete process.env.EVIDENCE_PQ_SIGNING_KEY_FILE;
    // Unset is the default state and must stay indistinguishable from before
    // the feature existed: no key, so artefacts keep signing Ed25519 only.
    expect(expectConfigSuccess().evidencePqSigningKey).toBeUndefined();

    const dir = mkdtempSync(join(tmpdir(), "atf-pq-key-"));
    try {
      const keyFile = join(dir, "evidence-pq-key");
      writeFileSync(keyFile, Buffer.alloc(32, 7).toString("base64"));
      const config = expectConfigSuccess({
        EVIDENCE_PQ_SIGNING_KEY_FILE: keyFile,
      });
      expect(config.evidencePqSigningKey).toBe(
        Buffer.alloc(32, 7).toString("base64"),
      );
      expect(process.env.EVIDENCE_PQ_SIGNING_KEY_FILE).toBeUndefined();
    } finally {
      delete process.env.EVIDENCE_PQ_SIGNING_KEY;
      delete process.env.EVIDENCE_PQ_SIGNING_KEY_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("rejects plain http: service links in production", () => {
    const links = JSON.stringify([
      { name: "Search", kind: "search", url: "http://search.internal" },
    ]);
    const { stderrOutput } = expectConfigFailure({
      APP_ENV: "production",
      SERVICE_LINKS: links,
    });
    expect(stderrOutput.join("")).toContain("https://");
  });

  test("accepts plain http: service links outside production", () => {
    const links = JSON.stringify([
      { name: "Search", kind: "search", url: "http://search.internal" },
    ]);
    const config = expectConfigSuccess({
      APP_ENV: "development",
      SERVICE_LINKS: links,
    });
    expect(config.serviceLinks?.[0]?.url).toBe("http://search.internal");
  });

  test("accepts a per-server connectTimeoutMs within bounds", () => {
    const servers = JSON.stringify([
      {
        name: "slow-mcp",
        url: "http://localhost:4000",
        transport: "http",
        connectTimeoutMs: 15000,
      },
    ]);
    const config = expectConfigSuccess({ MCP_SERVERS: servers });
    expect(config.mcpServers[0]?.connectTimeoutMs).toBe(15000);
  });

  test("rejects a per-server connectTimeoutMs below 500 ms", () => {
    const servers = JSON.stringify([
      {
        name: "slow-mcp",
        url: "http://localhost:4000",
        transport: "http",
        connectTimeoutMs: 100,
      },
    ]);
    expectConfigFailure({ MCP_SERVERS: servers });
  });

  test("accepts allowAnonymous only with explicitly disabled authentication", () => {
    const servers = JSON.stringify([
      {
        name: "open-mcp",
        url: "http://localhost:4000",
        transport: "http",
        allowAnonymous: true,
      },
    ]);
    const config = expectConfigSuccess({
      AUTHN_MODE: "disabled",
      MCP_SERVERS: servers,
    });
    expect(config.mcpServers[0]?.allowAnonymous).toBe(true);
  });

  test("succeeds with valid DEFAULT_LLM JSON (openai)", () => {
    const llm = JSON.stringify({ provider: "openai", model: "gpt-4o" });
    const config = expectConfigSuccess({ DEFAULT_LLM: llm });
    expect(config.defaultLlm?.provider).toBe("openai");
    expect(config.defaultLlm?.model).toBe("gpt-4o");
  });

  test("succeeds with valid DEFAULT_LLM JSON (google)", () => {
    const llm = JSON.stringify({ provider: "google", model: "gemini-1.5-pro" });
    const config = expectConfigSuccess({ DEFAULT_LLM: llm });
    expect(config.defaultLlm?.provider).toBe("google");
  });

  test("succeeds with valid DEFAULT_LLM JSON (ollama)", () => {
    const llm = JSON.stringify({ provider: "ollama", model: "llama3" });
    const config = expectConfigSuccess({ DEFAULT_LLM: llm });
    expect(config.defaultLlm?.provider).toBe("ollama");
  });

  test("loads endpoints and credentials from PROVIDERS", () => {
    const config = expectConfigSuccess({
      PROVIDERS: JSON.stringify([
        {
          name: "gpuvllm",
          protocol: "openai",
          url: "http://vllm:8000/v1",
          apiKey: "sk-test",
        },
        {
          name: "localollama",
          protocol: "ollama",
          url: "http://localhost:11434",
        },
      ]),
    });
    expect(config.providers).toEqual([
      {
        name: "gpuvllm",
        protocol: "openai",
        url: "http://vllm:8000/v1",
        apiKey: "sk-test",
      },
      {
        name: "localollama",
        protocol: "ollama",
        url: "http://localhost:11434",
      },
    ]);
  });

  test("rejects a DEFAULT_LLM provider that names no configured instance", () => {
    // expectConfigFailure already asserts exit(1).
    const { stderrOutput } = expectConfigFailure({
      PROVIDERS: JSON.stringify([
        { name: "gpuvllm", protocol: "openai", url: "http://vllm:8000/v1" },
      ]),
      // A typo in the endpoint name must fail at startup, not at first call.
      DEFAULT_LLM: JSON.stringify({ provider: "gpuvllmm", model: "m" }),
    });
    expect(stderrOutput.join("")).toContain("Unknown LLM provider");
  });

  test("loads file-based MCP servers and lets environment entries override matching names", () => {
    const flowsDir = mkdtempSync(join(tmpdir(), "aiperator-mcp-"));
    try {
      writeFileSync(
        join(flowsDir, "mcp.yaml"),
        `servers:
  - name: file-only
    url: http://file-only.test
    transport: http
  - name: shared
    url: http://file-shared.test
    transport: http
`,
      );

      const config = expectConfigSuccess({
        FLOWS_DIR: flowsDir,
        MCP_SERVERS: JSON.stringify([
          { name: "shared", url: "http://env-shared.test", transport: "sse" },
          { name: "env-only", url: "http://env-only.test", transport: "http" },
        ]),
      });

      expect(config.mcpServers).toEqual([
        { name: "file-only", url: "http://file-only.test", transport: "http" },
        { name: "shared", url: "http://env-shared.test", transport: "sse" },
        { name: "env-only", url: "http://env-only.test", transport: "http" },
      ]);
    } finally {
      rmSync(flowsDir, { recursive: true, force: true });
    }
  });

  test("ignores malformed and schema-invalid file-based MCP configurations", () => {
    for (const content of ["servers: [", "servers:\n  - name: missing-url"]) {
      const flowsDir = mkdtempSync(join(tmpdir(), "aiperator-mcp-"));
      const originalStderr = process.stderr.write.bind(process.stderr);
      try {
        writeFileSync(join(flowsDir, "mcp.yaml"), content);
        process.stderr.write = () => true;

        expect(expectConfigSuccess({ FLOWS_DIR: flowsDir }).mcpServers).toEqual(
          [],
        );
      } finally {
        process.stderr.write = originalStderr;
        rmSync(flowsDir, { recursive: true, force: true });
      }
    }
  });

  test("applies the selected ATF_PRESET and reports it in the config", () => {
    const config = expectConfigSuccess({ ATF_PRESET: "dev" });
    expect(config.profile).toBe("dev");
    expect(config.appEnv).toBe("development");
  });

  test("removed names stop the start and name their replacement", () => {
    expect(expectConfigFailure({ PROFILE: "dev" }).stderrOutput.join(" ")).toContain(
      "PROFILE was removed; use ATF_PRESET",
    );
    delete process.env.PROFILE;
    const removedSigning: Record<string, string>[] = [
      { TRANSACTION_SIGNING_ALG: "HS256" },
      { AGENT_TRANSACTION_SECRET: "s".repeat(32) },
    ];
    for (const env of removedSigning) {
      expect(expectConfigFailure(env).stderrOutput.join(" ")).toContain(
        "TRANSACTION_SIGNING_KEY_FILE",
      );
    }
  });

  test("unknown ATF_PRESET causes exit(1) and explains the invalid profile", () => {
    const { stderrOutput } = expectConfigFailure({ ATF_PRESET: "not-a-profile" });
    expect(stderrOutput.join(" ")).toContain("Unknown ATF_PRESET");
  });

  test("BYOK_MODE=required implicitly enables BYOK bootstrap", () => {
    const config = expectConfigSuccess({
      BYOK_ENABLED: "false",
      BYOK_MODE: "required",
    });
    expect(config.byokMode).toBe("required");
    expect(config.byokEnabled).toBe(true);
  });

  test("succeeds with PORT boundary values 1 and 65535", () => {
    expect(expectConfigSuccess({ PORT: "1" }).port).toBe(1);
    expect(expectConfigSuccess({ PORT: "65535" }).port).toBe(65535);
  });

  test("RERANK_BATCH_SIZE maps to rerankBatchSize and stays undefined when unset", () => {
    delete process.env.RERANK_BATCH_SIZE;
    expect(expectConfigSuccess().rerankBatchSize).toBeUndefined();
    expect(
      expectConfigSuccess({ RERANK_BATCH_SIZE: "16" }).rerankBatchSize,
    ).toBe(16);
  });
});

// ---------------------------------------------------------------------------
// Unit Tests — invalid configurations
// ---------------------------------------------------------------------------

describe("loadConfig() — invalid configurations call process.exit(1)", () => {
  test("non-numeric PORT causes exit(1) and mentions PORT in stderr", () => {
    const { stderrOutput } = expectConfigFailure({ PORT: "not-a-number" });
    const combined = stderrOutput.join(" ");
    expect(combined).toContain("PORT");
  });

  test("PORT=0 (below min) causes exit(1) and mentions PORT in stderr", () => {
    const { stderrOutput } = expectConfigFailure({ PORT: "0" });
    const combined = stderrOutput.join(" ");
    expect(combined).toContain("PORT");
  });

  test("RERANK_BATCH_SIZE=0 causes exit(1) and mentions RERANK_BATCH_SIZE", () => {
    const { stderrOutput } = expectConfigFailure({ RERANK_BATCH_SIZE: "0" });
    expect(stderrOutput.join(" ")).toContain("RERANK_BATCH_SIZE");
  });
  test("PORT=65536 (above max) causes exit(1) and mentions PORT in stderr", () => {
    const { stderrOutput } = expectConfigFailure({ PORT: "65536" });
    const combined = stderrOutput.join(" ");
    expect(combined).toContain("PORT");
  });

  test("execution timeout above six hours causes exit(1)", () => {
    const { stderrOutput } = expectConfigFailure({
      EXECUTION_TIMEOUT_MS: "21600001",
    });
    expect(stderrOutput.join(" ")).toContain("EXECUTION_TIMEOUT_MS");
  });

  test("invalid MONITORING_TRANSPORT causes exit(1) and mentions MONITORING_TRANSPORT in stderr", () => {
    const { stderrOutput } = expectConfigFailure({
      MONITORING_TRANSPORT: "grpc",
    });
    const combined = stderrOutput.join(" ");
    expect(combined).toContain("MONITORING_TRANSPORT");
  });

  test("MONITORING_TRANSPORT=polling (invalid) causes exit(1)", () => {
    const { stderrOutput } = expectConfigFailure({
      MONITORING_TRANSPORT: "polling",
    });
    const combined = stderrOutput.join(" ");
    expect(combined).toContain("MONITORING_TRANSPORT");
  });

  test("malformed MCP_SERVERS JSON causes exit(1) and mentions MCP_SERVERS in stderr", () => {
    const { stderrOutput } = expectConfigFailure({ MCP_SERVERS: "not-json" });
    const combined = stderrOutput.join(" ");
    expect(combined).toContain("MCP_SERVERS");
  });

  test("MCP_SERVERS with invalid object inside JSON array causes exit(1)", () => {
    // Missing required 'name' field
    const invalid = JSON.stringify([
      { url: "http://localhost:4000", transport: "http" },
    ]);
    const { stderrOutput } = expectConfigFailure({ MCP_SERVERS: invalid });
    const combined = stderrOutput.join(" ");
    expect(combined.length).toBeGreaterThan(0);
  });

  test("MCP_SERVERS with invalid transport type causes exit(1)", () => {
    const invalid = JSON.stringify([
      { name: "s", url: "http://x", transport: "ws" }, // 'ws' not in enum
    ]);
    const { stderrOutput } = expectConfigFailure({ MCP_SERVERS: invalid });
    const combined = stderrOutput.join(" ");
    expect(combined.length).toBeGreaterThan(0);
  });

  test("rejects allowAnonymous unless AUTHN_MODE is explicitly disabled", () => {
    const server = JSON.stringify([
      {
        name: "open-mcp",
        url: "http://localhost:4000",
        transport: "http",
        allowAnonymous: true,
      },
    ]);

    for (const authnMode of [undefined, "token", "oidc", "token_or_oidc"] as const) {
      if (authnMode === undefined) delete process.env.AUTHN_MODE;
      const { stderrOutput } = expectConfigFailure({
        ...(authnMode === undefined ? {} : { AUTHN_MODE: authnMode }),
        MCP_SERVERS: server,
      });
      expect(stderrOutput.join(" ")).toContain("requires AUTHN_MODE=disabled");
    }
  });

  test("rejects allowAnonymous combined with forwardAuthToken", () => {
    const { stderrOutput } = expectConfigFailure({
      AUTHN_MODE: "disabled",
      MCP_SERVERS: JSON.stringify([
        {
          name: "invalid-mcp",
          url: "http://localhost:4000",
          transport: "http",
          allowAnonymous: true,
          forwardAuthToken: true,
        },
      ]),
    });
    expect(stderrOutput.join(" ")).toContain(
      "cannot combine allowAnonymous=true with forwardAuthToken=true",
    );
  });

  test("malformed DEFAULT_LLM JSON causes exit(1) and mentions DEFAULT_LLM in stderr", () => {
    const { stderrOutput } = expectConfigFailure({
      DEFAULT_LLM: "{invalid-json}",
    });
    const combined = stderrOutput.join(" ");
    expect(combined).toContain("DEFAULT_LLM");
  });

  test("DEFAULT_LLM with invalid provider causes exit(1)", () => {
    const invalid = JSON.stringify({ provider: "cohere", model: "command-r" });
    const { stderrOutput } = expectConfigFailure({ DEFAULT_LLM: invalid });
    // Should fail — 'anthropic' is not in the allowed enum
    const combined = stderrOutput.join(" ");
    expect(combined.length).toBeGreaterThan(0);
  });

  test("DEFAULT_LLM missing model field causes exit(1)", () => {
    const invalid = JSON.stringify({ provider: "openai" });
    expectConfigFailure({ DEFAULT_LLM: invalid });
  });

  test("DEFAULT_LLM with empty model string causes exit(1)", () => {
    const invalid = JSON.stringify({ provider: "openai", model: "" });
    expectConfigFailure({ DEFAULT_LLM: invalid });
  });
});

// ---------------------------------------------------------------------------
// Property 24 — PBT: invalid env var combinations always cause exit(1)
// Feature: ai-agent-orchestration-platform, Property 24: Configuration validation for missing required fields
// Validates: Requirements 10.5, 11.5
// ---------------------------------------------------------------------------

describe("Property 24: Config validation — invalid values always cause exit(1) with stderr output", () => {
  /**
   * Arbitrary: generates a string that Zod's numeric coercion does NOT accept
   * as an integer in [1, 65535]. Either non-numeric, fractional, or
   * out-of-range.
   */
  const invalidPort = fc.oneof(
    // Strings outside the schema's Number(...) coercion contract
    fc.string({ minLength: 1, maxLength: 20 }).filter((s) => {
      const port = Number(s);
      return !Number.isInteger(port) || port < 1 || port > 65535;
    }),
    // Explicit out-of-range numbers improve boundary-case frequency
    fc.oneof(
      fc.constant("0"),
      fc.integer({ min: 65536, max: 99999 }).map(String),
    ),
  );

  /**
   * Arbitrary: generates a string that is NOT in the set ["sse", "websocket"].
   */
  const invalidMonitoringTransport = fc
    .string({ minLength: 1, maxLength: 30 })
    .filter((s) => s !== "sse" && s !== "websocket" && s.trim() !== "");

  /**
   * Arbitrary: generates strings that are not valid JSON arrays.
   */
  const invalidJsonString = fc.oneof(
    // Plain text (not JSON, and not whitespace-only which would trim to "")
    fc.string({ minLength: 1, maxLength: 20 }).filter(
      (s) =>
        s.trim() !== "" &&
        (() => {
          try {
            JSON.parse(s);
            return false;
          } catch {
            return true;
          }
        })(),
    ),
    // Valid JSON but not an array (for MCP_SERVERS)
    fc.constant("{}"),
    fc.constant('"a string"'),
    fc.constant("42"),
    fc.constant("true"),
  );

  /**
   * Arbitrary: generates JSON strings for DEFAULT_LLM with an invalid provider.
   */
  const invalidDefaultLlmProvider = fc
    .string({ minLength: 1, maxLength: 20 })
    .filter(
      (s) =>
        ![
          "openai",
          "google",
          "ollama",
          "azure",
          "bedrock",
          "anthropic",
        ].includes(s),
    )
    .map((provider) => JSON.stringify({ provider, model: "some-model" }));

  test("invalid PORT always causes exit(1) and stderr output", () => {
    fc.assert(
      fc.property(invalidPort, (port) => {
        process.env.PORT = port;

        const stderrOutput: string[] = [];
        let exitCode: number | undefined;

        const origExit = process.exit.bind(process);
        const origStderr = process.stderr.write.bind(process.stderr);

        (process as NodeJS.Process).exit = ((code?: number) => {
          exitCode = code;
          throw new Error(`process.exit(${code})`);
        }) as typeof process.exit;

        process.stderr.write = (chunk: unknown) => {
          stderrOutput.push(String(chunk));
          return true;
        };

        let threw = false;
        try {
          loadConfig();
        } catch (err) {
          if ((err as Error).message.startsWith("process.exit(")) {
            threw = true;
          } else {
            (process as NodeJS.Process).exit = origExit;
            process.stderr.write = origStderr;
            throw err;
          }
        } finally {
          (process as NodeJS.Process).exit = origExit;
          process.stderr.write = origStderr;
          delete process.env.PORT;
        }

        if (!threw) {
          throw new Error(
            `Expected process.exit(1) for PORT="${port}" but loadConfig() returned successfully`,
          );
        }

        expect(exitCode).toBe(1);
        expect(stderrOutput.join(" ")).toContain("PORT");
      }),
      { numRuns: 100 },
    );
  });

  test("invalid MONITORING_TRANSPORT always causes exit(1) and mentions MONITORING_TRANSPORT in stderr", () => {
    fc.assert(
      fc.property(invalidMonitoringTransport, (transport) => {
        process.env.MONITORING_TRANSPORT = transport;

        const stderrOutput: string[] = [];
        let exitCode: number | undefined;

        const origExit = process.exit.bind(process);
        const origStderr = process.stderr.write.bind(process.stderr);

        (process as NodeJS.Process).exit = ((code?: number) => {
          exitCode = code;
          throw new Error(`process.exit(${code})`);
        }) as typeof process.exit;

        process.stderr.write = (chunk: unknown) => {
          stderrOutput.push(String(chunk));
          return true;
        };

        let threw = false;
        try {
          loadConfig();
        } catch (err) {
          if ((err as Error).message.startsWith("process.exit(")) {
            threw = true;
          } else {
            (process as NodeJS.Process).exit = origExit;
            process.stderr.write = origStderr;
            throw err;
          }
        } finally {
          (process as NodeJS.Process).exit = origExit;
          process.stderr.write = origStderr;
          delete process.env.MONITORING_TRANSPORT;
        }

        if (!threw) {
          throw new Error(
            `Expected process.exit(1) for MONITORING_TRANSPORT="${transport}" but loadConfig() returned successfully`,
          );
        }

        expect(exitCode).toBe(1);
        expect(stderrOutput.join(" ")).toContain("MONITORING_TRANSPORT");
      }),
      { numRuns: 100 },
    );
  });

  test("malformed MCP_SERVERS JSON always causes exit(1) and mentions MCP_SERVERS in stderr", () => {
    fc.assert(
      fc.property(invalidJsonString, (mcpServers) => {
        process.env.MCP_SERVERS = mcpServers;

        const stderrOutput: string[] = [];
        let exitCode: number | undefined;

        const origExit = process.exit.bind(process);
        const origStderr = process.stderr.write.bind(process.stderr);

        (process as NodeJS.Process).exit = ((code?: number) => {
          exitCode = code;
          throw new Error(`process.exit(${code})`);
        }) as typeof process.exit;

        process.stderr.write = (chunk: unknown) => {
          stderrOutput.push(String(chunk));
          return true;
        };

        let threw = false;
        try {
          loadConfig();
        } catch (err) {
          if ((err as Error).message.startsWith("process.exit(")) {
            threw = true;
          } else {
            (process as NodeJS.Process).exit = origExit;
            process.stderr.write = origStderr;
            throw err;
          }
        } finally {
          (process as NodeJS.Process).exit = origExit;
          process.stderr.write = origStderr;
          delete process.env.MCP_SERVERS;
        }

        if (!threw) {
          throw new Error(
            `Expected process.exit(1) for MCP_SERVERS="${mcpServers}" but loadConfig() returned successfully`,
          );
        }

        expect(exitCode).toBe(1);
        expect(stderrOutput.join(" ")).toContain("MCP_SERVERS");
      }),
      { numRuns: 100 },
    );
  });

  test("invalid DEFAULT_LLM provider always causes exit(1)", () => {
    fc.assert(
      fc.property(invalidDefaultLlmProvider, (defaultLlm) => {
        process.env.DEFAULT_LLM = defaultLlm;

        const stderrOutput: string[] = [];
        let exitCode: number | undefined;

        const origExit = process.exit.bind(process);
        const origStderr = process.stderr.write.bind(process.stderr);

        (process as NodeJS.Process).exit = ((code?: number) => {
          exitCode = code;
          throw new Error(`process.exit(${code})`);
        }) as typeof process.exit;

        process.stderr.write = (chunk: unknown) => {
          stderrOutput.push(String(chunk));
          return true;
        };

        let threw = false;
        try {
          loadConfig();
        } catch (err) {
          if ((err as Error).message.startsWith("process.exit(")) {
            threw = true;
          } else {
            (process as NodeJS.Process).exit = origExit;
            process.stderr.write = origStderr;
            throw err;
          }
        } finally {
          (process as NodeJS.Process).exit = origExit;
          process.stderr.write = origStderr;
          delete process.env.DEFAULT_LLM;
        }

        if (!threw) {
          throw new Error(
            `Expected process.exit(1) for DEFAULT_LLM="${defaultLlm}" but loadConfig() returned successfully`,
          );
        }

        expect(exitCode).toBe(1);
        expect(stderrOutput.length).toBeGreaterThan(0);
      }),
      { numRuns: 100 },
    );
  });

  test("any combination of invalid values causes exit(1) with stderr output", () => {
    // Arbitrary: pick one invalid field from any of the configurable vars
    const invalidEnvEntry = fc.oneof(
      invalidPort.map((v) => ({ PORT: v })),
      invalidMonitoringTransport.map((v) => ({ MONITORING_TRANSPORT: v })),
      invalidJsonString.map((v) => ({ MCP_SERVERS: v })),
      invalidDefaultLlmProvider.map((v) => ({ DEFAULT_LLM: v })),
    );

    fc.assert(
      fc.property(invalidEnvEntry, (envEntry) => {
        const keys = Object.keys(envEntry) as (keyof typeof envEntry)[];
        for (const key of keys) {
          process.env[key] = envEntry[key as keyof typeof envEntry];
        }

        const stderrOutput: string[] = [];
        let exitCode: number | undefined;

        const origExit = process.exit.bind(process);
        const origStderr = process.stderr.write.bind(process.stderr);

        (process as NodeJS.Process).exit = ((code?: number) => {
          exitCode = code;
          throw new Error(`process.exit(${code})`);
        }) as typeof process.exit;

        process.stderr.write = (chunk: unknown) => {
          stderrOutput.push(String(chunk));
          return true;
        };

        let threw = false;
        try {
          loadConfig();
        } catch (err) {
          if ((err as Error).message.startsWith("process.exit(")) {
            threw = true;
          } else {
            (process as NodeJS.Process).exit = origExit;
            process.stderr.write = origStderr;
            throw err;
          }
        } finally {
          (process as NodeJS.Process).exit = origExit;
          process.stderr.write = origStderr;
          for (const key of keys) {
            delete process.env[key];
          }
        }

        if (!threw) {
          throw new Error(
            `Expected process.exit(1) but loadConfig() returned successfully for env: ${JSON.stringify(envEntry)}`,
          );
        }

        expect(exitCode).toBe(1);
        expect(stderrOutput.length).toBeGreaterThan(0);
      }),
      { numRuns: 100 },
    );
  });
});

// ---------------------------------------------------------------------------
// Token exchange (RFC 8693) loader wiring
// ---------------------------------------------------------------------------

describe("loadConfig() — token exchange", () => {
  const server = (extra: Record<string, unknown>) =>
    JSON.stringify([
      {
        name: "vectorsearch",
        url: "http://localhost:9/mcp",
        transport: "http",
        ...extra,
      },
    ]);

  const tokenExchange = {
    tokenEndpoint: "https://idp.example/application/o/token/",
    clientId: "atf-runtime",
    clientSecretEnv: "MCP_TX_SECRET",
    audience: "vectorsearch",
  };

  test("resolves clientSecretEnv to the concrete secret", () => {
    const config = expectConfigSuccess({
      MCP_TX_SECRET: "the-secret",
      MCP_SERVERS: server({ forwardAuthToken: true, tokenExchange }),
    });
    const srv = config.mcpServers.find((s) => s.name === "vectorsearch");
    expect(srv?.tokenExchange?.clientSecret).toBe("the-secret");
  });

  test("fails when tokenExchange is set without forwardAuthToken", () => {
    const { stderrOutput } = expectConfigFailure({
      MCP_TX_SECRET: "the-secret",
      MCP_SERVERS: server({ tokenExchange }),
    });
    expect(stderrOutput.join("")).toContain("forwardAuthToken");
  });

  test("fails when the secret env var is unset", () => {
    const { stderrOutput } = expectConfigFailure({
      MCP_SERVERS: server({ forwardAuthToken: true, tokenExchange }),
    });
    expect(stderrOutput.join("")).toContain("MCP_TX_SECRET");
  });

  test("fails when tokenExchange is combined with allowAnonymous", () => {
    process.env.AUTHN_MODE = "disabled";
    const { stderrOutput } = expectConfigFailure({
      MCP_TX_SECRET: "the-secret",
      MCP_SERVERS: server({ forwardAuthToken: true, allowAnonymous: true, tokenExchange }),
    });
    // Either the anonymous/forwardAuth conflict or the anonymous/exchange
    // conflict fires first; both are correct rejections.
    expect(stderrOutput.length).toBeGreaterThan(0);
  });

  test("resolves the actor client secret for a delegation config", () => {
    const config = expectConfigSuccess({
      MCP_TX_SECRET: "the-secret",
      MCP_TX_ACTOR_SECRET: "actor-secret",
      MCP_SERVERS: server({
        forwardAuthToken: true,
        tokenExchange: {
          ...tokenExchange,
          actor: {
            grant: "client_credentials",
            clientId: "atf-actor",
            clientSecretEnv: "MCP_TX_ACTOR_SECRET",
          },
        },
      }),
    });
    const srv = config.mcpServers.find((s) => s.name === "vectorsearch");
    expect(srv?.tokenExchange?.actor?.clientSecret).toBe("actor-secret");
  });

  test("rejects a tokenExchange with neither tokenEndpoint nor issuer", () => {
    const { stderrOutput } = expectConfigFailure({
      MCP_TX_SECRET: "the-secret",
      MCP_SERVERS: server({
        forwardAuthToken: true,
        tokenExchange: { clientId: "c", clientSecretEnv: "MCP_TX_SECRET", audience: "a" },
      }),
    });
    expect(stderrOutput.join("")).toContain("MCP_SERVERS");
  });
});
describe("COMPLIANCE_POLICY_REQUIRED", () => {
  test("is off by default and reads true/1", () => {
    delete process.env.COMPLIANCE_POLICY_REQUIRED;
    expect(loadConfig().compliancePolicyRequired).toBe(false);
    process.env.COMPLIANCE_POLICY_REQUIRED = "true";
    expect(loadConfig().compliancePolicyRequired).toBe(true);
    process.env.COMPLIANCE_POLICY_REQUIRED = "1";
    expect(loadConfig().compliancePolicyRequired).toBe(true);
    process.env.COMPLIANCE_POLICY_REQUIRED = "false";
    expect(loadConfig().compliancePolicyRequired).toBe(false);
  });
});

describe("MEMORY_CAPTURE_ON_TAINT (ADR 0063)", () => {
  test("defaults to skip in every operational profile", () => {
    delete process.env.MEMORY_CAPTURE_ON_TAINT;
    for (const appEnv of ["development", "staging", "production"]) {
      process.env.APP_ENV = appEnv;
      expect(loadConfig().memoryCaptureOnTaint).toBe("skip");
    }
  });

  test("allow remains explicitly settable", () => {
    process.env.MEMORY_CAPTURE_ON_TAINT = "allow";
    process.env.APP_ENV = "production";
    expect(loadConfig().memoryCaptureOnTaint).toBe("allow");
  });

  test("rejects an unknown value", () => {
    process.env.MEMORY_CAPTURE_ON_TAINT = "maybe";
    const { stderrOutput } = expectConfigFailure();
    expect(stderrOutput.join("")).toContain("MEMORY_CAPTURE_ON_TAINT");
  });
});

describe("TAINT_AGENT_HARNESS (ADR 0063)", () => {
  test("defaults to on in production, off elsewhere; explicit values win", () => {
    delete process.env.TAINT_AGENT_HARNESS;
    delete process.env.ATF_PROFILE;
    process.env.APP_ENV = "development";
    expect(loadConfig().taintAgentHarness).toBe("off");
    process.env.APP_ENV = "production";
    expect(loadConfig().taintAgentHarness).toBe("on");
    process.env.TAINT_AGENT_HARNESS = "off";
    expect(loadConfig().taintAgentHarness).toBe("off");
    process.env.APP_ENV = "development";
    process.env.TAINT_AGENT_HARNESS = "on";
    expect(loadConfig().taintAgentHarness).toBe("on");
  });

  test("rejects an unknown value", () => {
    process.env.TAINT_AGENT_HARNESS = "maybe";
    const { stderrOutput } = expectConfigFailure();
    expect(stderrOutput.join("")).toContain("TAINT_AGENT_HARNESS");
  });
});

describe("APPROVAL_LINK_CONFIRM (ADR 0063)", () => {
  test("defaults to true so a link prefetch cannot approve", () => {
    // The two-step confirmation page is the secure default in every profile;
    // only an explicit false restores the one-click decision flow.
    delete process.env.APPROVAL_LINK_CONFIRM;
    expect(loadConfig().approvalLinkConfirm).toBe(true);
    process.env.APPROVAL_LINK_CONFIRM = "false";
    expect(loadConfig().approvalLinkConfirm).toBe(false);
    process.env.APPROVAL_LINK_CONFIRM = "true";
    expect(loadConfig().approvalLinkConfirm).toBe(true);
  });
});

// (ADR 0070): opt-in server TLS with the same variable contract as
// Search/Extract — cert+key switch the listener to HTTPS, the client CA
// additionally requires mTLS. A half-configured listener must fail startup.
describe("server TLS (ADR 0070)", () => {
  test("tls is null without any TLS variables (plain HTTP default)", () => {
    expect(loadConfig().tls).toBeNull();
  });

  test("treats empty TLS values as unset", () => {
    process.env.TLS_CERT_FILE = "";
    process.env.TLS_KEY_FILE = "  ";
    expect(loadConfig().tls).toBeNull();
  });

  test("reads cert and key into the tls config", () => {
    const config = expectConfigSuccess({
      TLS_CERT_FILE: "/etc/tls/server.crt",
      TLS_KEY_FILE: "/etc/tls/server.key",
    });
    expect(config.tls).toEqual({
      certFile: "/etc/tls/server.crt",
      keyFile: "/etc/tls/server.key",
    });
  });

  test("reads TLS_CLIENT_CA_FILE for mTLS client verification", () => {
    const config = expectConfigSuccess({
      TLS_CERT_FILE: "/etc/tls/server.crt",
      TLS_KEY_FILE: "/etc/tls/server.key",
      TLS_CLIENT_CA_FILE: "/etc/tls/client-ca.pem",
    });
    expect(config.tls).toEqual({
      certFile: "/etc/tls/server.crt",
      keyFile: "/etc/tls/server.key",
      clientCaFile: "/etc/tls/client-ca.pem",
    });
  });

  test("refuses TLS_CERT_FILE without TLS_KEY_FILE", () => {
    const { stderrOutput } = expectConfigFailure({
      TLS_CERT_FILE: "/etc/tls/server.crt",
    });
    expect(stderrOutput.join("")).toContain(
      "TLS_CERT_FILE and TLS_KEY_FILE must be set together",
    );
  });

  test("refuses TLS_KEY_FILE without TLS_CERT_FILE", () => {
    const { stderrOutput } = expectConfigFailure({
      TLS_KEY_FILE: "/etc/tls/server.key",
    });
    expect(stderrOutput.join("")).toContain(
      "TLS_CERT_FILE and TLS_KEY_FILE must be set together",
    );
  });

  // (ADR 0070 (d)): the Runtime listener (Bun.serve) cannot expose
  // client-certificate identities, so a SPIFFE allowlist could never be
  // enforced here. Configuring it must fail startup rather than imply a
  // control that is silently inactive.
  test("refuses TLS_ALLOWED_SPIFFE_IDS (not enforceable on Bun.serve)", () => {
    const { stderrOutput } = expectConfigFailure({
      TLS_CERT_FILE: "/etc/tls/server.crt",
      TLS_KEY_FILE: "/etc/tls/server.key",
      TLS_CLIENT_CA_FILE: "/etc/tls/client-ca.pem",
      TLS_ALLOWED_SPIFFE_IDS: "spiffe://trust.example/ns/prod/sa/atf-gate",
    });
    expect(stderrOutput.join("")).toContain(
      "TLS_ALLOWED_SPIFFE_IDS is not supported on the Runtime",
    );
  });

  test("refuses TLS_ALLOWED_SPIFFE_IDS even without any other TLS variable", () => {
    const { stderrOutput } = expectConfigFailure({
      TLS_ALLOWED_SPIFFE_IDS: "spiffe://trust.example/ns/prod/sa/atf-gate",
    });
    expect(stderrOutput.join("")).toContain(
      "TLS_ALLOWED_SPIFFE_IDS is not supported on the Runtime",
    );
  });

  test("treats an empty TLS_ALLOWED_SPIFFE_IDS as unset", () => {
    process.env.TLS_ALLOWED_SPIFFE_IDS = "   ";
    expect(loadConfig().tls).toBeNull();
  });
});

// (ADR 0070): client TLS for the Runtime's own outbound calls —
// TLS_CLIENT_CERT_FILE + TLS_CLIENT_KEY_FILE present a client certificate
// (mTLS SVID) to Gate/Search, TLS_CA_FILE trusts a private CA on top of the
// platform roots. A half-configured client certificate must fail startup.
describe("client TLS for egress (ADR 0070)", () => {
  test("clientTls is null without any client TLS variables", () => {
    expect(loadConfig().clientTls).toBeNull();
  });

  test("treats empty client TLS values as unset", () => {
    process.env.TLS_CLIENT_CERT_FILE = "";
    process.env.TLS_CLIENT_KEY_FILE = "  ";
    process.env.TLS_CA_FILE = "";
    expect(loadConfig().clientTls).toBeNull();
  });

  test("reads client cert, key and CA into the clientTls config", () => {
    const config = expectConfigSuccess({
      TLS_CLIENT_CERT_FILE: "/run/secrets/svid.pem",
      TLS_CLIENT_KEY_FILE: "/run/secrets/svid-key.pem",
      TLS_CA_FILE: "/etc/tls/workload-ca.pem",
    });
    expect(config.clientTls).toEqual({
      clientCertFile: "/run/secrets/svid.pem",
      clientKeyFile: "/run/secrets/svid-key.pem",
      caCertFile: "/etc/tls/workload-ca.pem",
    });
  });

  test("TLS_CA_FILE alone is valid (private CA, no client certificate)", () => {
    const config = expectConfigSuccess({ TLS_CA_FILE: "/etc/tls/workload-ca.pem" });
    expect(config.clientTls).toEqual({ caCertFile: "/etc/tls/workload-ca.pem" });
  });

  test("refuses TLS_CLIENT_CERT_FILE without TLS_CLIENT_KEY_FILE", () => {
    const { stderrOutput } = expectConfigFailure({
      TLS_CLIENT_CERT_FILE: "/run/secrets/svid.pem",
    });
    expect(stderrOutput.join("")).toContain(
      "TLS_CLIENT_CERT_FILE and TLS_CLIENT_KEY_FILE must be set together",
    );
  });

  test("refuses TLS_CLIENT_KEY_FILE without TLS_CLIENT_CERT_FILE", () => {
    const { stderrOutput } = expectConfigFailure({
      TLS_CLIENT_KEY_FILE: "/run/secrets/svid-key.pem",
    });
    expect(stderrOutput.join("")).toContain(
      "TLS_CLIENT_CERT_FILE and TLS_CLIENT_KEY_FILE must be set together",
    );
  });
});

describe("SANDBOX_ISOLATION / SANDBOX_OCI_RUNTIME / SANDBOX_NETWORK_ALLOWLIST", () => {
  test("defaults follow the operational profile (ADR 0064)", () => {
    delete process.env.SANDBOX_ISOLATION;
    process.env.APP_ENV = "development";
    expect(loadConfig().sandboxIsolation).toBe("container");
    process.env.APP_ENV = "production";
    expect(loadConfig().sandboxIsolation).toBe("gvisor");
  });

  test("an explicit tier wins over the profile default", () => {
    process.env.APP_ENV = "production";
    process.env.SANDBOX_ISOLATION = "container";
    expect(loadConfig().sandboxIsolation).toBe("container");
    process.env.SANDBOX_ISOLATION = "kata";
    expect(loadConfig().sandboxIsolation).toBe("kata");
  });

  test("an unknown tier is rejected", () => {
    const { stderrOutput } = expectConfigFailure({ SANDBOX_ISOLATION: "firecracker" });
    expect(stderrOutput.join("")).toContain("SANDBOX_ISOLATION");
  });

  test("the runtime override passes through and is name-shaped", () => {
    process.env.SANDBOX_OCI_RUNTIME = "runsc-systrap";
    expect(loadConfig().sandboxOciRuntime).toBe("runsc-systrap");
    const { stderrOutput } = expectConfigFailure({
      SANDBOX_OCI_RUNTIME: "runsc --debug /tmp/x",
    });
    expect(stderrOutput.join("")).toContain("SANDBOX_OCI_RUNTIME");
  });

  test("the allowlist passes through and must not be blank", () => {
    process.env.SANDBOX_NETWORK_ALLOWLIST = "api.example.com,cdn.example.test";
    expect(loadConfig().sandboxNetworkAllowlist).toBe(
      "api.example.com,cdn.example.test",
    );
    const { stderrOutput } = expectConfigFailure({
      SANDBOX_NETWORK_ALLOWLIST: "",
    });
    expect(stderrOutput.join("")).toContain("SANDBOX_NETWORK_ALLOWLIST");
  });
});

describe("SANDBOX_MODE / SANDBOX_RUNNER_SOCKET / SANDBOX_RUNNER_TOKEN", () => {
  test("the execution mode follows the operational profile (ADR 0064)", () => {
    delete process.env.SANDBOX_MODE;
    process.env.APP_ENV = "development";
    expect(loadConfig().sandboxMode).toBe("direct");
    process.env.APP_ENV = "production";
    // Production never holds the daemon directly — the sidecar is the path.
    expect(loadConfig().sandboxMode).toBe("runner");
  });

  test("an explicit mode wins over the profile default", () => {
    process.env.APP_ENV = "production";
    process.env.SANDBOX_MODE = "direct";
    expect(loadConfig().sandboxMode).toBe("direct");
    process.env.APP_ENV = "development";
    process.env.SANDBOX_MODE = "runner";
    expect(loadConfig().sandboxMode).toBe("runner");
  });

  test("an unknown mode is rejected", () => {
    const { stderrOutput } = expectConfigFailure({ SANDBOX_MODE: "daemonless" });
    expect(stderrOutput.join("")).toContain("SANDBOX_MODE");
  });

  test("the runner socket has a default and passes an override through", () => {
    delete process.env.SANDBOX_RUNNER_SOCKET;
    expect(loadConfig().sandboxRunnerSocket).toBe("/run/atf-sandbox/runner.sock");
    process.env.SANDBOX_RUNNER_SOCKET = "/srv/atf/runner.sock";
    expect(loadConfig().sandboxRunnerSocket).toBe("/srv/atf/runner.sock");
  });

  test("the runner token passes through and is read from a *_FILE (ADR 0040)", () => {
    delete process.env.SANDBOX_RUNNER_TOKEN;
    delete process.env.SANDBOX_RUNNER_TOKEN_FILE;
    expect(loadConfig().sandboxRunnerToken).toBeUndefined();
    process.env.SANDBOX_RUNNER_TOKEN = "tok";
    expect(loadConfig().sandboxRunnerToken).toBe("tok");
    // The *_FILE variant must resolve like every other runtime secret.
    const dir = mkdtempSync(join(tmpdir(), "atf-runner-token-"));
    try {
      delete process.env.SANDBOX_RUNNER_TOKEN;
      const file = join(dir, "token");
      writeFileSync(file, "from-file\n");
      process.env.SANDBOX_RUNNER_TOKEN_FILE = file;
      expect(loadConfig().sandboxRunnerToken).toBe("from-file");
    } finally {
      delete process.env.SANDBOX_RUNNER_TOKEN_FILE;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
