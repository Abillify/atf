// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Manifest → environment mapping (`src/render.ts`)
 *
 * This file IS the mapping table: every variable the generator can
 * produce is named here, and `scripts/atf-config-mapping.test.ts` asserts each
 * one exists in the owning service's section of `docs/CONFIGURATION.md`. The
 * services keep reading only the environment (ADR 0065); this translates the
 * declared deployment into that environment.
 *
 * Conventions:
 *   - output is deterministic: variables sorted, JSON objects built with
 *     sorted keys, no timestamps;
 *   - `file:` secret references become the service's `NAME_FILE` pointer
 *     (ADR 0040); `env:VAR` references emit nothing but a comment — the value
 *     is already in the process environment by declaration, and a rendered
 *     file must not launder it into a committed artifact;
 *   - `overrides` are passed through verbatim and reported — the escape hatch
 *     stays visible (ADR 0065 §5).
 */

import type { GateService, Manifest, SecretRef } from "./manifest.ts";

/** Services the generator renders per-deployment env files for. */
export type RenderTarget = "runtime" | "search" | "extract" | "gate";

/** One rendered env file: sorted variables plus explanatory comments. */
export interface RenderedEnv {
  /** File name under `--out`, e.g. `runtime.env` or `gate-crm.env`. */
  fileName: string;
  target: RenderTarget;
  /** Gate name for gate targets. */
  gateName?: string;
  /** Variable → value; insertion order is irrelevant, rendering sorts. */
  vars: Record<string, string>;
  /** Comment lines emitted above the variables (env:-references, notes). */
  comments: string[];
}

/** A small Gate YAML fragment the manifest can declare. */
export interface RenderedGateFragment {
  fileName: string;
  gateName: string;
  yaml: string;
}

export interface RenderReport {
  /** Every override the manifest carried: `<service>.<VAR>`. */
  overrides: string[];
  /** Operator-facing notes (skipped mappings, assumptions applied). */
  notes: string[];
}

export interface RenderedDeployment {
  env: RenderedEnv[];
  gateFragments: RenderedGateFragment[];
  report: RenderReport;
}

/** Strip the `file:`/`env:` scheme from a secret reference. */
function refTarget(ref: SecretRef): { kind: "file" | "env"; value: string } {
  if (ref.startsWith("file:")) return { kind: "file", value: ref.slice("file:".length) };
  return { kind: "env", value: ref.slice("env:".length) };
}

/**
 * Add a secret to a target: `file:` → `NAME_FILE=<path>`, `env:` → no variable
 * (comment only). Returns nothing; mutates `vars`/`comments`.
 */
function addSecret(
  vars: Record<string, string>,
  comments: string[],
  name: string,
  ref: SecretRef | undefined,
): void {
  if (ref === undefined) return;
  const { kind, value } = refTarget(ref);
  if (kind === "file") {
    vars[`${name}_FILE`] = value;
    return;
  }
  comments.push(`${name}: provided through env:${value} (not written to this file)`);
}

/** Deterministic JSON: object keys sorted so the same manifest renders byte-identical. */
function stableJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => stableJson(v)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, v]) => v !== undefined)
    .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableJson(v)}`).join(",")}}`;
}

/**
 * The manifest's profile vocabulary is `production | staging | dev`; the
 * services' closed `ATF_PROFILE` set is `development | staging | production |
 * test` (docs/CONFIGURATION.md). `dev` maps to `development`; the others pass
 * through unchanged.
 */
export function atfProfileValue(profile: Manifest["profile"]): string {
  return profile === "dev" ? "development" : profile;
}

/**
 * Render the whole deployment: one env file per Runtime/Search/Extract and per
 * Gate, plus Gate YAML fragments for the settings that live in the Gate's
 * config.yaml rather than the environment.
 */
export function renderDeployment(manifest: Manifest): RenderedDeployment {
  const notes: string[] = [];
  const multi = manifest.tenancy.mode === "multi";
  const viaProxy = manifest.tls.mode === "terminated-by-proxy";

  // ---- Runtime ----------------------------------------------------------
  const runtime: RenderedEnv = {
    fileName: "runtime.env",
    target: "runtime",
    vars: {},
    comments: [],
  };
  runtime.vars.ATF_PROFILE = atfProfileValue(manifest.profile);
  if (manifest.preset !== undefined) runtime.vars.ATF_PRESET = manifest.preset;
  if (multi) {
    runtime.vars.TENANT_ISOLATION_ENABLED = "true";
    runtime.vars.TENANT_RLS_ENABLED = "true";
    runtime.vars.TENANT_RLS_REQUIRED = "true";
  }
  if (Object.keys(manifest.tenancy.issuerTenants).length > 0) {
    runtime.vars.JWT_ISSUER_TENANTS = stableJson(manifest.tenancy.issuerTenants);
  }
  if (manifest.identity.oidcIssuer !== undefined) {
    runtime.vars.OIDC_ISSUER = manifest.identity.oidcIssuer;
  }
  // Convention: identity.audiences.runtime is the audience the Runtime itself
  // expects on operator/API tokens (OIDC_AUDIENCE).
  const runtimeAudience = manifest.identity.audiences.runtime;
  if (runtimeAudience !== undefined) runtime.vars.OIDC_AUDIENCE = runtimeAudience;
  if (manifest.services.runtime.url !== undefined) {
    runtime.vars.PUBLIC_URL = manifest.services.runtime.url;
  }
  // Peer version check (ADR 0066): every peer URL publishes its
  // { version, contracts } report on GET /health.
  const peerUrls = [
    ...manifest.services.gate.map((g) => g.url),
    manifest.services.search.url,
    manifest.services.extract.url,
  ].filter((u): u is string => u !== undefined);
  if (peerUrls.length > 0) {
    runtime.vars.PEER_HEALTH_URLS = peerUrls.map((u) => `${u}/health`).join(",");
  }
  // Gate transaction audiences: the Runtime mints per-server tokens, the Gate
  // expects its own (ADR-0035). Map gate name → audience.
  const audienceMap: Record<string, string> = {};
  for (const gate of manifest.services.gate) {
    if (gate.transactionAudience !== undefined) audienceMap[gate.name] = gate.transactionAudience;
  }
  if (Object.keys(audienceMap).length > 0) {
    runtime.vars.AGENT_TRANSACTION_AUDIENCES = stableJson(audienceMap);
  }
  addSecret(runtime.vars, runtime.comments, "EVIDENCE_SIGNING_KEY", manifest.keys.evidence);
  addSecret(runtime.vars, runtime.comments, "RECEIPT_SIGNING_KEY", manifest.keys.receipts);
  // EdDSA transaction tokens (HS256 was removed in 0.38): the Runtime signs
  // with this PKCS8 key and publishes the public key as JWKS.
  addSecret(runtime.vars, runtime.comments, "TRANSACTION_SIGNING_KEY", manifest.keys.transaction);
  renderProviders(manifest, runtime);

  // ---- Search -----------------------------------------------------------
  const search: RenderedEnv = {
    fileName: "search.env",
    target: "search",
    vars: {},
    comments: [],
  };
  search.vars.ATF_PROFILE = atfProfileValue(manifest.profile);
  if (multi) {
    search.vars.TENANT_ISOLATION_ENABLED = "true";
    search.vars.TENANT_RLS_ENABLED = "true";
    search.vars.TENANT_RLS_REQUIRED = "true";
  }
  if (manifest.identity.oidcIssuer !== undefined) {
    // Search trusts API token issuers as a JSON array; the manifest's single
    // shared issuer maps to one entry, with the Search audience when named.
    search.vars.API_OIDC_ISSUERS = stableJson([
      {
        issuer: manifest.identity.oidcIssuer,
        audience: manifest.identity.audiences.search ?? manifest.identity.audiences.runtime,
      },
    ]);
  }
  if (manifest.services.search.url !== undefined) {
    search.vars.PUBLIC_URL = manifest.services.search.url;
  }
  if (manifest.services.extract.url !== undefined) {
    search.vars.CONVERTER_URL = manifest.services.extract.url;
  }
  applyTls(search, manifest, viaProxy, notes, "Search");

  // ---- Extract ----------------------------------------------------------
  const extract: RenderedEnv = {
    fileName: "extract.env",
    target: "extract",
    vars: {},
    comments: [],
  };
  extract.vars.ATF_PROFILE = atfProfileValue(manifest.profile);
  extract.vars.CONVERTER_MODE = manifest.services.extract.converter;
  if (manifest.services.extract.url !== undefined) {
    extract.vars.PUBLIC_URL = manifest.services.extract.url;
  }
  if (manifest.services.search.url !== undefined) {
    extract.vars.SEARCH_URL = manifest.services.search.url;
  }
  applyTls(extract, manifest, viaProxy, notes, "Extract");

  // ---- Knowledge view (ADR 0037) -------------------------------------------
  renderKnowledgeView(manifest, runtime, search, extract, notes);

  // ---- Gates -------------------------------------------------------------
  const gates: RenderedEnv[] = [];
  const gateFragments: RenderedGateFragment[] = [];
  for (const gate of manifest.services.gate) {
    const env: RenderedEnv = {
      fileName: `gate-${gate.name}.env`,
      target: "gate",
      gateName: gate.name,
      vars: {},
      comments: [],
    };
    env.vars.ATF_PROFILE = atfProfileValue(manifest.profile);
    if (gate.configDir !== undefined) env.vars.MCPGATE_CONFIG_DIR = gate.configDir;
    if (gate.url !== undefined) env.vars.PUBLIC_URL = gate.url;
    if (gate.transactionAudience !== undefined) {
      env.vars.MCPGATE_TRANSACTION_AUDIENCE = gate.transactionAudience;
    }
    // The Gate verifies the Runtime's EdDSA transaction tokens against the
    // Runtime's published JWKS; the private key never leaves the Runtime.
    if (manifest.keys.transaction !== undefined) {
      if (manifest.services.runtime.url !== undefined) {
        env.vars.MCPGATE_TRANSACTION_JWKS_URI = `${manifest.services.runtime.url}/.well-known/atf-transaction-jwks.json`;
      } else {
        env.comments.push(
          "MCPGATE_TRANSACTION_JWKS_URI: set services.runtime.url so the Gate can verify transaction tokens",
        );
      }
    }
    if (viaProxy) env.vars.TRUST_PROXY = "true";
    gates.push(env);
    const fragment = renderGateFragment(gate, manifest, viaProxy, multi);
    if (fragment !== undefined) gateFragments.push(fragment);
  }

  // ---- Overrides (escape hatch, ADR 0065 §5) ------------------------------
  const overrideKeys: string[] = [];
  for (const [target, vars] of Object.entries(manifest.overrides)) {
    const targets: RenderedEnv[] =
      target === "runtime"
        ? [runtime]
        : target === "search"
          ? [search]
          : target === "extract"
            ? [extract]
            : gates;
    if (targets.length === 0) {
      // A gate override with no declared gate would be silently dropped —
      // surface it as a note instead of pretending it applied.
      notes.push(
        `overrides.gate ignored (${Object.keys(vars).length} variable(s)): no services.gate entry declares a Gate`,
      );
      continue;
    }
    for (const env of targets) {
      for (const [name, value] of Object.entries(vars)) {
        env.vars[name] = value;
        overrideKeys.push(`${target}.${name}`);
      }
    }
  }
  if (overrideKeys.length > 0) {
    overrideKeys.sort();
    notes.push(
      `overrides applied (escape hatch, review each): ${overrideKeys.join(", ")}`,
    );
    // ADR 0065 §5 / the posture score: the escape hatch must stay visible at runtime,
    // not just in the render report. The Runtime's posture check
    // `manifest_overrides` reads this record (names only, never values) and
    // lowers the score per override.
    runtime.vars.ATF_MANIFEST_OVERRIDES = overrideKeys.join(",");
  }

  return {
    env: [runtime, search, extract, ...gates],
    gateFragments,
    report: { overrides: overrideKeys.sort(), notes },
  };
}

/** Runtime default of `AGENT_TRANSACTION_ISSUER` (docs/CONFIGURATION.md). */
const RUNTIME_TRANSACTION_ISSUER = "aiperator";
/** Defaults of the services' `TRANSACTION_AUDIENCE` the knowledge reads must match. */
const SEARCH_TRANSACTION_AUDIENCE = "vectorsearch";
const EXTRACT_TRANSACTION_AUDIENCE = "extract";

/**
 * Knowledge view (ADR 0037). Disabled: Search and Extract say so explicitly
 * (`OPERATOR_READ_ENABLED=false`) and the Runtime gets no knowledge URLs, so
 * its routes answer 503. Enabled (validated to have the transaction key and
 * all three URLs): the Runtime proxies to Search and Extract, and both verify
 * the operator-read token against the Runtime JWKS with the Runtime's issuer
 * and their own audience. Issuer and audiences follow the overrides when the
 * manifest sets them, so the pair always matches.
 *
 * The Runtime reads both services through its egress guard, which refuses
 * private addresses unless the host is in `EGRESS_ALLOW_PRIVATE_HOSTS`, so the
 * two hosts are rendered there. An override of that variable, or an
 * `EGRESS_ALLOWED_HOSTS` allowlist, is passed through verbatim; a note names
 * the hosts it leaves out.
 */
function renderKnowledgeView(
  manifest: Manifest,
  runtime: RenderedEnv,
  search: RenderedEnv,
  extract: RenderedEnv,
  notes: string[],
): void {
  if (!manifest.knowledgeView.enabled) {
    search.vars.OPERATOR_READ_ENABLED = "false";
    extract.vars.OPERATOR_READ_ENABLED = "false";
    return;
  }
  const runtimeUrl = manifest.services.runtime.url;
  const searchUrl = manifest.services.search.url;
  const extractUrl = manifest.services.extract.url;
  if (runtimeUrl === undefined || searchUrl === undefined || extractUrl === undefined) return;
  const issuer = manifest.overrides.runtime?.AGENT_TRANSACTION_ISSUER ?? RUNTIME_TRANSACTION_ISSUER;
  const searchAudience = manifest.overrides.search?.TRANSACTION_AUDIENCE ?? SEARCH_TRANSACTION_AUDIENCE;
  const extractAudience = manifest.overrides.extract?.TRANSACTION_AUDIENCE ?? EXTRACT_TRANSACTION_AUDIENCE;
  const jwks = `${runtimeUrl}/.well-known/atf-transaction-jwks.json`;
  runtime.vars.KNOWLEDGE_SEARCH_URL = searchUrl;
  runtime.vars.KNOWLEDGE_EXTRACT_URL = extractUrl;
  runtime.vars.KNOWLEDGE_SEARCH_AUDIENCE = searchAudience;
  runtime.vars.KNOWLEDGE_EXTRACT_AUDIENCE = extractAudience;
  const hosts = [...new Set([searchUrl, extractUrl].map((url) => new URL(url).hostname.toLowerCase()))];
  runtime.vars.EGRESS_ALLOW_PRIVATE_HOSTS = hosts.join(",");
  const overridden = manifest.overrides.runtime ?? {};
  const privateOverride = overridden.EGRESS_ALLOW_PRIVATE_HOSTS;
  if (privateOverride !== undefined) {
    const missing = hosts.filter((host) => !listsHost(privateOverride, host, false));
    if (missing.length > 0) {
      notes.push(
        `knowledgeView: overrides.runtime.EGRESS_ALLOW_PRIVATE_HOSTS does not list ${missing.join(", ")}; the Runtime cannot read a private Search or Extract address unless the host or a CIDR range covering it is listed`,
      );
    }
  }
  const allowedOverride = overridden.EGRESS_ALLOWED_HOSTS;
  if (allowedOverride !== undefined && allowedOverride.trim() !== "") {
    const missing = hosts.filter((host) => !listsHost(allowedOverride, host, true));
    if (missing.length > 0) {
      notes.push(
        `knowledgeView: overrides.runtime.EGRESS_ALLOWED_HOSTS does not allow ${missing.join(", ")}; add the host so the Runtime can read Search and Extract`,
      );
    }
  }
  for (const [env, audience] of [
    [search, searchAudience],
    [extract, extractAudience],
  ] as const) {
    env.vars.OPERATOR_READ_ENABLED = "true";
    env.vars.TRANSACTION_JWKS_URI = jwks;
    env.vars.TRANSACTION_ISSUER = issuer;
    env.vars.TRANSACTION_AUDIENCE = audience;
  }
}

/**
 * Whether a comma-separated egress host list names `host`: an exact entry, or,
 * with `suffixes` (the `EGRESS_ALLOWED_HOSTS` syntax), a `.example.com` entry
 * covering it. Mirrors the Runtime's matching in `security/egress.ts`.
 */
function listsHost(list: string, host: string, suffixes: boolean): boolean {
  return list.split(",").some((raw) => {
    const entry = raw.trim().toLowerCase().replace(/\.$/, "");
    if (entry === "") return false;
    if (suffixes && entry.startsWith(".")) return host === entry.slice(1) || host.endsWith(entry);
    return host === entry;
  });
}

function applyTls(
  env: RenderedEnv,
  manifest: Manifest,
  viaProxy: boolean,
  notes: string[],
  label: string,
): void {
  if (viaProxy) {
    env.vars.TRUST_PROXY = "true";
    return;
  }
  if (manifest.tls.mode === "native") {
    if (manifest.tls.certFile !== undefined) env.vars.TLS_CERT_FILE = manifest.tls.certFile;
    if (manifest.tls.keyFile !== undefined) env.vars.TLS_KEY_FILE = manifest.tls.keyFile;
    if (manifest.tls.clientCaFile !== undefined) {
      env.vars.TLS_CLIENT_CA_FILE = manifest.tls.clientCaFile;
    }
    return;
  }
  // spiffe: workload identity is wired by the mesh, not by these variables.
  notes.push(
    `tls.mode spiffe: no TLS variables rendered for ${label} — the platform is expected to provide workload identity out of band`,
  );
}

/**
 * PROVIDERS carries the endpoint list; API keys stay references. `env:VAR`
 * becomes `${VAR}` inside the JSON (Bun's .env loader and Docker Compose both
 * expand it at load time). `file:` per provider is rejected: the Runtime has
 * no per-entry file pointer — the whole PROVIDERS value can be file-pointed
 * via PROVIDERS_FILE (ADR 0040), which is an operator decision, not a
 * generator side effect.
 */
function renderProviders(manifest: Manifest, runtime: RenderedEnv): void {
  if (manifest.providers.length === 0) return;
  const entries = manifest.providers.map((provider) => {
    const out: Record<string, string> = {
      name: provider.name,
      protocol: provider.protocol,
    };
    if (provider.url !== undefined) out.url = provider.url;
    if (provider.region !== undefined) out.region = provider.region;
    if (provider.apiKey !== undefined) {
      const { kind, value } = refTarget(provider.apiKey);
      if (kind === "file") {
        throw new Error(
          `provider "${provider.name}": apiKey supports env:VAR only — PROVIDERS has no per-entry file pointer; ` +
            "point the whole value at a file with PROVIDERS_FILE (ADR 0040) instead",
        );
      }
      out.apiKey = `\${${value}}`;
    }
    return out;
  });
  runtime.vars.PROVIDERS = stableJson(entries);
}

/**
 * Gate YAML fragment: the settings that live in the Gate's config.yaml rather
 * than the environment. Only what the manifest can actually declare — the
 * tools/backends of a Gate stay in its own config directory.
 */
function renderGateFragment(
  gate: GateService,
  manifest: Manifest,
  viaProxy: boolean,
  multi: boolean,
): RenderedGateFragment | undefined {
  const lines: string[] = [
    "# Generated from atf.yaml — do not edit; regenerate instead.",
    `# Merge into ${gate.configDir ?? "<gate config dir>"}/config.yaml.`,
  ];
  const body: string[] = [];
  if (viaProxy) body.push("server:\n  trustProxy: true");
  if (multi) body.push("tenantIsolation:\n  enabled: true");
  if (manifest.identity.oidcIssuer !== undefined) {
    const audience = gate.transactionAudience ?? manifest.identity.audiences[gate.name];
    const auth = ["auth:", "  mode: oauth", "  oauth:", `    issuer: ${manifest.identity.oidcIssuer}`];
    if (audience !== undefined) auth.push(`    audience: ${audience}`);
    body.push(auth.join("\n"));
  }
  if (body.length === 0) return undefined;
  return {
    fileName: `gate-${gate.name}.config.yaml`,
    gateName: gate.name,
    yaml: `${lines.join("\n")}\n\n${body.join("\n")}\n`,
  };
}

/** Quote an env value when it contains characters a dotenv parser would eat. */
export function formatEnvValue(value: string): string {
  if (value === "") return '""';
  if (/^[A-Za-z0-9._:/@+-]+$/.test(value) && !value.includes("${")) return value;
  // Double quotes honour $ expansion (Bun/compose); escape " and \ inside.
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Serialise one rendered env file: header, comments, sorted variables. */
export function formatEnvFile(env: RenderedEnv): string {
  const header = [
    "# Generated from atf.yaml by atf-config — do not edit; regenerate instead.",
    `# Target: ${env.target}${env.gateName !== undefined ? ` (${env.gateName})` : ""}.`,
  ];
  const commentLines = env.comments.map((c) => `# ${c}`);
  const varLines = Object.keys(env.vars)
    .sort()
    .map((name) => `${name}=${formatEnvValue(env.vars[name] ?? "")}`);
  const sections = [header, commentLines, varLines].filter((s) => s.length > 0);
  // Join line-by-line inside a section, blank line between sections. A plain
  // `sections.join` would stringify each line array with commas and collapse
  // the file into one line — every variable must sit on its own line.
  return `${sections.map((s) => s.join("\n")).join("\n\n")}\n`;
}
