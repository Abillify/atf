// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { afterEach, describe, expect, it } from "bun:test";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { loadConfig, rejectRemovedOptions } from "../../src/config/loader.ts";

let dirs: string[] = [];

function makeConfigDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "mcpgate-cfg-"));
  dirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const d of dirs) rmSync(d, { recursive: true, force: true });
  dirs = [];
});

const BASE = `
server: { port: 3000 }
auth:
  mode: static
  static:
    tokens:
      - token: \${TEST_TOKEN:-fallback-token}
        username: u
`;

describe("loadConfig", () => {
  it("interpolates env vars with fallbacks", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TEST_TOKEN = "from-env";
    const { config } = loadConfig(dir);
    expect(config.auth.static?.tokens[0]?.token).toBe("from-env");
    delete process.env.TEST_TOKEN;
  });

  it("interpolates an environment reference from its _FILE pointer (ADR 0040)", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    const secretFile = join(dir, "token.secret");
    writeFileSync(secretFile, "from-file\n");
    delete process.env.TEST_TOKEN;
    process.env.TEST_TOKEN_FILE = secretFile;
    try {
      const { config } = loadConfig(dir);
      expect(config.auth.static?.tokens[0]?.token).toBe("from-file");
    } finally {
      delete process.env.TEST_TOKEN_FILE;
    }
  });

  it("refuses an environment reference whose variable and _FILE pointer are both set", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    const secretFile = join(dir, "token.secret");
    writeFileSync(secretFile, "from-file\n");
    process.env.TEST_TOKEN = "from-env";
    process.env.TEST_TOKEN_FILE = secretFile;
    try {
      expect(() => loadConfig(dir)).toThrow(/TEST_TOKEN and TEST_TOKEN_FILE are both set/);
    } finally {
      delete process.env.TEST_TOKEN;
      delete process.env.TEST_TOKEN_FILE;
    }
  });

  it("loads a per-tool directory and resolves queryFile", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    const toolDir = join(dir, "tools", "orders");
    mkdirSync(toolDir, { recursive: true });
    writeFileSync(
      join(toolDir, "tool.yaml"),
      "name: orders\ntype: database\ndatabase: main\nqueryFile: q.sql\n",
    );
    writeFileSync(join(toolDir, "q.sql"), "SELECT 1 WHERE u = :ctx.username");
    const { config } = loadConfig(dir);
    const tool = config.tools.find((t) => t.name === "orders");
    expect(tool?.type).toBe("database");
    if (tool?.type !== "database") throw new Error("expected a database tool");
    expect(tool.query).toContain(":ctx.username");
  });

  it("coerces string booleans (boolish) from env interpolation", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: exercises env-interpolation syntax in config values
      BASE + "\nmonitoring:\n  enabled: '${X:-false}'\n",
    );
    const { config } = loadConfig(dir);
    expect(config.monitoring.enabled).toBe(false);
  });

  it("rejects duplicate tool names", () => {
    const dir = makeConfigDir();
    const dup =
      BASE +
      "\ntools:\n" +
      "  - { name: t, type: database, database: d, query: 'select 1' }\n" +
      "  - { name: t, type: database, database: d, query: 'select 2' }\n";
    writeFileSync(join(dir, "config.yaml"), dup);
    expect(() => loadConfig(dir)).toThrow(/Duplicate tool name/);
  });

  it("rejects a database tool without query or queryFile", () => {
    const dir = makeConfigDir();
    const bad = BASE + "\ntools:\n  - { name: t, type: database, database: d }\n";
    writeFileSync(join(dir, "config.yaml"), bad);
    expect(() => loadConfig(dir)).toThrow(/must define 'query' or 'queryFile'/);
  });
});


describe("schema compatibility config", () => {
  it("defaults reload compatibility checks to report", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    expect(loadConfig(dir).config.schemaCompatibility.mode).toBe("report");
  });

  it("overrides the mode from MCP_SCHEMA_COMPATIBILITY_MODE", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE + "\nschemaCompatibility: { mode: report }\n",
    );
    process.env.MCP_SCHEMA_COMPATIBILITY_MODE = "strict";
    try {
      expect(loadConfig(dir).config.schemaCompatibility.mode).toBe("strict");
    } finally {
      delete process.env.MCP_SCHEMA_COMPATIBILITY_MODE;
    }
  });

  it("rejects an invalid MCP_SCHEMA_COMPATIBILITY_MODE", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.MCP_SCHEMA_COMPATIBILITY_MODE = "enforce";
    try {
      expect(() => loadConfig(dir)).toThrow(
        /MCP_SCHEMA_COMPATIBILITY_MODE must be report or strict/,
      );
    } finally {
      delete process.env.MCP_SCHEMA_COMPATIBILITY_MODE;
    }
  });
});

describe("trust proxy config (Req 6.12)", () => {
  it("defaults to trusting one proxy hop", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    expect(loadConfig(dir).config.server.trustProxy).toBe(1);
  });

  it("takes a boolean from TRUST_PROXY", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TRUST_PROXY = "false";
    try {
      expect(loadConfig(dir).config.server.trustProxy).toBe(false);
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  it("takes a hop count from TRUST_PROXY", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TRUST_PROXY = "2";
    try {
      expect(loadConfig(dir).config.server.trustProxy).toBe(2);
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  it("lets TRUST_PROXY override the YAML value", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      "server: { port: 3000, trustProxy: 3 }\n" +
        BASE.slice(BASE.indexOf("auth:")),
    );
    process.env.TRUST_PROXY = "false";
    try {
      expect(loadConfig(dir).config.server.trustProxy).toBe(false);
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  it("rejects an invalid TRUST_PROXY", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TRUST_PROXY = "sometimes";
    try {
      expect(() => loadConfig(dir)).toThrow(
        /TRUST_PROXY must be true, false, or a hop count/,
      );
    } finally {
      delete process.env.TRUST_PROXY;
    }
  });

  it("accepts a YAML hop count or boolean string", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      "server: { port: 3000, trustProxy: '2' }\n" +
        BASE.slice(BASE.indexOf("auth:")),
    );
    expect(loadConfig(dir).config.server.trustProxy).toBe(2);
  });
});

// (ADR 0070): server TLS env contract, same variables and pairing
// rule as Search/Extract. Env overrides YAML; a half-configured listener fails
// the load instead of silently serving plain HTTP.
describe("server TLS config", () => {
  const tlsEnv = [
    "TLS_CERT_FILE",
    "TLS_KEY_FILE",
    "TLS_CLIENT_CA_FILE",
    "TLS_ALLOWED_SPIFFE_IDS",
  ] as const;
  afterEach(() => {
    for (const name of tlsEnv) delete process.env[name];
  });

  it("leaves tls unset without env or YAML (plain HTTP default)", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    expect(loadConfig(dir).config.server.tls).toBeUndefined();
  });

  it("enables tls from TLS_CERT_FILE + TLS_KEY_FILE", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_CERT_FILE = "/etc/tls/server.crt";
    process.env.TLS_KEY_FILE = "/etc/tls/server.key";
    expect(loadConfig(dir).config.server.tls).toEqual({
      certFile: "/etc/tls/server.crt",
      keyFile: "/etc/tls/server.key",
    });
  });

  it("reads a full tls block from YAML alone", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      "server:\n" +
        "  port: 3000\n" +
        "  tls:\n" +
        "    certFile: /etc/tls/server.crt\n" +
        "    keyFile: /etc/tls/server.key\n" +
        "    clientCaFile: /etc/tls/client-ca.pem\n" +
        BASE.slice(BASE.indexOf("auth:")),
    );
    expect(loadConfig(dir).config.server.tls).toEqual({
      certFile: "/etc/tls/server.crt",
      keyFile: "/etc/tls/server.key",
      clientCaFile: "/etc/tls/client-ca.pem",
    });
  });

  it("lets TLS_CLIENT_CA_FILE complete a YAML cert/key pair (mTLS)", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      "server:\n" +
        "  port: 3000\n" +
        "  tls:\n" +
        "    certFile: /etc/tls/server.crt\n" +
        "    keyFile: /etc/tls/server.key\n" +
        BASE.slice(BASE.indexOf("auth:")),
    );
    process.env.TLS_CLIENT_CA_FILE = "/etc/tls/client-ca.pem";
    expect(loadConfig(dir).config.server.tls?.clientCaFile).toBe("/etc/tls/client-ca.pem");
  });

  it("rejects TLS_CERT_FILE without TLS_KEY_FILE", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_CERT_FILE = "/etc/tls/server.crt";
    expect(() => loadConfig(dir)).toThrow(
      /TLS_CERT_FILE and TLS_KEY_FILE must be set together/,
    );
  });

  it("rejects TLS_KEY_FILE without TLS_CERT_FILE", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_KEY_FILE = "/etc/tls/server.key";
    expect(() => loadConfig(dir)).toThrow(
      /TLS_CERT_FILE and TLS_KEY_FILE must be set together/,
    );
  });

  it("rejects a lone TLS_CLIENT_CA_FILE", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_CLIENT_CA_FILE = "/etc/tls/client-ca.pem";
    expect(() => loadConfig(dir)).toThrow(
      /TLS_CERT_FILE and TLS_KEY_FILE must be set together/,
    );
  });

  // (ADR 0070 (d)): the SPIFFE URI-SAN allowlist rides on top of mTLS.
  it("reads TLS_ALLOWED_SPIFFE_IDS as a comma-separated list", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_CERT_FILE = "/etc/tls/server.crt";
    process.env.TLS_KEY_FILE = "/etc/tls/server.key";
    process.env.TLS_CLIENT_CA_FILE = "/etc/tls/client-ca.pem";
    process.env.TLS_ALLOWED_SPIFFE_IDS =
      " spiffe://trust.example/ns/prod/sa/atf-gate , spiffe://trust.example/ns/prod/sa/atf-runtime ,";
    expect(loadConfig(dir).config.server.tls?.allowedSpiffeIds).toEqual([
      "spiffe://trust.example/ns/prod/sa/atf-gate",
      "spiffe://trust.example/ns/prod/sa/atf-runtime",
    ]);
  });

  it("leaves allowedSpiffeIds unset for a blank TLS_ALLOWED_SPIFFE_IDS", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_CERT_FILE = "/etc/tls/server.crt";
    process.env.TLS_KEY_FILE = "/etc/tls/server.key";
    process.env.TLS_ALLOWED_SPIFFE_IDS = "  ,  , ";
    expect(
      loadConfig(dir).config.server.tls?.allowedSpiffeIds,
    ).toBeUndefined();
  });

  it("lets TLS_ALLOWED_SPIFFE_IDS complete a YAML mTLS block", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      "server:\n" +
        "  port: 3000\n" +
        "  tls:\n" +
        "    certFile: /etc/tls/server.crt\n" +
        "    keyFile: /etc/tls/server.key\n" +
        "    clientCaFile: /etc/tls/client-ca.pem\n" +
        BASE.slice(BASE.indexOf("auth:")),
    );
    process.env.TLS_ALLOWED_SPIFFE_IDS =
      "spiffe://trust.example/ns/prod/sa/atf-gate";
    expect(loadConfig(dir).config.server.tls).toEqual({
      certFile: "/etc/tls/server.crt",
      keyFile: "/etc/tls/server.key",
      clientCaFile: "/etc/tls/client-ca.pem",
      allowedSpiffeIds: ["spiffe://trust.example/ns/prod/sa/atf-gate"],
    });
  });

  it("rejects TLS_ALLOWED_SPIFFE_IDS without TLS_CLIENT_CA_FILE", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_CERT_FILE = "/etc/tls/server.crt";
    process.env.TLS_KEY_FILE = "/etc/tls/server.key";
    process.env.TLS_ALLOWED_SPIFFE_IDS =
      "spiffe://trust.example/ns/prod/sa/atf-gate";
    expect(() => loadConfig(dir)).toThrow(
      /TLS_ALLOWED_SPIFFE_IDS requires TLS_CLIENT_CA_FILE/,
    );
  });

  it("rejects a lone TLS_ALLOWED_SPIFFE_IDS as an incomplete TLS pair", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TLS_ALLOWED_SPIFFE_IDS =
      "spiffe://trust.example/ns/prod/sa/atf-gate";
    expect(() => loadConfig(dir)).toThrow(
      /TLS_CERT_FILE and TLS_KEY_FILE must be set together/,
    );
  });
});

describe("tenant SQL validation config", () => {
  it("defaults semantic SQL validation to report", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    expect(loadConfig(dir).config.tenantIsolation.sqlValidationMode).toBe("report");
  });

  it("loads strict mode from the security environment contract", () => {
    const dir = makeConfigDir();
    writeFileSync(join(dir, "config.yaml"), BASE);
    process.env.TENANT_ISOLATION_SQL_VALIDATION_MODE = "strict";
    try {
      expect(loadConfig(dir).config.tenantIsolation.sqlValidationMode).toBe("strict");
    } finally {
      delete process.env.TENANT_ISOLATION_SQL_VALIDATION_MODE;
    }
  });

  it("preserves the minimum raw marker presence check", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntenantIsolation: { enabled: true }\n" +
        "tools:\n  - { name: t, type: database, database: d, query: 'select 1' }\n",
    );
    expect(() => loadConfig(dir)).toThrow(/Bind :ctx\.tenantId/);
  });

  it("leaves semantic marker quality to readiness diagnostics", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntenantIsolation: { enabled: true }\n" +
        "tools:\n" +
        "  - name: t\n    type: database\n    database: d\n" +
        "    query: \"select ':ctx.tenantId'\"\n",
    );
    expect(loadConfig(dir).config.tools).toHaveLength(1);
  });
});

describe("database tool pagination config (Req 6.5 / 6.6)", () => {
  it("rejects a paginated tool whose SQL already pages at top level", () => {
    for (const sql of [
      "select id from t LIMIT 10",
      "select TOP 10 id from t",
      "select id from t OFFSET 5 ROWS",
      "select id from t fetch first 10 rows only",
    ]) {
      const dir = makeConfigDir();
      writeFileSync(
        join(dir, "config.yaml"),
        BASE +
          "\ntools:\n" +
          `  - name: t\n    type: database\n    database: d\n    query: "${sql}"\n` +
          "    pagination: { enabled: true, orderBy: [id] }\n",
      );
      expect(() => loadConfig(dir)).toThrow(
        /already contains a top-level LIMIT/,
      );
    }
  });

  it("ignores LIMIT inside subqueries, strings and comments", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n" +
        '    query: "select id from (select id from t limit 10) x -- limit me\\n"\n' +
        "    pagination: { enabled: true, orderBy: [id] }\n",
    );
    expect(loadConfig(dir).config.tools).toHaveLength(1);
  });

  it("rejects pagination without orderBy (Req 6.6)", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select id from t'\n" +
        "    pagination: { enabled: true }\n",
    );
    expect(() => loadConfig(dir)).toThrow(
      /orderBy is required when pagination\.enabled/,
    );
  });

  it("rejects an orderBy entry that is not a plain column reference", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select id from t'\n" +
        "    pagination: { enabled: true, orderBy: ['lower(name); drop table x'] }\n",
    );
    expect(() => loadConfig(dir)).toThrow(/plain column references/);
  });

  it("rejects a keyset column missing from orderBy", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select id from t'\n" +
        "    pagination: { enabled: true, orderBy: [name], keyset: [id] }\n",
    );
    expect(() => loadConfig(dir)).toThrow(/must appear in pagination\.orderBy/);
  });

  it("accepts pagination with a valid orderBy and keyset", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select id from t'\n" +
        "    pagination: { enabled: true, orderBy: [created_at DESC, id], keyset: [created_at, id] }\n",
    );
    const tool = loadConfig(dir).config.tools.find((t) => t.name === "t");
    expect(
      (tool as { pagination?: { keyset?: string[] } }).pagination?.keyset,
    ).toEqual(["created_at", "id"]);
  });

  it("rejects a keyset that is only part of the orderBy columns (Req 6.6)", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select id from t'\n" +
        "    pagination: { enabled: true, orderBy: [created_at DESC, id], keyset: [id] }\n",
    );
    expect(() => loadConfig(dir)).toThrow(
      /keyset must list every pagination\.orderBy column, in the same order/,
    );
  });

  it("rejects a keyset whose column order differs from orderBy (Req 6.6)", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select id from t'\n" +
        "    pagination: { enabled: true, orderBy: [grp, id], keyset: [id, grp] }\n",
    );
    expect(() => loadConfig(dir)).toThrow(/in the same order/);
  });

  it("rejects keyset mode with a qualified orderBy column (Req 6.6)", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select t.id from t'\n" +
        "    pagination: { enabled: true, orderBy: [t.id], keyset: [id] }\n",
    );
    expect(() => loadConfig(dir)).toThrow(/requires unqualified orderBy column names/);
  });

  it("rejects a keyset column that is also redacted (Req 6.6)", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        "\ntools:\n" +
        "  - name: t\n    type: database\n    database: d\n    query: 'select id, email from t'\n" +
        "    redact: [{ column: email }]\n" +
        "    pagination: { enabled: true, orderBy: [email], keyset: [email] }\n",
    );
    expect(() => loadConfig(dir)).toThrow(/also listed in redact/);
  });
});

// ── Req 6.13: MCP token exchange config ─────────────────────────────────────

const MCP_TOOL_BASE =
  "\ntools:\n" +
  "  - name: ds\n    type: mcp\n    targetTool: search\n" +
  "    server:\n      url: https://mcp.example.com\n";

const TOKEN_EXCHANGE_YAML =
  "      tokenExchange:\n" +
  "        tokenEndpoint: https://idp.example.com/token\n" +
  "        clientId: atf-gate\n" +
  "        clientSecretEnv: MCP_DS_SECRET\n" +
  "        audience: downstream-mcp\n";

describe("loadConfig — MCP token exchange (Req 6.13)", () => {
  it("resolves clientSecretEnv (and actor) into clientSecret", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE + MCP_TOOL_BASE + TOKEN_EXCHANGE_YAML,
    );
    process.env.MCP_DS_SECRET = "resolved-secret";
    try {
      const tool = loadConfig(dir).config.tools.find((t) => t.name === "ds");
      const exchange = (
        tool as { server?: { tokenExchange?: { clientSecret?: string } } }
      ).server?.tokenExchange;
      expect(exchange?.clientSecret).toBe("resolved-secret");
    } finally {
      delete process.env.MCP_DS_SECRET;
    }
  });

  it("aborts startup when the referenced secret env var is unset", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE + MCP_TOOL_BASE + TOKEN_EXCHANGE_YAML,
    );
    delete process.env.MCP_DS_SECRET;
    expect(() => loadConfig(dir)).toThrow(
      /MCP_DS_SECRET, which is unset or empty/,
    );
  });

  it("stops on the removed forwardBearerToken", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE + MCP_TOOL_BASE + "      forwardBearerToken: true\n",
    );
    expect(() => loadConfig(dir)).toThrow(
      /tools\[ds\]\.server\.forwardBearerToken was removed; use server\.tokenExchange/,
    );
  });

  it("resolves an actor clientSecretEnv too", () => {
    const dir = makeConfigDir();
    writeFileSync(
      join(dir, "config.yaml"),
      BASE +
        MCP_TOOL_BASE +
        TOKEN_EXCHANGE_YAML +
        "        actor:\n" +
        "          grant: client_credentials\n" +
        "          clientId: atf-actor\n" +
        "          clientSecretEnv: MCP_ACTOR_SECRET\n",
    );
    process.env.MCP_DS_SECRET = "ds-secret";
    process.env.MCP_ACTOR_SECRET = "actor-secret";
    try {
      const tool = loadConfig(dir).config.tools.find((t) => t.name === "ds");
      const actor = (
        tool as {
          server?: { tokenExchange?: { actor?: { clientSecret?: string } } };
        }
      ).server?.tokenExchange?.actor;
      expect(actor?.clientSecret).toBe("actor-secret");
    } finally {
      delete process.env.MCP_DS_SECRET;
      delete process.env.MCP_ACTOR_SECRET;
    }
  });
});

describe("removed options", () => {
  it("names every removed option that is still set and its replacement", () => {
    let message = "";
    try {
      rejectRemovedOptions(
        {
          auth: {
            oauth: {
              allowAnyIssuer: true,
              additionalIssuers: [{}, { allowAnyAudience: "true" }],
            },
          },
          mcpServers: [{ name: "crm", server: { forwardBearerToken: "yes" } }],
          tools: [{ name: "task_create", type: "taigaApi", enabled: false }],
        },
        { AUTHORIZATION_ENABLED: "false", TENANT_ISOLATION_DEFAULT_TENANT_ID: "acme" },
      );
    } catch (error) {
      message = String(error);
    }
    for (const part of [
      "AUTHORIZATION_ENABLED was removed; use AUTHZ_ENABLED",
      "TENANT_ISOLATION_DEFAULT_TENANT_ID was removed; use DEFAULT_TENANT_ID",
      "auth.oauth.allowAnyIssuer was removed",
      "auth.oauth.additionalIssuers[1].allowAnyAudience was removed",
      "mcpServers[crm].server.forwardBearerToken was removed",
      "tools[task_create]: type taigaApi was removed; use an mcp tool with server.tokenExchange",
    ]) {
      expect(message).toContain(part);
    }
  });

  it("accepts a removed switch that is off, and current names", () => {
    expect(() =>
      rejectRemovedOptions(
        {
          auth: { oauth: { allowAnyIssuer: false, allowAnyAudience: "false" } },
          tools: [{ name: "a", server: { forwardBearerToken: false } }, null],
        },
        { AUTHZ_ENABLED: "true", DEFAULT_TENANT_ID: "acme", AUTHORIZATION_ENABLED: " " },
      ),
    ).not.toThrow();
  });
});
