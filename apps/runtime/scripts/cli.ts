#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * aiperator CLI (`scripts/cli.ts`)
 *
 * A developer-facing command-line tool for working with aiperator flows locally.
 * Covers the four most common operations:
 *
 *   validate <file|dir>   — Validate flow YAML/JSON files offline (no server needed)
 *   diff <fileA> <fileB>  — Show structural diff between two flow definitions
 *   deploy <file>         — Push a flow to a running server (validate + PUT /flows/:id/draft + publish)
 *   test <flowId>         — Run a quick smoke-test against a running server
 *   verify-bundle <file>  — Verify a signed Evidence Bundle offline (no network)
 *   flows release <id>    — Run the flow's bench file against a server as a release gate
 *   aibom <id>            — Build the CycloneDX 1.6 AI bill of materials of a flow revision
 *   bench capture         — Turn recorded executions into bench cases for flows release
 *
 * Usage:
 *   bun run scripts/cli.ts validate flows/my-flow.yaml
 *   bun run scripts/cli.ts diff flows/v1.yaml flows/v2.yaml
 *   bun run scripts/cli.ts deploy flows/my-flow.yaml --server http://localhost:3000
 *   bun run scripts/cli.ts test my-flow --message "Hello" --server http://localhost:3000
 *
 * Options (all subcommands):
 *   --server <url>   Backend base URL (default: $AIPERATOR_SERVER or http://localhost:3000)
 *   --token <jwt>    Auth token (default: $AIPERATOR_TOKEN)
 *   --json           Output raw JSON (skips formatted output)
 *   --help, -h       Show help
 *
 * No external dependencies — uses Node/Bun built-ins only.
 */

import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { generateKeyPairSync } from "node:crypto";
import { isFlowFileExtension, parseFlowFile, resolveConfigFile } from "../src/util/parse-flow-file.js";
import { validateFlow } from "../src/graph/flow-validator.js";
import { lintFlow, type LintOptions } from "../src/graph/flow-lint.js";
import { lintFlowSet } from "../src/graph/flow-lint-cross.js";
import { validateFlowSource } from "../src/graph/flow-parser/validate.js";
import { verdictOf, type UserVerdict } from "../src/eval/auto-eval.js";
import type { ExecutionFeedback } from "../src/feedback/execution-feedback.js";
import {
  resolveFlowIncludes,
  resolveRawFlowVariables,
} from "../src/graph/flow-parser/normalize.js";
import {
  loadModelShortcuts,
  resolveModelShortcuts,
} from "../src/graph/flow-parser/model-shortcuts.js";
import { loadTemplateRegistry } from "../src/graph/flow-parser/template-registry.js";
import {
  ProviderInstancesSchema,
  setProviderRegistry,
} from "../src/config/providers.js";
import {
  BENCH_DIR_NAME,
  BENCH_FILE_SUFFIX,
  loadBenchFile,
  unreadyCases,
  type BenchFile,
} from "../src/eval/bench-contract.js";
import {
  appendCapturedCases,
  captureBenchCase,
  capturedExecutions,
  renderBenchFile,
  type CapturedBenchCase,
} from "../src/eval/bench-capture.js";
import { FAILURE_CLASSES, type FailureClass } from "../src/eval/failure-attribution.js";
import { renderAttributionTicket, type TicketExecution } from "../src/eval/attribution-ticket.js";
import type { DebugTrace } from "../src/types/debug-trace.js";
import {
  calibrationReport,
  parseCalibrationLabels,
  type CalibrationReport,
} from "../src/eval/judge-calibration.js";
import { computeFlowDigest } from "../src/graph/flow-revision.js";
import { isExampleFile, isReservedFlowBase, resolveFlowFile } from "../src/graph/flow-parser/loader.js";
import {
  approverRuleIdentityView,
  type ScannableFlow,
} from "../src/graph/approval-rule-scan.js";
import {
  serviceDefaultApproverRule,
  type ApproverRule,
} from "../src/graph/approver-rule.js";
import { createHttpExecutor } from "../src/eval/run.js";
import {
  aggregateStats,
  buildReleaseReceipt,
  compareBaseline,
  computeBenchDigest,
  evaluateThresholds,
  resolveReleaseThresholds,
  revisionBindingProblems,
  runBenchCases,
  signReleaseReceipt,
  versionGateProblem,
  type ReleaseBaseline,
  type ReleaseReceiptThresholds,
} from "../src/eval/flow-release.js";
import {
  parseEvidenceSigningKey,
  type Ed25519EvidenceKey,
} from "../src/observability/evidence-key.js";
import { parseEvidencePqSigningKey } from "../src/observability/evidence-key-pq.js";
import {
  aibomContentDigest,
  aibomSerialNumberFromDigest,
  buildFlowAibom,
  extractPromptOriginsFromSource,
  signFlowAibom,
} from "../src/compliance/aibom.js";
import { canonicalizeForBundleHash } from "../src/observability/evidence-bundle.js";
import { COMPLIANCE_NONE_MARKER, sha256Canonical, sha256Hex } from "../src/receipts/receipt-builder.js";
import { createToolAuthzEngine } from "../src/graph/tool-authz.js";
import type { FlowDefinition } from "../src/types/flow.js";
import { ToolAuthzPolicySchema } from "../src/graph/tool-authz.js";
import { loadCedar } from "../src/graph/cedar/cedar-engine.js";
import { buildCedarExport, writeCedarExport } from "../src/graph/cedar/cedar-export.js";
import {
  buildSmtVerifyJob,
  findCedarVerifyBinary,
  interpretSmtReport,
  parseSmtInvariantsFile,
  signSmtVerifyDocument,
  SmtVerifyReportSchema,
  type SmtVerifyDocument,
  type SmtVerifyJob,
  type SmtVerifyReport,
} from "../src/graph/cedar/smt-invariants.js";
import { collectCalls, suggestPolicy, type RecordedCall } from "../src/policy/policy-suggest.js";
import { resolvePolicyChain } from "../src/compliance/policy-resolver.js";
import { proveFlow } from "../src/compliance/ifc/prove-flow.js";
import type { IfcDeploymentModels } from "../src/compliance/ifc/node-facts.js";
import { LlmConfigSchema } from "../src/config/index.js";
import type { LlmConfig } from "../src/types/flow.js";
import { z } from "zod";
import {
  ifcProofContentDigest,
  signIfcProof,
} from "../src/compliance/ifc/sign.js";
import {
  parseInvariantFile,
  parseToolInventory,
  proveInvariants,
  signPolicyProof,
  type PolicyProofReport,
} from "../src/policy/policy-prove.js";

// ---------------------------------------------------------------------------
// ANSI helpers
// ---------------------------------------------------------------------------

const c = {
  reset: "\x1b[0m",
  bold: "\x1b[1m",
  red: "\x1b[31m",
  green: "\x1b[32m",
  yellow: "\x1b[33m",
  cyan: "\x1b[36m",
  gray: "\x1b[90m",
};
const ok = `${c.green}✓${c.reset}`;
const fail = `${c.red}✗${c.reset}`;
const warn = `${c.yellow}⚠${c.reset}`;
const info = `${c.cyan}ℹ${c.reset}`;

function bold(s: string): string { return `${c.bold}${s}${c.reset}`; }
function dim(s: string): string { return `${c.gray}${s}${c.reset}`; }

// ---------------------------------------------------------------------------
// Argument parsing
// ---------------------------------------------------------------------------

interface ParsedArgs {
  command: string;
  positional: string[];
  server: string;
  token: string;
  json: boolean;
  help: boolean;
  /** validate: fail when an entry flow has no semantic `metadata.version`. */
  requireVersion: boolean;
  /** validate: also print lint hints (warnings only; the exit code is unchanged). */
  lint: boolean;
  /** verify-bundle: JWKS (http(s) URL or local file) with the Ed25519 evidence key. */
  jwks?: string;
  /** verify-bundle: key id to select from the JWKS (default: the bundle's kid). */
  kid?: string;
  /** flows release: directory holding the flow and its `bench/` file. */
  flowsDir?: string;
  /** flows release: git ref the flow version is compared against. */
  base?: string;
  /** flows release: previous release receipt used as a baseline. */
  baseline?: string;
  /** flows release: Ed25519 key file used to sign the release receipt. */
  signingKeyFile?: string;
  /**
   * compliance oscal: ML-DSA-65 companion key file (base64 32-byte seed,
   * ADR 0080). Only the OSCAL export reads it; the other signing commands
   * stay Ed25519-only.
   */
  pqSigningKeyFile?: string;
  /** flows release: path the release receipt is written to. */
  out?: string;
  /** flows aibom: release receipt file referenced as eval evidence in the AI-BOM. */
  releaseReceiptFile?: string;
  /** citations impact: start of the window — RFC 3339 or relative "Nd". */
  since?: string;
  /** citations impact: restrict the report to one document base ref. */
  baseRef?: string;
  /** bench capture: execution ids to capture (repeatable). */
  executions: string[];
  /** bench capture: capture the answers of this flow that users rated down. */
  rejectedFlow?: string;
  /** bench capture: capture executions attributed to this failure class (ADR 0079). */
  fromAttribution?: string;
  /** bench capture: flow to select from with --from-attribution. */
  attributionFlow?: string;
  /** bench capture: max cases to capture with --from-attribution. */
  captureLimit?: number;
  /** attribution ticket: Markdown file to write the ticket to. */
  ticketFile?: string;
  /** bench capture: append to an existing bench file instead of failing. */
  append: boolean;
  /** bench capture: allow personal data in the captured input. */
  allowRaw: boolean;
  /** judge calibrate: JSON labels file with human vs judge verdicts. */
  labels?: string;
  /** keys generate: which key to produce (currently: transaction). */
  purpose?: string;
  /** policy suggest: exported debug traces, a file or a directory. */
  tracesPath?: string;
  /** policy prove: invariants file. */
  invariants?: string;
  /** policy prove: tool inventory file. */
  toolsFile?: string;
  /** policy prove: tool-authorization policy (default `<flows-dir>/tool-authz.json`). */
  toolAuthzFile?: string;
  /** policy export: directory to write the Cedar analysis bundle to. */
  cedarExportDir?: string;
  /** policy verify-smt: baseline tool-authorization policy (version N) for equivalence invariants. */
  toolAuthzBaseFile?: string;
  /** policy verify-smt: write the verifier job JSON here instead of running the verifier. */
  jobOut?: string;
  /** policy prove: compliance policy (default `<flows-dir>/compliance-policy.*`). */
  compliancePolicyFile?: string;
  /** flows prove-flow: compliance policy file (default `<flows-dir>/compliance-policy.*`). */
  policyFile?: string;
  /** policy prove: providers that count as local. */
  localProviders?: string;
  /** policy prove: the runtime's APPROVAL_REQUIRE_TOOLS. */
  approvalRequireTools?: string;
}

function parseArgs(argv: string[]): ParsedArgs {
  const args = argv.slice(2); // strip bun + script
  const result: ParsedArgs = {
    command: "",
    positional: [],
    server: process.env["AIPERATOR_SERVER"] ?? "http://localhost:3000",
    token: process.env["AIPERATOR_TOKEN"] ?? "",
    json: false,
    help: false,
    requireVersion: false,
    lint: false,
    executions: [],
    append: false,
    allowRaw: false,
  };

  let i = 0;
  while (i < args.length) {
    const a = args[i] ?? "";
    if (a === "--help" || a === "-h") { result.help = true; i++; continue; }
    if (a === "--json") { result.json = true; i++; continue; }
    if (a === "--require-version") { result.requireVersion = true; i++; continue; }
    if (a === "--lint") { result.lint = true; i++; continue; }
    if (a === "--server" && i + 1 < args.length) { result.server = args[++i] ?? ""; i++; continue; }
    if (a === "--token" && i + 1 < args.length) { result.token = args[++i] ?? ""; i++; continue; }
    if (a === "--jwks" && i + 1 < args.length) {
      result.jwks = args[++i] ?? "";
      i++;
      continue;
    }
    if (a === "--kid" && i + 1 < args.length) {
      result.kid = args[++i] ?? "";
      i++;
      continue;
    }
    if (a === "--flows-dir" && i + 1 < args.length) { result.flowsDir = args[++i] ?? ""; i++; continue; }
    if (a === "--base" && i + 1 < args.length) { result.base = args[++i] ?? ""; i++; continue; }
    if (a === "--baseline" && i + 1 < args.length) { result.baseline = args[++i] ?? ""; i++; continue; }
    if (a === "--signing-key-file" && i + 1 < args.length) { result.signingKeyFile = args[++i] ?? ""; i++; continue; }
    if (a === "--pq-signing-key-file" && i + 1 < args.length) { result.pqSigningKeyFile = args[++i] ?? ""; i++; continue; }
    if (a === "--out" && i + 1 < args.length) { result.out = args[++i] ?? ""; i++; continue; }
    if (a === "--release-receipt" && i + 1 < args.length) { result.releaseReceiptFile = args[++i] ?? ""; i++; continue; }
    if (a === "--since" && i + 1 < args.length) { result.since = args[++i] ?? ""; i++; continue; }
    if (a === "--base-ref" && i + 1 < args.length) { result.baseRef = args[++i] ?? ""; i++; continue; }
    if (a === "--execution" && i + 1 < args.length) { result.executions.push(args[++i] ?? ""); i++; continue; }
    if (a === "--rejected" && i + 1 < args.length) { result.rejectedFlow = args[++i] ?? ""; i++; continue; }
    if (a === "--from-attribution" && i + 1 < args.length) { result.fromAttribution = args[++i] ?? ""; i++; continue; }
    if (a === "--flow" && i + 1 < args.length) { result.attributionFlow = args[++i] ?? ""; i++; continue; }
    if (a === "--ticket" && i + 1 < args.length) { result.ticketFile = args[++i] ?? ""; i++; continue; }
    if (a === "--limit" && i + 1 < args.length) {
      const n = Number.parseInt(args[++i] ?? "", 10);
      if (Number.isFinite(n) && n > 0) result.captureLimit = n;
      i++;
      continue;
    }
    if (a === "--append") { result.append = true; i++; continue; }
    if (a === "--allow-raw") { result.allowRaw = true; i++; continue; }
    if (a === "--labels" && i + 1 < args.length) { result.labels = args[++i] ?? ""; i++; continue; }
    if (a === "--purpose" && i + 1 < args.length) { result.purpose = args[++i] ?? ""; i++; continue; }
    if (a === "--invariants" && i + 1 < args.length) { result.invariants = args[++i] ?? ""; i++; continue; }
    if (a === "--tools" && i + 1 < args.length) { result.toolsFile = args[++i] ?? ""; i++; continue; }
    if (a === "--tool-authz" && i + 1 < args.length) { result.toolAuthzFile = args[++i] ?? ""; i++; continue; }
    if (a === "--tool-authz-base" && i + 1 < args.length) { result.toolAuthzBaseFile = args[++i] ?? ""; i++; continue; }
    if (a === "--job-out" && i + 1 < args.length) { result.jobOut = args[++i] ?? ""; i++; continue; }
    if (a === "--cedar" && i + 1 < args.length) { result.cedarExportDir = args[++i] ?? ""; i++; continue; }
    if (a === "--traces" && i + 1 < args.length) { result.tracesPath = args[++i] ?? ""; i++; continue; }
    if (a === "--compliance-policy" && i + 1 < args.length) { result.compliancePolicyFile = args[++i] ?? ""; i++; continue; }
    if (a === "--policy" && i + 1 < args.length) { result.policyFile = args[++i] ?? ""; i++; continue; }
    if (a === "--local-providers" && i + 1 < args.length) { result.localProviders = args[++i] ?? ""; i++; continue; }
    if (a === "--approval-require-tools" && i + 1 < args.length) { result.approvalRequireTools = args[++i] ?? ""; i++; continue; }
    if (!result.command && !a.startsWith("-")) { result.command = a; i++; continue; }
    if (!a.startsWith("-")) { result.positional.push(a); i++; continue; }
    i++;
  }
  return result;
}

// ---------------------------------------------------------------------------
// HTTP helper
// ---------------------------------------------------------------------------

async function api(
  method: string,
  url: string,
  token: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  const headers: Record<string, string> = {
    "Content-Type": "application/json",
    Accept: "application/json",
  };
  if (token) headers["Authorization"] = `Bearer ${token}`;

  const resp = await fetch(url, {
    method,
    headers,
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  let data: unknown;
  try { data = await resp.json(); } catch { data = null; }
  return { status: resp.status, data };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function loadFlowFile(filePath: string): unknown {
  if (!fs.existsSync(filePath)) {
    console.error(`${fail} File not found: ${filePath}`);
    process.exit(1);
  }
  try {
    return parseFlowFile(filePath);
  } catch (err) {
    console.error(`${fail} Failed to parse ${filePath}: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }
}

const RESERVED_FLOW_BASES = new Set([
  "dispatch",
  "access",
  "canary",
  "guardrails",
  "experiments",
  "mcp",
  "tool-authz",
  "compliance-policy",
  "shadow",
  "model-shortcuts",
  // Mirrors RESERVED_BASES in src/graph/flow-parser/loader.ts: shared config,
  // never a flow definition.
  "constants",
]);

function isFlowCandidate(filePath: string): boolean {
  const ext = path.extname(filePath).toLowerCase();
  if (!/\.(yaml|yml|json)$/.test(ext)) return false;
  const base = path.basename(filePath, ext);
  return !RESERVED_FLOW_BASES.has(base) && !base.endsWith(".example");
}

/** Finds the closest flow root so a directly validated subflow can resolve shortcuts. */
function findFlowsDir(filePath: string): string {
  let directory = path.dirname(filePath);
  while (true) {
    for (const ext of [".yaml", ".yml", ".json"]) {
      if (fs.existsSync(path.join(directory, `model-shortcuts${ext}`))) {
        return directory;
      }
    }
    const parent = path.dirname(directory);
    if (parent === directory) return path.dirname(filePath);
    directory = parent;
  }
}

type FlowIssue = { path: string; message: string };

/**
 * Renders a schema-issue path the way the Runtime's validator does: a node
 * path carries the node ID, so `["nodes",0,"llm","provider"]` becomes
 * `nodes[0](answer).llm.provider` instead of a bare `[nodes]`.
 */
function formatFlowPath(issuePath: Array<string | number>, raw: unknown): string {
  const [head, index, ...rest] = issuePath;
  if (head === "nodes" && typeof index === "number") {
    const rawNodes = (raw as { nodes?: unknown } | null)?.nodes;
    const nodeId = Array.isArray(rawNodes)
      ? (rawNodes[index] as { id?: unknown } | undefined)?.id
      : undefined;
    const tail = rest.map((p) => (typeof p === "number" ? `[${p}]` : `.${p}`)).join("");
    return `nodes[${index}]${typeof nodeId === "string" ? `(${nodeId})` : ""}${tail}`;
  }
  return issuePath.length > 0
    ? issuePath.map((p) => (typeof p === "number" ? `[${p}]` : p)).join(".").replace(/\.\[/g, "[")
    : "$";
}

/**
 * The causes behind a failed load: schema failures name each offending field,
 * anything else keeps its serialized details. A bare "Schema validation
 * failed" would force the author to start the runtime to learn what is wrong.
 *
 * `issues` are the flattened per-field issues the parser already computed
 * (`describeSchemaIssues`), which survive nesting; the zod `flatten()` shape in
 * `details` is only the fallback for failures that carry no issues, because it
 * collapses a nested error to its top-level key. `raw` is the flow source used
 * to name a node by ID in a path.
 */
export function flowIssues(
  reason: string,
  details: unknown,
  issues?: Array<{ path: Array<string | number>; message: string }>,
  raw?: unknown,
): FlowIssue[] {
  if (issues !== undefined && issues.length > 0) {
    return [
      { path: "$", message: reason },
      ...issues.map((issue) => ({ path: formatFlowPath(issue.path, raw), message: issue.message })),
    ];
  }
  if (details !== null && typeof details === "object") {
    const flat = details as { formErrors?: unknown; fieldErrors?: unknown };
    const issues: FlowIssue[] = [];
    if (Array.isArray(flat.formErrors)) {
      for (const message of flat.formErrors) issues.push({ path: "$", message: String(message) });
    }
    if (flat.fieldErrors !== null && typeof flat.fieldErrors === "object") {
      for (const [field, messages] of Object.entries(flat.fieldErrors as Record<string, unknown>)) {
        for (const message of Array.isArray(messages) ? messages : [messages]) {
          issues.push({ path: field, message: String(message) });
        }
      }
    }
    if (issues.length > 0) return [{ path: "$", message: reason }, ...issues];
  }
  if (details === undefined) return [{ path: "$", message: reason }];
  const text = typeof details === "string" ? details : JSON.stringify(details);
  return [{ path: "$", message: `${reason}: ${text.length > 600 ? `${text.slice(0, 600)}…` : text}` }];
}
function invalidReport(issues: FlowIssue[]): ReturnType<typeof validateFlow> {
  return { valid: false, errors: issues, warnings: [], meta: { nodeCount: 0, edgeCount: 0 } };
}
/** Mirrors the production loader: includes, variables, model shortcuts, then schema validation. */
export function validateFlowFile(
  filePath: string,
): ReturnType<typeof validateFlow> {
  const raw = loadFlowFile(filePath);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) {
    return validateFlow(raw);
  }

  const flowsDir = findFlowsDir(filePath);
  const fileName = path.relative(flowsDir, filePath);
  let source = raw as Record<string, unknown>;
  // ADR 0075: mirror the loader — an `extends` instance is expanded against
  // `<flowsDir>/templates/` before the pipeline, so the CLI validates exactly
  // what the runtime would register. A failed expansion is this file's error.
  if ("extends" in source) {
    const expansion = loadTemplateRegistry(flowsDir).expandInstance(source);
    if ("errors" in expansion) {
      return invalidReport(expansion.errors.map((message) => ({ path: "extends", message })));
    }
    source = expansion.raw;
  }
  // A sub-flow node skipped on an ID collision is only a JSON log line in the
  // parser; count it as this file's warning so the summary shows it.
  const includeWarnings: FlowIssue[] = [];
  const collectIncludeWarning = (reason: string) => {
    includeWarnings.push({
      path: "$include.subflows",
      message: `${reason} — use $include.patches to change an included node`,
    });
  };
  let resolved: ReturnType<typeof validateFlowSource>;
  try {
    resolveFlowIncludes(source, flowsDir, fileName, collectIncludeWarning);
    const shortcuts = loadModelShortcuts(flowsDir);
    resolved = validateFlowSource(source, (flow, overrides, name) => {
      resolveRawFlowVariables(flow, overrides, name);
      if (shortcuts !== null) resolveModelShortcuts(flow, shortcuts, name);
    });
  } catch (err) {
    // An unresolvable include, variable or shortcut throws; report it as the
    // file's error instead of aborting the whole run with a stack trace.
    const report = invalidReport([
      { path: "$", message: err instanceof Error ? err.message : String(err) },
    ]);
    report.warnings.push(...includeWarnings);
    return report;
  }
  if (!resolved.success) {
    const report = invalidReport(
      flowIssues(
        resolved.error.reason,
        resolved.error.details,
        resolved.error.issues,
        source,
      ),
    );
    report.warnings.push(...includeWarnings);
    return report;
  }
  const report = validateFlow(resolved.data);
  report.warnings.push(...includeWarnings);
  return report;
}

const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/;

/**
 * `validate --require-version`: the problem with a flow's declared
 * `metadata.version`, or undefined when it is a semantic version (x.y.z). The
 * version is what `flow_version` in the debug trace reports, so a flow without
 * one cannot be verified after a rollout.
 */
export function flowVersionProblem(raw: unknown): string | undefined {
  const metadata =
    raw !== null && typeof raw === "object" && !Array.isArray(raw)
      ? (raw as Record<string, unknown>).metadata
      : undefined;
  const version =
    metadata !== null && typeof metadata === "object" && !Array.isArray(metadata)
      ? (metadata as Record<string, unknown>).version
      : undefined;
  if (typeof version === "string" && SEMVER_RE.test(version)) return undefined;
  return version === undefined
    ? "metadata.version is required (semantic version, e.g. 1.0.0)"
    : `metadata.version must be a semantic version (x.y.z), found ${JSON.stringify(version)}`;
}

function isSubflowFile(filePath: string): boolean {
  const flowsDir = findFlowsDir(filePath);
  const relativePath = path.relative(flowsDir, filePath);
  return relativePath === "subflows" || relativePath.startsWith(`subflows${path.sep}`);
}

/** Bench files (`<FLOWS_DIR>/bench/<flowId>.bench.yaml`) are not flows. */
function isBenchFile(filePath: string): boolean {
  const flowsDir = findFlowsDir(filePath);
  const relativePath = path.relative(flowsDir, filePath);
  return relativePath === BENCH_DIR_NAME || relativePath.startsWith(`${BENCH_DIR_NAME}${path.sep}`);
}

function flowSkipReason(filePath: string): string | undefined {
  if (!isFlowCandidate(filePath)) {
    return "reserved configuration or example file, not a flow definition";
  }
  if (isSubflowFile(filePath)) {
    return "sub-flow fragment; it is validated through its including parent flow";
  }
  if (isBenchFile(filePath)) {
    return "bench file; it is validated by `flows release`, not as a flow";
  }
  return undefined;
}

export function collectFlowFiles(target: string): string[] {
  const stat = fs.statSync(target);
  if (stat.isFile()) return [target];
  if (stat.isDirectory()) {
    return fs
      .readdirSync(target)
      .map((file) => path.join(target, file))
      .filter(isFlowCandidate)
      .filter((file) => !isSubflowFile(file))
      .filter((file) => !isBenchFile(file))
      .sort();
  }
  return [];
}

// ---------------------------------------------------------------------------
// Commands
// ---------------------------------------------------------------------------

/**
 * The schema message for an `llm.provider` that is neither a configured
 * instance name nor a built-in protocol. Kept as a constant here so the
 * validator can recognise it and name the likely cause (an unset `PROVIDERS`).
 */
const PROVIDER_UNRESOLVED_MESSAGE =
  "provider must be a configured PROVIDERS name or a built-in protocol";

/**
 * Publishes provider instances from the `PROVIDERS` env var so `llm.provider`
 * references resolve during offline validation. Deliberately does NOT call
 * `loadConfig()` — that would enforce every unrelated env requirement and
 * `process.exit(1)` on the first missing variable, which is wrong for a
 * self-contained flow validator. Without `PROVIDERS` set the registry stays
 * empty and only the built-in wire protocols resolve, matching prior behaviour.
 */
export function registerProvidersFromEnv(): void {
  const providersRaw = process.env.PROVIDERS;
  if (!providersRaw) return;
  let parsedJson: unknown;
  try {
    parsedJson = JSON.parse(providersRaw);
  } catch {
    console.log(
      `${warn} ${dim("PROVIDERS is set but is not valid JSON — provider names will not resolve")}`,
    );
    return;
  }
  const parsed = ProviderInstancesSchema.safeParse(parsedJson);
  if (!parsed.success) {
    console.log(
      `${warn} ${dim("PROVIDERS is set but does not match the provider schema — provider names will not resolve")}`,
    );
    return;
  }
  setProviderRegistry(parsed.data);
}

/** Inventory and policy for `validate --lint` (both optional). */
function loadLintOptions(args: ParsedArgs, flowsDir: string): LintOptions {
  const options: LintOptions = { env: process.env };
  const read = (file: string, what: string): unknown => {
    try {
      return /\.ya?ml$/i.test(file) ? parseFlowFile(file) : JSON.parse(fs.readFileSync(file, "utf8"));
    } catch (err) {
      throw new Error(`${what} is not readable: ${file} (${err instanceof Error ? err.message : String(err)})`);
    }
  };
  if (args.toolsFile) options.tools = parseToolInventory(read(args.toolsFile, "tool inventory"));
  const authzFile = args.toolAuthzFile ?? path.join(findFlowsDir(flowsDir), "tool-authz.json");
  if (args.toolAuthzFile !== undefined || fs.existsSync(authzFile)) {
    options.toolAuthz = ToolAuthzPolicySchema.parse(read(authzFile, "tool-authorization policy"));
  }
  return options;
}

/** Lint hints of one flow file as validation warnings. A file that cannot be resolved yields none (validate reports why). */
function lintFlowFile(file: string, options: LintOptions): FlowIssue[] {
  const raw = loadFlowFile(file);
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return [];
  const flowsDir = findFlowsDir(file);
  try {
    resolveFlowIncludes(raw as Record<string, unknown>, flowsDir, path.relative(flowsDir, file), () => {});
  } catch {
    return [];
  }
  return lintFlow(raw, options).map((f) => ({ path: f.path, message: `[lint ${f.rule}] ${f.message}` }));
}

/** Parse one flow file for the cross-file lint; unreadable files simply do not take part. */
function loadFlowSourceForCrossLint(file: string): unknown {
  try {
    return parseFlowFile(file);
  } catch {
    return null;
  }
}

/**
 * WS21-T14: `template-candidate` needs every file at once, so it runs over the
 * whole collected set instead of per file. Each finding is attached to the
 * first file of its pair, which keeps the per-file report shape (and the
 * `--json` array) unchanged while naming both files in the message.
 */
function crossFlowLintWarnings(files: readonly string[]): Map<string, FlowIssue[]> {
  const byFile = new Map<string, FlowIssue[]>();
  const entries = files
    .map((file) => ({ file, source: loadFlowSourceForCrossLint(file) }))
    .filter((e) => e.source !== null && typeof e.source === "object" && !Array.isArray(e.source));
  for (const finding of lintFlowSet(entries)) {
    const issue: FlowIssue = { path: finding.path, message: `[lint ${finding.rule}] ${finding.message}` };
    const list = byFile.get(finding.files[0]);
    if (list) list.push(issue);
    else byFile.set(finding.files[0], [issue]);
  }
  return byFile;
}

/** validate: check flow files offline without a running server. */
async function cmdValidate(args: ParsedArgs): Promise<number> {
  const [target] = args.positional;
  if (!target) {
    console.error(`${fail} Usage: aiperator validate <file|dir>`);
    return 1;
  }

  registerProvidersFromEnv();

  if (!fs.existsSync(target)) {
    console.error(`${fail} File not found: ${target}`);
    return 1;
  }
  const targetStat = fs.statSync(target);
  const skipReason = targetStat.isFile() ? flowSkipReason(target) : undefined;
  if (skipReason !== undefined) {
    console.log(`${info} ${dim(`${target} skipped — ${skipReason}`)}`);
    return 0;
  }

  const files = collectFlowFiles(target);
  if (files.length === 0 && targetStat.isDirectory() && path.basename(target) === "subflows") {
    console.log(`${info} ${dim(`${target} contains sub-flow fragments; they are validated through their including parent flows`)}`);
    return 0;
  }
  if (files.length === 0 && targetStat.isDirectory() && path.basename(target) === BENCH_DIR_NAME) {
    console.log(`${info} ${dim(`${target} contains bench files; they are validated by \`flows release\`, not as flows`)}`);
    return 0;
  }
  if (files.length === 0) {
    console.error(`${fail} No YAML/JSON flow files found at: ${target}`);
    return 1;
  }

  let lintOptions: LintOptions = { env: process.env };
  if (args.lint) {
    try {
      lintOptions = loadLintOptions(args, targetStat.isDirectory() ? target : path.dirname(target));
    } catch (err) {
      console.error(`${fail} ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (!args.json && lintOptions.tools === undefined) {
      console.log(`${info} ${dim("lint: the write-tool rule needs a tool inventory (--tools <file>); it is skipped")}`);
    }
  }

  let exitCode = 0;
  // A named provider only resolves when the deployment's PROVIDERS JSON is in
  // the environment; remember that this run failed on it so the operator is
  // told the likely cause once instead of per file.
  let missingProviders = false;
  const results: Array<{ file: string; valid: boolean; errors: number; warnings: number }> = [];
  // The cross-file lint sees the whole set at once; computed once, attached per file.
  const crossWarnings = args.lint ? crossFlowLintWarnings(files) : undefined;

  for (const file of files) {
    const report = validateFlowFile(file);
    if (!process.env.PROVIDERS && report.errors.some((e) => e.message === PROVIDER_UNRESOLVED_MESSAGE)) {
      missingProviders = true;
    }
    if (args.lint) {
      report.warnings.push(...lintFlowFile(file, lintOptions), ...(crossWarnings?.get(file) ?? []));
    }
    if (args.requireVersion) {
      const problem = flowVersionProblem(loadFlowFile(file));
      if (problem !== undefined) {
        report.errors.push({ path: "metadata.version", message: problem });
        report.valid = false;
      }
    }

    results.push({
      file,
      valid: report.valid,
      errors: report.errors.length,
      warnings: report.warnings.length,
    });

    if (args.json) continue;

    const icon = report.valid ? ok : fail;
    const flowId = report.meta.flowId ?? path.basename(file);
    const nodeCount = report.meta.nodeCount;
    const edgeCount = report.meta.edgeCount;
    console.log(`${icon} ${bold(flowId)} ${dim(`(${file})`)} — ${nodeCount} nodes, ${edgeCount} edges`);

    for (const e of report.errors) {
      console.log(`   ${fail} ${c.red}ERROR${c.reset}  [${e.path}] ${e.message}`);
    }
    for (const w of report.warnings) {
      console.log(`   ${warn} ${c.yellow}WARN${c.reset}   [${w.path}] ${w.message}`);
    }
    if (!report.valid) exitCode = 1;
  }

  if (args.json) {
    console.log(JSON.stringify(results, null, 2));
  } else {
    if (missingProviders) {
      console.log(`\n${warn} ${c.yellow}hint:${c.reset} PROVIDERS is not set, so only built-in protocols resolve. Export the same PROVIDERS JSON the Runtime uses (secrets are not needed for validation; names and protocols are enough) and run validate again.`);
    }
    const valid = results.filter((r) => r.valid).length;
    const invalid = results.length - valid;
    const totalWarnings = results.reduce((n, r) => n + r.warnings, 0);
    console.log(`\n${dim("────────────────────────")}`);
    console.log(`${info} ${bold(`${files.length} file(s)`)} checked — ${c.green}${valid} valid${c.reset}, ${invalid > 0 ? c.red : ""}${invalid} invalid${c.reset}, ${totalWarnings} warning(s)`);
  }
  return exitCode;
}

/** diff: show structural diff between two flow versions. */
async function cmdDiff(args: ParsedArgs): Promise<number> {
  const [fileA, fileB] = args.positional;
  if (!fileA || !fileB) {
    console.error(`${fail} Usage: aiperator diff <fileA> <fileB>`);
    return 1;
  }

  const rawA = loadFlowFile(fileA);
  const rawB = loadFlowFile(fileB);

  // Import diffFlows from the backend module.
  const { diffFlows } = await import("../src/graph/flow-diff.js");
  const { validateFlowDefinition } = await import("../src/graph/flow-parser.js");

  const resA = validateFlowDefinition(rawA);
  const resB = validateFlowDefinition(rawB);
  if (!resA.success) {
    console.error(`${fail} ${fileA} is invalid: ${resA.error.reason}`); return 1;
  }
  if (!resB.success) {
    console.error(`${fail} ${fileB} is invalid: ${resB.error.reason}`); return 1;
  }

  const diff = diffFlows(resA.data, resB.data);

  if (args.json) {
    console.log(JSON.stringify(diff, null, 2));
    return 0;
  }

  console.log(`\n${bold("Flow diff")}  ${dim(fileA)} → ${dim(fileB)}\n`);

  if (diff.unchanged) {
    console.log(`${ok} Flows are structurally identical.`);
    return 0;
  }

  const sections = [
    { label: "Nodes added",    items: (diff as Record<string, unknown[]>)["nodesAdded"] ?? [] },
    { label: "Nodes removed",  items: (diff as Record<string, unknown[]>)["nodesRemoved"] ?? [] },
    { label: "Nodes changed",  items: (diff as Record<string, unknown[]>)["nodesChanged"] ?? [] },
    { label: "Edges added",    items: (diff as Record<string, unknown[]>)["edgesAdded"] ?? [] },
    { label: "Edges removed",  items: (diff as Record<string, unknown[]>)["edgesRemoved"] ?? [] },
    { label: "Edges changed",  items: (diff as Record<string, unknown[]>)["edgesChanged"] ?? [] },
  ];

  for (const { label, items } of sections) {
    if (items.length === 0) continue;
    console.log(`${bold(label)} (${items.length})`);
    for (const item of items.slice(0, 10)) {
      console.log(`  ${dim("·")} ${JSON.stringify(item)}`);
    }
    if (items.length > 10) console.log(dim(`  … and ${items.length - 10} more`));
    console.log();
  }
  return 0;
}

/** deploy: validate + push flow to a running server. */
async function cmdDeploy(args: ParsedArgs): Promise<number> {
  const [file] = args.positional;
  if (!file) {
    console.error(`${fail} Usage: aiperator deploy <file> [--server <url>] [--token <jwt>]`);
    return 1;
  }
  if (!args.token) {
    console.error(`${fail} --token is required for deploy (or set AIPERATOR_TOKEN)`);
    return 1;
  }

  // 1. Validate locally first.
  const raw = loadFlowFile(file);
  const report = validateFlow(raw);
  if (!report.valid) {
    console.error(`${fail} Flow has validation errors — aborting deploy:`);
    for (const e of report.errors) console.error(`   ${fail} [${e.path}] ${e.message}`);
    return 1;
  }
  const flowId = report.meta.flowId;
  if (!flowId) {
    console.error(`${fail} Flow definition is missing an 'id' field`);
    return 1;
  }
  console.log(`${ok} Local validation passed — ${report.meta.nodeCount} nodes, ${report.meta.edgeCount} edges`);

  // 2. Save as draft.
  const draftUrl = `${args.server}/flows/${encodeURIComponent(flowId)}/draft`;
  console.log(`${info} Saving draft to ${draftUrl} …`);
  const draftRes = await api("PUT", draftUrl, args.token, { definition: raw });
  if (draftRes.status >= 400) {
    console.error(`${fail} Draft failed (HTTP ${draftRes.status}):`, JSON.stringify(draftRes.data, null, 2));
    return 1;
  }
  console.log(`${ok} Draft saved`);

  // 3. Publish.
  const publishUrl = `${args.server}/flows/${encodeURIComponent(flowId)}/publish`;
  console.log(`${info} Publishing …`);
  const pubRes = await api("POST", publishUrl, args.token, {});
  if (pubRes.status >= 400) {
    console.error(`${fail} Publish failed (HTTP ${pubRes.status}):`, JSON.stringify(pubRes.data, null, 2));
    return 1;
  }

  if (args.json) {
    console.log(JSON.stringify(pubRes.data, null, 2));
  } else {
    console.log(`${ok} ${bold(flowId)} published successfully`);
  }
  return 0;
}

/** Connects to DATABASE_URL (or --database-url) for the rls-* commands. */
async function connectForRls(
  _args: ParsedArgs,
): Promise<import("../src/db/database.js").Database> {
  const rawArgv = process.argv.slice(2);
  const dbIdx = rawArgv.indexOf("--database-url");
  const url =
    (dbIdx !== -1 && rawArgv[dbIdx + 1]) || process.env["DATABASE_URL"];
  if (!url) {
    console.error(
      `${fail} Set DATABASE_URL or pass --database-url <postgres-connection-string>`,
    );
    process.exit(1);
  }
  const { createDatabase } = await import("../src/db/database.js");
  const db = await createDatabase(url);
  if (db === undefined) {
    console.error(
      `${fail} Could not connect (Bun's native SQL client is unavailable in this runtime).`,
    );
    process.exit(1);
  }
  return db;
}

function printRlsStatus(
  status: import("../src/db/rls-onboarding.js").RlsOnboardingStatus,
): void {
  console.log(`\n${bold("Row-Level Security status")}\n`);
  for (const t of status.tables) {
    const icon = t.exists && t.enabled && t.forced ? ok : t.exists ? warn : fail;
    const detail = !t.exists
      ? "table not found"
      : `enabled=${t.enabled} forced=${t.forced}`;
    console.log(`  ${icon} ${t.table.padEnd(24)} ${dim(detail)}`);
  }
  console.log();
  console.log(
    `  ${status.rolesConfigured ? ok : warn} least-privilege roles (aiperator_app / aiperator_operator) ${status.rolesConfigured ? "configured" : "NOT configured"}`,
  );
  if (status.multiTenantDetected !== undefined) {
    console.log(
      `  ${status.multiTenantDetected ? warn : info} multi-tenant deployment detected: ${status.multiTenantDetected} ${status.tenantCount !== undefined ? dim(`(${status.tenantCount} tenants)`) : ""}`,
    );
  }
  console.log();
  if (status.fullyEnforced) {
    console.log(`${ok} ${bold("RLS is fully enforced")} on all tenant tables.`);
  } else if (status.multiTenantDetected === true) {
    console.log(
      `${fail} ${bold("RLS is NOT fully enforced")} and this deployment has multiple tenants — ` +
        `cross-tenant data isolation currently relies solely on application-level query predicates. ` +
        `Run ${bold("bun run scripts/cli.ts rls-setup --confirm")} to close this gap.`,
    );
  } else {
    console.log(
      `${warn} ${bold("RLS is NOT fully enforced")}. Run ${bold("bun run scripts/cli.ts rls-setup --confirm")} before onboarding a second tenant.`,
    );
  }
}

/** rls-status: read-only report of tenant-table RLS enforcement. */
async function cmdRlsStatus(args: ParsedArgs): Promise<number> {
  const { checkRlsOnboarding } = await import("../src/db/rls-onboarding.js");
  const db = await connectForRls(args);
  try {
    const status = await checkRlsOnboarding(db);
    if (args.json) {
      console.log(JSON.stringify(status, null, 2));
    } else {
      printRlsStatus(status);
    }
    return status.fullyEnforced ? 0 : 1;
  } finally {
    await db.close();
  }
}

/** rls-setup: apply the RLS onboarding statements (idempotent), then re-verify. */
async function cmdRlsSetup(args: ParsedArgs): Promise<number> {
  const rawArgv = process.argv.slice(2);
  const confirmed = rawArgv.includes("--confirm");
  const { checkRlsOnboarding, applyRlsOnboarding } = await import(
    "../src/db/rls-onboarding.js"
  );
  const db = await connectForRls(args);
  try {
    const before = await checkRlsOnboarding(db);
    if (before.fullyEnforced) {
      console.log(`${ok} RLS is already fully enforced — nothing to do.`);
      return 0;
    }

    console.log(`${bold("Planned changes:")}`);
    console.log(
      `  - Create least-privilege role ${bold("aiperator_app")} (if missing)`,
    );
    console.log(
      `  - Create BYPASSRLS role ${bold("aiperator_operator")} (if missing)`,
    );
    console.log(
      `  - ENABLE + FORCE ROW LEVEL SECURITY with a tenant_isolation policy on:`,
    );
    for (const t of before.tables) {
      if (!t.exists) continue;
      console.log(`      ${dim("·")} ${t.table}`);
    }
    console.log(
      `\n${warn} ${bold("This modifies live database schema/roles.")} ` +
        `Neither role is granted a password here — set credentials out-of-band ` +
        `and point DATABASE_URL at aiperator_app / DATABASE_OPERATOR_URL at aiperator_operator afterwards.\n`,
    );

    if (!confirmed) {
      console.log(
        `${info} Dry run only (no changes applied). Re-run with ${bold("--confirm")} to apply.`,
      );
      return 1;
    }

    const result = await applyRlsOnboarding(db, { confirm: true });
    console.log(`${ok} Applied ${result.statementsApplied} statement(s).\n`);
    printRlsStatus(result.status);
    return result.status.fullyEnforced ? 0 : 1;
  } finally {
    await db.close();
  }
}

/**
 * doctor: local environment/config diagnostic.
 *
 * Reuses the SAME `loadConfig()` the server calls at startup — Bun
 * auto-loads `.env`/`.env.local` from the cwd, so this sees exactly what a
 * real `bun run src/index.ts` would see. Two layers of checks:
 *
 *   1. `loadConfig()` itself — Zod schema validation of every env var. A
 *      failure here means the server would refuse to boot; `loadConfig`
 *      already prints the offending variable names and exits 1, which this
 *      command surfaces unchanged (it IS the diagnostic).
 *   2. `checkProductionReadiness()` — the same secure-defaults gate the
 *      server runs after loading config, pretty-printed here instead of only
 *      appearing in server startup logs.
 *
 * With `--server <url>`, additionally probes the LIVE `/health/ready`
 * endpoint of a running instance (useful for "is my deployed instance
 * healthy", as opposed to "would a fresh boot with my current env succeed").
 */
async function cmdDoctor(args: ParsedArgs): Promise<number> {
  console.log(`${bold("aiperator doctor")} — environment & readiness check\n`);

  let exitCode = 0;

  // 1. Config loading (Zod schema validation). loadConfig() exits(1) itself
  // on failure with the invalid/missing variable names already printed to
  // stderr — nothing more to add here, just let it happen and report success
  // when it doesn't.
  const { loadConfig, checkProductionReadiness } = await import(
    "../src/config/index.js"
  );
  console.log(`${info} Loading configuration from environment…`);
  const config = loadConfig();
  console.log(`${ok} Configuration is structurally valid.\n`);

  // 2. Production-readiness gate (secure-defaults check).
  console.log(`${bold("Readiness checks")} (APP_ENV=${config.appEnv})\n`);
  const { fatal, warnings } = checkProductionReadiness(config);

  if (fatal.length === 0 && warnings.length === 0) {
    console.log(`${ok} No issues found.`);
  } else {
    for (const msg of fatal) {
      console.log(`  ${fail} ${c.red}FATAL${c.reset}  ${msg}`);
    }
    for (const msg of warnings) {
      console.log(`  ${warn} ${c.yellow}WARN${c.reset}   ${msg}`);
    }
  }
  if (fatal.length > 0) exitCode = 1;

  console.log(
    `\n${dim("────────────────────────")}\n${bold(`${fatal.length} fatal`)}, ${bold(`${warnings.length} warning(s)`)}`,
  );

  // 3. Optional live probe of a running instance.
  const rawArgv = process.argv.slice(2);
  if (rawArgv.includes("--server")) {
    const healthUrl = `${args.server}/health/ready`;
    console.log(`\n${info} Probing live instance at ${healthUrl} …`);
    try {
      const resp = await fetch(healthUrl);
      const body = (await resp.json().catch(() => ({}))) as {
        status?: string;
        checks?: Record<string, { status?: string; reason?: string }>;
      };
      const icon = resp.ok ? ok : fail;
      console.log(`  ${icon} HTTP ${resp.status} — status: ${body.status ?? "unknown"}`);
      for (const [name, check] of Object.entries(body.checks ?? {})) {
        const checkIcon = check.status === "ok" || check.status === "unconfigured" ? ok : warn;
        console.log(
          `    ${checkIcon} ${name}: ${check.status}${check.reason ? ` — ${check.reason}` : ""}`,
        );
      }
      if (!resp.ok) exitCode = 1;
    } catch (err) {
      console.log(`  ${fail} Could not reach ${healthUrl}: ${err instanceof Error ? err.message : String(err)}`);
      exitCode = 1;
    }
  } else {
    console.log(
      `\n${dim(`(pass --server <url> to also probe a running instance's /health/ready)`)}`,
    );
  }

  return exitCode;
}

/**
 * posture: report which governance controls are active.
 *
 * Without `--server` the report is built locally from the current environment
 * (config loading works like `doctor`; the compliance policy is read from
 * FLOWS_DIR). With `--server` the live report of a running instance is fetched
 * from `GET /monitoring/posture`. Exit code 1 when at least one check fails.
 */
async function cmdPosture(args: ParsedArgs): Promise<number> {
  const { buildPostureReport, formatPostureReportAsTable } = await import(
    "../src/compliance/posture.js"
  );
  type PostureReportLike = Parameters<typeof formatPostureReportAsTable>[0];

  let report: PostureReportLike;
  const rawArgv = process.argv.slice(2);

  if (rawArgv.includes("--server")) {
    const url = `${args.server}/monitoring/posture`;
    const headers: Record<string, string> = {};
    if (args.token) headers.Authorization = `Bearer ${args.token}`;
    let resp: Response;
    try {
      resp = await fetch(url, { headers });
    } catch (err) {
      console.error(`${fail} Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (!resp.ok) {
      const body = (await resp.json().catch(() => ({}))) as {
        error?: { message?: string };
      };
      console.error(
        `${fail} ${url} responded HTTP ${resp.status}${body.error?.message ? `: ${body.error.message}` : ""}`,
      );
      return 1;
    }
    try {
      report = (await resp.json()) as PostureReportLike;
    } catch (err) {
      console.error(`${fail} ${url} did not return a posture report: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (!Array.isArray(report.checks)) {
      console.error(`${fail} ${url} returned a malformed posture report (missing checks).`);
      return 1;
    }
  } else {
    // Local mode: configuration facts only. Flow files are not loaded here,
    // so flow-load failures cannot be known and are reported as zero.
    const { loadConfig } = await import("../src/config/index.js");
    const config = loadConfig();
    const { createCompliancePolicyLoader } = await import(
      "../src/compliance/policy-loader.js"
    );
    const compliancePolicyLoaded = createCompliancePolicyLoader(config.flowsDir).hasPolicy;
    const { createToolAuthzLoader } = await import("../src/graph/tool-authz-loader.js");
    const toolAuthz = createToolAuthzLoader(config.flowsDir, undefined, {
      failClosed: config.toolAuthzFailClosed === true,
    }).state;
    report = buildPostureReport(config, { compliancePolicyLoaded, flowLoadFailures: 0, toolAuthz });
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(`${bold("aiperator posture")} — active governance controls\n`);
    console.log(formatPostureReportAsTable(report));
    if (!rawArgv.includes("--server")) {
      console.log(
        `\n${dim("(local mode reflects the current configuration; pass --server <url> for a running instance's live report)")}`,
      );
    }
  }
  return report.summary.fail > 0 ? 1 : 0;
}

/**
 * `compliance oscal --out <dir>`: write the OSCAL 1.2.3 export triple
 * (WS24-T12, ADR 0078 decision 5) for a customer's GRC tooling:
 *
 *   <dir>/oscal/component-definition.json   — mechanisms + config facts
 *   <dir>/oscal/assessment-results.json     — posture observations/findings
 *   <dir>/oscal/assessment-plan.json        — the static check-suite plan
 *
 * The documents are assembled by `compliance/oscal/export-context.ts` — the
 * exact code path `GET /admin/compliance/oscal/*` serves — so a file export
 * and a live fetch can never disagree. With `--signing-key-file` each
 * document also gets a detached Ed25519 signature sibling
 * (`<name>.json.sig.json`, WS24-T11) over the canonical form of the file
 * that was written. Local mode reads the environment (FLOWS_DIR,
 * EVIDENCE_SIGNING_KEY, …); `--flows-dir` overrides FLOWS_DIR. Exit 0 on
 * success, 1 on a usage, load, or write error.
 */
async function cmdComplianceOscal(args: ParsedArgs): Promise<number> {
  const outDir = args.out;
  if (!outDir || outDir === "") {
    console.error(`${fail} compliance oscal requires --out <dir>`);
    return 2;
  }
  if (args.flowsDir) process.env.FLOWS_DIR = args.flowsDir;
  const { loadConfig } = await import("../src/config/index.js");
  const config = loadConfig();
  const { createCompliancePolicyLoader } = await import(
    "../src/compliance/policy-loader.js"
  );
  const {
    buildOscalAssessmentPlan,
    exportAssessmentResults,
    exportComponentDefinition,
  } = await import("../src/compliance/oscal/export-context.js");
  const {
    oscalSignatureFileName,
    serializeOscalSignatureFile,
    signOscalDocument,
  } = await import("../src/compliance/oscal/sign.js");

  let signingKey: Ed25519EvidenceKey | undefined;
  if (args.signingKeyFile !== undefined && args.signingKeyFile !== "") {
    try {
      signingKey = parseEvidenceSigningKey(
        fs.readFileSync(args.signingKeyFile, "utf8").trim(),
      );
    } catch (err) {
      console.error(`${fail} Failed to read signing key ${args.signingKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (signingKey === undefined) {
      console.error(`${fail} Signing key file ${args.signingKeyFile} is empty`);
      return 1;
    }
  }

  // ADR 0080 (WS27-T08): optional ML-DSA-65 companion key. The OSCAL
  // document itself never changes — only the detached .sig.json gains the
  // hybrid envelope — so third-party schema validity is untouched. Like the
  // Ed25519 key it comes from a file, never from argv.
  let pqSigningKey: ReturnType<typeof parseEvidencePqSigningKey>;
  if (args.pqSigningKeyFile !== undefined && args.pqSigningKeyFile !== "") {
    let pqSeed: string;
    try {
      pqSeed = fs.readFileSync(args.pqSigningKeyFile, "utf8").trim();
    } catch (err) {
      console.error(`${fail} Failed to read PQ signing key ${args.pqSigningKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    try {
      pqSigningKey = parseEvidencePqSigningKey(pqSeed);
    } catch (err) {
      console.error(`${fail} Invalid ML-DSA-65 signing key in ${args.pqSigningKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (pqSigningKey === undefined) {
      console.error(`${fail} PQ signing key file ${args.pqSigningKeyFile} is empty`);
      return 1;
    }
    if (signingKey === undefined) {
      console.error(`${fail} --pq-signing-key-file needs --signing-key-file (hybrid signatures keep Ed25519)`);
      return 2;
    }
  }

  const policyLoader = createCompliancePolicyLoader(config.flowsDir);
  let documents: Record<string, Record<string, unknown>>;
  try {
    const facts = {
      config,
      policyLoader,
      ...(config.evidenceSigningKey !== undefined
        ? {
            // The runtime's own key material must parse or the export fails
            // loudly — a half-configured evidence key must not silently drop
            // the JWKS evidence source.
            evidenceKey: parseEvidenceSigningKey(config.evidenceSigningKey),
          }
        : {}),
    };
    documents = {
      "component-definition.json": exportComponentDefinition(facts),
      "assessment-results.json": exportAssessmentResults(facts),
      "assessment-plan.json": buildOscalAssessmentPlan(),
    };
  } catch (err) {
    console.error(`${fail} OSCAL export failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  const oscalDir = path.join(outDir, "oscal");
  try {
    fs.mkdirSync(oscalDir, { recursive: true });
    for (const [name, document] of Object.entries(documents)) {
      const filePath = path.join(oscalDir, name);
      const text = `${JSON.stringify(document, null, 2)}\n`;
      fs.writeFileSync(filePath, text, "utf8");
      if (signingKey !== undefined) {
        const signature = signOscalDocument(signingKey, text, pqSigningKey);
        fs.writeFileSync(
          oscalSignatureFileName(filePath),
          serializeOscalSignatureFile(signature),
          "utf8",
        );
      }
    }
  } catch (err) {
    console.error(`${fail} Could not write the OSCAL export to ${oscalDir}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  if (args.json) {
    console.log(JSON.stringify({ outDir: oscalDir, files: Object.keys(documents), signed: signingKey !== undefined }));
  } else {
    console.log(
      `${ok} OSCAL export written to ${bold(oscalDir)} — component-definition, assessment-results, assessment-plan${signingKey !== undefined ? " (each with a detached .sig.json)" : ""}`,
    );
  }
  return 0;
}

/**
 * citations impact: list past answers whose cited passages changed or
 * disappeared in a newer document revision. Fetches the signed report from
 * `GET /monitoring/citation-impact` (the Runtime checks the cited chunks
 * against Search via CITATION_CHECK_URL). `--since` accepts an RFC 3339
 * timestamp or a relative window like `90d` (default `90d`). Exit code 2
 * when affected executions exist, 0 otherwise.
 */
async function cmdCitationsImpact(args: ParsedArgs): Promise<number> {
  const sinceRaw = args.since ?? "90d";
  let since: string;
  const relative = /^(\d+)d$/.exec(sinceRaw);
  if (relative?.[1] !== undefined) {
    const days = Number(relative[1]);
    since = new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
  } else {
    const parsed = new Date(sinceRaw);
    if (Number.isNaN(parsed.getTime())) {
      console.error(`${fail} --since must be an RFC 3339 timestamp or "Nd" (e.g. 90d): ${sinceRaw}`);
      return 1;
    }
    since = parsed.toISOString();
  }

  const params = new URLSearchParams({ since });
  if (args.baseRef) params.set("base_ref", args.baseRef);
  const url = `${args.server}/monitoring/citation-impact?${params.toString()}`;
  const headers: Record<string, string> = {};
  if (args.token) headers.Authorization = `Bearer ${args.token}`;
  let resp: Response;
  try {
    resp = await fetch(url, { headers });
  } catch (err) {
    console.error(`${fail} Could not reach ${url}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (!resp.ok) {
    const body = (await resp.json().catch(() => ({}))) as {
      error?: { message?: string };
    };
    console.error(
      `${fail} ${url} responded HTTP ${resp.status}${body.error?.message ? `: ${body.error.message}` : ""}`,
    );
    return 1;
  }
  let report: {
    generated_at?: string;
    since?: string;
    tenant_id?: string | null;
    summary?: {
      executions_checked?: number;
      executions_affected?: number;
      chunks?: Record<string, number>;
    };
    affected?: Array<{
      execution_id: string;
      flow_id: string;
      flow_version?: string | null;
      created_at?: string;
      chunks?: Array<{
        base_ref: string;
        chunk_id: string;
        status: string;
        current_revision?: string;
      }>;
    }>;
    signature?: { kid?: string };
  };
  try {
    report = (await resp.json()) as typeof report;
  } catch (err) {
    console.error(`${fail} ${url} did not return a citation impact report: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (typeof report.summary?.executions_affected !== "number") {
    console.error(`${fail} ${url} returned a malformed citation impact report (missing summary).`);
    return 1;
  }

  if (args.out) {
    try {
      await Bun.write(args.out, `${JSON.stringify(report, null, 2)}\n`);
      // Keep stdout pure JSON when --json is set.
      (args.json ? console.error : console.log)(
        `${ok} Citation impact report written to ${args.out}`,
      );
    } catch (err) {
      console.error(`${fail} Could not write ${args.out}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    const summary = report.summary;
    const chunks = summary?.chunks ?? {};
    console.log(`${bold("citation impact")} — answers whose cited sources changed\n`);
    console.log(`  since:      ${report.since ?? since}`);
    console.log(`  tenant:     ${report.tenant_id ?? "(all tenants)"}`);
    console.log(`  checked:    ${summary?.executions_checked ?? 0} executions, ${Object.keys(chunks).length > 0 ? Object.entries(chunks).map(([k, v]) => `${k}=${v}`).join(" ") : "no chunks"}`);
    console.log(`  affected:   ${summary?.executions_affected ?? 0} executions`);
    if (report.signature?.kid) console.log(`  signed:     EdDSA kid=${report.signature.kid}`);
    const affected = report.affected ?? [];
    if (affected.length > 0) {
      console.log("");
      for (const a of affected) {
        console.log(`  ${a.execution_id}  ${a.flow_id}${a.flow_version ? `@${a.flow_version}` : ""}  ${a.created_at ?? ""}`);
        for (const c of a.chunks ?? []) {
          console.log(`      ${c.status.padEnd(8)} ${c.base_ref}#${c.chunk_id}${c.current_revision ? ` -> ${c.current_revision}` : ""}`);
        }
      }
    } else {
      console.log(`\n${ok} No answers cite a changed or removed passage.`);
    }
  }
  return (report.summary?.executions_affected ?? 0) > 0 ? 2 : 0;
}

/**
 * bench capture: turn recorded executions into bench cases for
 * `flows release`. Fetches each `--execution` trace from
 * `GET /monitoring/debug/:executionId`, derives assertions from what the run
 * actually did (tools called, finish reason, token and latency caps), refuses
 * inputs containing personal data unless `--allow-raw` is given, and writes
 * (or, with `--append`, extends) a bench file validated against the bench
 * contract BEFORE anything is written.
 *
 * `--from-attribution <klasse>` (ADR 0079, WS25-T08) selects the executions
 * the failure-attribution route reports for one class
 * (`GET /monitoring/failure-attribution`, `--flow`/`--since`/`--limit`) and
 * captures them with the class's targeted assertions — the recorded bad run
 * becomes a case that fails until the flow is fixed. The personal-data rules
 * are the same as for every other capture.
 */
async function cmdBenchCapture(args: ParsedArgs): Promise<number> {
  const { rejectedFlow } = args;
  const modes = [args.executions.length > 0, rejectedFlow !== undefined, args.fromAttribution !== undefined].filter(Boolean).length;
  if (modes !== 1) {
    console.error(`${fail} bench capture requires exactly one of --execution <id> (repeatable), --rejected <flowId> or --from-attribution <klasse>, and --out <file>`);
    return 1;
  }
  if (!args.out) {
    console.error(`${fail} bench capture requires --out <FLOWS_DIR>/bench/<flowId>.bench.yaml`);
    return 1;
  }

  // The class to capture targeted cases for; `unknown` has no targeted
  // assertion to encode and is refused rather than captured as a plain case.
  let attributionClass: FailureClass | undefined;
  if (args.fromAttribution !== undefined) {
    const known = FAILURE_CLASSES.filter((c) => c !== "unknown");
    if (!known.includes(args.fromAttribution as FailureClass)) {
      console.error(`${fail} --from-attribution expects one of: ${known.join(", ")}`);
      return 1;
    }
    attributionClass = args.fromAttribution as FailureClass;
  }

  // Answers users rated down, with what they said about them.
  const verdicts = new Map<string, UserVerdict>();
  if (rejectedFlow !== undefined) {
    const query = new URLSearchParams({ flowId: rejectedFlow, limit: "1000" });
    if (args.since) query.set("since", args.since);
    const url = `${args.server}/optimizer/feedback?${query}`;
    const { status, data } = await api("GET", url, args.token);
    const entries = (data as { feedback?: ExecutionFeedback[] } | null)?.feedback;
    if (status !== 200 || !Array.isArray(entries)) {
      console.error(`${fail} Could not load the ratings from ${url} (HTTP ${status})`);
      return 1;
    }
    const known = fs.existsSync(args.out)
      ? capturedExecutions(fs.readFileSync(args.out, "utf8"))
      : new Set<string>();
    for (const id of new Set(entries.map((e) => e.executionId))) {
      const verdict = verdictOf(entries.filter((e) => e.executionId === id));
      if (verdict?.rating === "down" && !known.has(id)) verdicts.set(id, verdict);
    }
    if (verdicts.size === 0) {
      console.log(`${ok} No new rejected answers for flow ${bold(rejectedFlow)}`);
      return 0;
    }
  }

  // Executions the attribution route reports for one class (WS25-T08). The
  // route returns every class mixed; selection by class and the --limit cap
  // happen here so one class never starves on another's candidates.
  const attributionIds: string[] = [];
  if (attributionClass !== undefined) {
    const query = new URLSearchParams({ limit: "200" });
    if (args.attributionFlow !== undefined) query.set("flowId", args.attributionFlow);
    if (args.since) query.set("since", args.since);
    const url = `${args.server}/monitoring/failure-attribution?${query}`;
    const { status, data } = await api("GET", url, args.token);
    const rows = (data as { executions?: Array<{ execution_id: string; attribution?: { class?: string } }> } | null)?.executions;
    if (status !== 200 || !Array.isArray(rows)) {
      console.error(`${fail} Could not load the failure attribution from ${url} (HTTP ${status})`);
      return 1;
    }
    const known = fs.existsSync(args.out)
      ? capturedExecutions(fs.readFileSync(args.out, "utf8"))
      : new Set<string>();
    const limit = args.captureLimit ?? 10;
    for (const row of rows) {
      if (attributionIds.length >= limit) break;
      if (row.attribution?.class !== attributionClass) continue;
      if (known.has(row.execution_id)) continue;
      attributionIds.push(row.execution_id);
    }
    if (attributionIds.length === 0) {
      console.log(`${ok} No new executions attributed to ${bold(attributionClass)}`);
      return 0;
    }
  }

  const traces: DebugTrace[] = [];
  for (const executionId of [...args.executions, ...verdicts.keys(), ...attributionIds]) {
    const url = `${args.server}/monitoring/debug/${encodeURIComponent(executionId)}`;
    const { status, data } = await api("GET", url, args.token);
    if (status !== 200) {
      const message =
        data !== null && typeof data === "object" && "error" in data &&
        (data as { error?: { message?: string } }).error?.message
          ? `: ${(data as { error: { message?: string } }).error.message}`
          : "";
      // A trace lives shorter than a rating or an attribution window.
      if (status === 404 && (verdicts.has(executionId) || attributionIds.includes(executionId))) {
        console.error(`${warn} Skipped ${executionId}: its trace is gone`);
        continue;
      }
      console.error(`${fail} Could not load execution ${executionId} from ${url} (HTTP ${status})${message}`);
      return 1;
    }
    traces.push(data as DebugTrace);
  }

  let flow: string | null = null;
  const captured: CapturedBenchCase[] = [];
  for (const trace of traces) {
    if (trace.flow_id === null || trace.flow_id === "") {
      console.error(`${fail} Execution ${trace.execution_id} has no flow id — cannot capture a bench case for it.`);
      return 1;
    }
    if (flow === null) flow = trace.flow_id;
    else if (trace.flow_id !== flow) {
      console.error(`${fail} Executions span multiple flows (${JSON.stringify(flow)} and ${JSON.stringify(trace.flow_id)}) — one bench file holds one flow's cases.`);
      return 1;
    }
    const rejected = verdicts.get(trace.execution_id);
    const result = captureBenchCase(trace, {
      allowRaw: args.allowRaw,
      ...(rejected !== undefined ? { rejected } : {}),
      ...(attributionClass !== undefined ? { fromAttribution: attributionClass } : {}),
    });
    // Auto-selected sources (ratings, attribution) skip a refused execution —
    // one personal-data hit must not kill the whole batch. Explicit
    // --execution ids still abort (below): the operator asked for that one.
    if (!result.ok && (rejected !== undefined || attributionClass !== undefined)) {
      console.error(`${warn} Skipped ${result.error}`);
      continue;
    }
    if (!result.ok) {
      console.error(`${fail} ${result.error}`);
      return 1;
    }
    for (const warning of result.warnings) console.error(`${warn} ${warning}`);
    captured.push(result.captured);
  }
  if (captured.length === 0) {
    console.error(`${fail} Nothing could be captured.`);
    return 1;
  }
  const flowId = flow ?? "";

  let content: string;
  const outExists = fs.existsSync(args.out);
  if (args.append && outExists) {
    try {
      content = appendCapturedCases(fs.readFileSync(args.out, "utf8"), flowId, captured);
    } catch (err) {
      console.error(`${fail} ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  } else if (outExists) {
    console.error(`${fail} ${args.out} already exists — pass --append to add the captured case(s) to it.`);
    return 1;
  } else {
    content = renderBenchFile(flowId, captured, { passRate: 1 });
  }

  // Validate against the bench contract before writing: round-trip through a
  // temp file named like the target so the flow-name check applies too.
  let tmpDir: string | null = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "atf-bench-capture-"));
    const tmpPath = path.join(tmpDir, path.basename(args.out));
    fs.writeFileSync(tmpPath, content);
    loadBenchFile(tmpPath);
  } catch (err) {
    console.error(`${fail} Refusing to write ${args.out}: the captured bench file does not validate — ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  } finally {
    if (tmpDir !== null) fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  try {
    fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
    fs.writeFileSync(args.out, content);
  } catch (err) {
    console.error(`${fail} Could not write ${args.out}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  console.log(`${ok} Captured ${captured.length} bench case(s) for flow ${bold(flowId)} → ${args.out}`);
  console.log(dim("Review the expectations before using the file with `flows release`."));
  return 0;
}

/**
 * attribution ticket: write a Markdown work item from the failure-attribution
 * route (ADR 0079, WS25-T09) — class, frequency, affected nodes, evidence,
 * execution ids and the WS-26 field-search suggestion. The ticket is built
 * from trace metadata only and re-scanned for deterministic PII before it is
 * written; there is no GitHub or Jira integration, the operator decides where
 * the file goes.
 */
async function cmdAttributionTicket(args: ParsedArgs): Promise<number> {
  if (!args.ticketFile) {
    console.error(`${fail} attribution ticket requires --ticket <file.md> (--flow <id>, --since <timestamp>)`);
    return 1;
  }
  const query = new URLSearchParams({ limit: "200" });
  if (args.attributionFlow !== undefined) query.set("flowId", args.attributionFlow);
  if (args.since) query.set("since", args.since);
  const url = `${args.server}/monitoring/failure-attribution?${query}`;
  const { status, data } = await api("GET", url, args.token);
  const body = data as {
    window?: { traces_scanned?: number };
    executions?: Array<{
      execution_id: string;
      flow_id: string;
      attribution?: {
        class?: string;
        ruleId?: string;
        evidence?: Array<{ nodeId?: string; signal?: string; detail?: string }>;
      };
    }>;
  } | null;
  const rows = body?.executions;
  if (status !== 200 || !Array.isArray(rows)) {
    console.error(`${fail} Could not load the failure attribution from ${url} (HTTP ${status})`);
    return 1;
  }

  // The ticket title names one flow: the queried one, or the only one present.
  const flowIds = [...new Set(rows.map((row) => row.flow_id).filter((f) => f !== ""))];
  const flowId = args.attributionFlow ?? (flowIds.length === 1 ? flowIds[0] : undefined);
  if (flowId === undefined) {
    console.error(`${fail} The window covers ${flowIds.length} flows — pass --flow <id> to pick one.`);
    return 1;
  }

  const executions: TicketExecution[] = [];
  for (const row of rows) {
    if (row.attribution === undefined) continue;
    if (args.attributionFlow !== undefined && row.flow_id !== args.attributionFlow) continue;
    executions.push({
      executionId: row.execution_id,
      class: (row.attribution.class ?? "unknown") as FailureClass,
      ruleId: row.attribution.ruleId ?? "unknown",
      evidence: (row.attribution.evidence ?? []).map((e) => ({
        ...(e.nodeId !== undefined ? { nodeId: e.nodeId } : {}),
        signal: e.signal ?? "signal",
        detail: e.detail ?? "",
      })),
    });
  }

  let text: string;
  try {
    text = renderAttributionTicket({
      flowId,
      executions,
      ...(body.window?.traces_scanned !== undefined ? { tracesScanned: body.window.traces_scanned } : {}),
      ...(args.since !== undefined ? { since: args.since } : {}),
      generatedAt: new Date().toISOString(),
    });
  } catch (err) {
    console.error(`${fail} Refusing to write ${args.ticketFile}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  try {
    fs.mkdirSync(path.dirname(path.resolve(args.ticketFile)), { recursive: true });
    fs.writeFileSync(args.ticketFile, text);
  } catch (err) {
    console.error(`${fail} Could not write ${args.ticketFile}: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  console.log(`${ok} Ticket for ${bold(flowId)} (${executions.length} attributed execution(s)) → ${args.ticketFile}`);
  console.log(dim("Trace metadata only — no message content. File it where your team tracks work."));
  return 0;
}

/** test: send a message to a flow and stream the response. */
async function cmdTest(args: ParsedArgs): Promise<number> {
  const [flowId] = args.positional;
  if (!flowId) {
    console.error(`${fail} Usage: aiperator test <flowId> [--message "text"] [--server <url>] [--token <jwt>]`);
    return 1;
  }
  if (!args.token) {
    console.error(`${fail} --token is required for test (or set AIPERATOR_TOKEN)`);
    return 1;
  }

  // Parse --message from args
  const rawArgv = process.argv.slice(2);
  const msgIdx = rawArgv.indexOf("--message");
  const message = msgIdx !== -1 && msgIdx + 1 < rawArgv.length
    ? (rawArgv[msgIdx + 1] ?? "Hello! What can you do?")
    : "Hello! What can you do?";

  const url = `${args.server}/v1/chat/completions`;
  console.log(`${info} Testing flow ${bold(flowId)} on ${url}`);
  console.log(`${dim("User:")} ${message}\n${dim("Assistant:")} `);

  const resp = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${args.token}`,
    },
    body: JSON.stringify({
      model: flowId,
      messages: [{ role: "user", content: message }],
      stream: true,
    }),
  });

  if (!resp.ok) {
    const errText = await resp.text().catch(() => "");
    console.error(`\n${fail} HTTP ${resp.status}: ${errText}`);
    return 1;
  }

  if (!resp.body) {
    console.error(`\n${fail} No response body`);
    return 1;
  }

  const reader = resp.body.getReader();
  const decoder = new TextDecoder();
  let fullText = "";

  while (true) {
    const { done, value } = await reader.read();
    if (done) break;
    const chunk = decoder.decode(value, { stream: true });
    for (const line of chunk.split("\n")) {
      if (!line.startsWith("data: ")) continue;
      const payload = line.slice(6);
      if (payload === "[DONE]") break;
      try {
        const parsed = JSON.parse(payload) as { choices?: Array<{ delta?: { content?: string } }> };
        const delta = parsed.choices?.[0]?.delta?.content ?? "";
        if (delta) {
          process.stdout.write(delta);
          fullText += delta;
        }
      } catch { /* skip non-JSON SSE lines */ }
    }
  }

  process.stdout.write("\n");

  if (args.json) {
    console.log(JSON.stringify({ flowId, message, response: fullText }));
  } else {
    console.log(`\n${ok} Flow responded successfully (${fullText.length} chars)`);
  }
  return 0;
}

/**
 * Load a JWKS from an http(s) URL or a local file and pick the Ed25519
 * verification key: the one whose `kid` matches `kid`, or — when no `kid` is
 * given — the bundle's `kid`, or (if the bundle carries none either) a
 * single-key JWKS. Throws with a human-readable message on any input problem.
 */
async function loadJwksEd25519Key(
  source: string,
  kid: string | undefined,
): Promise<{ publicKeyRaw: Uint8Array; kid: string | undefined }> {
  let body: string;
  if (/^https?:\/\//i.test(source)) {
    let resp: Response;
    try {
      resp = await fetch(source, { headers: { Accept: "application/json" } });
    } catch (err) {
      throw new Error(`could not fetch JWKS from ${source}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!resp.ok) {
      throw new Error(`JWKS fetch failed: HTTP ${resp.status} from ${source}`);
    }
    body = await resp.text();
  } else {
    if (!fs.existsSync(source)) {
      throw new Error(`JWKS file not found: ${source}`);
    }
    body = fs.readFileSync(source, "utf-8");
  }

  let keys: JsonWebKey[];
  try {
    const parsed = JSON.parse(body) as { keys?: unknown };
    if (!parsed || !Array.isArray(parsed.keys)) {
      throw new Error('expected a JSON object with a "keys" array');
    }
    keys = parsed.keys as JsonWebKey[];
  } catch (err) {
    throw new Error(`failed to parse JWKS ${source}: ${err instanceof Error ? err.message : String(err)}`);
  }

  const okp = keys.filter((k) => k.kty === "OKP" && k.crv === "Ed25519");
  if (okp.length === 0) {
    throw new Error(`JWKS ${source} contains no OKP/Ed25519 keys`);
  }
  let selected: JsonWebKey | undefined;
  if (kid !== undefined) {
    selected = okp.find((k) => k.kid === kid);
    if (!selected) {
      throw new Error(`no key with kid "${kid}" in JWKS ${source} (has: ${okp.map((k) => k.kid ?? "?").join(", ")})`);
    }
  } else if (okp.length === 1) {
    selected = okp[0];
  } else {
    throw new Error(
      `JWKS ${source} has ${okp.length} Ed25519 keys — select one with --kid (${okp.map((k) => k.kid ?? "?").join(", ")})`,
    );
  }

  const { jwkToEd25519RawKey } = await import("@atf/security-kit");
  try {
    return { publicKeyRaw: jwkToEd25519RawKey(selected), kid: selected.kid };
  } catch (err) {
    throw new Error(`invalid Ed25519 JWK in ${source}: ${err instanceof Error ? err.message : String(err)}`);
  }
}

/**
 * verify-bundle: offline signature/hash verification of a Verifiable
 * Evidence Bundle (see `src/observability/evidence-bundle.ts`).
 *
 * Two verification modes (ADR 0030):
 *
 *  - `--jwks <url|file> [--kid <kid>]` — Ed25519 bundles: the public key comes
 *    from the issuing server's `/.well-known/atf-evidence-jwks.json` (or a
 *    saved copy of it). No shared secret is involved, so an auditor, customer
 *    or regulator can verify independently.
 *  - `--secret <s>` — legacy HMAC-SHA256 bundles: requires the shared signing
 *    secret (`EVIDENCE_BUNDLE_SECRET`, falling back to `AUDIT_ANCHOR_SECRET`
 *    on the server side). Kept so pre-existing bundles stay verifiable.
 *
 * The bundle's own `algorithm` field decides which key material applies;
 * the wrong kind fails verification rather than being silently accepted.
 */
async function cmdVerifyBundle(args: ParsedArgs): Promise<number> {
  const [file] = args.positional;
  if (!file) {
    console.error(
      `${fail} Usage: aiperator verify-bundle <bundle.json> --jwks <url|file> [--kid <kid>]  (Ed25519)\n` +
        `       or: aiperator verify-bundle <bundle.json> --secret <secret>                (legacy HMAC)`,
    );
    return 1;
  }

  if (!fs.existsSync(file)) {
    console.error(`${fail} File not found: ${file}`);
    return 1;
  }

  let signed: import("../src/observability/evidence-bundle.js").SignedEvidenceBundle;
  try {
    const raw = fs.readFileSync(file, "utf-8");
    signed = JSON.parse(
      raw,
    ) as import("../src/observability/evidence-bundle.js").SignedEvidenceBundle;
  } catch (err) {
    console.error(
      `${fail} Failed to parse ${file} as JSON: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }

  if (
    !signed ||
    typeof signed !== "object" ||
    !signed.bundle ||
    !signed.contentHash ||
    !signed.signature
  ) {
    console.error(
      `${fail} ${file} does not look like a signed evidence bundle (missing bundle/contentHash/signature)`,
    );
    return 1;
  }

  // Resolve the verifier: JWKS (asymmetric) wins when given; otherwise fall
  // back to the legacy shared-secret path.
  let verifier: string | Uint8Array;
  let verifierLabel: string;
  if (args.jwks !== undefined && args.jwks !== "") {
    try {
      const key = await loadJwksEd25519Key(args.jwks, args.kid ?? signed.kid);
      verifier = key.publicKeyRaw;
      verifierLabel = `Ed25519 key ${key.kid ?? "?"} from ${args.jwks}`;
    } catch (err) {
      console.error(
        `${fail} ${err instanceof Error ? err.message : String(err)}`,
      );
      return 1;
    }
  } else {
    const rawArgv = process.argv.slice(2);
    const secretIdx = rawArgv.indexOf("--secret");
    const secret =
      (secretIdx !== -1 ? rawArgv[secretIdx + 1] : undefined) ??
      process.env["EVIDENCE_BUNDLE_SECRET"] ??
      process.env["AUDIT_ANCHOR_SECRET"];
    if (!secret) {
      console.error(
        `${fail} --jwks <url|file> (Ed25519 bundles) or --secret is required (or set EVIDENCE_BUNDLE_SECRET / AUDIT_ANCHOR_SECRET)`,
      );
      return 1;
    }
    verifier = secret;
    verifierLabel = "shared HMAC secret";
  }

  const { verifyEvidenceBundle } =
    await import("../src/observability/evidence-bundle.js");
  const result = verifyEvidenceBundle(signed, verifier);

  if (args.json) {
    console.log(
      JSON.stringify(
        { file, executionId: signed.bundle.executionId, ...result },
        null,
        2,
      ),
    );
    return result.valid ? 0 : 1;
  }

  console.log(`${bold("Evidence bundle verification")}  ${dim(file)}\n`);
  console.log(`  execution: ${signed.bundle.executionId}`);
  console.log(`  generated: ${signed.bundle.generatedAt}`);
  console.log(
    `  algorithm: ${signed.algorithm}${signed.kid !== undefined ? ` (kid ${signed.kid})` : ""}`,
  );
  console.log(`  verifier:  ${verifierLabel}\n`);

  if (result.valid) {
    console.log(
      `${ok} Signature and content hash are valid — this bundle has not been altered since it was signed.`,
    );
    return 0;
  }
  const reasonText =
    result.reason === "content_hash_mismatch"
      ? "the bundle content does not match its recorded content hash (content was modified)"
      : signed.algorithm === "ed25519"
        ? "the Ed25519 signature does not match the recorded content hash (wrong key, or signature was forged/tampered)"
        : "the signature does not match the recorded content hash (wrong secret, or signature was forged/tampered)";
  console.error(`${fail} Verification FAILED: ${reasonText}`);
  return 1;
}

// ---------------------------------------------------------------------------
// flows release
// ---------------------------------------------------------------------------

/** Reads `metadata.version` from a raw flow object, if present. */
function flowMetadataVersion(raw: unknown): string | undefined {
  if (raw === null || typeof raw !== "object" || Array.isArray(raw)) return undefined;
  const metadata = (raw as Record<string, unknown>).metadata;
  if (metadata === null || typeof metadata !== "object" || Array.isArray(metadata)) return undefined;
  const version = (metadata as Record<string, unknown>).version;
  return typeof version === "string" ? version : undefined;
}

/**
 * `flows release <flowId>`: run the flow's bench file against a running
 * server as a release gate. Loads and validates the bench file, checks
 * the SemVer version gate against `--base`, executes the cases with
 * concurrency 2, evaluates the thresholds and optionally compares against a
 * previous release receipt (`--baseline`).
 */
/**
 * The flow file as committed at `ref`, raw and resolved: the flows directory
 * of that revision is extracted to a temporary directory (`git archive`) so
 * includes resolve against their committed versions too.
 */
function resolveFlowAtRef(
  ref: string,
  flowsDir: string,
  flowPath: string,
): { baseRaw: unknown; baseDigest: string } {
  const dir = path.resolve(flowsDir);
  const prefix = Bun.spawnSync({ cmd: ["git", "rev-parse", "--show-prefix"], cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (prefix.exitCode !== 0) throw new Error(`${dir} is not inside a git work tree`);
  const treeish = `${ref}:${prefix.stdout.toString().trim().replace(/\/$/, "")}`;
  const archive = Bun.spawnSync({ cmd: ["git", "archive", "--format=tar", treeish], cwd: dir, stdout: "pipe", stderr: "pipe" });
  if (archive.exitCode !== 0) {
    throw new Error(`git archive ${treeish} failed — is the flows directory committed at that ref?`);
  }
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "atf-flow-base-"));
  try {
    const extract = Bun.spawnSync({ cmd: ["tar", "-x", "-C", tmp], stdin: archive.stdout, stdout: "pipe", stderr: "pipe" });
    if (extract.exitCode !== 0) throw new Error(`Extracting ${treeish} failed`);
    const basePath = path.join(tmp, path.relative(dir, path.resolve(flowPath)));
    if (!fs.existsSync(basePath)) {
      throw new Error(`${path.relative(dir, path.resolve(flowPath))} does not exist at ${ref}`);
    }
    let baseRaw: unknown;
    try {
      baseRaw = parseFlowFile(basePath);
    } catch (err) {
      throw new Error(`Failed to parse base flow: ${err instanceof Error ? err.message : String(err)}`);
    }
    let baseDigest: string;
    try {
      baseDigest = computeFlowDigest(resolveFlowFile(basePath));
    } catch {
      // A base revision that no longer resolves (e.g. against changed
      // validation rules) still has a raw digest to compare against.
      baseDigest = computeFlowDigest(baseRaw as FlowDefinition);
    }
    return { baseRaw, baseDigest };
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}

async function cmdFlowsRelease(args: ParsedArgs): Promise<number> {
  const flowId = args.positional[0];
  if (!flowId) {
    console.error(`${fail} flows release requires a flow id: flows release <flowId> --flows-dir <dir>`);
    return 1;
  }
  const flowsDir = args.flowsDir;
  if (!flowsDir) {
    console.error(`${fail} flows release requires --flows-dir <dir>`);
    return 1;
  }
  // The head digest is taken over the RESOLVED definition, which runs schema
  // validation — and a flow whose `llm.provider` names a PROVIDERS instance
  // only validates when that registry is populated, exactly like `validate`.
  // Without this, `flows release` fails offline on any named-provider flow with
  // "provider must be a configured PROVIDERS name" even though the server loads
  // it fine.
  registerProvidersFromEnv();

  const flowPath = resolveConfigFile(flowsDir, flowId);
  if (flowPath === null) {
    console.error(`${fail} Flow file not found for ${flowId} in ${flowsDir}`);
    return 1;
  }
  const benchPath = resolveConfigFile(path.join(flowsDir, BENCH_DIR_NAME), `${flowId}${BENCH_FILE_SUFFIX}`);
  if (benchPath === null) {
    console.error(`${fail} Bench file not found: ${path.join(flowsDir, BENCH_DIR_NAME, `${flowId}${BENCH_FILE_SUFFIX}.yaml`)}`);
    return 1;
  }

  // 1. Load and validate the bench file.
  let bench: BenchFile;
  try {
    bench = loadBenchFile(benchPath);
  } catch (err) {
    console.error(`${fail} ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const unready = unreadyCases(bench);
  if (unready.length > 0) {
    console.error(`${fail} ${benchPath}: ${unready.length} case(s) are not ready to gate a release:`);
    for (const reason of unready) console.error(`    ${reason}`);
    return 1;
  }
  if (bench.flow !== flowId) {
    console.error(`${fail} Bench file ${benchPath} is for flow ${JSON.stringify(bench.flow)}, not ${JSON.stringify(flowId)}`);
    return 1;
  }

  // 2. Head version and digest of the flow. The digest is taken over the
  //    resolved definition (sub-flows, prompt files, model shortcuts merged),
  //    exactly what a server loading this file executes and reports as
  //    `flow_digest`; a change in an included file therefore changes it.
  const headRaw = loadFlowFile(flowPath);
  const headVersion = flowMetadataVersion(headRaw);
  let headDigest: string;
  let headSlo: FlowDefinition["slo"] | undefined;
  try {
    const headDef = resolveFlowFile(flowPath);
    headDigest = computeFlowDigest(headDef);
    headSlo = headDef.slo;
  } catch (err) {
    console.error(`${fail} Flow ${flowId} does not resolve: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }

  // 3. Version gate against --base (the flows directory at <base>).
  let baseVersion: string | undefined;
  if (args.base !== undefined && args.base !== "") {
    // The base revision is resolved from the flows directory as committed at
    // `--base`, includes and all, so the gate also sees a changed sub-flow,
    // prompt file or model shortcut.
    let baseRaw: unknown;
    let baseDigest: string;
    try {
      ({ baseRaw, baseDigest } = resolveFlowAtRef(args.base, flowsDir, flowPath));
    } catch (err) {
      console.error(`${fail} ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    baseVersion = flowMetadataVersion(baseRaw);
    const problem = versionGateProblem({
      digestChanged: baseDigest !== headDigest,
      baseVersion,
      headVersion,
    });
    if (problem !== undefined) {
      console.error(`${fail} Version gate: ${problem}`);
      return 1;
    }
    if (!args.json) console.log(`${ok} Version gate passed (${baseVersion ?? "?"} → ${headVersion ?? "?"}).`);
  }

  // 4. Run the cases against the server (concurrency 2).
  // Plain fetch: the release gate targets an operator-chosen server, the
  // same way `posture` does (the egress guard would block local testing).
  // A signed receipt must be bound to the revision the server actually ran,
  // so the debug traces are read when signing.
  const signing = args.signingKeyFile !== undefined && args.signingKeyFile !== "";
  // The signing key is checked before any case runs, so a bad key file fails
  // fast instead of after a full bench run.
  let signingKey: Ed25519EvidenceKey | undefined;
  if (signing) {
    if (headVersion === undefined || headVersion === "") {
      console.error(`${fail} Cannot sign a release receipt: the flow file has no metadata.version`);
      return 1;
    }
    try {
      signingKey = parseEvidenceSigningKey(fs.readFileSync(args.signingKeyFile ?? "", "utf8").trim());
    } catch (err) {
      console.error(`${fail} Failed to read signing key ${args.signingKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (signingKey === undefined) {
      console.error(`${fail} Signing key file ${args.signingKeyFile} is empty`);
      return 1;
    }
  }
  const executor = createHttpExecutor(args.server, args.token !== "" ? args.token : undefined, fetch, signing);
  if (!args.json) {
    console.log(`${info} Running ${bench.cases.length} bench case(s) against ${args.server} (concurrency 2)…`);
  }
  let run: Awaited<ReturnType<typeof runBenchCases>>;
  try {
    run = await runBenchCases(bench, executor, 2);
  } catch (err) {
    console.error(`${fail} Bench run failed: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const stats = aggregateStats(run.report, run.stats);

  if (!args.json) {
    console.log(`\n${bold("Flow release bench")}  ${dim(flowId)}\n`);
    for (const cs of run.stats) {
      console.log(`  ${cs.passed ? ok : fail} ${cs.id} ${dim(`${Math.round(cs.latencyMs)}ms${cs.tokens !== undefined ? ` · ${cs.tokens} tokens` : ""}`)}`);
    }
    console.log(
      `\n  pass rate: ${(stats.passRate * 100).toFixed(1)}% (${stats.passed}/${stats.cases})` +
      `  p50 latency: ${Math.round(stats.latencyMsP50)}ms` +
      `  p50 tokens: ${Math.round(stats.tokensP50)}`,
    );
  }

  // 5. Check the thresholds. The bench file wins; the flow's `slo` supplies
  //    a default for each latency/token threshold the bench file omits, and
  //    the receipt records which source applied.
  const resolvedThresholds = resolveReleaseThresholds(bench.thresholds, headSlo);
  const receiptThresholds: ReleaseReceiptThresholds = {
    ...resolvedThresholds.thresholds,
    ...(Object.keys(resolvedThresholds.sources).length > 0
      ? { sources: resolvedThresholds.sources }
      : {}),
  };
  if (!args.json) {
    for (const [key, source] of Object.entries(resolvedThresholds.sources)) {
      if (source === "slo") {
        console.log(`  ${dim(`${key} from the flow's slo (bench file has none)`)}`);
      }
    }
  }
  const failures: string[] = [];
  for (const message of evaluateThresholds(stats, resolvedThresholds.thresholds)) {
    failures.push(`Threshold: ${message}`);
    console.error(`${fail} Threshold: ${message}`);
  }

  // Baseline comparison (the pass rate must not drop).
  if (args.baseline !== undefined && args.baseline !== "") {
    let baseline: ReleaseBaseline;
    try {
      baseline = JSON.parse(fs.readFileSync(args.baseline, "utf8")) as ReleaseBaseline;
    } catch (err) {
      console.error(`${fail} Failed to read baseline receipt ${args.baseline}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const comparison = compareBaseline(baseline, stats);
    if (!args.json) for (const delta of comparison.deltas) console.log(`  ${dim(delta)}`);
    for (const message of comparison.failures) {
      failures.push(`Baseline: ${message}`);
      console.error(`${fail} Baseline: ${message}`);
    }
  }

  // Receipt binding: every case must have run exactly the local revision.
  if (signing) {
    for (const message of revisionBindingProblems(run.revisions, {
      flowDigest: headDigest,
      ...(headVersion !== undefined && headVersion !== "" ? { flowVersion: headVersion } : {}),
    })) {
      failures.push(`Revision: ${message}`);
      console.error(`${fail} Revision: ${message}`);
    }
  }

  if (failures.length > 0) {
    if (args.json) {
      console.log(JSON.stringify({ flowId, flowVersion: headVersion, flowDigest: headDigest, ...stats, ok: false, failures }, null, 2));
    }
    return 1;
  }

  // 6. With --signing-key-file: write a signed release receipt, otherwise
  //    only report. Only a passing gate produces a receipt.
  let receiptOut: string | undefined;
  if (signingKey !== undefined && headVersion !== undefined) {
    const receipt = signReleaseReceipt(
      buildReleaseReceipt({
        flowId,
        flowVersion: headVersion,
        flowDigest: headDigest,
        ...(args.base !== undefined && args.base !== "" ? { baseRef: args.base } : {}),
        ...(baseVersion !== undefined ? { baseFlowVersion: baseVersion } : {}),
        benchDigest: computeBenchDigest(bench),
        results: stats,
        thresholds: receiptThresholds,
        createdAt: new Date().toISOString(),
      }),
      signingKey,
    );
    receiptOut =
      args.out !== undefined && args.out !== ""
        ? args.out
        : path.join(process.cwd(), `${flowId}.release-receipt.json`);
    try {
      fs.writeFileSync(receiptOut, `${JSON.stringify(receipt, null, 2)}\n`, "utf8");
    } catch (err) {
      console.error(`${fail} Failed to write release receipt ${receiptOut}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }

  if (args.json) {
    console.log(JSON.stringify({ flowId, flowVersion: headVersion, flowDigest: headDigest, ...stats, ok: true, failures: [], ...(receiptOut !== undefined ? { receiptPath: receiptOut } : {}) }, null, 2));
  } else {
    console.log(`${ok} Release gate passed.`);
    if (receiptOut !== undefined) console.log(`${ok} Release receipt written to ${receiptOut}`);
  }
  return 0;
}

// ---------------------------------------------------------------------------
// flows aibom
// ---------------------------------------------------------------------------

/**
 * `aibom <flowId>` (alias `flows aibom`): build the CycloneDX 1.6 AI bill of
 * materials (ADR-0069) of the flow revision in the flows directory. The document is
 * deterministic apart from the generation timestamp; with
 * `--signing-key-file` it is signed with the Ed25519 evidence key, exactly
 * like a release receipt. Policy digests come from the flows directory
 * (tool-authz.json, compliance-policy.*, guardrails.json), the eval evidence
 * from `--release-receipt` — the facts the admin route cannot reach.
 */
async function cmdFlowsAibom(args: ParsedArgs): Promise<number> {
  const flowId = args.positional[0];
  if (!flowId) {
    console.error(`${fail} aibom requires a flow id: aibom <flowId> --flows-dir <dir>`);
    return 1;
  }
  const flowsDir = args.flowsDir;
  if (!flowsDir) {
    console.error(`${fail} aibom requires --flows-dir <dir>`);
    return 1;
  }
  // Named-provider flows only validate when the provider registry is
  // populated — same requirement as `validate` and `flows release`.
  registerProvidersFromEnv();

  const flowPath = resolveConfigFile(flowsDir, flowId);
  if (flowPath === null) {
    console.error(`${fail} Flow file not found for ${flowId} in ${flowsDir}`);
    return 1;
  }
  // Source form (prompt includes still markers) for prompt file origins;
  // resolved form (what the runtime executes) for the BOM itself.
  const rawSource = loadFlowFile(flowPath);
  let flow: FlowDefinition;
  try {
    flow = resolveFlowFile(flowPath);
  } catch (err) {
    console.error(`${fail} Flow ${flowId} does not resolve: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const flowDigest = computeFlowDigest(flow);

  const readJsonFile = (file: string): unknown => {
    const text = fs.readFileSync(file, "utf8");
    return /\.ya?ml$/i.test(file) ? (parseFlowFile(file) as unknown) : JSON.parse(text);
  };

  // Policy digests: the same sources the runtime loads from the
  // flows directory. A missing file is an honest `unresolved`, never a guess.
  let toolAuthz: string | undefined;
  // Approver rules (ADR 0060): the AI-BOM digests the approver-rule
  // effective resolution — every flow's node rules, APPROVAL_REQUIRE_TOOLS,
  // the tool-authz rules and the service default folded into one identity
  // view (`approverRuleIdentityView`), exactly what the server's monitoring
  // report and the receipt binding digest. A source that cannot be read
  // would silently shrink the view, so the digest stays `unresolved` then
  // (fail closed) instead of hashing an incomplete configuration.
  let approverRules: unknown;
  {
    const toolAuthzRules: Array<{
      ruleId: string;
      tool: string;
      approval?: ApproverRule;
    }> = [];
    let identityComplete = true;
    const authzFile = path.join(flowsDir, "tool-authz.json");
    if (fs.existsSync(authzFile)) {
      try {
        const policyRaw = readJsonFile(authzFile);
        toolAuthz = createToolAuthzEngine(policyRaw).policyHash();
        const parsed = ToolAuthzPolicySchema.safeParse(policyRaw);
        if (parsed.success) {
          for (const r of parsed.data.rules) {
            if (r.approval !== undefined) {
              toolAuthzRules.push({ ruleId: r.id, tool: r.tool, approval: r.approval });
            }
          }
        } else {
          identityComplete = false;
        }
      } catch (err) {
        console.error(`${warn} tool-authz.json unreadable, digest stays unresolved: ${err instanceof Error ? err.message : String(err)}`);
        identityComplete = false;
      }
    }
    // Every live flow file contributes its node-level `requiresApproval`
    // rules — the same discovery `start()` performs: flow extensions only,
    // reserved config bases and `*.example` templates skipped.
    const flows: ScannableFlow[] = [];
    for (const file of fs.readdirSync(flowsDir)) {
      const ext = path.extname(file).toLowerCase();
      if (!isFlowFileExtension(ext)) continue;
      const base = path.basename(file, ext);
      if (isReservedFlowBase(base) || isExampleFile(base)) continue;
      try {
        const def = resolveFlowFile(path.join(flowsDir, file));
        flows.push({
          id: def.id,
          nodes: def.nodes.map((n) => ({
            id: n.id,
            type: n.type,
            ...(n.tools !== undefined ? { tools: n.tools } : {}),
            ...(n.config !== undefined ? { config: n.config } : {}),
          })),
        });
      } catch (err) {
        console.error(`${warn} ${file} unreadable, approver-rule identity stays unresolved: ${err instanceof Error ? err.message : String(err)}`);
        identityComplete = false;
      }
    }
    if (identityComplete) {
      approverRules = approverRuleIdentityView({
        flows,
        globalPatterns: (process.env["APPROVAL_REQUIRE_TOOLS"] ?? "")
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0),
        toolAuthzRules,
        serviceDefault: serviceDefaultApproverRule(
          process.env["APPROVAL_REQUIRE_DIFFERENT_APPROVER"] === "true" ||
            process.env["APPROVAL_REQUIRE_DIFFERENT_APPROVER"] === "1",
        ),
      });
    }
  }
  let compliance: string;
  const complianceFile = resolveConfigFile(flowsDir, "compliance-policy");
  if (complianceFile !== null) {
    try {
      compliance = sha256Canonical(resolvePolicyChain(flowsDir, complianceFile).policy);
    } catch (err) {
      console.error(`${warn} compliance policy unreadable, marker recorded: ${err instanceof Error ? err.message : String(err)}`);
      compliance = COMPLIANCE_NONE_MARKER;
    }
  } else {
    compliance = COMPLIANCE_NONE_MARKER;
  }
  let guardrails: unknown;
  const guardrailsFile = path.join(flowsDir, "guardrails.json");
  if (fs.existsSync(guardrailsFile)) {
    try {
      guardrails = readJsonFile(guardrailsFile);
    } catch (err) {
      console.error(`${warn} guardrails.json unreadable, digest stays unresolved: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Deployment-wide embedding facts (assumption): the same env the
  // server reads, parsed defensively — a malformed value stays unresolved.
  let embedding: { model?: string; dimension?: number } | undefined;
  const embRaw = process.env["EMBEDDING_MODEL"];
  if (embRaw !== undefined && embRaw.trim() !== "") {
    try {
      const parsed = JSON.parse(embRaw) as { model?: unknown };
      if (typeof parsed.model === "string") {
        embedding = { model: parsed.model };
      }
    } catch {
      /* not JSON — leave unresolved rather than guessing */
    }
  }
  const dimRaw = process.env["EMBEDDING_EXPECTED_DIMENSION"];
  if (dimRaw !== undefined && dimRaw.trim() !== "") {
    const dim = Number(dimRaw);
    if (Number.isFinite(dim)) {
      embedding = { ...(embedding ?? {}), dimension: dim };
    }
  }

  // Eval evidence: the last release receipt, identified by the
  // digest of its canonical JSON (identity by hash, ADR-0069 D3).
  let release: { receiptId: string; benchDigest?: string } | undefined;
  if (args.releaseReceiptFile !== undefined && args.releaseReceiptFile !== "") {
    let receiptRaw: unknown;
    try {
      receiptRaw = JSON.parse(fs.readFileSync(args.releaseReceiptFile, "utf8"));
    } catch (err) {
      console.error(`${fail} Failed to read release receipt ${args.releaseReceiptFile}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    const benchDigest = (receiptRaw as { benchDigest?: unknown }).benchDigest;
    release = {
      receiptId: sha256Hex(canonicalizeForBundleHash(receiptRaw)),
      ...(typeof benchDigest === "string" && benchDigest !== ""
        ? { benchDigest }
        : {}),
    };
  }

  let doc = buildFlowAibom({
    flow,
    timestamp: new Date().toISOString(),
    serialNumber: aibomSerialNumberFromDigest(flowDigest),
    promptPaths: extractPromptOriginsFromSource(rawSource),
    ...(embedding !== undefined ? { embedding } : {}),
    policies: {
      ...(toolAuthz !== undefined ? { toolAuthz } : {}),
      compliance,
      ...(guardrails !== undefined ? { guardrails } : {}),
      ...(approverRules !== undefined ? { approverRules } : {}),
    },
    ...(release !== undefined ? { release } : {}),
  });

  if (args.signingKeyFile !== undefined && args.signingKeyFile !== "") {
    let signingKey: Ed25519EvidenceKey | undefined;
    try {
      signingKey = parseEvidenceSigningKey(fs.readFileSync(args.signingKeyFile, "utf8").trim());
    } catch (err) {
      console.error(`${fail} Failed to read signing key ${args.signingKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
    if (signingKey === undefined) {
      console.error(`${fail} Signing key file ${args.signingKeyFile} is empty`);
      return 1;
    }
    doc = signFlowAibom(doc, signingKey);
  }

  const digest = aibomContentDigest(doc);
  if (args.out !== undefined && args.out !== "") {
    try {
      fs.writeFileSync(args.out, `${JSON.stringify(doc, null, 2)}\n`, "utf8");
    } catch (err) {
      console.error(`${fail} Failed to write AI-BOM ${args.out}: ${err instanceof Error ? err.message : String(err)}`);
      return 1;
    }
  }
  if (args.json || args.out === undefined || args.out === "") {
    console.log(JSON.stringify(doc, null, 2));
  }
  if (!args.json) {
    console.error(`${ok} AI-BOM for ${flowId} (${flowDigest}) · content digest ${digest}${args.out !== undefined && args.out !== "" ? ` · written to ${args.out}` : ""}${doc.signature !== undefined ? " · signed" : ""}`);
  }
  return 0;
}

/**
 * `flows prove-flow <flowId>`: the static information-flow proof
 * (`atf.ifc-proof/1`, ADR 0077) of the flow revision in the flows directory.
 * The whole analysis lives in `compliance/ifc/prove-flow.ts`; this command
 * only loads the files. Exit 0 = holds, 1 = violated, 2 = usage or input
 * error. Without `--tools` every tool counts as egress (fail safe) and the
 * proof says so in `assumptions`. The deployment inputs (gating list, PII
 * vault, local providers, provider regions, default and fallback models) come from the same env the
 * runtime reads, so the proof describes this deployment.
 */
async function cmdFlowsProveFlow(args: ParsedArgs): Promise<number> {
  const usage = (message: string): number => {
    console.error(`${fail} ${message}`);
    return 2;
  };
  const flowId = args.positional[0];
  if (!flowId) return usage("Usage: flows prove-flow <flowId> [--flows-dir <dir>] [--policy <file>] [--tools <tools-list.json>] [--signing-key-file <file>] [--out <file>]");
  const flowsDir = args.flowsDir && args.flowsDir !== "" ? args.flowsDir : "flows";
  if (!fs.existsSync(flowsDir) || !fs.statSync(flowsDir).isDirectory()) return usage(`Flows directory not found: ${flowsDir}`);

  const flowPath = resolveConfigFile(flowsDir, flowId);
  if (flowPath === null) return usage(`Flow file not found for ${flowId} in ${flowsDir}`);

  // Named-provider flows only resolve when the provider registry is
  // populated — same requirement as `validate` and `flows release`.
  registerProvidersFromEnv();
  let flow: FlowDefinition;
  try {
    flow = resolveFlowFile(flowPath);
  } catch (err) {
    return usage(`Flow ${flowId} does not resolve: ${err instanceof Error ? err.message : String(err)}`);
  }
  const flowDigest = computeFlowDigest(flow);

  const readInput = (file: string, what: string): unknown => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      throw new Error(`cannot read ${what}: ${file}`);
    }
    try {
      return /\.ya?ml$/i.test(file) ? parseFlowFile(file) : JSON.parse(text);
    } catch (err) {
      throw new Error(`${what} is not valid: ${file} (${err instanceof Error ? err.message : String(err)})`);
    }
  };

  // Compliance policy: explicit --policy, else compliance-policy.* in the
  // flows directory. Absent = unregulated residency, D-17 default classes.
  let policy: ReturnType<typeof resolvePolicyChain>["policy"] | undefined;
  const policyFile = args.policyFile ?? resolveConfigFile(flowsDir, "compliance-policy") ?? undefined;
  if (policyFile !== undefined) {
    if (!fs.existsSync(policyFile)) return usage(`Policy file not found: ${policyFile}`);
    try {
      policy = resolvePolicyChain(flowsDir, policyFile).policy;
    } catch (err) {
      return usage(`Compliance policy is not valid: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  // Tool inventory: absent = every tool is egress (fail safe, recorded in
  // the proof's assumptions by the analyzer).
  let tools: ReturnType<typeof parseToolInventory> = [];
  if (args.toolsFile !== undefined && args.toolsFile !== "") {
    try {
      tools = parseToolInventory(readInput(args.toolsFile, "tool inventory"));
    } catch (err) {
      return usage(err instanceof Error ? err.message : String(err));
    }
  }

  let signingKey: Ed25519EvidenceKey | undefined;
  if (args.signingKeyFile !== undefined && args.signingKeyFile !== "") {
    try {
      signingKey = parseEvidenceSigningKey(fs.readFileSync(args.signingKeyFile, "utf8").trim());
    } catch (err) {
      return usage(`Failed to read signing key ${args.signingKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (signingKey === undefined) return usage(`Signing key file ${args.signingKeyFile} is empty`);
  }

  // Deployment inputs, read the way the runtime reads them. A malformed
  // PROVIDER_REGIONS value stays empty (residency then reports unverified)
  // rather than failing the proof.
  const globalApprovalPatterns = csv(args.approvalRequireTools).length > 0
    ? csv(args.approvalRequireTools)
    : csv(process.env["APPROVAL_REQUIRE_TOOLS"]);
  const localFromOption = csv(args.localProviders);
  const localFromEnv = csv(process.env["LOCAL_PROVIDERS"]);
  const localProviders = new Set(localFromOption.length > 0 ? localFromOption : localFromEnv.length > 0 ? localFromEnv : ["ollama"]);
  const providerRegions: Record<string, string> = {};
  const regionsRaw = process.env["PROVIDER_REGIONS"];
  if (regionsRaw !== undefined && regionsRaw.trim() !== "") {
    try {
      const parsed = JSON.parse(regionsRaw) as Record<string, unknown>;
      if (parsed !== null && typeof parsed === "object") {
        for (const [k, v] of Object.entries(parsed)) {
          if (typeof v === "string") providerRegions[k] = v;
        }
      }
    } catch {
      /* not JSON — residency checks fall back to unverified, like the runtime */
    }
  }
  // Models the flow file does not name. Unlike a region, a malformed value is
  // an input error: the proof would otherwise miss a provider.
  let deploymentModels: IfcDeploymentModels;
  try {
    const modelFromEnv = <T>(name: string, schema: z.ZodType<T>): T | undefined => {
      const raw = process.env[name];
      if (raw === undefined || raw.trim() === "") return undefined;
      try {
        return schema.parse(JSON.parse(raw));
      } catch {
        throw new Error(`${name} is not a valid model configuration`);
      }
    };
    const defaultLlm = modelFromEnv<LlmConfig>("DEFAULT_LLM", LlmConfigSchema);
    const fallbackLlm = modelFromEnv<LlmConfig>("FALLBACK_LLM", LlmConfigSchema);
    deploymentModels = {
      ...(defaultLlm !== undefined ? { defaultLlm } : {}),
      fallbackLlms: [
        ...(fallbackLlm !== undefined ? [fallbackLlm] : []),
        ...(modelFromEnv<LlmConfig[]>("FALLBACK_CHAIN", z.array(LlmConfigSchema)) ?? []),
      ],
    };
  } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }
  const piiVaultEnabled = process.env["PII_VAULT_ENABLED"] === "true" || process.env["PII_VAULT_ENABLED"] === "1";

  let proof = proveFlow({
    flow,
    flowDigest,
    ...(policy !== undefined ? { policy } : {}),
    tools,
    globalApprovalPatterns,
    piiVault: {
      enabled: piiVaultEnabled,
      detokenizeTools: csv(process.env["PII_VAULT_DETOKENIZE_TOOLS"]),
      // Anything but the exact protective value counts as the open default.
      scope:
        process.env["PII_VAULT_SCOPE"] === "messages+context"
          ? "messages+context"
          : "messages",
      failMode:
        process.env["PII_DETECTOR_FAIL_MODE"] === "closed" ? "closed" : "open",
    },
    localProviders,
    ...(Object.keys(providerRegions).length > 0 ? { providerRegions } : {}),
    deploymentModels,
  });
  if (signingKey !== undefined) proof = signIfcProof(proof, signingKey);

  const digest = ifcProofContentDigest(proof);
  if (args.out !== undefined && args.out !== "") {
    try {
      fs.mkdirSync(path.dirname(path.resolve(args.out)), { recursive: true });
      fs.writeFileSync(args.out, `${JSON.stringify(proof, null, 2)}\n`, "utf8");
    } catch (err) {
      console.error(`${fail} Failed to write proof ${args.out}: ${err instanceof Error ? err.message : String(err)}`);
      return 2;
    }
  }
  if (args.json || args.out === undefined || args.out === "") {
    console.log(JSON.stringify(proof, null, 2));
  }
  if (!args.json) {
    const violated = proof.sinks.filter((s) => s.status === "violated");
    for (const v of violated) {
      console.error(`${fail} ${v.nodeId} → ${v.sink.kind}:${v.sink.ref} — ${v.reachingClasses.join(", ")} reaches it${v.witness !== undefined ? ` (witness: ${v.witness.join(" → ")})` : ""}`);
    }
    console.error(`${proof.verdict === "holds" ? ok : fail} IFC proof for ${flowId} (${flowDigest}) · verdict ${proof.verdict} · content digest ${digest}${args.out !== undefined && args.out !== "" ? ` · written to ${args.out}` : ""}${proof.signature !== undefined ? " · signed" : ""}`);
  }
  return proof.verdict === "holds" ? 0 : 1;
}

// ---------------------------------------------------------------------------
// policy prove
// ---------------------------------------------------------------------------

/** Split a comma-separated option into trimmed, non-empty entries. */
function csv(value: string | undefined): string[] {
  return (value ?? "").split(",").map((x) => x.trim()).filter((x) => x !== "");
}

/**
 * policy suggest: a tool policy in observe mode from exported debug traces
 * (JSON, or JSON lines). Exit 0 = written, 2 = usage or input error.
 */
function cmdPolicySuggest(args: ParsedArgs): number {
  if (!args.tracesPath) {
    console.error(`${fail} Usage: policy suggest --traces <file|dir> [--tools <file>] [--out <file>]`);
    return 2;
  }
  const calls: RecordedCall[] = [];
  let suggestion: ReturnType<typeof suggestPolicy>;
  try {
    const files = fs.statSync(args.tracesPath).isDirectory()
      ? fs.readdirSync(args.tracesPath).filter((f) => /\.jsonl?$/i.test(f)).map((f) => path.join(args.tracesPath ?? "", f))
      : [args.tracesPath];
    for (const file of files) {
      const text = fs.readFileSync(file, "utf8");
      const docs = /\.jsonl$/i.test(file) ? text.split("\n").filter((l) => l.trim() !== "") : [text];
      for (const doc of docs) collectCalls(JSON.parse(doc), calls);
    }
    const inventory = args.toolsFile
      ? parseToolInventory(JSON.parse(fs.readFileSync(args.toolsFile, "utf8")))
      : [];
    suggestion = suggestPolicy(calls, inventory);
  } catch (err) {
    console.error(`${fail} ${err instanceof Error ? err.message : String(err)}`);
    return 2;
  }
  if (suggestion.seen.length === 0) {
    console.error(`${fail} No tool calls found in ${args.tracesPath}.`);
    return 2;
  }
  const json = `${JSON.stringify(suggestion.policy, null, 2)}\n`;
  if (args.out) fs.writeFileSync(args.out, json, "utf8");
  else process.stdout.write(json);
  for (const t of suggestion.seen) {
    console.error(`${ok} ${t.toolRef} — ${t.calls} call(s)${t.args.length > 0 ? `, trusted origin for ${t.args.join(", ")}` : ""}`);
  }
  console.error(`${warn} The policy is in observe mode and describes past calls only. Read it, let it run, then check it with "policy prove" and remove "mode".`);
  return 0;
}

/**
 * policy prove: check stated invariants over the tools, flows and policies of
 * a deployment (ADR 0051, bounded enumeration). Exit 0 = every invariant
 * holds, 1 = a counterexample was found or a flow could not be analysed,
 * 2 = usage or input error.
 */
async function cmdPolicyProve(args: ParsedArgs): Promise<number> {
  const usage = (message: string): number => {
    console.error(`${fail} ${message}`);
    return 2;
  };
  if (!args.invariants) return usage("Usage: policy prove --invariants <file> [--flows-dir <dir>] [--tools <file>] [--tool-authz <file>] [--compliance-policy <file>] [--local-providers a,b] [--approval-require-tools a,b] [--signing-key-file <file>] [--out <file>] [--json]");
  const flowsDir = args.flowsDir && args.flowsDir !== "" ? args.flowsDir : "flows";
  if (!fs.existsSync(flowsDir) || !fs.statSync(flowsDir).isDirectory()) return usage(`Flows directory not found: ${flowsDir}`);

  const readJson = (file: string, what: string): unknown => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      throw new Error(`cannot read ${what}: ${file}`);
    }
    try {
      return /\.ya?ml$/i.test(file) ? parseFlowFile(file) : JSON.parse(text);
    } catch (err) {
      throw new Error(`${what} is not valid: ${file} (${err instanceof Error ? err.message : String(err)})`);
    }
  };

  let invariantsRaw: unknown;
  let parsedInvariants: ReturnType<typeof parseInvariantFile>;
  let tools: ReturnType<typeof parseToolInventory> = [];
  let toolsRaw: unknown = [];
  let toolAuthz: ReturnType<typeof ToolAuthzPolicySchema.parse> | undefined;
  let compliance: ReturnType<typeof resolvePolicyChain>["policy"] | undefined;
  try {
    invariantsRaw = readJson(args.invariants, "invariants file");
    parsedInvariants = parseInvariantFile(invariantsRaw);
    if (args.toolsFile) {
      toolsRaw = readJson(args.toolsFile, "tool inventory");
      tools = parseToolInventory(toolsRaw);
    }
    const authzFile = args.toolAuthzFile ?? path.join(flowsDir, "tool-authz.json");
    if (args.toolAuthzFile !== undefined || fs.existsSync(authzFile)) {
      toolAuthz = ToolAuthzPolicySchema.parse(readJson(authzFile, "tool-authorization policy"));
    }
    const complianceFile = args.compliancePolicyFile ?? resolveConfigFile(flowsDir, "compliance-policy") ?? undefined;
    if (complianceFile !== undefined) compliance = resolvePolicyChain(flowsDir, complianceFile).policy;
  } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }

  let signingKey: Ed25519EvidenceKey | undefined;
  if (args.signingKeyFile) {
    try {
      signingKey = parseEvidenceSigningKey(fs.readFileSync(args.signingKeyFile, "utf8").trim());
    } catch (err) {
      return usage(`Failed to read signing key ${args.signingKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (signingKey === undefined) return usage(`Signing key file ${args.signingKeyFile} is empty`);
  }

  registerProvidersFromEnv();
  const flows: FlowDefinition[] = [];
  const skipped: Array<{ file: string; reason: string }> = [];
  for (const file of collectFlowFiles(flowsDir)) {
    try {
      flows.push(resolveFlowFile(file));
    } catch (err) {
      skipped.push({ file: path.basename(file), reason: err instanceof Error ? err.message : String(err) });
    }
  }

  const localFromFile = parsedInvariants.localProviders ?? [];
  const localProviders = new Set([...(csv(args.localProviders).length > 0 ? csv(args.localProviders) : localFromFile.length > 0 ? localFromFile : ["ollama"])]);
  const report: PolicyProofReport = proveInvariants(
    {
      flows,
      ...(toolAuthz !== undefined ? { toolAuthz } : {}),
      ...(compliance !== undefined ? { compliance } : {}),
      tools,
      localProviders,
      approvalRequireTools: csv(args.approvalRequireTools),
    },
    parsedInvariants.invariants,
    {
      createdAt: new Date().toISOString(),
      skipped,
      digests: { invariants: invariantsRaw, flows: flows.map((f) => computeFlowDigest(f)).sort(), tools: toolsRaw },
    },
  );

  let outPath: string | undefined;
  const document = signingKey !== undefined && report.verdict !== "incomplete" ? signPolicyProof(report, signingKey) : report;
  if (document !== report || (args.out !== undefined && args.out !== "")) {
    outPath = args.out !== undefined && args.out !== "" ? args.out : path.join(process.cwd(), "policy-proof.json");
    try {
      fs.writeFileSync(outPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    } catch (err) {
      return usage(`Failed to write ${outPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  if (args.json) {
    console.log(JSON.stringify(document, null, 2));
  } else {
    console.log(`${bold("policy prove")} — bounded enumeration over ${report.universe.tools} tool(s), ${report.universe.flows} flow(s), ${report.universe.roles.length} role(s)\n`);
    for (const r of report.results) {
      const icon = r.status === "holds" ? ok : fail;
      console.log(`${icon} ${bold(r.id)} — ${r.forall} ${JSON.stringify(r.where)} require ${r.require}: ${r.status} (${r.checked} checked)`);
      for (const ce of r.counterexamples.slice(0, 5)) console.log(`     ${dim(JSON.stringify(ce))}`);
      if (r.counterexamples.length > 5 || r.truncated) console.log(`     ${dim(`… ${r.truncated ? "more than " : ""}${r.counterexamples.length} counterexample(s); the full list is in the JSON output`)}`);
    }
    for (const s of report.skipped) console.log(`${warn} ${c.yellow}not analysed${c.reset} ${s.file}: ${s.reason}`);
    if (report.skipped.length > 0 && !process.env.PROVIDERS) console.log(`${warn} ${c.yellow}hint:${c.reset} PROVIDERS is not set; flows that name a provider instance cannot be analysed without it.`);
    console.log(`\n${report.verdict === "holds" ? ok : fail} verdict: ${bold(report.verdict)}${"signature" in document ? ` — signed (kid ${document.signature.kid})` : ""}`);
    if (outPath !== undefined) console.log(`${ok} Written to ${outPath}`);
  }
  return report.verdict === "holds" ? 0 : 1;
}

/**
 * policy export --cedar: write the tool-authorization policy as a Cedar
 * analysis bundle (policy sets + schema, ADR 0067) for the symbolic checker.
 * Exit 0 = written, 2 = usage or input error.
 */
function cmdPolicyExport(args: ParsedArgs): number {
  const usage = (message: string): number => {
    console.error(`${fail} ${message}`);
    return 2;
  };
  const dir = args.cedarExportDir;
  if (dir === undefined || dir === "") {
    return usage('Usage: policy export --cedar <dir> [--tool-authz <file>] [--json]');
  }
  const authzFile = args.toolAuthzFile ?? path.join(args.flowsDir ?? "flows", "tool-authz.json");
  let toolAuthz: ReturnType<typeof ToolAuthzPolicySchema.parse>;
  try {
    const text = fs.readFileSync(authzFile, "utf8");
    toolAuthz = ToolAuthzPolicySchema.parse(JSON.parse(text));
  } catch (err) {
    return usage(`Cannot read the tool-authorization policy ${authzFile}: ${err instanceof Error ? err.message : String(err)}`);
  }
  let document: ReturnType<typeof buildCedarExport>;
  try {
    document = buildCedarExport(toolAuthz, loadCedar());
  } catch (err) {
    return usage(`The policy cannot be exported: ${err instanceof Error ? err.message : String(err)}`);
  }
  const written = writeCedarExport(dir, document);
  if (args.json) {
    console.log(JSON.stringify({ ...document, written }, null, 2));
  } else {
    for (const file of written) console.log(`${ok} ${file}`);
    console.log(
      `${ok} ${bold("policy export")} — ${document.sets.length} policy set(s), ${document.arguments.length} argument(s), Cedar SDK ${document.cedar.sdk}`,
    );
  }
  return 0;
}

/**
 * policy verify-smt: encode the deployment invariants of a
 * `policy-invariants.yaml` file into symbolic Cedar checks and run them with
 * `tools/cedar-verify` (ADR 0067). Exit 0 = every invariant holds, 1 = a
 * counterexample was found or a check errored, 2 = usage or input error
 * (including a missing verifier binary — `--job-out` writes the job anyway).
 */
function cmdPolicyVerifySmt(args: ParsedArgs): number {
  const usage = (message: string): number => {
    console.error(`${fail} ${message}`);
    return 2;
  };
  if (args.invariants === undefined || args.invariants === "") {
    return usage("Usage: policy verify-smt --invariants <file> [--tool-authz <file>] [--tool-authz-base <file>] [--tools <file>] [--approval-require-tools a,b] [--job-out <file>] [--signing-key-file <file>] [--out <file>] [--json]");
  }
  const readJson = (file: string, what: string): unknown => {
    let text: string;
    try {
      text = fs.readFileSync(file, "utf8");
    } catch {
      throw new Error(`cannot read ${what}: ${file}`);
    }
    try {
      return /\.ya?ml$/i.test(file) ? parseFlowFile(file) : JSON.parse(text);
    } catch (err) {
      throw new Error(`${what} is not valid: ${file} (${err instanceof Error ? err.message : String(err)})`);
    }
  };

  let invariants: ReturnType<typeof parseSmtInvariantsFile>;
  let toolAuthz: ReturnType<typeof ToolAuthzPolicySchema.parse>;
  let baseline: ReturnType<typeof ToolAuthzPolicySchema.parse> | undefined;
  let tools: ReturnType<typeof parseToolInventory> | undefined;
  try {
    invariants = parseSmtInvariantsFile(readJson(args.invariants, "invariants file"));
    const authzFile = args.toolAuthzFile ?? path.join(args.flowsDir ?? "flows", "tool-authz.json");
    toolAuthz = ToolAuthzPolicySchema.parse(readJson(authzFile, "tool-authorization policy"));
    if (args.toolAuthzBaseFile !== undefined) {
      baseline = ToolAuthzPolicySchema.parse(readJson(args.toolAuthzBaseFile, "baseline policy"));
    }
    if (args.toolsFile !== undefined) {
      tools = parseToolInventory(readJson(args.toolsFile, "tool inventory"));
    }
  } catch (err) {
    return usage(err instanceof Error ? err.message : String(err));
  }

  let signingKey: Ed25519EvidenceKey | undefined;
  if (args.signingKeyFile !== undefined && args.signingKeyFile !== "") {
    try {
      signingKey = parseEvidenceSigningKey(fs.readFileSync(args.signingKeyFile, "utf8").trim());
    } catch (err) {
      return usage(`Failed to read signing key ${args.signingKeyFile}: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (signingKey === undefined) return usage(`Signing key file ${args.signingKeyFile} is empty`);
  }

  let job: SmtVerifyJob;
  let vacuous: ReturnType<typeof buildSmtVerifyJob>["vacuous"];
  try {
    const built = buildSmtVerifyJob(
      {
        policy: toolAuthz,
        ...(baseline !== undefined ? { baseline } : {}),
        ...(tools !== undefined ? { tools } : {}),
        approvalRequireTools: csv(args.approvalRequireTools),
      },
      invariants,
      loadCedar(),
    );
    job = built.job;
    vacuous = built.vacuous;
  } catch (err) {
    return usage(`The invariants cannot be encoded: ${err instanceof Error ? err.message : String(err)}`);
  }

  if (args.jobOut !== undefined && args.jobOut !== "") {
    try {
      fs.writeFileSync(args.jobOut, `${JSON.stringify(job, null, 2)}\n`, "utf8");
    } catch (err) {
      return usage(`Failed to write ${args.jobOut}: ${err instanceof Error ? err.message : String(err)}`);
    }
    console.error(`${ok} verifier job written to ${args.jobOut} (${job.checks.length} check(s))`);
    if (args.json) console.log(JSON.stringify(job, null, 2));
    return 0;
  }

  const binary = findCedarVerifyBinary();
  if (binary === undefined) {
    console.error(`${fail} The symbolic verifier binary was not found. Build it with "cargo build --release" in tools/cedar-verify, or point ATF_CEDAR_VERIFY_BIN at it.`);
    console.error(dim("The encoded job (every check, ready for the solver) can be written with --job-out <file> for review or CI."));
    return 2;
  }
  const run = Bun.spawnSync({
    cmd: [binary],
    stdin: Buffer.from(`${JSON.stringify(job)}\n`, "utf8"),
    stdout: "pipe",
    stderr: "pipe",
  });
  if (run.exitCode !== 0) {
    const errText = run.stderr.toString().trim();
    console.error(`${fail} ${binary} exited with ${String(run.exitCode)}${errText !== "" ? `: ${errText}` : ""}`);
    return 1;
  }
  let report: SmtVerifyReport;
  try {
    report = SmtVerifyReportSchema.parse(JSON.parse(run.stdout.toString()));
  } catch (err) {
    console.error(`${fail} ${binary} did not return a verify report: ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  const outcome = interpretSmtReport(job, report, vacuous);
  const unsigned: SmtVerifyDocument = { ...report, verdict: outcome.verdict, results: outcome.results };
  // Sign with the Ed25519 evidence key (ADR 0030) so the report is third-party
  // verifiable like a policy proof. An "error" verdict means the checks did not
  // run to completion — that is not evidence, so it is never signed.
  const document =
    signingKey !== undefined && outcome.verdict !== "error"
      ? signSmtVerifyDocument(unsigned, signingKey)
      : unsigned;
  if (document !== unsigned || (args.out !== undefined && args.out !== "")) {
    const outPath = args.out !== undefined && args.out !== "" ? args.out : path.join(process.cwd(), "smt-verify.json");
    try {
      fs.writeFileSync(outPath, `${JSON.stringify(document, null, 2)}\n`, "utf8");
    } catch (err) {
      return usage(`Failed to write ${outPath}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  if (args.json) {
    console.log(JSON.stringify(document, null, 2));
  } else {
    console.log(`${bold("policy verify-smt")} — symbolic checks with solver ${report.solver}\n`);
    for (const r of outcome.results) {
      const icon = r.status === "holds" ? ok : fail;
      console.log(`${icon} ${bold(r.id)} (${r.invariant}): ${r.status}${r.message !== undefined ? ` — ${r.message}` : ""}`);
      if (r.counterexample !== undefined) console.log(`     ${dim(JSON.stringify(r.counterexample))}`);
    }
    console.log(`\n${outcome.verdict === "holds" ? ok : fail} verdict: ${bold(outcome.verdict)}${"signature" in document ? ` — signed (kid ${document.signature.kid})` : ""}`);
  }
  return outcome.verdict === "holds" ? 0 : 1;
}

// ---------------------------------------------------------------------------
// judge calibrate
// ---------------------------------------------------------------------------

async function cmdJudgeCalibrate(args: ParsedArgs): Promise<number> {
  if (args.labels === undefined || args.labels.length === 0) {
    console.error(`${fail} judge calibrate requires --labels <file>`);
    return 1;
  }
  let raw: string;
  try {
    raw = fs.readFileSync(args.labels, "utf8");
  } catch (err) {
    console.error(
      `${fail} Cannot read labels file ${args.labels}: ${err instanceof Error ? err.message : String(err)}`,
    );
    return 1;
  }
  let report: CalibrationReport;
  try {
    report = calibrationReport(parseCalibrationLabels(raw));
  } catch (err) {
    console.error(`${fail} ${err instanceof Error ? err.message : String(err)}`);
    return 1;
  }
  if (args.json) {
    console.log(JSON.stringify(report, null, 2));
    return 0;
  }
  console.log(`${ok} Judge calibration over ${report.count} labelled verdict(s):`);
  console.log(`  Cohen's kappa (categorical): ${report.kappa.toFixed(4)}`);
  if (report.rho !== undefined) {
    console.log(`  Spearman rho (numeric, ${report.rhoCount} rows):  ${report.rho.toFixed(4)}`);
  } else {
    console.log("  Spearman rho: n/a (needs ≥ 2 rows with numeric human AND judge labels)");
  }
  console.log("  Interpretation: κ/ρ near 1 = judge tracks the humans; near 0 = no better than chance.");
  return 0;
}

// ---------------------------------------------------------------------------
// keys generate
// ---------------------------------------------------------------------------

/**
 * `keys generate --purpose transaction` (ADR 0063): produce the PKCS8 PEM
 * signing key the production profile requires for asymmetric transaction
 * tokens. The private key goes to stdout (pipe it into a file) or to
 * `--out <file>` with mode 0600; it is never echoed to stderr or logs.
 */
function cmdKeysGenerate(args: ParsedArgs): number {
  const sub = args.positional.shift();
  if (sub !== "generate") {
    console.error(`${fail} Unknown keys subcommand: ${sub ?? "(none)"} — expected "generate"`);
    return 1;
  }
  if (args.purpose !== "transaction") {
    console.error(
      `${fail} keys generate requires --purpose transaction (got ${args.purpose ? `--purpose ${args.purpose}` : "no --purpose"}).`,
    );
    return 2;
  }
  const { privateKey } = generateKeyPairSync("ed25519", {
    privateKeyEncoding: { type: "pkcs8", format: "pem" },
    publicKeyEncoding: { type: "spki", format: "pem" },
  });
  if (args.out) {
    const outPath = path.resolve(args.out);
    if (fs.existsSync(outPath)) {
      console.error(
        `${fail} Refusing to overwrite the existing key file ${outPath}.`,
      );
      return 2;
    }
    try {
      // Open with 0600 from the start so the key is never world-readable,
      // even between write and chmod.
      fs.writeFileSync(outPath, privateKey, { mode: 0o600 });
    } catch (err) {
      console.error(
        `${fail} Failed to write ${outPath}: ${err instanceof Error ? err.message : String(err)}`,
      );
      return 2;
    }
    console.error(
      `${ok} Ed25519 PKCS8 key written to ${outPath} (mode 0600). Set ` +
        "TRANSACTION_SIGNING_KEY_FILE to this path (or TRANSACTION_SIGNING_KEY " +
        "to the PEM) and TRANSACTION_SIGNING_ALG=EdDSA; see " +
        "docs/runbooks/transaction-token-rotation.md.",
    );
    return 0;
  }
  process.stdout.write(privateKey);
  console.error(
    `${ok} Generated an Ed25519 PKCS8 key on stdout. Store it with mode 0600, ` +
      "set TRANSACTION_SIGNING_KEY (or TRANSACTION_SIGNING_KEY_FILE) and " +
      "TRANSACTION_SIGNING_ALG=EdDSA; see docs/runbooks/transaction-token-rotation.md.",
  );
  return 0;
}

// ---------------------------------------------------------------------------
// Help
// ---------------------------------------------------------------------------

function showHelp(): void {
  console.log(`
${bold("aiperator")} — CLI for the AI Agent Orchestration Platform

${bold("Usage:")}
  bun run scripts/cli.ts <command> [options]

${bold("Commands:")}
  ${bold("validate")} <file|dir> [--require-version] [--lint]  Validate flow YAML/JSON files offline (--require-version: metadata.version must be x.y.z; --lint: add hints, warnings only; with --tools/--tool-authz it checks write tools)
  ${bold("diff")} <fileA> <fileB>            Show structural diff between two flows
  ${bold("deploy")} <file>                   Validate + publish a flow to a server
  ${bold("test")} <flowId>                   Send a test message to a flow
  ${bold("doctor")} [--server <url>]         Check local env/config for startup issues (optionally probe a live instance)
  ${bold("posture")} [--server <url>]        Show which governance controls are active (ok/warn/fail)
  ${bold("rls-status")}                      Report Row-Level Security enforcement per tenant table
  ${bold("rls-setup")} [--confirm]            Onboard Row-Level Security (dry-run unless --confirm)
  ${bold("verify-bundle")} <bundle.json>      Verify a signed Evidence Bundle offline (--jwks Ed25519 / --secret legacy HMAC)
  ${bold("flows release")} <flowId>          Run a flow's bench file against a server as a release gate (--flows-dir, --base, --baseline; the flow's slo supplies thresholds the bench file omits)
  ${bold("aibom")} <flowId>                Build the CycloneDX 1.6 AI bill of materials of a flow revision (--flows-dir, --signing-key-file, --release-receipt, --out; also as "flows aibom")
  ${bold("flows prove-flow")} <flowId>   Static information-flow proof of a flow revision (ADR 0077): exit 0 = holds, 1 = violated, 2 = input error (--flows-dir, --policy, --tools, --signing-key-file, --out)
  ${bold("citations impact")}               List past answers whose cited passages changed or disappeared (--since, --base-ref)
  ${bold("compliance oscal")}              Write the OSCAL 1.2.3 export (component-definition, assessment-results, assessment-plan; ADR 0078) to --out <dir>, optionally signed (--signing-key-file)
  ${bold("bench capture")}                 Turn executions into bench cases for flows release (--execution, --rejected or --from-attribution, --out, --append, --allow-raw)
  ${bold("attribution ticket")}           Write a Markdown work item from the failure attribution (--ticket <file.md>, --flow, --since; trace metadata only, no message content)
  ${bold("policy suggest")}               Suggest a tool policy in observe mode from exported debug traces (--traces, --tools, --out)
  ${bold("policy prove")}                 Check invariants over tools, flows and policies by bounded enumeration (--invariants, --flows-dir, --tools, --signing-key-file, --out)
  ${bold("policy export --cedar")}        Write the tool policy as a Cedar bundle (policy sets + schema) for symbolic verification (--tool-authz)
  ${bold("policy verify-smt")}            Prove invariants over all requests with the symbolic verifier (--invariants, --tool-authz, --tool-authz-base, --tools, --job-out)
  ${bold("judge calibrate")}              Score judge verdicts against human labels: Cohen's κ + Spearman ρ (--labels <file>)
  ${bold("keys generate")}                Generate a signing key (--purpose transaction: Ed25519 PKCS8 PEM for TRANSACTION_SIGNING_KEY)

${bold("Options:")}
  --server <url>                    Backend base URL (default: AIPERATOR_SERVER env or http://localhost:3000)
  --token <jwt>                     Auth token (default: AIPERATOR_TOKEN env)
  --message <text>                  Message to send (test command, default: "Hello!")
  --database-url <url>              Postgres connection string (rls-* commands; default: DATABASE_URL env)
  --confirm                         Apply changes (rls-setup command; otherwise a dry-run)
  --jwks <url|file>                 JWKS with the Ed25519 evidence key (verify-bundle; e.g. https://host/.well-known/atf-evidence-jwks.json)
  --kid <kid>                       Key id to select from the JWKS (verify-bundle; default: the bundle's kid)
  --secret <value>                  Legacy HMAC signing secret (verify-bundle; default: EVIDENCE_BUNDLE_SECRET/AUDIT_ANCHOR_SECRET env)
  --flows-dir <dir>                 Directory with the flow and its bench/ file (flows release / aibom)
  --base <git-ref>                  Fail when the flow changed but metadata.version was not raised vs this ref (flows release)
  --baseline <receipt.json>         Previous release receipt; its pass rate must not be undercut (flows release)
  --signing-key-file <file>         Ed25519 key file used to sign the release receipt (flows release) or AI-BOM (aibom)
  --out <file>                      Path to write the release receipt (flows release) / AI-BOM (aibom) / citation impact report (citations impact) / OSCAL export directory (compliance oscal) to
  --release-receipt <file>          Signed release receipt referenced as eval evidence (aibom)
  --policy <file>                   Compliance policy file (flows prove-flow; default: compliance-policy.* in --flows-dir)
  --since <90d|RFC3339>             Start of the citation impact window (citations impact; default: 90d)
  --base-ref <ref>                  Restrict the citation impact to one document (citations impact)
  --execution <id>                  Execution to capture, repeatable (bench capture)
  --rejected <flowId>               Capture the answers users rated down (bench capture; --since <timestamp>); they block a release until reviewed
  --from-attribution <klasse>       Capture executions the failure attribution reports for one class (bench capture; ADR 0079: targeted assertions that fail until the flow is fixed; --flow, --since, --limit)
  --flow <id>                       Restrict --from-attribution to one flow (bench capture, attribution ticket)
  --limit <n>                       Max cases to capture with --from-attribution (bench capture; default 10)
  --ticket <file.md>                Write the attribution ticket here (attribution ticket)
  --append                          Add captured cases to an existing bench file (bench capture; without it an existing file is refused)
  --allow-raw                       Keep personal data in captured inputs (bench capture; refused without it)
  --invariants <file>               Invariants to check (policy prove)
  --tools <file>                    Tool inventory with annotations, e.g. saved tools/list results (policy prove, flows prove-flow)
  --tool-authz <file>, --compliance-policy <file>  Policies to check; default: tool-authz.json and compliance-policy.* in --flows-dir (policy prove)
  --cedar <dir>                       Output directory for the Cedar analysis bundle (policy export --cedar)
  --tool-authz-base <file>           Baseline policy (version N) for equivalence invariants (policy verify-smt)
  --job-out <file>                   Write the symbolic verifier job JSON instead of only running it (policy verify-smt)
  --local-providers <a,b>           Providers that count as local, default ollama (policy prove)
  --approval-require-tools <a,b>    The runtime's APPROVAL_REQUIRE_TOOLS (policy prove, flows prove-flow)
  --json                            Output raw JSON
  --help, -h                        Show this help

${bold("Examples:")}
  bun run scripts/cli.ts validate flows/
  bun run scripts/cli.ts validate flows/my-flow.yaml
  bun run scripts/cli.ts diff flows/v1.yaml flows/v2.yaml
  bun run scripts/cli.ts deploy flows/my-flow.yaml --token sk-...
  bun run scripts/cli.ts test my-flow --message "What is the capital of France?"
  AIPERATOR_TOKEN=sk-... bun run scripts/cli.ts test my-flow --json
  bun run scripts/cli.ts doctor
  bun run scripts/cli.ts doctor --server https://aiperator.example.com
  bun run scripts/cli.ts posture
  bun run scripts/cli.ts posture --server https://aiperator.example.com --token sk-... --json
  DATABASE_URL=postgres://... bun run scripts/cli.ts rls-status
  DATABASE_URL=postgres://... bun run scripts/cli.ts rls-setup --confirm
  bun run scripts/cli.ts verify-bundle bundle.json --jwks https://aiperator.example.com/.well-known/atf-evidence-jwks.json
  bun run scripts/cli.ts verify-bundle bundle.json --jwks jwks.json --kid abc123
  bun run scripts/cli.ts verify-bundle bundle.json --secret my-signing-secret
  bun run scripts/cli.ts flows release my-flow --flows-dir flows --server http://localhost:3000
  bun run scripts/cli.ts flows release my-flow --flows-dir flows --base origin/main --baseline release-receipt.json
  bun run scripts/cli.ts aibom my-flow --flows-dir flows --out my-flow.aibom.json
  bun run scripts/cli.ts flows prove-flow my-flow --flows-dir flows --tools tools-list.json --out my-flow.ifc-proof.json
  bun run scripts/cli.ts citations impact --server https://aiperator.example.com --token sk-... --since 30d
  bun run scripts/cli.ts citations impact --base-ref doc-42 --out citation-impact.json
  bun run scripts/cli.ts compliance oscal --out compliance-export --flows-dir flows
  bun run scripts/cli.ts compliance oscal --out compliance-export --signing-key-file evidence-key.pem
  bun run scripts/cli.ts compliance oscal --out compliance-export --signing-key-file evidence-key.pem --pq-signing-key-file ml-dsa-key.txt
  bun run scripts/cli.ts bench capture --execution 0f2a... --out flows/bench/my-flow.bench.yaml
  bun run scripts/cli.ts bench capture --execution 0f2a... --execution 7c9b... --out flows/bench/my-flow.bench.yaml --append
  bun run scripts/cli.ts bench capture --from-attribution tool_loop --flow my-flow --limit 5 --out flows/bench/my-flow.bench.yaml --append
  bun run scripts/cli.ts attribution ticket --flow my-flow --since 2026-10-20T00:00:00Z --ticket tickets/my-flow.md
  bun run scripts/cli.ts keys generate --purpose transaction --out transaction-signing-key.pem
`);
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function main(): Promise<void> {
  const args = parseArgs(process.argv);

  if (args.help || !args.command) {
    showHelp();
    process.exit(0);
  }

  let exitCode = 0;
  switch (args.command) {
    case "validate":
      exitCode = await cmdValidate(args);
      break;
    case "diff":
      exitCode = await cmdDiff(args);
      break;
    case "deploy":
      exitCode = await cmdDeploy(args);
      break;
    case "test":
      exitCode = await cmdTest(args);
      break;
    case "doctor":
      exitCode = await cmdDoctor(args);
      break;
    case "posture":
      exitCode = await cmdPosture(args);
      break;
    case "rls-status":
      exitCode = await cmdRlsStatus(args);
      break;
    case "rls-setup":
      exitCode = await cmdRlsSetup(args);
      break;
    case "verify-bundle":
      exitCode = await cmdVerifyBundle(args);
      break;
    case "aibom":
      // Plan wording is `atf aibom <flow>`; `flows aibom` is the same command.
      exitCode = await cmdFlowsAibom(args);
      break;
    case "flows": {
      const sub = args.positional.shift();
      if (sub === "release") {
        exitCode = await cmdFlowsRelease(args);
      } else if (sub === "aibom") {
        exitCode = await cmdFlowsAibom(args);
      } else if (sub === "prove-flow") {
        exitCode = await cmdFlowsProveFlow(args);
      } else {
        console.error(`${fail} Unknown flows subcommand: ${sub ?? "(none)"} — expected "release", "aibom" or "prove-flow"`);
        showHelp();
        exitCode = 1;
      }
      break;
    }
    case "citations": {
      const sub = args.positional.shift();
      if (sub === "impact") {
        exitCode = await cmdCitationsImpact(args);
      } else {
        console.error(`${fail} Unknown citations subcommand: ${sub ?? "(none)"} — expected "impact"`);
        showHelp();
        exitCode = 1;
      }
      break;
    }
    case "compliance": {
      const sub = args.positional.shift();
      if (sub === "oscal") {
        exitCode = await cmdComplianceOscal(args);
      } else {
        console.error(`${fail} Unknown compliance subcommand: ${sub ?? "(none)"} — expected "oscal"`);
        showHelp();
        exitCode = 1;
      }
      break;
    }
    case "bench": {
      const sub = args.positional.shift();
      if (sub === "capture") {
        exitCode = await cmdBenchCapture(args);
      } else {
        console.error(`${fail} Unknown bench subcommand: ${sub ?? "(none)"} — expected "capture"`);
        showHelp();
        exitCode = 1;
      }
      break;
    }
    case "attribution": {
      const sub = args.positional.shift();
      if (sub === "ticket") {
        exitCode = await cmdAttributionTicket(args);
      } else {
        console.error(`${fail} Unknown attribution subcommand: ${sub ?? "(none)"} — expected "ticket"`);
        showHelp();
        exitCode = 1;
      }
      break;
    }
    case "policy": {
      const sub = args.positional.shift();
      if (sub === "prove") {
        exitCode = await cmdPolicyProve(args);
      } else if (sub === "suggest") {
        exitCode = cmdPolicySuggest(args);
      } else if (sub === "export") {
        exitCode = cmdPolicyExport(args);
      } else if (sub === "verify-smt") {
        exitCode = cmdPolicyVerifySmt(args);
      } else {
        console.error(`${fail} Unknown policy subcommand: ${sub ?? "(none)"} — expected "prove", "suggest", "export" or "verify-smt"`);
        showHelp();
        exitCode = 1;
      }
      break;
    }
    case "judge": {
      const sub = args.positional.shift();
      if (sub === "calibrate") {
        exitCode = await cmdJudgeCalibrate(args);
      } else {
        console.error(`${fail} Unknown judge subcommand: ${sub ?? "(none)"} — expected "calibrate"`);
        showHelp();
        exitCode = 1;
      }
      break;
    }
    case "keys":
      exitCode = cmdKeysGenerate(args);
      break;
    default:
      console.error(`${fail} Unknown command: ${args.command}`);
      showHelp();
      exitCode = 1;
  }
  process.exit(exitCode);
}

// Only run the CLI when executed directly (`bun run scripts/cli.ts …`), not
// when imported by a test. Importing must not trigger `main()` / `process.exit`.
if (import.meta.main) {
  main().catch((err) => {
    console.error(`${fail} Unhandled error:`, err);
    process.exit(1);
  });
}
