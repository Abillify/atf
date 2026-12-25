// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for `scripts/atf-doctor.ts`: env-file parsing, secret masking,
 * exit-code aggregation, parent-process checks, and one integration test per
 * service probe with a minimal synthetic environment (placeholder values
 * only, modelled on the `.env.example` files).
 */

import { describe, expect, it } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { gateDoctorChecks } from "../apps/gate/scripts/doctor-probe.ts";
import { AppConfigSchema } from "../apps/gate/src/config/schema.ts";
import {
  TRANSACTION_HS256_FINDING_MARKER,
  transactionHs256Finding,
} from "../apps/runtime/src/transaction/token.ts";
import {
  formatEnvValue,
  parseManifest,
  parseYamlSubset,
  renderDeployment,
} from "../packages/deployment-manifest/src/index.ts";
import {
  buildRows,
  collectManifestRows,
  exitCodeForRows,
  manifestTargets,
  maskSecrets,
  parseArgs,
  parseEnvFile,
  parentChecks,
  runProbe,
  type DoctorRow,
} from "./atf-doctor.ts";

function tempFile(name: string, content: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "atf-doctor-test-"));
  const file = path.join(dir, name);
  writeFileSync(file, content, "utf8");
  return file;
}

function tempConfigDir(configYaml: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "atf-doctor-gate-"));
  writeFileSync(path.join(dir, "config.yaml"), configYaml, "utf8");
  return dir;
}

const GATE_MINIMAL_YAML = [
  "server:",
  "  name: doctor-test-gate",
  "auth:",
  "  mode: disabled",
  "authorization:",
  "  enabled: false",
  "tenantIsolation:",
  "  enabled: false",
  "tools: []",
  "",
].join("\n");

describe("parseEnvFile", () => {
  it("reads KEY=VALUE lines and skips comments and blanks", () => {
    const env = parseEnvFile("# comment\n\nFOO=bar\n  # indented comment\nBAZ=qux\n");
    expect(env).toEqual({ FOO: "bar", BAZ: "qux" });
  });

  it("strips optional single and double quotes", () => {
    const env = parseEnvFile('A="quoted value"\nB=\'single quoted\'\nC=unquoted\n');
    expect(env).toEqual({ A: "quoted value", B: "single quoted", C: "unquoted" });
  });

  it("keeps '=' inside values", () => {
    const env = parseEnvFile("DATABASE_URL=postgres://user:pa=ss@host:5432/db\n");
    expect(env.DATABASE_URL).toBe("postgres://user:pa=ss@host:5432/db");
  });

  it("handles CRLF line endings", () => {
    const env = parseEnvFile("A=1\r\nB=2\r\n# comment\r\nC=3\r\n");
    expect(env).toEqual({ A: "1", B: "2", C: "3" });
  });

  it("does not expand shell syntax", () => {
    const env = parseEnvFile('A=$HOME\nB=$(whoami)\nC="~"\n');
    expect(env).toEqual({ A: "$HOME", B: "$(whoami)", C: "~" });
  });

  it("ignores lines without a valid key", () => {
    const env = parseEnvFile("not a pair\n=nokey\n1BAD=x\nGOOD_KEY=y\n");
    expect(env).toEqual({ GOOD_KEY: "y" });
  });

  it("undoes the renderer's escapes so quoted JSON round-trips", () => {
    // formatEnvValue double-quotes a JSON value and escapes the inner quotes;
    // the manifest doctor feeds the rendered text back through parseEnvFile,
    // so unescaping wrongly (or not at all) corrupts PROVIDERS and the probe
    // reports a config error the real env file never has.
    const json = '[{"name":"quickstart","protocol":"openai","url":"http://model-mock:8080/v1"}]';
    const line = `PROVIDERS=${formatEnvValue(json)}`;
    expect(line.startsWith('PROVIDERS="')).toBe(true);
    const env = parseEnvFile(`${line}\n`);
    expect(env.PROVIDERS).toBe(json);
    expect(() => JSON.parse(env.PROVIDERS)).not.toThrow();
  });

  it("unescapes backslashes inside double quotes but not inside single ones", () => {
    expect(parseEnvFile('A="a\\\\b"').A).toBe("a\\b");
    expect(parseEnvFile("A='a\\\\b'").A).toBe("a\\\\b");
  });
});

describe("maskSecrets", () => {
  it("replaces values of at least 8 characters", () => {
    const env = { API_TOKEN: "supersecret123", SHORT: "abc" };
    const masked = maskSecrets("failed with supersecret123 in message", env);
    expect(masked).toBe("failed with *** in message");
  });

  it("leaves values shorter than 8 characters untouched", () => {
    const env = { SMALL: "abc" };
    expect(maskSecrets("the value abc stays", env)).toBe("the value abc stays");
  });

  it("replaces every occurrence of every long value", () => {
    const env = { A: "aaaaaaaa", B: "bbbbbbbb" };
    expect(maskSecrets("a aaaaaaaa and bbbbbbbb again aaaaaaaa", env)).toBe(
      "a *** and *** again ***",
    );
  });
});

describe("exitCodeForRows", () => {
  const row = (status: DoctorRow["status"]): DoctorRow => ({
    service: "runtime",
    check: "x",
    status,
    detail: "",
  });

  it("returns 0 when no row failed", () => {
    expect(exitCodeForRows([row("ok"), row("warn")])).toBe(0);
  });

  it("returns 1 when any row failed", () => {
    expect(exitCodeForRows([row("ok"), row("fail")])).toBe(1);
  });

  it("returns 0 for an empty row set", () => {
    expect(exitCodeForRows([])).toBe(0);
  });
});

describe("parentChecks", () => {
  const cleanProbe = { service: "runtime", configError: null, fatal: [], warnings: [], posture: null };

  it("warns on AUTHN_MODE=disabled", () => {
    const rows = parentChecks("runtime", { AUTHN_MODE: "disabled" }, cleanProbe);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("warn");
    expect(rows[0]?.detail).toContain("authentication disabled");
  });

  it("stays silent on a non-disabled auth mode", () => {
    expect(parentChecks("runtime", { AUTHN_MODE: "oidc" }, cleanProbe)).toHaveLength(0);
  });

  it("warns on a shadowed production profile", () => {
    const rows = parentChecks("runtime", { APP_ENV: "production", ATF_PROFILE: "staging" }, cleanProbe);
    const profileRow = rows.find((r) => r.check === "profile");
    expect(profileRow?.status).toBe("warn");
    expect(profileRow?.detail).toContain("APP_ENV=production");
  });

  it("warns on NODE_ENV=production shadowed by ATF_PROFILE for Search", () => {
    const rows = parentChecks("search", { NODE_ENV: "production", ATF_PROFILE: "development" }, cleanProbe);
    const profileRow = rows.find((r) => r.check === "profile");
    expect(profileRow?.status).toBe("warn");
    expect(profileRow?.detail).toContain("NODE_ENV=production");
  });

  it("does not duplicate a shadow warning the probe already reported", () => {
    const probe = {
      ...cleanProbe,
      warnings: [
        "APP_ENV=production is overridden by ATF_PROFILE=staging; production checks are not enforced.",
      ],
    };
    const rows = parentChecks("runtime", { APP_ENV: "production", ATF_PROFILE: "staging" }, probe);
    expect(rows.filter((r) => r.check === "profile")).toHaveLength(0);
  });

  it("flags TENANT_RLS_ENABLED=false with isolation as fail for search", () => {
    const rows = parentChecks(
      "search",
      { TENANT_ISOLATION_ENABLED: "true", TENANT_RLS_ENABLED: "false" },
      cleanProbe,
    );
    const rlsRows = rows.filter((r) => r.check === "rls");
    expect(rlsRows).toHaveLength(1);
    expect(rlsRows[0]?.status).toBe("fail");
    expect(rlsRows[0]?.detail).toContain("TENANT_RLS_ENABLED=false");
  });

  it("does not duplicate an RLS fail the production gate already reported", () => {
    const probe = {
      ...cleanProbe,
      fatal: [
        "TENANT_RLS_ENABLED=false with TENANT_ISOLATION_ENABLED=true — tenant separation relies on row level security.",
      ],
    };
    const rows = parentChecks(
      "search",
      { TENANT_ISOLATION_ENABLED: "true", TENANT_RLS_ENABLED: "false" },
      probe,
    );
    expect(rows.filter((r) => r.check === "rls")).toHaveLength(0);
  });

  it("warns on RLS disabled without isolation (single-tenant opt-out)", () => {
    const rows = parentChecks("search", { TENANT_RLS_ENABLED: "false" }, cleanProbe);
    const rlsRows = rows.filter((r) => r.check === "rls");
    expect(rlsRows).toHaveLength(1);
    expect(rlsRows[0]?.status).toBe("warn");
    expect(rlsRows[0]?.detail).toContain("single-tenant");
  });

  it("reports an ok row when RLS is on with isolation", () => {
    const rows = parentChecks("search", { TENANT_ISOLATION_ENABLED: "true" }, cleanProbe);
    const rlsRows = rows.filter((r) => r.check === "rls");
    expect(rlsRows).toHaveLength(1);
    expect(rlsRows[0]?.status).toBe("ok");
    expect(rlsRows[0]?.detail).toContain("rls:status");
  });

  it("warns on TENANT_RLS_REQUIRED=false and skips it when the gate reported it", () => {
    const rows = parentChecks("search", { TENANT_RLS_REQUIRED: "false" }, cleanProbe);
    const rlsRows = rows.filter((r) => r.check === "rls");
    expect(rlsRows).toHaveLength(1);
    expect(rlsRows[0]?.status).toBe("warn");
    expect(rlsRows[0]?.detail).toContain("TENANT_RLS_REQUIRED=false");

    const probe = {
      ...cleanProbe,
      warnings: ["TENANT_RLS_REQUIRED=false — a superuser or BYPASSRLS connection role."],
    };
    const deduped = parentChecks("search", { TENANT_RLS_REQUIRED: "false" }, probe);
    expect(deduped.filter((r) => r.check === "rls")).toHaveLength(0);
  });

  it("stays silent on default RLS settings and for other services", () => {
    expect(parentChecks("search", {}, cleanProbe)).toHaveLength(0);
    expect(
      parentChecks("runtime", { TENANT_ISOLATION_ENABLED: "true", TENANT_RLS_ENABLED: "false" }, cleanProbe),
    ).toHaveLength(0);
  });
});

describe("buildRows", () => {
  it("reports a config error as a single fail row", () => {
    const rows = buildRows(
      "search",
      { service: "search", configError: "POSTGRES_URL is required", fatal: ["x"], warnings: ["y"], posture: null },
      {},
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toEqual({
      service: "search",
      check: "config",
      status: "fail",
      detail: "POSTGRES_URL is required",
    });
  });

  it("warns that flows were not checked and omits the flow_load row when FLOWS_DIR is unusable", () => {
    const rows = buildRows(
      "runtime",
      {
        service: "runtime",
        configError: null,
        fatal: [],
        warnings: [],
        flowsDirReadable: false,
        posture: {
          generatedAt: "2026-10-25T00:00:00.000Z",
          operationalProfile: "development",
          preset: null,
          status: "ok",
          score: 100,
          summary: { ok: 2, warn: 0, fail: 0 },
          checks: [
            { id: "flow_load", area: "flows", status: "ok", message: "All flow files loaded without errors." },
            { id: "taint", area: "injection", status: "ok", message: "taint active" },
          ],
          productionGate: { fatal: [], warnings: [] },
        },
      },
      {},
    );
    expect(rows.map((r) => [r.check, r.status])).toEqual([
      ["flows_dir", "warn"],
      ["posture:score", "ok"],
      ["posture:taint", "ok"],
    ]);
    expect(rows[0]?.detail).toBe("FLOWS_DIR is not set or not readable from here; flow files were not checked");
  });

  it("keeps the flow_load row when the flows directory was read", () => {
    const rows = buildRows(
      "runtime",
      {
        service: "runtime",
        configError: null,
        fatal: [],
        warnings: [],
        flowsDirReadable: true,
        posture: {
          generatedAt: "2026-10-25T00:00:00.000Z",
          operationalProfile: "development",
          preset: null,
          status: "ok",
          score: 100,
          summary: { ok: 1, warn: 0, fail: 0 },
          checks: [{ id: "flow_load", area: "flows", status: "ok", message: "All flow files loaded without errors." }],
          productionGate: { fatal: [], warnings: [] },
        },
      },
      {},
    );
    expect(rows.map((r) => r.check)).toEqual(["posture:score", "posture:flow_load"]);
  });

  it("maps fatal to fail, warnings to warn, and posture checks by status", () => {
    const rows = buildRows(
      "runtime",
      {
        service: "runtime",
        configError: null,
        fatal: ["fatal one"],
        warnings: ["warn one"],
        posture: {
          generatedAt: "2026-10-25T00:00:00.000Z",
          operationalProfile: "development",
          preset: null,
          status: "warn",
          score: 87,
          summary: { ok: 1, warn: 1, fail: 0 },
          checks: [
            { id: "anchors", area: "audit", status: "warn", message: "no anchor file" },
            { id: "taint", area: "injection", status: "ok", message: "taint active" },
          ],
          productionGate: { fatal: ["fatal one"], warnings: ["warn one"] },
        },
      },
      {},
    );
    expect(rows.map((r) => [r.check, r.status])).toEqual([
      ["prod-gate", "fail"],
      ["prod-gate", "warn"],
      ["posture:score", "warn"],
      ["posture:anchors", "warn"],
      ["posture:taint", "ok"],
    ]);
    const scoreRow = rows.find((r) => r.check === "posture:score");
    expect(scoreRow?.detail).toContain("posture score 87/100");
  });

  it("names the transaction-token finding its own check instead of prod-gate", () => {
    const runtimeFinding = transactionHs256Finding({ APP_ENV: "production", AGENT_TRANSACTION_SECRET: "secret-value-long-enough" });
    expect(runtimeFinding).toBeDefined();
    const rows = buildRows(
      "runtime",
      {
        service: "runtime",
        configError: null,
        fatal: [runtimeFinding ?? ""],
        warnings: ["A unrelated production-gate warning."],
        posture: null,
      },
      {},
    );
    expect(rows.map((r) => [r.check, r.status])).toEqual([
      ["transaction_token", "fail"],
      ["prod-gate", "warn"],
    ]);
  });

  it("names the Gate shared-secret warning as the transaction-token check", () => {
    const rows = buildRows(
      "gate",
      {
        service: "gate",
        configError: null,
        fatal: [],
        warnings: [
          "Transaction tokens are verified with the shared MCPGATE_TRANSACTION_HS256_SECRET: every party holding it can mint tokens.",
        ],
        posture: null,
      },
      {},
    );
    expect(rows.map((r) => [r.check, r.status])).toEqual([
      ["transaction_token", "warn"],
    ]);
  });

  it("names the Search HS256 acceptance warning as the transaction-token check", () => {
    const rows = buildRows(
      "search",
      {
        service: "search",
        configError: null,
        fatal: [],
        warnings: [
          "TRANSACTION_ALGORITHMS accepts HS256: every holder of TRANSACTION_HS256_SECRET can mint transaction tokens this service accepts.",
          "EMBED_URL should be https in production.",
        ],
        posture: null,
      },
      {},
    );
    expect(rows.map((r) => [r.check, r.status])).toEqual([
      ["transaction_token", "warn"],
      ["prod-gate", "warn"],
    ]);
  });

  it("still reports the transaction-token check when the config load failed", () => {
    const rows = buildRows(
      "runtime",
      {
        service: "runtime",
        configError: "POSTGRES_URL is required",
        fatal: [],
        warnings: [],
        posture: null,
      },
      { APP_ENV: "production", AGENT_TRANSACTION_SECRET: "secret-value-long-enough" },
    );
    expect(rows.map((r) => [r.check, r.status])).toEqual([
      ["config", "fail"],
      ["transaction_token", "fail"],
    ]);
    expect(rows[1]?.detail).toContain(TRANSACTION_HS256_FINDING_MARKER);
  });

  it("adds no transaction-token row for a clean runtime config error", () => {
    const rows = buildRows(
      "runtime",
      {
        service: "runtime",
        configError: "POSTGRES_URL is required",
        fatal: [],
        warnings: [],
        posture: null,
      },
      { APP_ENV: "production", TRANSACTION_SIGNING_KEY: "-----BEGIN PRIVATE KEY-----" },
    );
    expect(rows.map((r) => r.check)).toEqual(["config"]);
  });
});

describe("probe integration", () => {
  it("runtime probe loads a minimal development config and reports posture", async () => {
    const report = await runProbe("runtime", {
      APP_ENV: "development",
      AUTHN_MODE: "disabled",
      FLOWS_DIR: path.join(tmpdir(), "atf-doctor-no-such-flows-dir"),
    });
    expect(report.service).toBe("runtime");
    expect(report.configError).toBeNull();
    expect(report.posture).not.toBeNull();
    expect(report.posture?.operationalProfile).toBe("development");
    expect(report.flowsDirReadable).toBe(false);
    expect(Array.isArray(report.posture?.checks)).toBe(true);
    // A development profile never produces fatal findings from the gate.
    expect(report.fatal).toEqual([]);
  }, 60_000);

  it("runtime probe sees a readable FLOWS_DIR", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "atf-doctor-flows-"));
    try {
      const report = await runProbe("runtime", {
        APP_ENV: "development",
        AUTHN_MODE: "disabled",
        FLOWS_DIR: dir,
      });
      expect(report.flowsDirReadable).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("runtime probe reports a missing tool policy, and accepts an explicit one", async () => {
    const dir = mkdtempSync(path.join(tmpdir(), "atf-doctor-authz-"));
    try {
      const probe = () =>
        runProbe("runtime", { APP_ENV: "production", ATF_PROFILE: "production", FLOWS_DIR: dir });
      const missing = await probe();
      expect(missing.fatal.some((f) => f.includes("tool-authz.json"))).toBe(true);
      writeFileSync(path.join(dir, "tool-authz.json"), '{"defaultAction":"allow","rules":[]}');
      const explicit = await probe();
      expect(explicit.fatal.some((f) => f.includes("tool-authz.json"))).toBe(false);
      expect(explicit.posture?.checks.find((c) => c.id === "tool_authz")?.status).toBe("warn");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 60_000);

  it("runtime probe treats an unset FLOWS_DIR as not checked", async () => {
    const report = await runProbe("runtime", { APP_ENV: "development", AUTHN_MODE: "disabled" });
    expect(report.flowsDirReadable).toBe(false);
  }, 60_000);

  it("runtime probe reports a config error instead of posture", async () => {
    const report = await runProbe("runtime", { APP_ENV: "not-a-profile" });
    expect(report.configError).not.toBeNull();
    expect(report.posture).toBeNull();
    const rows = buildRows("runtime", report, {});
    expect(rows[0]?.status).toBe("fail");
  }, 60_000);

  it("search probe passes with the minimal required variables", async () => {
    const report = await runProbe("search", {
      POSTGRES_URL: "postgres://CHANGE_ME",
      EMBED_URL: "http://127.0.0.1:8080/v1/embeddings",
      EMBED_MODEL: "CHANGE_ME",
    });
    expect(report.service).toBe("search");
    expect(report.configError).toBeNull();
    expect(report.fatal).toEqual([]);
    expect(report.posture).toBeNull();
  }, 60_000);

  it("search probe reports a missing required variable as config error", async () => {
    const report = await runProbe("search", { EMBED_URL: "http://127.0.0.1:8080/v1/embeddings" });
    expect(report.configError).not.toBeNull();
    expect(report.configError).toContain("POSTGRES_URL");
  }, 60_000);

  it("extract probe passes with the minimal required variables", async () => {
    const report = await runProbe("extract", {
      VISION_URL: "http://127.0.0.1:8000",
      VISION_MODEL: "CHANGE_ME",
      TENANT_ISOLATION_ENABLED: "false",
    });
    expect(report.service).toBe("extract");
    expect(report.configError).toBeNull();
    expect(report.fatal).toEqual([]);
    expect(report.posture).toBeNull();
  }, 60_000);

  it("extract probe reports a missing required variable as config error", async () => {
    const report = await runProbe("extract", { VISION_MODEL: "CHANGE_ME", TENANT_ISOLATION_ENABLED: "false" });
    expect(report.configError).not.toBeNull();
    expect(report.configError).toContain("VISION_URL");
  }, 60_000);
});

describe("env file end to end", () => {
  it("parses a written env file and runs the search probe on it", async () => {
    const file = tempFile(
      "search.env",
      [
        "# minimal synthetic environment",
        'POSTGRES_URL="postgres://CHANGE_ME"',
        "EMBED_URL=http://127.0.0.1:8080/v1/embeddings",
        "EMBED_MODEL=CHANGE_ME",
        "",
      ].join("\r\n"),
    );
    const env = parseEnvFile(await Bun.file(file).text());
    expect(Object.keys(env).sort()).toEqual(["EMBED_MODEL", "EMBED_URL", "POSTGRES_URL"]);
    const report = await runProbe("search", env);
    expect(report.configError).toBeNull();
  }, 60_000);
});

describe("gate doctor checks", () => {
  const base = {
    server: { name: "doctor-test-gate" },
    auth: { mode: "disabled" },
    authorization: { enabled: false },
    tenantIsolation: { enabled: false },
    tools: [],
  };
  const parse = (extra: Record<string, unknown>) =>
    AppConfigSchema.parse({ ...base, ...extra }) as ReturnType<typeof AppConfigSchema.parse>;

  it("warns on a permissive default effect", () => {
    const checks = gateDoctorChecks(parse({}), {}, []);
    expect(checks.some((m) => m.includes('policies.defaultEffect is "allow"'))).toBe(true);
  });

  it("does not warn when the default effect denies", () => {
    const checks = gateDoctorChecks(parse({ policies: { defaultEffect: "deny" } }), {}, []);
    expect(checks.some((m) => m.includes("defaultEffect"))).toBe(false);
  });

  it("warns on missing approver separation while approvals are configured", () => {
    const config = parse({
      policies: { defaultEffect: "deny", rules: [{ effect: "approval", match: { tool: "send_mail" } }] },
    });
    const checks = gateDoctorChecks(config, {}, []);
    expect(checks.some((m) => m.includes("requireDifferentApprover is false"))).toBe(true);
  });

  it("stays silent on approver separation when enabled or unused", () => {
    const enabled = parse({
      policies: {
        defaultEffect: "deny",
        rules: [{ effect: "approval", match: {} }],
        approval: { requireDifferentApprover: true },
      },
    });
    expect(gateDoctorChecks(enabled, {}, []).some((m) => m.includes("requireDifferentApprover"))).toBe(false);
    const unused = parse({ policies: { defaultEffect: "deny" } });
    expect(gateDoctorChecks(unused, {}, []).some((m) => m.includes("requireDifferentApprover"))).toBe(false);
  });

  it("warns on unpinned imported MCP tools", () => {
    const config = parse({
      mcpServers: [{ server: { url: "http://127.0.0.1:9999/mcp" }, include: ["read_file", "write_file"], overrides: [{ name: "read_file", pin: "a".repeat(64) }] }],
    });
    const checks = gateDoctorChecks(config, {}, []);
    const pinning = checks.filter((m) => m.includes("imported MCP tools"));
    expect(pinning).toHaveLength(1);
    expect(pinning[0]).toContain("write_file");
    expect(pinning[0]).not.toContain("read_file");
  });

  it("warns when no imported MCP tool is pinned at all", () => {
    const config = parse({ mcpServers: [{ server: { url: "http://127.0.0.1:9999/mcp" }, overrides: [] }] });
    expect(gateDoctorChecks(config, {}, []).some((m) => m.includes("no imported MCP tool"))).toBe(true);
  });

  it("warns when the monitor admits every IdP user", () => {
    const config = parse({
      monitoring: {
        enabled: true,
        oidc: {
          issuer: "https://idp.example",
          clientId: "monitor",
          clientSecret: "CHANGE_ME_CHANGE_ME",
          redirectUri: "https://gate.example/monitor/callback",
          sessionSecret: "CHANGE_ME_CHANGE_ME",
        },
      },
    });
    expect(gateDoctorChecks(config, {}, []).some((m) => m.includes("requiredGroups is empty"))).toBe(true);
    const restricted = parse({
      monitoring: {
        enabled: true,
        oidc: {
          issuer: "https://idp.example",
          clientId: "monitor",
          clientSecret: "CHANGE_ME_CHANGE_ME",
          redirectUri: "https://gate.example/monitor/callback",
          sessionSecret: "CHANGE_ME_CHANGE_ME",
          requiredGroups: ["ops"],
        },
      },
    });
    expect(gateDoctorChecks(restricted, {}, []).some((m) => m.includes("requiredGroups"))).toBe(false);
  });

  it("warns when transaction tokens accept HS256", () => {
    expect(gateDoctorChecks(parse({}), { MCPGATE_TRANSACTION_HS256_SECRET: "s".repeat(32) }, []).some((m) => m.includes("HS256"))).toBe(true);
    expect(
      gateDoctorChecks(parse({}), { MCPGATE_TRANSACTION_ALGORITHMS: "EdDSA,HS256" }, []).some((m) =>
        m.includes("HS256"),
      ),
    ).toBe(true);
    expect(
      gateDoctorChecks(parse({}), { MCPGATE_TRANSACTION_ALGORITHMS: "EdDSA" }, []).some((m) => m.includes("HS256")),
    ).toBe(false);
  });

  it("skips a check the production gate already reported", () => {
    const reported = ["governance.defaultEffect is 'allow' and 3 tool(s) declare no requiredScopes"];
    const checks = gateDoctorChecks(parse({}), {}, reported);
    expect(checks.some((m) => m.includes("defaultEffect"))).toBe(false);
  });
});

describe("gate probe integration", () => {
  it("loads a minimal config directory and reports the permissive default", async () => {
    const dir = tempConfigDir(GATE_MINIMAL_YAML);
    const report = await runProbe("gate", { MCPGATE_ENV: "development" }, dir);
    expect(report.service).toBe("gate");
    expect(report.configError).toBeNull();
    expect(report.fatal).toEqual([]);
    expect(report.warnings.some((m) => m.includes('policies.defaultEffect is "allow"'))).toBe(true);
  }, 60_000);

  it("checks unpinned mcpServers imports without the network", async () => {
    const dir = tempConfigDir(
      `${GATE_MINIMAL_YAML.replace("tools: []", "")}mcpServers:\n  - server:\n      url: http://127.0.0.1:9999/mcp\n    overrides: []\n`,
    );
    const report = await runProbe("gate", { MCPGATE_ENV: "development" }, dir);
    expect(report.configError).toBeNull();
    expect(report.warnings.some((m) => m.includes("no imported MCP tool"))).toBe(true);
  }, 60_000);

  it("reports a missing config file as config error", async () => {
    const dir = path.join(tmpdir(), "atf-doctor-gate-no-such-dir");
    const report = await runProbe("gate", { MCPGATE_ENV: "development" }, dir);
    expect(report.configError).not.toBeNull();
    expect(report.configError).toContain("not found");
    const rows = buildRows("gate", report, {});
    expect(rows[0]?.status).toBe("fail");
  }, 60_000);

  it("honours MCPGATE_CONFIG_DIR from the env file when no directory is given", async () => {
    const dir = tempConfigDir(GATE_MINIMAL_YAML);
    const report = await runProbe("gate", { MCPGATE_ENV: "development", MCPGATE_CONFIG_DIR: dir });
    expect(report.configError).toBeNull();
    expect(report.warnings.some((m) => m.includes('policies.defaultEffect is "allow"'))).toBe(true);
  }, 60_000);
});

describe("manifest mode", () => {
  // A development deployment whose infrastructure (database, models) is
  // supplied through the overrides escape hatch, so every probe can load.
  // The evidence key is a synthetic placeholder behind a file: pointer — the
  // posture check fails the Runtime without any signing key at all.
  const keyFile = tempFile("evidence-key.pem", "synthetic-ed25519-placeholder-key");
  const GREEN_MANIFEST = [
    "apiVersion: atf.dev/v1alpha1",
    "profile: dev",
    "keys:",
    `  evidence: file:${keyFile}`,
    "overrides:",
    "  runtime:",
    '    AUTHN_MODE: "disabled"',
    "  search:",
    '    POSTGRES_URL: "postgres://CHANGE_ME"',
    '    EMBED_URL: "http://127.0.0.1:8080/v1/embeddings"',
    '    EMBED_MODEL: "CHANGE_ME"',
    "  extract:",
    '    VISION_URL: "http://127.0.0.1:8000"',
    '    VISION_MODEL: "CHANGE_ME"',
    '    TENANT_ISOLATION_ENABLED: "false"',
    "",
  ].join("\n");

  it("parses --manifest into manifest mode", () => {
    expect(parseArgs(["--manifest", "atf.yaml"])).toEqual({
      mode: "manifest",
      manifest: "atf.yaml",
      json: false,
    });
  });

  it("rejects --manifest combined with the single-service flags", () => {
    expect(() => parseArgs(["--manifest", "a", "--service", "runtime"])).toThrow(
      /cannot be combined/,
    );
    expect(() => parseArgs(["--manifest", "a", "--env-file", "e"])).toThrow(/cannot be combined/);
  });

  it("still requires --service without --manifest", () => {
    expect(() => parseArgs([])).toThrow(/--service is required/);
  });

  it("derives one target per rendered env file, gate labels carry the name", () => {
    const manifestYaml = [
      "apiVersion: atf.dev/v1alpha1",
      "profile: dev",
      "services:",
      "  gate:",
      "    - name: crm",
      "      configDir: /etc/mcpgate/crm",
      "",
    ].join("\n");
    // Render through the same pipeline the doctor uses, then map to targets.
    const manifest = parseManifest(parseYamlSubset(manifestYaml));
    const targets = manifestTargets(manifest, renderDeployment(manifest));
    expect(targets.map((t) => t.label)).toEqual(["runtime", "search", "extract", "gate:crm"]);
    const gate = targets[3];
    expect(gate?.service).toBe("gate");
    expect(gate?.configDir).toBe("/etc/mcpgate/crm");
    // The env view is the rendered file parsed back, not an ad-hoc object.
    expect(gate?.env.ATF_PROFILE).toBe("development");
  });

  it("probes every service of a green manifest in one run", async () => {
    const rows = await collectManifestRows(GREEN_MANIFEST);
    const services = new Set(rows.map((r) => r.service));
    expect(services.has("runtime")).toBe(true);
    expect(services.has("search")).toBe(true);
    expect(services.has("extract")).toBe(true);
    // Nothing fails; the disabled auth mode is the expected warning.
    expect(rows.filter((r) => r.status === "fail")).toEqual([]);
    expect(
      rows.some((r) => r.service === "runtime" && r.check === "authn_mode" && r.status === "warn"),
    ).toBe(true);
  }, 180_000);

  it("folds an inconsistent manifest into a single fail row", async () => {
    const broken = [
      "apiVersion: atf.dev/v1alpha1",
      "profile: dev",
      "tenancy:",
      "  mode: multi",
      "overrides:",
      "  runtime:",
      '    TENANT_RLS_ENABLED: "false"',
      "",
    ].join("\n");
    const rows = await collectManifestRows(broken);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.service).toBe("manifest");
    expect(rows[0]?.status).toBe("fail");
    expect(rows[0]?.detail).toContain("multi");
  });

  it("reports a Gate's configDir: missing declared dir fails, absent warns", async () => {
    const gateDir = tempConfigDir(GATE_MINIMAL_YAML);
    const manifestYaml = [
      "apiVersion: atf.dev/v1alpha1",
      "profile: dev",
      "services:",
      "  gate:",
      `    - name: crm`,
      `      configDir: ${gateDir}`,
      "    - name: ops",
      "",
    ].join("\n");
    const rows = await collectManifestRows(manifestYaml);
    const crm = rows.filter((r) => r.service === "gate:crm");
    // The declared directory exists: the Gate probe ran and found its config.
    expect(crm.length).toBeGreaterThan(0);
    expect(crm.some((r) => r.check === "prod-gate" && r.status === "warn")).toBe(true);
    const ops = rows.filter((r) => r.service === "gate:ops");
    expect(ops).toHaveLength(1);
    expect(ops[0]?.check).toBe("config_dir");
    expect(ops[0]?.status).toBe("warn");
  }, 180_000);
});

// The JSON report is read by scripts, so its form is a contract: a renamed,
// missing or additional field must fail here.
describe("--json document", () => {
  async function doctor(...args: string[]): Promise<{ code: number; report: Record<string, unknown> }> {
    const child = Bun.spawn(
      [process.execPath, "run", path.join(import.meta.dir, "atf-doctor.ts"), ...args, "--json"],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [stdout, code] = await Promise.all([new Response(child.stdout).text(), child.exited]);
    // Nothing but the document goes to stdout.
    return { code, report: JSON.parse(stdout) as Record<string, unknown> };
  }
  const text = expect.any(String);
  const status = expect.stringMatching(/^(ok|warn|fail)$/);

  it("reports a service that loads", async () => {
    const file = tempFile(
      "json-search.env",
      [
        "POSTGRES_URL=postgres://CHANGE_ME",
        "EMBED_URL=http://127.0.0.1:8080/v1/embeddings",
        "EMBED_MODEL=CHANGE_ME",
        "",
      ].join("\n"),
    );
    const { code, report } = await doctor("--service", "search", "--env-file", file);
    expect(code).toBe(0);
    const warnings = report.warnings as string[];
    expect(warnings.length).toBeGreaterThan(0);
    expect(report).toStrictEqual({
      service: "search",
      status: "warn",
      configError: null,
      fatal: [],
      warnings: warnings.map(() => text),
      posture: null,
      checks: warnings.map((detail) => ({ check: "prod-gate", status: "warn", detail })),
    });
  }, 60_000);

  it("reports a config that does not load", async () => {
    const file = tempFile("json-empty.env", "PORT=8080\n");
    const { code, report } = await doctor("--service", "search", "--env-file", file);
    expect(code).toBe(1);
    const detail = "Missing required environment variable: POSTGRES_URL";
    expect(report).toStrictEqual({
      service: "search",
      status: "fail",
      configError: detail,
      fatal: [],
      warnings: [],
      posture: null,
      checks: [{ check: "config", status: "fail", detail }],
    });
  }, 60_000);

  it("reports the Runtime with its posture", async () => {
    const file = tempFile("json-runtime.env", "AUTHN_MODE=disabled\n");
    const { code, report } = await doctor("--service", "runtime", "--env-file", file);
    expect(code).toBe(1);
    const warnings = report.warnings as string[];
    const posture = report.posture as { checks: { id: string; status: string; message: string }[] };
    // The ids are what a script selects by.
    const ids = [
      "evidence_key",
      "anchors",
      "timestamps",
      "independent_witness",
      "egress",
      "taint",
      "disclosure",
      "policy",
      "receipts",
      "shared_state",
      "audit_pseudonym_pepper",
      "pii_vault",
      "approval_gate",
      "auth_mode",
      "replicas",
      "rls",
      "sandbox",
      "token_algorithm",
      "transport",
      "manifest_overrides",
    ];
    const reported = posture.checks.filter((c) => c.id !== "flow_load");
    expect(reported.map((c) => c.id)).toEqual(ids);
    expect(report).toStrictEqual({
      service: "runtime",
      status: "fail",
      configError: null,
      fatal: [],
      warnings: warnings.map(() => text),
      posture: {
        generatedAt: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T[\d:.]+Z$/),
        operationalProfile: "development",
        preset: null,
        status: "fail",
        score: expect.any(Number),
        summary: { ok: expect.any(Number), warn: expect.any(Number), fail: expect.any(Number) },
        checks: posture.checks.map(() => ({
          id: text,
          area: text,
          status,
          message: text,
          weight: expect.any(Number),
        })),
        productionGate: { fatal: [], warnings },
      },
      checks: [
        ...warnings.map((detail) => ({ check: "prod-gate", status: "warn", detail })),
        { check: "flows_dir", status: "warn", detail: text },
        { check: "posture:score", status: "fail", detail: text },
        ...reported.map((c) => ({ check: `posture:${c.id}`, status: c.status, detail: c.message })),
        { check: "authn_mode", status: "warn", detail: text },
      ],
    });
  }, 60_000);

  it("reports a manifest", async () => {
    const file = tempFile(
      "json-atf.yaml",
      [
        "apiVersion: atf.dev/v1alpha1",
        "profile: dev",
        "tenancy:",
        "  mode: multi",
        "overrides:",
        "  runtime:",
        '    TENANT_RLS_ENABLED: "false"',
        "",
      ].join("\n"),
    );
    const { code, report } = await doctor("--manifest", file);
    expect(code).toBe(1);
    expect(report).toStrictEqual({
      mode: "manifest",
      status: "fail",
      services: 1,
      checks: [{ service: "manifest", check: "manifest", status: "fail", detail: text }],
    });
  }, 60_000);
});
