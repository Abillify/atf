#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * atf-init — guided first installation (`atf init`).
 *
 * Asks for the few facts a deployment cannot guess (public URL, identity
 * provider, database host, model provider, target platform) and writes a
 * complete, reviewable starting point:
 *
 *   <out>/atf.yaml               deployment manifest (ADR 0065), secrets only as references
 *   <out>/secrets/               generated secrets, one file each (0600, directory 0700)
 *   <out>/db-roles.sql           passwords and LOGIN for the least-privilege roles (0600)
 *   <out>/rendered/env/          runtime.env, search.env, extract.env, control.env
 *   <out>/rendered/helm/         values.yaml fragment for the ATF chart   (--target helm|both)
 *   <out>/rendered/compose/      environment blocks for compose           (--target compose|both)
 *   <out>/NEXT-STEPS.md          what is left to do by hand, in order
 *
 * and finally runs `atf-doctor` over the manifest, so the result is checked
 * against the same production gates the services apply at startup.
 *
 * Generated: Ed25519 signing keys (evidence chain, decision receipts,
 * transaction tokens), Control and OIDC session secrets, database passwords.
 * Not generated: TLS certificates (only checked — `--check-tls` connects to
 * the public URL), the OIDC client secret (it comes from the identity
 * provider), model API keys.
 *
 * Usage:
 *   bun run atf-init                                    # interactive
 *   bun run atf-init --non-interactive --out ./atf-prod \
 *     --public-url https://atf.example.com --oidc-issuer https://id.example.com/realms/atf \
 *     --db-host db.internal:5432 --provider-url https://llm.internal/v1 [--target both]
 *
 * Exit codes: 0 = written and atf-doctor reports no fatal finding,
 *             1 = written but atf-doctor reports fatal findings, or a write error,
 *             2 = usage error (missing or invalid answer, existing output without --force).
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  formatCompose,
  formatEnvFile,
  formatHelmValues,
  parseManifest,
  parseYamlSubset,
  renderDeployment,
} from "../packages/deployment-manifest/src/index.ts";

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export type InitTarget = "compose" | "helm" | "both";
export type InitProfile = "production" | "staging" | "dev";

export interface InitAnswers {
  out: string;
  profile: InitProfile;
  publicUrl: string;
  oidcIssuer: string;
  tenancy: "single" | "multi";
  dbHost: string;
  providerName: string;
  providerProtocol: "openai" | "anthropic" | "ollama" | "azure" | "google" | "bedrock";
  providerUrl: string;
  /** Embedding endpoint (Search) and model. */
  embedUrl: string;
  embedModel: string;
  /** Vision endpoint (Extract, OpenAI-compatible) and model. */
  visionUrl: string;
  visionModel: string;
  target: InitTarget;
  replicas: number;
  /** Tenants the issuer may claim (multi tenancy). */
  tenants: string[];
  /** Hosts Extract may pull `source_url` documents from. */
  sourceHosts: string[];
  /** Path the secrets directory is mounted at inside the containers. */
  secretsMount: string;
}

/** Defaults for everything that has a sensible one. */
export const DEFAULTS: Omit<InitAnswers, "publicUrl" | "oidcIssuer" | "providerUrl" | "embedUrl" | "visionUrl" | "visionModel"> = {
  out: "./atf-install",
  profile: "production",
  tenancy: "single",
  dbHost: "postgres:5432",
  providerName: "default",
  providerProtocol: "openai",
  embedModel: "BAAI/bge-m3",
  target: "both",
  replicas: 2,
  tenants: [],
  sourceHosts: [],
  secretsMount: "/run/secrets/atf",
};

const USAGE = `atf-init — guided first installation of ATF

Usage:
  bun run atf-init                       interactive
  bun run atf-init --non-interactive --public-url <https://…> --oidc-issuer <https://…>
                   --provider-url <url> [options]

Options:
  --out <dir>              output directory (default ${DEFAULTS.out})
  --profile <p>            production | staging | dev (default ${DEFAULTS.profile})
  --public-url <url>       public HTTPS base URL of Runtime and Control
  --oidc-issuer <url>      OIDC issuer of the identity provider
  --tenancy <m>            single | multi (default ${DEFAULTS.tenancy})
  --db-host <host:port>    PostgreSQL host (default ${DEFAULTS.dbHost})
  --provider-name <name>   model provider instance name (default ${DEFAULTS.providerName})
  --provider-protocol <p>  openai | anthropic | ollama | azure | google | bedrock (default ${DEFAULTS.providerProtocol})
  --provider-url <url>     model endpoint base URL
  --embed-url <url>        embedding endpoint of Search
  --embed-model <name>     embedding model (default ${DEFAULTS.embedModel})
  --vision-url <url>       OpenAI-compatible vision endpoint of Extract
  --vision-model <name>    vision model of Extract
  --target <t>             compose | helm | both (default ${DEFAULTS.target})
  --replicas <n>           replicas per service (default ${DEFAULTS.replicas})
  --tenants <a,b>          tenants the OIDC issuer may claim (required with --tenancy multi)
  --source-hosts <a,b>     hosts Extract may pull source_url documents from (default: none)
  --secrets-mount <path>   where the secrets directory is mounted in the containers (default ${DEFAULTS.secretsMount})
  --check-tls              connect to the public URL and require a valid TLS certificate
  --skip-doctor            do not run atf-doctor at the end
  --force                  write into a non-empty output directory
  --non-interactive        never prompt; missing answers are a usage error
`;

export interface CliOptions {
  answers: Partial<InitAnswers>;
  nonInteractive: boolean;
  checkTls: boolean;
  skipDoctor: boolean;
  force: boolean;
  help: boolean;
}

export class UsageError extends Error {}

export function parseArgs(argv: readonly string[]): CliOptions {
  const opts: CliOptions = { answers: {}, nonInteractive: false, checkTls: false, skipDoctor: false, force: false, help: false };
  const value = (i: number, flag: string): string => {
    const v = argv[i + 1];
    if (v === undefined || v.startsWith("--")) throw new UsageError(`${flag} needs a value`);
    return v;
  };
  const a = opts.answers as Record<string, unknown>;
  const map: Record<string, string> = {
    "--out": "out", "--profile": "profile", "--public-url": "publicUrl", "--oidc-issuer": "oidcIssuer",
    "--tenancy": "tenancy", "--db-host": "dbHost", "--provider-name": "providerName",
    "--provider-protocol": "providerProtocol", "--provider-url": "providerUrl", "--target": "target",
    "--embed-url": "embedUrl", "--embed-model": "embedModel", "--vision-url": "visionUrl", "--vision-model": "visionModel",
    "--replicas": "replicas", "--secrets-mount": "secretsMount", "--tenants": "tenants", "--source-hosts": "sourceHosts",
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") opts.help = true;
    else if (arg === "--non-interactive") opts.nonInteractive = true;
    else if (arg === "--check-tls") opts.checkTls = true;
    else if (arg === "--skip-doctor") opts.skipDoctor = true;
    else if (arg === "--force") opts.force = true;
    else if (map[arg] !== undefined) {
      const key = map[arg] as string;
      const raw = value(i, arg);
      a[key] = key === "replicas" ? Number(raw) : key === "tenants" || key === "sourceHosts" ? raw.split(",").map((t) => t.trim()).filter(Boolean) : raw;
      i++;
    } else throw new UsageError(`unknown argument ${arg}`);
  }
  return opts;
}

const HOST_PORT_RE = /^[A-Za-z0-9.-]+(?::\d{1,5})?$/;
const NAME_RE = /^[a-z][a-z0-9-]{0,62}$/;

/** Validates a complete answer set; returns the list of problems (empty = valid). */
export function validateAnswers(a: InitAnswers): string[] {
  const problems: string[] = [];
  const url = (field: string, v: string, httpsOnly: boolean): void => {
    let parsed: URL;
    try {
      parsed = new URL(v);
    } catch {
      problems.push(`${field} is not a URL`);
      return;
    }
    if (httpsOnly && parsed.protocol !== "https:") problems.push(`${field} must use https (TLS is checked, not generated)`);
    if (v.endsWith("/")) problems.push(`${field} must not end in '/'`);
  };
  if (!["production", "staging", "dev"].includes(a.profile)) problems.push("profile must be production, staging or dev");
  url("public URL", a.publicUrl, a.profile !== "dev");
  url("OIDC issuer", a.oidcIssuer, a.profile !== "dev");
  url("provider URL", a.providerUrl, false);
  url("embedding URL", a.embedUrl, false);
  url("vision URL", a.visionUrl, false);
  if (a.embedModel.trim() === "") problems.push("embedding model is required");
  if (a.visionModel.trim() === "") problems.push("vision model is required");
  if (!["single", "multi"].includes(a.tenancy)) problems.push("tenancy must be single or multi");
  if (a.tenancy === "multi" && a.tenants.length === 0) problems.push("multi tenancy needs --tenants");
  for (const t of a.tenants) if (!/^[a-z0-9][a-z0-9_-]{0,62}$/.test(t)) problems.push(`tenant "${t}" is not a valid id`);
  if (!HOST_PORT_RE.test(a.dbHost)) problems.push("database host must be host or host:port");
  if (!NAME_RE.test(a.providerName)) problems.push("provider name must be lower-case letters, digits and '-'");
  if (!["openai", "anthropic", "ollama", "azure", "google", "bedrock"].includes(a.providerProtocol)) {
    problems.push("provider protocol is not supported");
  }
  if (!["compose", "helm", "both"].includes(a.target)) problems.push("target must be compose, helm or both");
  if (!Number.isInteger(a.replicas) || a.replicas < 1 || a.replicas > 20) problems.push("replicas must be 1–20");
  if (!a.secretsMount.startsWith("/")) problems.push("secrets mount must be an absolute path");
  return problems;
}

/** One file the plan writes: content plus whether it is a secret (0600). */
export interface PlannedFile {
  path: string;
  content: string;
  secret: boolean;
}

const secretValue = (bytes = 32): string => randomBytes(bytes).toString("base64url");

function ed25519Pem(): string {
  const { privateKey } = generateKeyPairSync("ed25519");
  return privateKey.export({ format: "pem", type: "pkcs8" }).toString();
}

/** Database identities: the owner (migrations) and the least-privilege app role per service. */
const DB_ROLES = [
  { service: "runtime", db: "atf_runtime", app: "aiperator_app", operator: "aiperator_operator", appVar: "DATABASE_URL", operatorVar: "DATABASE_OPERATOR_URL" },
  { service: "search", db: "atf_search", app: "atf_search_app", operator: "atf_search_owner", appVar: "POSTGRES_URL", operatorVar: "POSTGRES_OPERATOR_URL" },
  { service: "extract", db: "atf_search", app: "atf_extract_app", operator: "atf_search_owner", appVar: "EXTRACT_DATABASE_URL", operatorVar: "EXTRACT_DATABASE_OPERATOR_URL" },
] as const;

const sqlLiteral = (v: string): string => `'${v.replace(/'/g, "''")}'`;

/**
 * Builds every file `atf init` writes, without touching the disk. Secrets are
 * generated here; the manifest and the rendered files reference them by path.
 */
export function buildInitPlan(a: InitAnswers): PlannedFile[] {
  const files: PlannedFile[] = [];
  const secret = (name: string, content: string): string => {
    files.push({ path: `secrets/${name}`, content, secret: true });
    return `${a.secretsMount}/${name}`;
  };
  const evidence = secret("evidence-signing-key.pem", ed25519Pem());
  const receipts = secret("receipt-signing-key.pem", ed25519Pem());
  const transaction = secret("transaction-signing-key.pem", ed25519Pem());
  const controlSession = secret("control-session-secret", secretValue(48));
  const oidcSession = secret("oidc-session-secret", secretValue(48));

  const passwords = new Map<string, string>();
  const pw = (role: string): string => {
    const existing = passwords.get(role);
    if (existing !== undefined) return existing;
    const created = secretValue(24);
    passwords.set(role, created);
    return created;
  };
  const dbFiles: Record<string, Record<string, string>> = { runtime: {}, search: {}, extract: {} };
  for (const r of DB_ROLES) {
    const appUrl = `postgres://${r.app}:${pw(r.app)}@${a.dbHost}/${r.db}`;
    const opUrl = `postgres://${r.operator}:${pw(r.operator)}@${a.dbHost}/${r.db}`;
    (dbFiles[r.service] as Record<string, string>)[`${r.appVar}_FILE`] = secret(`${r.service}-${r.appVar.toLowerCase().replace(/_/g, "-")}`, appUrl);
    (dbFiles[r.service] as Record<string, string>)[`${r.operatorVar}_FILE`] = secret(`${r.service}-${r.operatorVar.toLowerCase().replace(/_/g, "-")}`, opUrl);
  }

  const host = new URL(a.publicUrl).host;
  const monitoringTicket = secret("monitoring-ticket-secret", secretValue(48));
  const piiVaultKey = secret("pii-vault-encryption-key", randomBytes(32).toString("base64"));
  const apiKeyPepper = secret("api-key-pepper", secretValue(32));
  const auditPepper = secret("audit-pseudonym-pepper", secretValue(32));
  const jwks = `${a.publicUrl}/.well-known/atf-transaction-jwks.json`;
  const oidcIssuers = (audience: string): string =>
    JSON.stringify([{ issuer: a.oidcIssuer, audience, tenantClaim: "tenant_id", scopesClaim: "scope" }]);
  const egressHosts = [...new Set([a.providerUrl, a.embedUrl, a.visionUrl, a.oidcIssuer].map((u) => new URL(u).hostname))];
  const q = (v: string): string => `'${v.replace(/'/g, "''")}'`;
  const tenants = a.tenants.length > 0 ? a.tenants : ["default"];
  const manifestYaml = [
    "# Generated by atf init. Review every line before the first start.",
    "# Secrets are references to files in the secrets directory, never values.",
    "apiVersion: atf.dev/v1alpha1",
    `profile: ${a.profile}`,
    "tenancy:",
    `  mode: ${a.tenancy}`,
    ...(a.tenancy === "multi"
      ? ["  issuerTenants:", `    ${JSON.stringify(a.oidcIssuer)}:`, ...tenants.map((t) => `      - ${t}`)]
      : []),
    "identity:",
    `  oidcIssuer: ${a.oidcIssuer}`,
    "  audiences:",
    "    runtime: atf-runtime",
    "    search: atf-search",
    "    extract: atf-extract",
    "    vectorsearch: vectorsearch",
    "services:",
    "  runtime:",
    `    url: ${a.publicUrl}`,
    `    replicas: ${a.replicas}`,
    "  search:",
    `    replicas: ${a.replicas}`,
    "  extract:",
    `    replicas: ${a.replicas}`,
    "    converter: isolated",
    "tls:",
    "  mode: terminated-by-proxy",
    "keys:",
    `  evidence: file:${evidence}`,
    `  receipts: file:${receipts}`,
    `  transaction: file:${transaction}`,
    "providers:",
    `  - name: ${a.providerName}`,
    `    protocol: ${a.providerProtocol}`,
    `    url: ${a.providerUrl}`,
    "# Read-only knowledge view in Control (ADR 0037). Enabling it needs",
    "# services.search.url and services.extract.url, and both hosts in",
    "# overrides.runtime.EGRESS_ALLOWED_HOSTS below.",
    "knowledgeView:",
    "  enabled: false",
    "overrides:",
    "  runtime:",
    "    AUTHN_MODE: oidc",
    "    TENANT_ISOLATION_ENABLED: 'true'",
    ...(a.tenancy === "single" ? ["    DEFAULT_TENANT_ID: default"] : []),
    ...Object.entries(dbFiles.runtime ?? {}).map(([k, v]) => `    ${k}: ${q(v)}`),
    `    OIDC_SESSION_SECRET_FILE: ${q(oidcSession)}`,
    `    MONITORING_TICKET_SECRET_FILE: ${q(monitoringTicket)}`,
    `    PII_VAULT_ENCRYPTION_KEY_FILE: ${q(piiVaultKey)}`,
    "    PII_DETECTORS: regex,ner",
    `    API_KEY_PEPPER_FILE: ${q(apiKeyPepper)}`,
    `    AUDIT_PSEUDONYM_PEPPER_FILE: ${q(auditPepper)}`,
    `    EGRESS_ALLOWED_HOSTS: ${q(egressHosts.join(","))}`,
    "    APPROVAL_GATE_ENABLED: 'true'",
    "    TRANSACTION_SIGNING_ALG: EdDSA",
    "    AGENT_TRANSACTION_ENFORCEMENT: required",
    "    AGENT_TRANSACTION_ISSUER: aiperator",
    `    AGENT_TRANSACTION_AUDIENCES: ${q(JSON.stringify({ vectorsearch: "vectorsearch" }))}`,
    "    AGENT_TRANSACTION_TTL_SECONDS: '60'",
    `    CORS_ORIGINS: ${q(a.publicUrl)}`,
    `    MEDIA_BASE_URL: ${q(a.publicUrl)}`,
    "  search:",
    ...Object.entries(dbFiles.search ?? {}).map(([k, v]) => `    ${k}: ${q(v)}`),
    `    EMBED_URL: ${q(a.embedUrl)}`,
    `    EMBED_MODEL: ${q(a.embedModel)}`,
    "    AUTHZ_ENABLED: 'true'",
    "    TENANT_ISOLATION_ENABLED: 'true'",
    "    ACL_REQUIRE_IDENTITY: 'true'",
    "    DOCUMENT_ACL_DEFAULT: deny",
    `    API_OIDC_ISSUERS: ${q(oidcIssuers("atf-search"))}`,
    "    TRANSACTION_ENFORCEMENT: required",
    `    TRANSACTION_JWKS_URI: ${q(jwks)}`,
    "    TRANSACTION_ISSUER: aiperator",
    "    TRANSACTION_AUDIENCE: vectorsearch",
    "    TRANSACTION_MAX_TTL_SECONDS: '60'",
    "  extract:",
    ...Object.entries(dbFiles.extract ?? {}).map(([k, v]) => `    ${k}: ${q(v)}`),
    `    API_OIDC_ISSUERS: ${q(oidcIssuers("atf-extract"))}`,
    `    VISION_URL: ${q(a.visionUrl)}`,
    `    VISION_MODEL: ${q(a.visionModel)}`,
    `    CALLBACK_ALLOWED_HOSTS: ${q(host.split(":")[0] ?? host)}`,
    // No server-side pulls until real source hosts are listed: `.invalid`
    // never resolves (RFC 2606), so every source_url is refused.
    `    SOURCE_URL_ALLOWED_HOSTS: ${q(a.sourceHosts.length > 0 ? a.sourceHosts.join(",") : "sources.invalid")}`,
    "",
  ].join("\n");
  files.push({ path: "atf.yaml", content: manifestYaml, secret: false });

  const manifest = parseManifest(parseYamlSubset(manifestYaml));
  const rendered = renderDeployment(manifest);
  for (const svc of rendered.env) {
    files.push({ path: `rendered/env/${svc.fileName}`, content: formatEnvFile(svc), secret: false });
  }
  files.push({
    path: "rendered/env/control.env",
    content: [
      "# Control: same-origin routing to the Runtime is provided by the reverse proxy.",
      ...(a.profile === "production" ? ["ATF_PROFILE=production"] : [`ATF_PROFILE=${a.profile === "dev" ? "development" : a.profile}`]),
      "CONTROL_SESSION_MODE=bff",
      `CONTROL_SESSION_SECRET_FILE=${controlSession}`,
      `CONTROL_PUBLIC_ORIGIN=${a.publicUrl}`,
      "",
    ].join("\n"),
    secret: false,
  });
  if (a.target !== "compose") files.push({ path: "rendered/helm/values.yaml", content: formatHelmValues(manifest, rendered), secret: false });
  if (a.target !== "helm") files.push({ path: "rendered/compose/environment.yaml", content: formatCompose(manifest, rendered), secret: false });

  const roleSql = [
    "-- Generated by atf init. Run AFTER the rls-setup steps in NEXT-STEPS.md,",
    "-- as a superuser, with: psql -v ON_ERROR_STOP=1 -f db-roles.sql",
    "-- Contains passwords: keep it out of version control and delete it after use.",
    ...[...passwords.entries()].map(([role, password]) =>
      `ALTER ROLE ${role} WITH LOGIN PASSWORD ${sqlLiteral(password)};`),
    "",
  ].join("\n");
  files.push({ path: "db-roles.sql", content: roleSql, secret: true });

  files.push({ path: "NEXT-STEPS.md", content: nextSteps(a, host), secret: false });
  return files;
}

function nextSteps(a: InitAnswers, host: string): string {
  return `# Next steps

Generated by \`atf init\` for \`${a.publicUrl}\` (profile \`${a.profile}\`). Work through the list in order.

1. **TLS.** Terminate TLS for \`${host}\` in your reverse proxy or ingress with a certificate the
   clients trust. \`atf init\` does not create certificates; \`bun run atf-init --check-tls …\`
   verifies one is in place.
2. **Identity provider.** Create OIDC clients at \`${a.oidcIssuer}\`:
   - \`atf-runtime\` (audience of API tokens), confidential client for the Control login,
     redirect URI \`${a.publicUrl}/monitoring/auth/callback\`; put its client secret into the
     Runtime as \`OIDC_CLIENT_SECRET_FILE\` and the id as \`OIDC_CLIENT_ID\`.
   - \`atf-search\` and \`atf-extract\` as audiences of the service-to-service tokens.
   - Map operator groups to roles with \`OPERATOR_ROLE_MAP\`.
3. **Secrets.** Mount \`secrets/\` read-only at \`${a.secretsMount}\` in every container (Kubernetes:
   one Secret, \`kubectl create secret generic atf --from-file=secrets/\`). Keep a backup of the
   three \`*-signing-key.pem\` files: receipts and evidence signed with them can only be verified
   against their public keys.
4. **Databases.** Create the databases \`atf_runtime\` and \`atf_search\` with an owner role, run the
   migrations (\`bun run migrate\` per service, or the Helm pre-install jobs), then the row level
   security setup as the owner:
   - Runtime: \`bun run scripts/cli.ts rls-setup --confirm\` (apps/runtime)
   - Search: \`bun run rls:setup --confirm --create-app-role --app-role atf_search_app\` (apps/search)
   - Extract: \`bun run rls:setup --confirm --create-app-role --app-role atf_extract_app\` (apps/extract)
   - Finally \`psql -v ON_ERROR_STOP=1 -f db-roles.sql\`, then delete \`db-roles.sql\`.
   The owner roles \`aiperator_operator\` and \`atf_search_owner\` must own the schemas.
5. **Model provider.** \`${a.providerName}\` points at \`${a.providerUrl}\`. Add an API key as
   \`apiKey: file:${a.secretsMount}/<name>\` in \`atf.yaml\` if the endpoint needs one.
6. **Policies.** Production needs a tool policy and a compliance policy: start from
   \`deploy/examples/\` in the ATF repository and mount them as the Runtime documents.
7. **Render again after every edit** of \`atf.yaml\`:
   \`bun run atf-config render --manifest atf.yaml --out rendered/env\` and check with
   \`bun run atf-doctor --manifest atf.yaml\`.
8. **Shared state.** With ${a.replicas} replicas, Search and Extract need \`RATE_LIMIT_REDIS_URL\` and the
   Runtime \`REDIS_URL\`; add them as \`*_FILE\` overrides pointing into the secrets directory.
9. **Evidence you probably want on.** The generated configuration starts without these, because
   each needs a decision or a volume: \`PII_VAULT_ENABLED=true\` (the encryption key and the
   \`regex,ner\` detectors are already set; NER downloads its model on first start),
   \`DECISION_RECEIPTS_ENABLED=true\` (the receipt key is set), \`AUDIT_ANCHOR_FILE\` on a
   persistent volume, and \`ATF_PRESET=regulated\` once a compliance policy is loaded.
   \`atf-doctor\` lists each as a warning until it is done.
10. **Document sources.** Extract refuses every \`source_url\` pull until
    \`SOURCE_URL_ALLOWED_HOSTS\` lists real hosts (\`--source-hosts\`).
`;
}

/** Writes the plan below `outDir`; secrets 0600 in a 0700 directory. */
export function writePlan(outDir: string, files: readonly PlannedFile[]): void {
  for (const f of files) {
    const target = join(outDir, f.path);
    mkdirSync(dirname(target), { recursive: true, mode: f.secret ? 0o700 : 0o755 });
    writeFileSync(target, f.content, { mode: f.secret ? 0o600 : 0o644 });
    if (f.secret) chmodSync(target, 0o600);
  }
  if (existsSync(join(outDir, "secrets"))) chmodSync(join(outDir, "secrets"), 0o700);
}

/** Copy of the manifest with secret references pointing at the local secrets dir (for atf-doctor). */
export function localManifest(manifestYaml: string, secretsMount: string, localSecrets: string): string {
  return manifestYaml.split(secretsMount + "/").join(localSecrets.replace(/\/$/, "") + "/");
}

async function ask(question: string, fallback?: string): Promise<string> {
  const answer = prompt(`${question}${fallback !== undefined ? ` [${fallback}]` : ""}:`);
  const trimmed = (answer ?? "").trim();
  return trimmed === "" ? (fallback ?? "") : trimmed;
}

async function collectAnswers(cli: CliOptions): Promise<InitAnswers> {
  const given = cli.answers;
  const pick = async <K extends keyof InitAnswers>(key: K, question: string): Promise<InitAnswers[K]> => {
    const v = given[key];
    if (v !== undefined) return v as InitAnswers[K];
    const fallback = (DEFAULTS as Partial<InitAnswers>)[key];
    if (cli.nonInteractive) {
      if (fallback === undefined) throw new UsageError(`missing --${String(key).replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`)}`);
      return fallback as InitAnswers[K];
    }
    const raw = await ask(question, fallback === undefined ? undefined : String(fallback));
    return (key === "replicas" ? Number(raw) : raw) as InitAnswers[K];
  };
  return {
    out: await pick("out", "Output directory"),
    profile: await pick("profile", "Profile (production, staging, dev)"),
    publicUrl: await pick("publicUrl", "Public HTTPS URL of Runtime and Control"),
    oidcIssuer: await pick("oidcIssuer", "OIDC issuer URL"),
    tenancy: await pick("tenancy", "Tenancy (single, multi)"),
    dbHost: await pick("dbHost", "PostgreSQL host:port"),
    providerName: await pick("providerName", "Model provider name"),
    providerProtocol: await pick("providerProtocol", "Model provider protocol"),
    providerUrl: await pick("providerUrl", "Model endpoint URL"),
    embedUrl: await pick("embedUrl", "Embedding endpoint URL (Search)"),
    embedModel: await pick("embedModel", "Embedding model"),
    visionUrl: await pick("visionUrl", "Vision endpoint URL (Extract)"),
    visionModel: await pick("visionModel", "Vision model"),
    target: await pick("target", "Target (compose, helm, both)"),
    replicas: await pick("replicas", "Replicas per service"),
    sourceHosts: given.sourceHosts ?? [],
    tenants: given.tenants ?? (cli.nonInteractive ? [] : (await ask("Tenants for multi tenancy (comma-separated, empty for single)", "")).split(",").map((t) => t.trim()).filter(Boolean)),
    secretsMount: await pick("secretsMount", "Secrets mount path in the containers"),
  };
}

/** TLS check only: the URL must answer over HTTPS with a certificate the runtime trusts. */
export async function checkTls(url: string, fetchFn: typeof fetch = fetch): Promise<string | undefined> {
  try {
    await fetchFn(url, { method: "HEAD", redirect: "manual", signal: AbortSignal.timeout(8000) });
    return undefined;
  } catch (err) {
    return `TLS check of ${url} failed: ${err instanceof Error ? err.message : String(err)}`;
  }
}

export async function main(argv: readonly string[]): Promise<number> {
  let cli: CliOptions;
  try {
    cli = parseArgs(argv);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  if (cli.help) {
    process.stdout.write(USAGE);
    return EXIT_OK;
  }
  let answers: InitAnswers;
  try {
    answers = await collectAnswers(cli);
  } catch (err) {
    process.stderr.write(`${(err as Error).message}\n\n${USAGE}`);
    return EXIT_USAGE;
  }
  const problems = validateAnswers(answers);
  if (problems.length > 0) {
    process.stderr.write(`atf-init: invalid answers:\n${problems.map((p) => `  - ${p}`).join("\n")}\n`);
    return EXIT_USAGE;
  }
  const outDir = resolve(answers.out);
  if (existsSync(outDir) && readdirSync(outDir).length > 0 && !cli.force) {
    process.stderr.write(`atf-init: ${outDir} is not empty; pass --force to write into it\n`);
    return EXIT_USAGE;
  }
  if (cli.checkTls) {
    const tlsProblem = await checkTls(answers.publicUrl);
    if (tlsProblem !== undefined) {
      process.stderr.write(`atf-init: ${tlsProblem}\n`);
      return EXIT_USAGE;
    }
  }
  const plan = buildInitPlan(answers);
  try {
    writePlan(outDir, plan);
  } catch (err) {
    process.stderr.write(`atf-init: write failed: ${(err as Error).message}\n`);
    return EXIT_FAIL;
  }
  process.stdout.write(`atf-init: wrote ${plan.length} files to ${outDir}\n`);
  for (const f of plan) process.stdout.write(`  ${f.secret ? "secret " : "       "} ${f.path}\n`);
  if (cli.skipDoctor) return EXIT_OK;

  // atf-doctor resolves *_FILE pointers like the services; point them at the
  // local copies for the check only.
  const manifestYaml = plan.find((f) => f.path === "atf.yaml")?.content ?? "";
  const tmp = mkdtempSync(join(tmpdir(), "atf-init-"));
  try {
    const manifestPath = join(tmp, "atf.yaml");
    writeFileSync(manifestPath, localManifest(manifestYaml, answers.secretsMount, join(outDir, "secrets")), { mode: 0o600 });
    const doctor = Bun.spawnSync(["bun", "run", join(import.meta.dir, "atf-doctor.ts"), "--manifest", manifestPath], {
      stdout: "pipe",
      stderr: "pipe",
    });
    process.stdout.write(`\natf-doctor:\n${doctor.stdout.toString()}`);
    if (doctor.exitCode !== 0) {
      process.stdout.write(
        "\natf-init: atf-doctor reports fatal findings. NEXT-STEPS.md lists what is still open; render and check again after each step.\n",
      );
      return EXIT_FAIL;
    }
    process.stdout.write("\natf-init: atf-doctor reports no fatal finding. Continue with NEXT-STEPS.md.\n");
    return EXIT_OK;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (import.meta.main) {
  process.exit(await main(process.argv.slice(2)));
}
