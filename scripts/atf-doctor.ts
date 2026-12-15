#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * atf-doctor — offline preflight for an environment file or a deployment.
 *
 * Checks a `KEY=VALUE` env file against the service's production-readiness
 * gate and, for the Runtime, the governance posture — without starting the
 * service. Each check runs in its own child process (the `loadConfig`
 * functions read `process.env` and exit or throw on failure), with an
 * environment built only from the env file plus `PATH` and `HOME`, so the
 * operator's shell environment cannot mask a missing variable.
 *
 * With `--manifest atf.yaml` (ADR 0065, WS09-T08) the doctor renders the
 * deployment internally — the same mapping `atf-config` uses — and probes
 * every service of that deployment in one run: Runtime, Search, Extract and
 * each declared Gate. Nothing is written outside a temporary directory; the
 * rendered env files the probes read are byte-identical to what
 * `atf-config render` would produce.
 *
 * Usage:
 *   bun run atf-doctor --service runtime --env-file ./runtime.env [--json]
 *   bun run atf-doctor --service search  --env-file ./search.env
 *   bun run atf-doctor --service extract --env-file ./extract.env
 *   bun run atf-doctor --service gate    --config-dir ./mcpgate --env-file ./gate.env
 *   bun run atf-doctor --manifest ./atf.yaml [--json]
 *
 * Output: a `Service | Check | Status | Detail` table (or JSON with
 * `--json`). Values from the env file are never printed; stderr of a failing
 * probe is truncated and any substring equal to an env-file value of at least
 * 8 characters is replaced by `***`.
 *
 * Exit codes: 0 = no `fail` row, 1 = at least one `fail`, 2 = usage error.
 */

import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import type { PostureReport } from "../apps/runtime/src/compliance/posture.ts";
import {
  TRANSACTION_HS256_FINDING_MARKER,
  transactionHs256Finding,
} from "../apps/runtime/src/transaction/token.ts";
import {
  formatEnvFile,
  parseManifest,
  parseYamlSubset,
  renderDeployment,
  type Manifest,
  type RenderedDeployment,
} from "../packages/deployment-manifest/src/index.ts";
import {
  profileShadowWarning,
  resolveOperationalProfile,
} from "../packages/security-kit/src/prod-gate/profile.ts";

const EXIT_OK = 0;
const EXIT_FAIL = 1;
const EXIT_USAGE = 2;

const PROBE_TIMEOUT_MS = 30_000;
const STDERR_LIMIT = 400;
const MASK_MIN_LENGTH = 8;

const SERVICES = ["runtime", "search", "extract", "gate"] as const;
type Service = (typeof SERVICES)[number];

/** The service variable each service reads its profile from besides ATF_PROFILE. */
const SERVICE_PROFILE_VARS: Record<Service, readonly string[]> = {
  runtime: ["APP_ENV"],
  search: ["NODE_ENV"],
  extract: ["NODE_ENV"],
  gate: ["MCPGATE_ENV", "NODE_ENV"],
};

const USAGE = `atf-doctor — offline preflight for an environment file or a deployment

Usage:
  bun run atf-doctor --service runtime --env-file <file> [--json]
  bun run atf-doctor --service search  --env-file <file> [--json]
  bun run atf-doctor --service extract --env-file <file> [--json]
  bun run atf-doctor --service gate --config-dir <dir> --env-file <file> [--json]
  bun run atf-doctor --manifest <atf.yaml> [--json]

Options:
  --service <name>    runtime | search | extract | gate (required without
                      --manifest)
  --env-file <file>   KEY=VALUE file to check (required without --manifest)
  --config-dir <dir>  Gate configuration directory (gate only; wins over
                      MCPGATE_CONFIG_DIR from the env file)
  --manifest <file>   deployment manifest (ADR 0065): render internally and
                      probe every service in one run (mutually exclusive
                      with --service/--env-file/--config-dir)
  --json              print the report as JSON instead of a table
  --help, -h          show this help

Exit codes: 0 = no fail, 1 = at least one fail, 2 = usage error.`;

export type DoctorOptions =
  | { mode: "manifest"; manifest: string; json: boolean }
  | {
      mode: "service";
      service: Service;
      envFile: string;
      configDir?: string;
      json: boolean;
    };

class UsageError extends Error {}

interface PartialArgs {
  service?: string;
  envFile?: string;
  configDir?: string;
  manifest?: string;
  json?: boolean;
}

export function parseArgs(argv: readonly string[]): DoctorOptions {
  const partial: PartialArgs = {};
  const needValue = (flag: string, value: string | undefined): string => {
    if (value === undefined || value.startsWith("--")) {
      throw new UsageError(`${flag} requires a value`);
    }
    return value;
  };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    switch (arg) {
      case "--service":
        partial.service = needValue(arg, argv[++i]);
        break;
      case "--env-file":
        partial.envFile = needValue(arg, argv[++i]);
        break;
      case "--config-dir":
        partial.configDir = needValue(arg, argv[++i]);
        break;
      case "--manifest":
        partial.manifest = needValue(arg, argv[++i]);
        break;
      case "--json":
        partial.json = true;
        break;
      case "--help":
      case "-h":
        console.log(USAGE);
        process.exit(EXIT_OK);
        break;
      default:
        throw new UsageError(`unknown argument: ${arg}`);
    }
  }
  if (partial.manifest !== undefined) {
    if (
      partial.service !== undefined ||
      partial.envFile !== undefined ||
      partial.configDir !== undefined
    ) {
      throw new UsageError(
        "--manifest cannot be combined with --service, --env-file or --config-dir",
      );
    }
    return { mode: "manifest", manifest: partial.manifest, json: partial.json === true };
  }
  if (partial.service === undefined) throw new UsageError("--service is required (or use --manifest)");
  const service = partial.service as Service;
  if (!(SERVICES as readonly string[]).includes(service)) {
    throw new UsageError(`--service must be one of: ${SERVICES.join(", ")}`);
  }
  if (partial.envFile === undefined) throw new UsageError("--env-file is required");
  if (partial.configDir !== undefined && service !== "gate") {
    throw new UsageError("--config-dir is only supported for --service gate");
  }
  return {
    mode: "service",
    service,
    envFile: partial.envFile,
    configDir: partial.configDir,
    json: partial.json === true,
  };
}

/**
 * Parse a `KEY=VALUE` env file: `#` comment lines, blank lines, optional
 * single or double quotes around the value, `=` inside values, CRLF line
 * endings. No shell expansion of any kind — values are taken literally.
 */
export function parseEnvFile(text: string): Record<string, string> {
  const env: Record<string, string> = {};
  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (line.length === 0 || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key)) continue;
    let value = line.slice(eq + 1).trim();
    if (value.startsWith('"') && value.endsWith('"') && value.length >= 2) {
      // Double-quoted values are the renderer's escape form (formatEnvValue
      // escapes `\\` and `\"`), so undo exactly that here — a JSON value like
      // PROVIDERS round-trips only when the escaped quotes come back.
      value = value.slice(1, -1).replace(/\\(["\\])/g, "$1");
    } else if (value.startsWith("'") && value.endsWith("'") && value.length >= 2) {
      value = value.slice(1, -1);
    }
    env[key] = value;
  }
  return env;
}

/**
 * Replace every occurrence of each env-file value with at least
 * {@link MASK_MIN_LENGTH} characters by `***`, so a probe's stderr can be
 * shown without leaking secrets.
 */
export function maskSecrets(text: string, env: Record<string, string>): string {
  let masked = text;
  for (const value of Object.values(env)) {
    if (value.length < MASK_MIN_LENGTH) continue;
    masked = masked.split(value).join("***");
  }
  return masked;
}

type CheckStatus = "ok" | "warn" | "fail";

export interface DoctorRow {
  /** Service name; `gate:<name>` when a manifest run probes several Gates. */
  service: string;
  check: string;
  status: CheckStatus;
  detail: string;
}

interface ProbeReport {
  service: string;
  configError: string | null;
  fatal: string[];
  warnings: string[];
  posture: PostureReport | null;
  /** Runtime only: false when no flow file could be checked (see the probe). */
  flowsDirReadable?: boolean;
}

/**
 * Run one service probe in a child process with an environment built only
 * from the env file (plus PATH and HOME). Never inherits the rest of the
 * shell environment, so a variable exported in the terminal cannot mask a
 * missing entry in the file.
 */
export async function runProbe(
  service: Service,
  env: Record<string, string>,
  configDir?: string,
): Promise<ProbeReport> {
  const repoRoot = path.resolve(import.meta.dir, "..");
  const appDir = path.join(repoRoot, "apps", service);
  const probePath = path.join(appDir, "scripts", "doctor-probe.ts");
  const started = Date.now();
  const child = Bun.spawn(
    [process.execPath, "run", "--no-env-file", probePath, ...(configDir !== undefined ? [configDir] : [])],
    {
      cwd: appDir,
      env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env },
      stdout: "pipe",
      stderr: "pipe",
      stdin: "ignore",
      timeout: PROBE_TIMEOUT_MS,
    },
  );
  const [stdoutText, stderrText] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
  ]);
  const exitCode = await child.exited;

  const line = stdoutText.trim().split("\n").find((l) => l.trim().startsWith("{"));
  if (line !== undefined) {
    try {
      const parsed = JSON.parse(line) as ProbeReport;
      if (parsed.service === service) return parsed;
    } catch {
      // fall through to the exit-code based error below
    }
  }
  const tail = maskSecrets(stderrText.trim().slice(0, STDERR_LIMIT), env);
  const timedOut = Date.now() - started >= PROBE_TIMEOUT_MS - 1_000;
  const reason = timedOut
    ? `probe timed out after ${PROBE_TIMEOUT_MS / 1000} s`
    : `probe exited with code ${exitCode}`;
  return {
    service,
    configError: tail.length > 0 ? `${reason}: ${tail}` : reason,
    fatal: [],
    warnings: [],
    posture: null,
  };
}

/** Env values accepted as true/false by the services' boolean parsers. */
const ENV_TRUE = new Set(["true", "1", "yes", "on"]);
const ENV_FALSE = new Set(["false", "0", "no", "off"]);

/**
 * Parse an env value the way `parseBoolEnv` does, but report an unparseable
 * value as "unset" instead of throwing: the probe's config load fails on it
 * and is reported there.
 */
function envBoolExplicit(value: string | undefined): boolean | undefined {
  const v = value?.trim().toLowerCase();
  if (v === undefined || v === "") return undefined;
  if (ENV_TRUE.has(v)) return true;
  if (ENV_FALSE.has(v)) return false;
  return undefined;
}

/**
 * Row level security posture from the env file alone (ADR 0061), for the two
 * services that enforce it (Search, WS-02; Extract, WS-03). The doctor never
 * connects to the database; the runtime startup check and `bun run rls:status`
 * in the service directory verify enforcement there. Findings the production
 * gate already reports through the probe are not duplicated.
 */
function tenantRlsChecks(
  service: Service,
  env: Record<string, string>,
  probe: ProbeReport,
): DoctorRow[] {
  const rows: DoctorRow[] = [];
  const probeMessages = [...probe.fatal, ...probe.warnings];
  const isolation = envBoolExplicit(env.TENANT_ISOLATION_ENABLED) ?? false;
  const rlsEnabled = envBoolExplicit(env.TENANT_RLS_ENABLED) ?? true;
  const rlsRequired = envBoolExplicit(env.TENANT_RLS_REQUIRED) ?? true;
  if (!rlsEnabled) {
    if (isolation) {
      const reported = probeMessages.some((m) => m.includes("TENANT_RLS_ENABLED=false"));
      if (!reported) {
        rows.push({
          service,
          check: "rls",
          status: "fail",
          detail:
            "TENANT_RLS_ENABLED=false with TENANT_ISOLATION_ENABLED=true — tenant " +
            "separation relies on row level security (ADR 0061); enable TENANT_RLS_ENABLED",
        });
      }
    } else {
      rows.push({
        service,
        check: "rls",
        status: "warn",
        detail:
          "TENANT_RLS_ENABLED=false — defensible only for single-tenant " +
          "deployments; every query must filter tenant_id itself",
      });
    }
  } else if (isolation) {
    rows.push({
      service,
      check: "rls",
      status: "ok",
      detail:
        "row level security on (ADR 0061); the connection role must be neither " +
        `superuser nor BYPASSRLS — verify with \`bun run rls:status\` in apps/${service}`,
    });
  }
  if (!rlsRequired) {
    const reported = probeMessages.some((m) => m.includes("TENANT_RLS_REQUIRED=false"));
    if (!reported) {
      rows.push({
        service,
        check: "rls",
        status: "warn",
        detail:
          "TENANT_RLS_REQUIRED=false — a superuser or BYPASSRLS connection role " +
          "silently bypasses every RLS policy; keep it true outside development",
      });
    }
  }
  return rows;
}

/**
 * Checks the parent runs on the env file itself, for every service. The
 * profile-shadow warning is only added when the probe did not already report
 * it (the Runtime's production gate includes it, so it must not appear twice).
 */
export function parentChecks(
  service: Service,
  env: Record<string, string>,
  probe: ProbeReport,
): DoctorRow[] {
  const rows: DoctorRow[] = [];
  if (env.AUTHN_MODE?.trim().toLowerCase() === "disabled") {
    rows.push({
      service,
      check: "authn_mode",
      status: "warn",
      detail: "authentication disabled — only for isolated networks",
    });
  }
  if (service === "search" || service === "extract") {
    rows.push(...tenantRlsChecks(service, env, probe));
  }
  try {
    const shadowed = profileShadowWarning(
      resolveOperationalProfile(env, SERVICE_PROFILE_VARS[service]),
    );
    const alreadyReported = [...probe.fatal, ...probe.warnings].some((m) => m === shadowed);
    if (shadowed !== undefined && !alreadyReported) {
      rows.push({ service, check: "profile", status: "warn", detail: shadowed });
    }
  } catch {
    // An unknown profile value fails the config load; the probe reports it.
  }
  return rows;
}

/**
 * Per-service marker identifying the transaction-token algorithm finding among
 * the production-gate messages (ADR 0063). Such messages get their own
 * `transaction_token` row instead of the generic `prod-gate` row, so an
 * operator sees the HS256 break — fatal in the Runtime's production profile
 * since 0.38 — as a named check before upgrading.
 */
const TRANSACTION_TOKEN_MARKERS: Record<Service, string> = {
  runtime: TRANSACTION_HS256_FINDING_MARKER,
  gate: "Transaction tokens are verified with the shared",
  search: "TRANSACTION_ALGORITHMS accepts HS256",
};

/**
 * Runtime-only parent check for the transaction-token algorithm (ADR 0063).
 * The probe reports the identical finding through the production gate, but a
 * config load failure for an unrelated variable would hide it — and the HS256
 * production fatal is exactly what an operator must see BEFORE upgrading. The
 * `NAME_FILE` pointer (ADR 0040) is resolved like `loadConfig` does, so a key
 * supplied as a file is not misread as a missing key.
 */
function transactionTokenRow(
  env: Record<string, string>,
  probe: ProbeReport,
): DoctorRow | undefined {
  const alreadyReported = [...probe.fatal, ...probe.warnings].some((m) =>
    m.includes(TRANSACTION_HS256_FINDING_MARKER),
  );
  if (alreadyReported) return undefined;
  try {
    const resolved: Record<string, string | undefined> = { ...env };
    const keyFile = env.TRANSACTION_SIGNING_KEY_FILE ?? "";
    if (keyFile !== "" && (env.TRANSACTION_SIGNING_KEY ?? "") === "") {
      resolved.TRANSACTION_SIGNING_KEY = readFileSync(keyFile, "utf8");
    }
    const isProduction =
      resolveOperationalProfile(env, SERVICE_PROFILE_VARS.runtime).isProduction;
    const finding = transactionHs256Finding(resolved, isProduction);
    if (finding === undefined) return undefined;
    return {
      service: "runtime",
      check: "transaction_token",
      status: finding.status === "fail" ? "fail" : "warn",
      detail: finding.message,
    };
  } catch {
    // An invalid algorithm or an unreadable key file is reported by the probe
    // (config error or its own fatal); the parent stays silent here.
    return undefined;
  }
}

/** Flatten a probe report and the parent checks into table rows. */
export function buildRows(service: Service, probe: ProbeReport, env: Record<string, string>): DoctorRow[] {
  const rows: DoctorRow[] = [];
  if (probe.configError !== null) {
    rows.push({ service, check: "config", status: "fail", detail: probe.configError });
    if (service === "runtime") {
      const txRow = transactionTokenRow(env, probe);
      if (txRow !== undefined) rows.push(txRow);
    }
    return rows;
  }
  const transactionMarker = TRANSACTION_TOKEN_MARKERS[service];
  const checkFor = (msg: string): string =>
    msg.includes(transactionMarker) ? "transaction_token" : "prod-gate";
  for (const msg of probe.fatal) {
    rows.push({ service, check: checkFor(msg), status: "fail", detail: msg });
  }
  for (const msg of probe.warnings) {
    rows.push({ service, check: checkFor(msg), status: "warn", detail: msg });
  }
  const posture = probe.posture;
  const flowsUnchecked = probe.flowsDirReadable === false;
  if (flowsUnchecked) {
    rows.push({
      service,
      check: "flows_dir",
      status: "warn",
      detail: "FLOWS_DIR is not set or not readable from here; flow files were not checked",
    });
  }
  if (posture !== null && Array.isArray(posture.checks)) {
    // WS10-T09: the weighted score itself, from the same buildPostureReport
    // the runtime serves on GET /monitoring/posture — one algorithm, one
    // number, printed wherever the checks are printed.
    rows.push({
      service,
      check: "posture:score",
      status: posture.status,
      detail: `posture score ${posture.score}/100 (weighted over the checks below)`,
    });
    for (const check of posture.checks) {
      // Without a readable directory the load check has nothing behind it.
      if (flowsUnchecked && check.id === "flow_load") continue;
      rows.push({ service, check: `posture:${check.id}`, status: check.status, detail: check.message });
    }
  }
  rows.push(...parentChecks(service, env, probe));
  return rows;
}

/** A probe target derived from a rendered deployment (WS09-T08). */
export interface ManifestTarget {
  /** Table label: `runtime`, `search`, `extract` or `gate:<name>`. */
  label: string;
  service: Service;
  /**
   * The byte-level view: the rendered env file parsed back, so the probe
   * sees exactly the text `atf-config render` would have written.
   */
  env: Record<string, string>;
  /** Gate only: the declared config directory, if any. */
  configDir?: string;
}

/** Derive the per-service probe targets of a rendered deployment. */
export function manifestTargets(
  manifest: Manifest,
  deployment: RenderedDeployment,
): ManifestTarget[] {
  const targets: ManifestTarget[] = [];
  for (const rendered of deployment.env) {
    const env = parseEnvFile(formatEnvFile(rendered));
    if (rendered.target !== "gate") {
      targets.push({ label: rendered.target, service: rendered.target, env });
      continue;
    }
    const gate = manifest.services.gate.find((g) => g.name === rendered.gateName);
    targets.push({
      label: `gate:${rendered.gateName ?? "?"}`,
      service: "gate",
      env,
      configDir: gate?.configDir,
    });
  }
  return targets;
}

/**
 * Probe every service of a manifest deployment in one run (ADR 0065,
 * WS09-T08). Nothing is written to disk: each probe receives the rendered
 * environment directly. Infrastructure the manifest does not declare
 * (databases, models) shows up as the service's own config error — the
 * doctor reports what would actually fail at boot rather than pretending
 * the deployment is complete.
 *
 * A Gate's config.yaml lives in its `configDir`: declared but missing is a
 * fail, absent means the Gate's own configuration cannot be checked and is
 * reported as a warn. The rendered `gate-<name>.config.yaml` fragment only
 * carries manifest settings and is merged by the operator, so it is never
 * probed on its own.
 */
export async function runManifestDoctor(manifestSource: string): Promise<DoctorRow[]> {
  const manifest = parseManifest(parseYamlSubset(manifestSource));
  const deployment = renderDeployment(manifest);
  const rows: DoctorRow[] = [];
  for (const target of manifestTargets(manifest, deployment)) {
    if (target.service === "gate") {
      if (target.configDir === undefined) {
        rows.push({
          service: target.label,
          check: "config_dir",
          status: "warn",
          detail: "no services.gate[].configDir declared; the Gate's config.yaml was not checked",
        });
        continue;
      }
      if (!existsSync(target.configDir)) {
        rows.push({
          service: target.label,
          check: "config_dir",
          status: "fail",
          detail: `configDir not found: ${target.configDir}`,
        });
        continue;
      }
    }
    const probe = await runProbe(target.service, target.env, target.configDir);
    for (const row of buildRows(target.service, probe, target.env)) {
      rows.push({ ...row, service: target.label });
    }
  }
  return rows;
}

/**
 * {@link runManifestDoctor} with the manifest problems folded into a single
 * fail row: an invalid deployment is a finding, not a crash.
 */
export async function collectManifestRows(manifestSource: string): Promise<DoctorRow[]> {
  try {
    return await runManifestDoctor(manifestSource);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    // One table row: the header's trailing colon stays, issue lines join.
    return [
      {
        service: "manifest",
        check: "manifest",
        status: "fail",
        detail: detail
          .replace(/:\s*\n\s*/g, ": ")
          .replace(/\s*\n\s*/g, "; ")
          .replace(/;\s*$/, ""),
      },
    ];
  }
}

/** Exit code for a set of rows: 1 when any row failed, 0 otherwise. */
export function exitCodeForRows(rows: readonly DoctorRow[]): number {
  return rows.some((row) => row.status === "fail") ? EXIT_FAIL : EXIT_OK;
}

/** `ok` / `warn` / `fail` for a set of rows — the JSON report's status. */
function statusForRows(rows: readonly DoctorRow[]): CheckStatus {
  return rows.some((r) => r.status === "fail")
    ? "fail"
    : rows.some((r) => r.status === "warn")
      ? "warn"
      : "ok";
}

function renderTable(rows: readonly DoctorRow[]): string {
  const headers = ["Service", "Check", "Status", "Detail"];
  const body = rows.map((r) => [r.service, r.check, r.status, r.detail]);
  const widths = headers.map((h, i) =>
    Math.max(h.length, ...body.map((cells) => (cells[i] ?? "").length)),
  );
  const line = (cells: string[]): string =>
    cells.map((cell, i) => (cell ?? "").padEnd(widths[i] ?? 0)).join(" | ").trimEnd();
  return [line(headers), widths.map((w) => "-".repeat(w)).join("-+-"), ...body.map(line)].join("\n");
}

async function main(): Promise<number> {
  let opts: DoctorOptions;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`atf-doctor: ${err instanceof Error ? err.message : String(err)}`);
    console.error(USAGE);
    return EXIT_USAGE;
  }
  let rows: DoctorRow[];
  let report: Record<string, unknown>;
  let footer: string;
  if (opts.mode === "manifest") {
    if (!existsSync(opts.manifest)) {
      console.error(`atf-doctor: manifest not found: ${opts.manifest}`);
      return EXIT_USAGE;
    }
    rows = await collectManifestRows(readFileSync(opts.manifest, "utf8"));
    const services = new Set(rows.map((r) => r.service)).size;
    report = {
      mode: "manifest",
      status: statusForRows(rows),
      services,
      checks: rows.map(({ service, check, status, detail }) => ({
        service,
        check,
        status,
        detail,
      })),
    };
    footer = `manifest (${services} service(s))`;
  } else {
    if (!existsSync(opts.envFile)) {
      console.error(`atf-doctor: env file not found: ${opts.envFile}`);
      return EXIT_USAGE;
    }
    const env = parseEnvFile(readFileSync(opts.envFile, "utf8"));
    const probe = await runProbe(opts.service, env, opts.configDir);
    rows = buildRows(opts.service, probe, env);
    report = {
      service: opts.service,
      status: statusForRows(rows),
      configError: probe.configError,
      fatal: probe.fatal,
      warnings: probe.warnings,
      posture: probe.posture,
      checks: rows.map(({ check, status, detail }) => ({ check, status, detail })),
    };
    footer = opts.service;
  }

  if (opts.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(renderTable(rows));
    const fails = rows.filter((r) => r.status === "fail").length;
    const warns = rows.filter((r) => r.status === "warn").length;
    console.log(`\n${fails} fail, ${warns} warn — ${footer}`);
  }
  return exitCodeForRows(rows);
}

if (import.meta.main) {
  main()
    .then((code) => process.exit(code))
    .catch((err) => {
      console.error(`atf-doctor: ${err instanceof Error ? err.message : String(err)}`);
      process.exit(EXIT_FAIL);
    });
}
