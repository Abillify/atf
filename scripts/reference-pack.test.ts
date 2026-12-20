// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseEvidenceSigningKey } from "../apps/runtime/src/observability/evidence-key.ts";
import {
  MLDSA65_ALG,
  parseEvidencePqSigningKey,
} from "../apps/runtime/src/observability/evidence-key-pq.ts";
import {
  ReferencePackManifestSchema,
  signReferencePackManifest,
  verifyReferencePackSignature,
} from "../apps/runtime/src/compliance/reference-pack.ts";
import {
  collectReferencePack,
  PackUsageError,
  postureFacts,
  writeReferencePack,
} from "./reference-pack.ts";

const SEED_B64 = Buffer.from(randomBytes(32)).toString("base64");
// Fixed ML-DSA-65 seed (bytes 200-i) for the hybrid fixtures (ADR 0080).
const PQ_SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => 200 - i),
).toString("base64");
const CREATED_AT = "2026-12-16T10:00:00.000Z";

/** The parsed evidence key — parseEvidenceSigningKey throws only on bad input. */
function evidenceKey() {
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("test key must parse");
  return key;
}

interface FakeRoute {
  status: number;
  body: unknown;
}

/**
 * Fake Runtime on port 0 (ADR 0074 collection endpoints). Records the
 * authorization header each route saw, so tests can assert the token never
 * reaches the unauthenticated /health.
 */
function startFakeServer(routes: Record<string, FakeRoute>) {
  const seenAuth: Record<string, string | undefined> = {};
  const server = Bun.serve({
    port: 0,
    fetch(req) {
      const path = new URL(req.url).pathname;
      seenAuth[path] = req.headers.get("authorization") ?? undefined;
      const route = routes[path];
      if (route === undefined) return new Response("not found", { status: 404 });
      return Response.json(route.body, { status: route.status });
    },
  });
  return {
    url: `http://127.0.0.1:${server.port}`,
    seenAuth,
    stop: () => server.stop(),
  };
}

const HEALTH = { status: "ok", version: "0.39.0", contracts: ["atf.execution/2"] };
const POSTURE = {
  score: 93,
  checks: [
    { id: "evidence_key", status: "ok", message: "", weight: 3 },
    { id: "rls", status: "fail", message: "", weight: 3 },
    { id: "sandbox", status: "fail", message: "", weight: 1 },
  ],
};
const DOSSIER = { generatedAt: CREATED_AT, sections: [] };
const FLOWS = { flows: [{ id: "claims" }, { id: "dispatch" }], onlineEditing: false };
const AIBOM_CLAIMS = { bomFormat: "CycloneDX", serialNumber: "urn:uuid:1" };
const AIBOM_DISPATCH = { bomFormat: "CycloneDX", serialNumber: "urn:uuid:2" };

function fullRoutes(): Record<string, FakeRoute> {
  return {
    "/health": { status: 200, body: HEALTH },
    "/monitoring/posture": { status: 200, body: POSTURE },
    "/admin/compliance/dossier": { status: 200, body: DOSSIER },
    "/flows": { status: 200, body: FLOWS },
    "/admin/flows/claims/aibom": { status: 200, body: AIBOM_CLAIMS },
    "/admin/flows/dispatch/aibom": { status: 200, body: AIBOM_DISPATCH },
  };
}

describe("collectReferencePack", () => {
  test("collects every part, hashes the served bytes verbatim, signs and verifies", async () => {
    const fake = startFakeServer(fullRoutes());
    try {
      const { manifest, parts } = await collectReferencePack(
        { server: fake.url, token: "secret-token" },
        CREATED_AT,
      );
      expect(manifest.atfVersion).toBe("0.39.0");
      expect(manifest.postureScore).toBe(93);
      // Only the critical-weight failure counts (rls), not sandbox (medium).
      expect(manifest.criticalFailures).toEqual(["rls"]);
      expect(parts.map((p) => p.name).sort()).toEqual([
        "aibom-claims.json",
        "aibom-dispatch.json",
        "dossier.json",
        "flows.json",
        "health.json",
        "posture.json",
      ]);
      // Bytes are stored as served: the posture part re-parses to the same object.
      const posturePart = parts.find((p) => p.name === "posture.json");
      expect(posturePart && "body" in posturePart ? JSON.parse(posturePart.body).score : 0).toBe(
        93,
      );
    } finally {
      fake.stop();
    }
  });

  test("the token goes to operator-plane routes but never to /health", async () => {
    const fake = startFakeServer(fullRoutes());
    try {
      await collectReferencePack({ server: fake.url, token: "secret-token" }, CREATED_AT);
      expect(fake.seenAuth["/health"]).toBeUndefined();
      expect(fake.seenAuth["/monitoring/posture"]).toBe("Bearer secret-token");
      expect(fake.seenAuth["/admin/flows/claims/aibom"]).toBe("Bearer secret-token");
    } finally {
      fake.stop();
    }
  });

  test("a 404 part is recorded as missing, collection continues (ADR 0074 D1)", async () => {
    const routes = fullRoutes();
    delete routes["/admin/compliance/dossier"];
    delete routes["/admin/flows/dispatch/aibom"];
    const fake = startFakeServer(routes);
    try {
      const { manifest, parts } = await collectReferencePack({ server: fake.url }, CREATED_AT);
      const dossier = manifest.files.find((f) => f.name === "dossier.json");
      expect(dossier?.missing).toBe(true);
      expect(dossier?.sha256).toBeUndefined();
      expect(manifest.files.find((f) => f.name === "aibom-dispatch.json")?.missing).toBe(true);
      // Present parts are unaffected.
      expect(manifest.files.find((f) => f.name === "posture.json")?.sha256).toMatch(
        /^[0-9a-f]{64}$/,
      );
      expect(ReferencePackManifestSchema.safeParse(manifest).success).toBe(true);
      expect(parts.find((p) => p.name === "dossier.json")).toEqual({
        name: "dossier.json",
        missing: true,
      });
    } finally {
      fake.stop();
    }
  });

  test("a 401 is fatal — a broken server must not produce an all-missing pack", async () => {
    const routes = fullRoutes();
    routes["/monitoring/posture"] = { status: 401, body: { error: "nope" } };
    const fake = startFakeServer(routes);
    try {
      await expect(
        collectReferencePack({ server: fake.url, token: "bad" }, CREATED_AT),
      ).rejects.toThrow(PackUsageError);
    } finally {
      fake.stop();
    }
  });

  test("a dead server (/health fails) is fatal", async () => {
    const fake = startFakeServer({});
    try {
      await expect(collectReferencePack({ server: fake.url }, CREATED_AT)).rejects.toThrow(
        /\/health answered 404/,
      );
    } finally {
      fake.stop();
    }
  });
});

describe("postureFacts", () => {
  test("derives score and critical failures from the served report", () => {
    const { score, criticalFailures } = postureFacts(POSTURE);
    expect(score).toBe(93);
    expect(criticalFailures).toEqual(["rls"]);
  });

  test("unparseable input degrades to score 0, never invented facts", () => {
    expect(postureFacts(null)).toEqual({ score: 0, criticalFailures: [] });
    expect(postureFacts({ checks: "garbage" })).toEqual({ score: 0, criticalFailures: [] });
  });
});

describe("writeReferencePack", () => {
  test("writes manifest.json, manifest.sig.json and one file per present part", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-refpack-"));
    const fake = startFakeServer(fullRoutes());
    try {
      const key = evidenceKey();
      const { manifest, parts } = await collectReferencePack({ server: fake.url }, CREATED_AT);
      const signed = signReferencePackManifest(manifest, key);
      await writeReferencePack(dir, signed, parts);

      const written = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      expect(ReferencePackManifestSchema.safeParse(written).success).toBe(true);
      expect(verifyReferencePackSignature(written, key.publicKeyRaw)).toBe(true);

      const sig = JSON.parse(await readFile(join(dir, "manifest.sig.json"), "utf8"));
      expect(sig.algorithm).toBe("Ed25519");
      expect(sig.value).toBe(written.signature.value);
      // Without a PQ key the detached file has no envelope (byte-identical shape).
      expect(sig.signatures).toBeUndefined();

      // Every present part exists on disk with the exact served bytes.
      for (const part of parts) {
        if ("body" in part) {
          expect(await readFile(join(dir, part.name), "utf8")).toBe(part.body);
        }
      }
    } finally {
      fake.stop();
    }
  });

  test("with a PQ key the manifest and the detached file carry both signatures", async () => {
    // ADR 0080 / WS27-T08: signReferencePackManifest with the companion key;
    // writeReferencePack must not lose the envelope in manifest.sig.json.
    const dir = await mkdtemp(join(tmpdir(), "atf-refpack-"));
    const fake = startFakeServer(fullRoutes());
    try {
      const key = evidenceKey();
      const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
      if (pqKey === undefined) throw new Error("PQ test key must parse");
      const { manifest, parts } = await collectReferencePack({ server: fake.url }, CREATED_AT);
      const signed = signReferencePackManifest(manifest, key, pqKey);
      await writeReferencePack(dir, signed, parts);

      const written = JSON.parse(await readFile(join(dir, "manifest.json"), "utf8"));
      expect(written.signatures?.map((s: { alg: string }) => s.alg)).toEqual([
        "EdDSA",
        MLDSA65_ALG,
      ]);
      expect(
        verifyReferencePackSignature(written, key.publicKeyRaw, {
          pqPublicKey: pqKey.publicKeyRaw,
          pqKid: pqKey.kid,
          requirePq: true,
        }),
      ).toBe(true);

      const sig = JSON.parse(await readFile(join(dir, "manifest.sig.json"), "utf8"));
      expect(sig.algorithm).toBe("Ed25519");
      expect(sig.value).toBe(written.signature.value);
      // The detached file carries the same envelope — no signature is only
      // ever in one of the two files.
      expect(sig.signatures).toEqual(written.signatures);
    } finally {
      fake.stop();
    }
  });

  test("refuses to write an unsigned manifest", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-refpack-"));
    const fake = startFakeServer(fullRoutes());
    try {
      const { manifest, parts } = await collectReferencePack({ server: fake.url }, CREATED_AT);
      // Negative case: the unsigned manifest must never reach disk.
      await expect(
        writeReferencePack(dir, manifest as never, parts),
      ).rejects.toThrow(/not signed/);
    } finally {
      fake.stop();
    }
  });

  const scriptPath = import.meta.path.replace(/\.test\.ts$/, ".ts");
  /**
   * Run the CLI as a child process. Must stay async: the fake server lives in
   * this process's event loop, and a blocking spawn would deadlock it.
   */
  async function runCli(args: string[]) {
    const proc = Bun.spawn(["bun", "run", scriptPath, ...args], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { stdout, stderr, exitCode };
  }

  test("CLI: --signing-key-file is required and a bad URL is a usage error", async () => {
    const noKey = await runCli(["--server", "https://x.example.test", "--out", "/tmp/whatever"]);
    expect(noKey.exitCode).toBe(2);
    expect(noKey.stderr).toContain("--signing-key-file is required");

    const badUrl = await runCli([
      "--server",
      "not a url",
      "--out",
      "/tmp/whatever",
      "--signing-key-file",
      "/tmp/definitely-missing-key.pem",
    ]);
    expect(badUrl.exitCode).toBe(2);
    expect(badUrl.stderr).toContain("not a valid URL");
  });

  test("CLI end to end against the fake server writes a verifiable pack", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-refpack-cli-"));
    const keyFile = join(dir, "key.pem");
    await writeFile(keyFile, SEED_B64);
    const fake = startFakeServer(fullRoutes());
    try {
      const proc = await runCli([
        "--server",
        fake.url,
        "--allow-http",
        "--out",
        join(dir, "pack"),
        "--signing-key-file",
        keyFile,
      ]);
      expect(proc.stderr).toBe("");
      expect(proc.exitCode).toBe(0);
      const written = JSON.parse(await readFile(join(dir, "pack", "manifest.json"), "utf8"));
      const key = evidenceKey();
      expect(verifyReferencePackSignature(written, key.publicKeyRaw)).toBe(true);
      // Without --pq-signing-key-file the CLI stays Ed25519-only (ADR 0080).
      expect(written.signatures).toBeUndefined();
      // The token must not appear anywhere in stdout.
      expect(proc.stdout).not.toContain("secret");
    } finally {
      fake.stop();
    }
  });

  test("CLI end to end with --pq-signing-key-file writes a hybrid pack", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-refpack-cli-pq-"));
    const keyFile = join(dir, "key.pem");
    await writeFile(keyFile, SEED_B64);
    const pqKeyFile = join(dir, "pq-key.txt");
    await writeFile(pqKeyFile, PQ_SEED_B64);
    const fake = startFakeServer(fullRoutes());
    try {
      const proc = await runCli([
        "--server",
        fake.url,
        "--allow-http",
        "--out",
        join(dir, "pack"),
        "--signing-key-file",
        keyFile,
        "--pq-signing-key-file",
        pqKeyFile,
      ]);
      expect(proc.stderr).toBe("");
      expect(proc.exitCode).toBe(0);
      const written = JSON.parse(await readFile(join(dir, "pack", "manifest.json"), "utf8"));
      const key = evidenceKey();
      const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
      if (pqKey === undefined) throw new Error("PQ test key must parse");
      expect(written.signatures?.map((s: { alg: string }) => s.alg)).toEqual([
        "EdDSA",
        MLDSA65_ALG,
      ]);
      expect(
        verifyReferencePackSignature(written, key.publicKeyRaw, {
          pqPublicKey: pqKey.publicKeyRaw,
          pqKid: pqKey.kid,
          requirePq: true,
        }),
      ).toBe(true);
    } finally {
      fake.stop();
    }
  });

  test("CLI: a malformed --pq-signing-key-file is a usage error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-refpack-cli-badpq-"));
    const keyFile = join(dir, "key.pem");
    await writeFile(keyFile, SEED_B64);
    const badPq = join(dir, "bad-pq.txt");
    await writeFile(badPq, "not-a-32-byte-seed");
    const fake = startFakeServer(fullRoutes());
    try {
      const proc = await runCli([
        "--server",
        fake.url,
        "--allow-http",
        "--out",
        join(dir, "pack"),
        "--signing-key-file",
        keyFile,
        "--pq-signing-key-file",
        badPq,
      ]);
      expect(proc.exitCode).toBe(2);
      expect(proc.stderr).toContain("ML-DSA-65");
    } finally {
      fake.stop();
    }
  });
});
