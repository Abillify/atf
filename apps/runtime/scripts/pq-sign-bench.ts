// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Hybrid post-quantum signing benchmark (WS27-T11, ADR 0080): what do
 * ML-DSA-65 sign/verify cost next to Ed25519, on the synchronous
 * `node:crypto` path the evidence modules use.
 *
 * ADR 0080 accepts ML-DSA-65 deliberately on the grounds that evidence
 * artefacts are signed and verified rarely and never on a request path —
 * this script publishes the numbers behind that sentence instead of
 * asserting it. Median, minimum and maximum over `--reps` timed calls per
 * operation and payload size, after a warm-up round; key generation happens
 * once outside the timing loop.
 *
 * Operations measured per payload size:
 *   - `ed25519-sign` / `ed25519-verify` — `signEvidenceBytes` /
 *     `verifyEvidenceBytes` (evidence-key.ts)
 *   - `ml-dsa-65-sign` / `ml-dsa-65-verify` — `signEvidencePqBytes` /
 *     `verifyEvidencePqBytes` (evidence-key-pq.ts)
 *   - `hybrid-sign` / `hybrid-verify` — `signHybrid` / `verifyHybrid`
 *     (both algorithms over the same bytes, the ADR 0080 envelope)
 *
 * Payload sizes: 64 B (the contentHash hex string an Evidence Bundle
 * signs), 1 KiB and 32 KiB (canonical JSON artefacts such as an AI-BOM or
 * an OSCAL export). Verification goes through the public API with the raw
 * public key bytes, exactly as `scripts/atf-verify.ts` does — including the
 * per-call SPKI import, so the numbers describe the real verify path.
 *
 * Usage:
 *   bun run scripts/pq-sign-bench.ts [--reps 1000] [--out <file.json>]
 *
 * Without `--out` the JSON goes to stdout. `docs/BENCHMARKS.md` publishes
 * the numbers and names the committed raw file.
 */

import { parseArgs } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";

import {
  parseEvidenceSigningKey,
  signEvidenceBytes,
  verifyEvidenceBytes,
} from "../src/observability/evidence-key.js";
import {
  ED25519_SIGNATURE_BYTES,
  MLDSA65_PUB_KEY_BYTES,
  MLDSA65_SIGNATURE_BYTES,
  parseEvidencePqSigningKey,
  signEvidencePqBytes,
  signHybrid,
  verifyHybrid,
  type EvidenceSignature,
} from "../src/observability/evidence-key-pq.js";

/** Synthetic key material — the benchmark measures crypto, not secrets. */
const ED25519_SEED_B64 = Buffer.alloc(32, 7).toString("base64");
const PQ_SEED_B64 = Buffer.alloc(32, 11).toString("base64");

/** The payload sizes documented in the header, in bytes. */
const PAYLOAD_SIZES = [64, 1024, 32 * 1024] as const;

interface OperationMeasurement {
  operation: string;
  payloadBytes: number;
  medianMs: number;
  minMs: number;
  maxMs: number;
  /** Every timed call returned true (verify operations) / a signature (sign). */
  allOk: boolean;
}

/** Deterministic filler so runs are comparable across machines. */
function payload(bytes: number): Buffer {
  const buf = Buffer.alloc(bytes);
  for (let i = 0; i < bytes; i += 1) buf[i] = (i * 31 + 7) & 0xff;
  return buf;
}

function timeOp(
  operation: string,
  payloadBytes: number,
  reps: number,
  warmup: number,
  fn: () => boolean,
): OperationMeasurement {
  for (let i = 0; i < warmup; i += 1) {
    if (!fn()) throw new Error(`warm-up ${operation} failed`);
  }
  const samples: number[] = [];
  let allOk = true;
  for (let i = 0; i < reps; i += 1) {
    const start = performance.now();
    if (!fn()) allOk = false;
    samples.push(performance.now() - start);
  }
  samples.sort((a, b) => a - b);
  return {
    operation,
    payloadBytes,
    medianMs: Number(samples[Math.floor(samples.length / 2)].toFixed(4)),
    minMs: Number(samples[0].toFixed(4)),
    maxMs: Number(samples[samples.length - 1].toFixed(4)),
    allOk,
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      reps: { type: "string", default: "1000" },
      out: { type: "string" },
    },
  });
  const reps = Number.parseInt(values.reps ?? "1000", 10);
  if (!Number.isFinite(reps) || reps < 1) {
    console.error(`--reps must be a positive integer, got: ${values.reps}`);
    return 2;
  }
  const ed25519 = parseEvidenceSigningKey(ED25519_SEED_B64);
  const pq = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (ed25519 === undefined || pq === undefined) {
    console.error("fixture signing keys missing");
    return 2;
  }

  const measurements: OperationMeasurement[] = [];
  for (const size of PAYLOAD_SIZES) {
    const data = payload(size);
    const edSig = signEvidenceBytes(ed25519, data);
    const envelope: EvidenceSignature[] = signHybrid(data, { ed25519, pq });
    const pqSig = envelope[1]?.sig ?? "";
    measurements.push(
      timeOp("ed25519-sign", size, reps, 10, () => {
        signEvidenceBytes(ed25519, data);
        return true;
      }),
      timeOp("ed25519-verify", size, reps, 10, () =>
        verifyEvidenceBytes(ed25519.publicKeyRaw, data, edSig),
      ),
      timeOp("ml-dsa-65-sign", size, reps, 5, () => {
        signEvidencePqBytes(pq, data);
        return true;
      }),
      timeOp("ml-dsa-65-verify", size, reps, 5, () =>
        verifyHybrid(data, [{ alg: "ML-DSA-65", kid: pq.kid, sig: pqSig }], {
          ed25519: { publicKey: ed25519.publicKeyRaw },
          pq: { publicKey: pq.publicKeyRaw, kid: pq.kid },
        }).valid,
      ),
      timeOp("hybrid-sign", size, reps, 5, () => {
        signHybrid(data, { ed25519, pq });
        return true;
      }),
      timeOp("hybrid-verify", size, reps, 5, () =>
        verifyHybrid(data, envelope, {
          ed25519: { publicKey: ed25519.publicKeyRaw, kid: ed25519.kid },
          pq: { publicKey: pq.publicKeyRaw, kid: pq.kid },
        }).valid,
      ),
    );
  }
  if (measurements.some((m) => !m.allOk)) {
    console.error("a measured verification returned false — benchmark invalid");
    return 1;
  }

  const byOp = (operation: string, payloadBytes: number): OperationMeasurement => {
    const m = measurements.find(
      (x) => x.operation === operation && x.payloadBytes === payloadBytes,
    );
    if (m === undefined) throw new Error(`missing measurement ${operation}`);
    return m;
  };
  const report = {
    schema: "atf.pq-sign-bench/1",
    generatedAt: new Date().toISOString(),
    environment: {
      platform: process.platform,
      arch: process.arch,
      bun: Bun.version,
      node: process.version,
    },
    scenario:
      "Synchronous node:crypto path of the evidence modules (ADR 0080). Key " +
      "generation once outside the loop; verification uses the public API " +
      "with raw public key bytes, as atf-verify does. Sign/verify medians " +
      "over --reps timed calls after a warm-up.",
    reps,
    sizes: {
      ed25519PublicKeyBytes: ed25519.publicKeyRaw.length,
      ed25519SignatureBytes: ED25519_SIGNATURE_BYTES,
      mlDsa65PublicKeyBytes: MLDSA65_PUB_KEY_BYTES,
      mlDsa65SignatureBytes: MLDSA65_SIGNATURE_BYTES,
    },
    measurements,
    summary: PAYLOAD_SIZES.map((size) => ({
      payloadBytes: size,
      signRatio: Number(
        (byOp("ml-dsa-65-sign", size).medianMs / byOp("ed25519-sign", size).medianMs).toFixed(1),
      ),
      verifyRatio: Number(
        (byOp("ml-dsa-65-verify", size).medianMs /
          byOp("ed25519-verify", size).medianMs).toFixed(1),
      ),
    })),
  };
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (values.out !== undefined && values.out !== "") {
    fs.mkdirSync(path.dirname(path.resolve(values.out)), { recursive: true });
    fs.writeFileSync(values.out, json, "utf8");
    console.log(`Wrote ${measurements.length} measurements to ${values.out}`);
  } else {
    process.stdout.write(json);
  }
  return 0;
}

process.exit(await main());
