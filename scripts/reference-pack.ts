#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * reference-pack — collect a reference evidence pack from a running Runtime
 * (ADR 0074).
 *
 * The pack is a directory of artifacts the deployment served at one point in
 * time, bound together by an Ed25519-signed manifest so a third party can
 * verify the SET offline without trusting the operator. The manifest build,
 * signing and digest rules live in the pure module
 * `apps/runtime/src/compliance/reference-pack.ts`; this script is only the
 * I/O side: fetch, write, never invent.
 *
 * Collected parts (ADR 0074 decision 1):
 *
 *   health.json          GET /health                      (unauthenticated)
 *   posture.json         GET /monitoring/posture          (monitoring:read)
 *   dossier.json         GET /admin/compliance/dossier    (admin; embeds the
 *                        Cedar-SMT report when configured — there is no
 *                        separate SMT route)
 *   flows.json           GET /flows                       (the flow set that
 *                        was live at collection time)
 *   aibom-<flow>.json    GET /admin/flows/:id/aibom       (per listed flow)
 *   manifest.json        signed manifest (atf.reference-pack/1)
 *   manifest.sig.json    the manifest's signature member, split out so the
 *                        detached signature can travel with the directory
 *
 * Honesty rule (ADR 0074 decision 1): a part the server answered 404 for is
 * recorded in the manifest as `missing: true` — collection does not abort,
 * and a partial pack stays a valid, verifiable statement about what was
 * absent. A 401/403 or any other non-404 failure is fatal instead: an
 * auth-broken or broken server must not silently produce an all-missing pack
 * that looks collectable.
 *
 * With `--pq-signing-key-file` the manifest additionally carries the hybrid
 * `signatures[]` envelope of ADR 0080 (EdDSA + ML-DSA-65 over the same
 * canonical bytes); without it the manifest stays Ed25519-only, byte-identical
 * to the pre-PQ form.
 *
 * Usage:
 *   reference-pack --server <url> --out <dir> --signing-key-file <pem>
 *                  [--pq-signing-key-file <seed>] [--token <jwt>]
 *                  [--allow-http] [--help]
 *
 * The token is `--token` or the existing `ATF_TOKEN` environment convention
 * (same as `atf-witness`); it is never logged. The signing key is the
 * deployment's `EVIDENCE_SIGNING_KEY` value (PEM PKCS#8 Ed25519 or base64
 * seed, ADR 0030/0040) read from a file — never from argv, never logged.
 *
 * Exit codes: 0 = pack written, 2 = usage or input error (missing flags,
 * unreadable key, unauthorized/broken server). 404 parts are not an error.
 */

import { readFileSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { parseArgs } from "node:util";

import {
  buildReferencePackManifest,
  referencePackContentDigest,
  signReferencePackManifest,
  type ReferencePackFileInput,
} from "../apps/runtime/src/compliance/reference-pack.ts";
import { POSTURE_CHECK_WEIGHTS } from "../apps/runtime/src/compliance/posture.ts";
import { parseEvidenceSigningKey } from "../apps/runtime/src/observability/evidence-key.ts";
import { parseEvidencePqSigningKey } from "../apps/runtime/src/observability/evidence-key-pq.ts";

/** Usage/input problems: no pack is written. */
export class PackUsageError extends Error {}

/** One collected artifact: exact bytes served, or an explicit absence. */
export type CollectedPart =
  | { name: string; body: string }
  | { name: string; missing: true };

export interface CollectResult {
  /** Unsigned manifest — the caller signs it (pure module owns the rules). */
  manifest: ReturnType<typeof buildReferencePackManifest>;
  parts: CollectedPart[];
}

export interface CollectOptions {
  /** Runtime base URL, e.g. `https://atf.example.test`. */
  server: string;
  /** Bearer token for the operator-plane endpoints; omit for none. */
  token?: string;
  /** Fetch seam for tests; defaults to the global fetch. */
  fetchFn?: typeof fetch;
}

/** GET a path; returns the status and exact body text. */
async function fetchRaw(
  fetchFn: typeof fetch,
  url: string,
  token: string | undefined,
): Promise<{ status: number; body: string }> {
  const response = await fetchFn(url, {
    headers: token !== undefined && token.length > 0 ? { authorization: `Bearer ${token}` } : {},
  });
  return { status: response.status, body: await response.text() };
}

/**
 * Classify one endpoint response into a pack part. 200 → bytes as served
 * (hashed verbatim, never re-serialized); 404 → explicit `missing`
 * (ADR 0074 decision 1); anything else → fatal, because a broken or
 * unauthorized server must not masquerade as an absent part.
 */
function partFromResponse(
  name: string,
  path: string,
  result: { status: number; body: string },
): CollectedPart {
  if (result.status === 404) return { name, missing: true };
  if (result.status === 401 || result.status === 403) {
    throw new PackUsageError(
      `${path} answered ${result.status} — check the token before collecting a pack`,
    );
  }
  if (result.status < 200 || result.status >= 300) {
    throw new PackUsageError(`${path} answered ${result.status}`);
  }
  return { name, body: result.body };
}

/**
 * Posture score and critical failures derived from the (untrusted) posture
 * report JSON. The critical set mirrors `postureCriticalFailures` — failing
 * checks whose id has `critical` weight — computed here from the served
 * bytes rather than trusting any pre-computed field.
 */
export function postureFacts(reportJson: unknown): {
  score: number;
  criticalFailures: string[];
} {
  const report = reportJson as { score?: unknown; checks?: unknown } | null;
  const score = typeof report?.score === "number" ? report.score : 0;
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const criticalFailures = checks
    .filter((c) => {
      const check = c as { id?: unknown; status?: unknown };
      return (
        typeof check?.id === "string" &&
        check.status === "fail" &&
        POSTURE_CHECK_WEIGHTS[check.id] === "critical"
      );
    })
    .map((c) => (c as { id: string }).id)
    .sort();
  return { score, criticalFailures };
}

/** Flow ids become flat artifact names (the manifest rejects paths). */
function aibomArtifactName(flowId: string): string {
  return `aibom-${flowId.replace(/[^A-Za-z0-9._-]/g, "_")}.json`;
}

/**
 * Collect every pack part from the server (no signing, no disk I/O).
 * `createdAt` is injected for determinism, mirroring the pure module.
 */
export async function collectReferencePack(
  opts: CollectOptions,
  createdAt: string,
): Promise<CollectResult> {
  const fetchFn = opts.fetchFn ?? fetch;
  const base = opts.server.replace(/\/+$/, "");
  const parts: CollectedPart[] = [];

  // GET /health is unauthenticated (ADR 0066): never send the token there.
  const health = await fetchRaw(fetchFn, `${base}/health`, undefined);
  if (health.status < 200 || health.status >= 300) {
    throw new PackUsageError(`/health answered ${health.status} — is the server up?`);
  }
  parts.push({ name: "health.json", body: health.body });
  let atfVersion = "unknown";
  try {
    const parsed = JSON.parse(health.body) as { version?: unknown };
    if (typeof parsed.version === "string" && parsed.version.length > 0) {
      atfVersion = parsed.version;
    }
  } catch {
    /* unparseable health body keeps atfVersion "unknown" — honest, not fatal */
  }

  const posture = await fetchRaw(fetchFn, `${base}/monitoring/posture`, opts.token);
  parts.push(partFromResponse("posture.json", "/monitoring/posture", posture));
  let score = 0;
  let criticalFailures: string[] = [];
  if (posture.status === 200) {
    try {
      ({ score, criticalFailures } = postureFacts(JSON.parse(posture.body)));
    } catch {
      /* unparseable posture keeps score 0 — conservative, never invented */
    }
  }

  const dossier = await fetchRaw(fetchFn, `${base}/admin/compliance/dossier`, opts.token);
  parts.push(partFromResponse("dossier.json", "/admin/compliance/dossier", dossier));

  // The flow list binds WHICH revisions the AI-BOMs below cover. A missing
  // list means no AI-BOM parts — the pack says so honestly.
  const flows = await fetchRaw(fetchFn, `${base}/flows`, opts.token);
  parts.push(partFromResponse("flows.json", "/flows", flows));
  if (flows.status === 200) {
    const seen = new Set<string>();
    let flowIds: string[] = [];
    try {
      const parsed = JSON.parse(flows.body) as { flows?: unknown };
      if (Array.isArray(parsed.flows)) {
        flowIds = parsed.flows
          .map((f) => (f as { id?: unknown })?.id)
          .filter((id): id is string => typeof id === "string");
      }
    } catch {
      /* unparseable flow list → no AI-BOM parts, flows.json still recorded */
    }
    for (const id of flowIds) {
      const name = aibomArtifactName(id);
      if (seen.has(name)) continue; // sanitized-id collision: first wins
      seen.add(name);
      const path = `/admin/flows/${encodeURIComponent(id)}/aibom`;
      const aibom = await fetchRaw(fetchFn, `${base}${path}`, opts.token);
      parts.push(partFromResponse(name, path, aibom));
    }
  }

  const files: ReferencePackFileInput[] = parts.map((p) =>
    "missing" in p ? { name: p.name, missing: true } : { name: p.name, bytes: p.body },
  );
  const manifest = buildReferencePackManifest({
    createdAt,
    atfVersion,
    postureScore: score,
    criticalFailures,
    files,
  });
  return { manifest, parts };
}

/**
 * Write the signed manifest and every present part into `outDir`
 * (`manifest.json`, `manifest.sig.json`, one file per present part).
 *
 * `manifest.sig.json` is the detached signature: the `signature` member, plus
 * the hybrid `signatures[]` envelope when the manifest carries one (ADR 0080)
 * — so the detached file never loses a signature that `manifest.json` has.
 * Pre-PQ readers keep finding `algorithm`/`keyId`/`value` at the top level.
 */
export async function writeReferencePack(
  outDir: string,
  manifest: ReturnType<typeof signReferencePackManifest>,
  parts: CollectedPart[],
): Promise<void> {
  if (manifest.signature === undefined) {
    throw new PackUsageError("manifest is not signed — refusing to write an unsigned pack");
  }
  await mkdir(outDir, { recursive: true });
  for (const part of parts) {
    if ("body" in part) {
      await writeFile(`${outDir}/${part.name}`, part.body, { mode: 0o644 });
    }
  }
  await writeFile(`${outDir}/manifest.json`, `${JSON.stringify(manifest, null, 2)}\n`, {
    mode: 0o644,
  });
  const detached =
    manifest.signatures === undefined
      ? manifest.signature
      : { ...manifest.signature, signatures: manifest.signatures };
  await writeFile(
    `${outDir}/manifest.sig.json`,
    `${JSON.stringify(detached, null, 2)}\n`,
    { mode: 0o644 },
  );
}

const USAGE = `reference-pack — collect a signed reference evidence pack (ADR 0074)

Usage:
  reference-pack --server <url> --out <dir> --signing-key-file <pem>
                 [--pq-signing-key-file <seed>] [--token <jwt>]
                 [--allow-http] [--help]

  --server               Runtime base URL (https unless --allow-http)
  --out                  output directory for the pack
  --signing-key-file     Ed25519 evidence key (PEM PKCS#8 or base64 seed),
                         same formats as EVIDENCE_SIGNING_KEY — never logged
  --pq-signing-key-file  ML-DSA-65 companion key (base64 32-byte seed, same
                         format as EVIDENCE_PQ_SIGNING_KEY). When set, the
                         manifest carries the hybrid signatures[] envelope
                         (ADR 0080); without it it stays Ed25519-only
  --token                bearer token; default: ATF_TOKEN environment variable
  --allow-http           permit a plain-http --server (local testing only)

Parts the server answers 404 for are recorded as missing, not fatal.
Exit codes: 0 = pack written, 2 = usage or input error.`;

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      server: { type: "string" },
      out: { type: "string" },
      "signing-key-file": { type: "string" },
      "pq-signing-key-file": { type: "string" },
      token: { type: "string" },
      "allow-http": { type: "boolean" },
      help: { type: "boolean" },
    },
  });
  if (values.help === true) {
    console.log(USAGE);
    return 0;
  }
  if (values.server === undefined || values.out === undefined) {
    throw new PackUsageError("--server and --out are required (see --help)");
  }
  if (values["signing-key-file"] === undefined) {
    throw new PackUsageError("--signing-key-file is required (see --help)");
  }
  let serverUrl: URL;
  try {
    serverUrl = new URL(values.server);
  } catch {
    throw new PackUsageError(`--server is not a valid URL: ${values.server}`);
  }
  if (serverUrl.protocol !== "https:" && values["allow-http"] !== true) {
    throw new PackUsageError("--server must be https (or pass --allow-http)");
  }
  let keyPem: string;
  try {
    keyPem = readFileSync(values["signing-key-file"], "utf8");
  } catch {
    throw new PackUsageError(`cannot read --signing-key-file: ${values["signing-key-file"]}`);
  }
  const key = parseEvidenceSigningKey(keyPem.trim());
  if (key === undefined) {
    throw new PackUsageError("--signing-key-file is empty");
  }
  // Post-quantum companion (ADR 0080): optional, read from a file like the
  // Ed25519 key — never from argv. A malformed seed is a usage error.
  let pqKey: ReturnType<typeof parseEvidencePqSigningKey>;
  if (values["pq-signing-key-file"] !== undefined) {
    let pqSeed: string;
    try {
      pqSeed = readFileSync(values["pq-signing-key-file"], "utf8");
    } catch {
      throw new PackUsageError(
        `cannot read --pq-signing-key-file: ${values["pq-signing-key-file"]}`,
      );
    }
    try {
      pqKey = parseEvidencePqSigningKey(pqSeed.trim());
    } catch (err) {
      throw new PackUsageError(
        err instanceof Error ? err.message : "--pq-signing-key-file is invalid",
      );
    }
  }
  const token = values.token ?? process.env.ATF_TOKEN;

  const { manifest, parts } = await collectReferencePack(
    { server: values.server, ...(token !== undefined ? { token } : {}) },
    new Date().toISOString(),
  );
  const signed = signReferencePackManifest(manifest, key, pqKey);
  await writeReferencePack(values.out, signed, parts);

  const missing = parts.filter((p) => "missing" in p).map((p) => p.name);
  console.log(
    `reference pack written to ${values.out}: ${parts.length - missing.length} parts, ` +
      `${missing.length} missing${missing.length > 0 ? ` [${missing.join(", ")}]` : ""}, ` +
      `posture score=${signed.postureScore}, content digest=${referencePackContentDigest(signed)}`,
  );
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    if (err instanceof PackUsageError) {
      console.error(`reference-pack: ${err.message}`);
      process.exit(2);
    }
    throw err;
  }
}
