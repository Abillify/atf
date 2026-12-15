// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Quickstart example test (WS09-T10, ADR 0065).
 *
 * `deploy/examples/atf.yaml` is the declared form of the quickstart stack.
 * This test keeps it honest against the two things it must agree with:
 *
 *   1. `.env.example` — the file the quickstart actually boots from. Every
 *      variable there is either a compose host-level knob (a published port or
 *      the image version, which the manifest deliberately does NOT render —
 *      those belong to compose, not to a service's environment) or a service
 *      variable that the rendered output must reproduce with the same value.
 *   2. The WS-09 acceptance criterion: a multi-tenant production deployment is
 *      expressible in under 40 manifest lines.
 *
 * The equivalence is functional, not textual: the manifest renders a
 * `TRUST_PROXY=true` the bare compose stack omits (the schema has no
 * `tls.mode: none`, so the closest expressible posture for a loopback stack is
 * proxy-terminated). That single documented delta is asserted explicitly
 * rather than hidden in a diff.
 */

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  formatEnvFile,
  parseManifest,
  parseYamlSubset,
  renderDeployment,
  type RenderedEnv,
} from "../packages/deployment-manifest/src/index.ts";

const EXAMPLE_PATH = new URL("../deploy/examples/atf.yaml", import.meta.url);
const ENV_EXAMPLE_PATH = new URL("../deploy/examples/.env.example", import.meta.url);

const manifest = parseManifest(parseYamlSubset(readFileSync(EXAMPLE_PATH, "utf8")));
const deployment = renderDeployment(manifest);

function envFor(target: string): RenderedEnv {
  return envIn(deployment, target);
}

function envIn(
  rendered: ReturnType<typeof renderDeployment>,
  target: string,
): RenderedEnv {
  const found = rendered.env.find((e) => e.target === target);
  if (found === undefined) throw new Error(`no rendered env for ${target}`);
  return found;
}

/** Parse `.env.example` into KEY=VALUE, ignoring comments and blanks. */
function readEnvExample(): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of readFileSync(ENV_EXAMPLE_PATH, "utf8").split("\n")) {
    const trimmed = line.trim();
    if (trimmed === "" || trimmed.startsWith("#")) continue;
    const eq = trimmed.indexOf("=");
    if (eq === -1) throw new Error(`.env.example: not a KEY=VALUE line: ${line}`);
    out[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return out;
}

describe("quickstart atf.yaml (WS09-T10)", () => {
  test("the example manifest parses and renders every service", () => {
    expect(manifest.profile).toBe("dev");
    expect(manifest.tenancy.mode).toBe("single");
    const targets = deployment.env.map((e) => e.target);
    expect(targets).toContain("runtime");
    expect(targets).toContain("search");
    expect(targets).toContain("extract");
    expect(targets).toContain("gate");
  });

  test("renders the development profile the quickstart boots with", () => {
    // The quickstart is a dev stack: every service resolves ATF_PROFILE to
    // `development`, matching compose.yaml's NODE_ENV/APP_ENV=development.
    for (const env of deployment.env) {
      expect(env.vars.ATF_PROFILE).toBe("development");
    }
  });

  test("the Gate keeps its compose config directory", () => {
    // compose.yaml mounts ./gate at /config and sets MCPGATE_CONFIG_DIR=/config;
    // the manifest declares the same directory so the rendered env matches.
    const gate = envFor("gate");
    expect(gate.gateName).toBe("quickstart");
    expect(gate.vars.MCPGATE_CONFIG_DIR).toBe("/config");
  });

  test("single-tenant quickstart renders no RLS variables", () => {
    for (const env of deployment.env) {
      expect(env.vars.TENANT_RLS_ENABLED).toBeUndefined();
      expect(env.vars.TENANT_RLS_REQUIRED).toBeUndefined();
    }
  });

  test("the declared provider is the mock, with no literal key", () => {
    // A committed manifest never carries a key (ADR 0065 §3). The quickstart's
    // placeholder key is injected by compose, not the manifest, so the rendered
    // PROVIDERS entry has the mock URL and no apiKey field.
    const providers = JSON.parse(envFor("runtime").vars.PROVIDERS ?? "[]");
    expect(providers).toHaveLength(1);
    expect(providers[0].name).toBe("quickstart");
    expect(providers[0].url).toBe("http://model-mock:8080/v1");
    expect(providers[0].apiKey).toBeUndefined();
  });

  test("every .env.example variable is a compose knob or reproduced by the render", () => {
    const exampleVars = readEnvExample();
    // Compose host-level knobs: published ports and the image version. These
    // configure compose itself, not a service's environment, so the manifest
    // correctly renders none of them.
    const composeKnob = /^ATF_(RUNTIME|CONTROL|SEARCH|GATE|EXTRACT)_PORT$/;
    for (const [name, value] of Object.entries(exampleVars)) {
      if (composeKnob.test(name) || name === "ATF_VERSION") {
        for (const env of deployment.env) {
          expect(env.vars[name]).toBeUndefined();
        }
        continue;
      }
      // The only service-facing variable in .env.example is the approval
      // timeout, which compose maps onto the Runtime's APPROVAL_TIMEOUT_MS.
      expect(name).toBe("ATF_APPROVAL_TIMEOUT_MS");
      expect(envFor("runtime").vars.APPROVAL_TIMEOUT_MS).toBe(value);
    }
  });

  test("the documented delta is TRUST_PROXY on the proxy-aware services", () => {
    // ANNAHME (WS09-T10): the schema has no tls.mode: none, so the quickstart's
    // loopback HTTP renders as proxy-terminated, adding TRUST_PROXY=true to
    // Search, Extract and the Gate — the three services whose config schema
    // reads it. The Runtime is deliberately excluded: it has no TRUST_PROXY
    // variable (its proxy mode is the `trust-proxy` preset, ADR 0038), and the
    // mapping test would reject a rendered variable it does not declare. This
    // is the sole delta over the bare compose stack; asserting it here keeps
    // the "functional equivalence" claim honest.
    expect(envFor("runtime").vars.TRUST_PROXY).toBeUndefined();
    for (const target of ["search", "extract", "gate"]) {
      expect(envFor(target).vars.TRUST_PROXY).toBe("true");
    }
  });

  test("rendering the example is deterministic", () => {
    const again = renderDeployment(parseManifest(parseYamlSubset(readFileSync(EXAMPLE_PATH, "utf8"))));
    expect(again.env.map((e) => formatEnvFile(e))).toEqual(
      deployment.env.map((e) => formatEnvFile(e)),
    );
  });
});

describe("WS-09 acceptance: a multi-tenant production deployment fits in < 40 lines", () => {
  test("a hardened multi-tenant manifest is under 40 lines and renders RLS everywhere", () => {
    const prod = [
      "apiVersion: atf.dev/v1alpha1",
      "profile: production",
      "preset: regulated-multitenant",
      "tenancy:",
      "  mode: multi",
      "  issuerTenants:",
      "    https://idp.example.com/: [acme, globex]",
      "identity:",
      "  oidcIssuer: https://idp.example.com/",
      "  audiences:",
      "    runtime: atf-runtime",
      "    crm: atf-crm-txn",
      "services:",
      "  runtime:",
      "    url: https://atf.example.com",
      "    replicas: 3",
      "  gate:",
      "    - name: crm",
      "      url: https://crm.example.com",
      "      configDir: /etc/atf/gate/crm",
      "      transactionAudience: atf-crm-txn",
      "  search:",
      "    url: https://search.example.com",
      "  extract:",
      "    url: https://extract.example.com",
      "    converter: isolated",
      "tls:",
      "  mode: terminated-by-proxy",
      "keys:",
      "  evidence: file:/run/secrets/evidence.pem",
      "  receipts: file:/run/secrets/receipts.pem",
      "  transaction: file:/run/secrets/txn.pem",
    ];
    expect(prod.length).toBeLessThan(40);
    const rendered = renderDeployment(parseManifest(parseYamlSubset(prod.join("\n"))));
    // Multi-tenancy turns RLS on in both enforcing services.
    expect(envIn(rendered, "runtime").vars.TENANT_RLS_ENABLED).toBe("true");
    expect(envIn(rendered, "search").vars.TENANT_RLS_ENABLED).toBe("true");
    // The Gate's transaction audience lands on both sides of the wire.
    expect(envIn(rendered, "runtime").vars.AGENT_TRANSACTION_AUDIENCES).toContain(
      "atf-crm-txn",
    );
    expect(envIn(rendered, "gate").vars.MCPGATE_TRANSACTION_AUDIENCE).toBe("atf-crm-txn");
  });
});
