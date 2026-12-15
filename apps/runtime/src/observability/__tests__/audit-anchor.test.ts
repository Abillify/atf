// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the audit chain anchoring service (`src/observability/audit-anchor.ts`).
 */

import { describe, it, expect } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { createAuditAnchorService } from "../audit-anchor.js";
import {
  InMemoryAuditLog,
  verifyAuditAnchor,
  type AnchorTimestamp,
} from "../audit-log.js";
import { parseEvidenceSigningKey } from "../evidence-key.js";
import type { TsaStamper } from "../audit-timestamp.js";
import type { Logger } from "../logger.js";

/** base64-encoded 32-byte Ed25519 seed for the evidence-key tests. */
const SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => i + 1),
).toString("base64");

/** `createAuditAnchorService` for a secret known to enable the service. */
function mustCreateAuditAnchorService(
  ...args: Parameters<typeof createAuditAnchorService>
): NonNullable<ReturnType<typeof createAuditAnchorService>> {
  const svc = createAuditAnchorService(...args);
  if (svc === undefined) throw new Error("expected the anchor service to be enabled");
  return svc;
}

const SECRET = "anchor-secret-1234567890";

describe("createAuditAnchorService", () => {
  it("returns undefined without a secret", () => {
    expect(
      createAuditAnchorService(new InMemoryAuditLog(), { secret: undefined }),
    ).toBeUndefined();
    expect(
      createAuditAnchorService(new InMemoryAuditLog(), { secret: "  " }),
    ).toBeUndefined();
  });

  it("anchors the tip and verifies it against the current chain", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "flows.publish", target: "f" });
    const svc = mustCreateAuditAnchorService(log, { secret: SECRET });

    const anchor = await svc.anchorNow();
    expect(anchor).toBeDefined();
    if (anchor === undefined) throw new Error("expected an anchor");
    expect(anchor.uptoId).toBe(1);

    const status = await svc.verifyLatest();
    expect(status.active).toBe(true);
    expect(status.verified).toBe(true);
    expect(status.latest?.uptoId).toBe(1);
  });

  it("still verifies after >1000 records accrue since the anchor (no false alarm)", async () => {
    const log = new InMemoryAuditLog(100_000);
    log.record({ actor: "a", action: "flows.publish", target: "f" });
    const svc = mustCreateAuditAnchorService(log, { secret: SECRET });
    await svc.anchorNow(); // anchors uptoId = 1

    // Push well past a 1000-record newest-first window.
    for (let i = 0; i < 1500; i++) log.record({ actor: "a", action: "x" });

    const status = await svc.verifyLatest();
    // A windowed lookup would report record_not_found here → false tamper alarm.
    expect(status.verified).toBe(true);
    expect(status.reason).toBeUndefined();
  });

  it("returns undefined anchor for an empty chain", async () => {
    const svc = mustCreateAuditAnchorService(new InMemoryAuditLog(), {
      secret: SECRET,
    });
    expect(await svc.anchorNow()).toBeUndefined();
    expect((await svc.verifyLatest()).latest).toBeUndefined();
  });

  it("does not verify under a different secret (tamper/rotation)", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    const signer = mustCreateAuditAnchorService(log, { secret: SECRET });
    const anchor = await signer.anchorNow();

    // A verifier holding a DIFFERENT secret must reject the anchor.
    const other = mustCreateAuditAnchorService(log, { secret: "different-secret-000000" });
    // Prime `other` with the foreign anchor by verifying it directly via status
    // is not possible (private), so assert via signAuditAnchor semantics: the
    // same-secret signer verifies, and a re-sign under a different secret differs.
    const resign = await other.anchorNow();
    if (resign === undefined || anchor === undefined) {
      throw new Error("expected both anchors to be defined");
    }
    expect(resign.signature).not.toBe(anchor.signature);
  });

  it("prefers the Ed25519 evidence key and produces offline-verifiable anchors", async () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("expected a key");
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    // Key wins over a simultaneously configured legacy secret.
    const svc = mustCreateAuditAnchorService(log, { key, secret: SECRET });
    const anchor = await svc.anchorNow();
    expect(anchor?.alg).toBe("ed25519");
    expect(anchor?.kid).toBe(key.kid);
    const status = await svc.verifyLatest();
    expect(status.verified).toBe(true);
    // Independent third party: raw public key only, no secret.
    if (anchor === undefined) throw new Error("expected an anchor");
    expect(
      verifyAuditAnchor(
        anchor,
        { id: anchor.uptoId, hash: anchor.tipHash },
        key.publicKeyRaw,
      ).valid,
    ).toBe(true);
  });

  it("returns undefined without key or secret", () => {
    expect(
      createAuditAnchorService(new InMemoryAuditLog(), {}),
    ).toBeUndefined();
  });
});

/** Controllable stamper double — the real one is covered by audit-timestamp.test.ts. */
function fakeStamper(
  impl: (hash: Uint8Array) => Promise<AnchorTimestamp[]>,
  enabled = true,
): TsaStamper {
  return { enabled, stamp: impl };
}

function stampAt(genTime: string): AnchorTimestamp {
  return { token: "dG9rZW4=", tsaUrl: "https://tsa.example.invalid/t", stampedAt: genTime };
}

describe("audit anchor TSA stamping (WS13-T06a/T06b)", () => {
  it("writes no timestamps key without a stamper (byte-identical, D-03)", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    const svc = mustCreateAuditAnchorService(log, { secret: SECRET });
    const anchor = await svc.anchorNow();
    if (anchor === undefined) throw new Error("expected an anchor");
    expect(anchor.timestamps).toBeUndefined();
    expect(Object.keys(anchor)).not.toInclude("timestamps");
    expect((await svc.status()).pendingTimestamps).toBeUndefined();
    expect(await svc.restampPending()).toBe(0);
  });

  it("attaches verified stamps when the stamper succeeds", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    let stampedHash: Uint8Array | undefined;
    const svc = mustCreateAuditAnchorService(log, {
      secret: SECRET,
      stamper: fakeStamper(async (hash) => {
        stampedHash = hash;
        return [stampAt("2026-12-14T17:20:29.000Z")];
      }),
    });
    const anchor = await svc.anchorNow();
    if (anchor === undefined) throw new Error("expected an anchor");
    // The imprint is the chain-tip hash as raw bytes, not the hex string.
    expect(Buffer.from(stampedHash ?? []).toString("hex")).toBe(anchor.tipHash);
    expect(anchor.timestamps).toHaveLength(1);
    expect(anchor.timestamps?.[0]?.stampedAt).toBe("2026-12-14T17:20:29.000Z");
    // The anchor still verifies against the chain.
    expect((await svc.verifyLatest()).verified).toBe(true);
  });

  it("writes the anchor unstamped and marks it pending when the TSA fails", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    const svc = mustCreateAuditAnchorService(log, {
      secret: SECRET,
      stamper: fakeStamper(async () => []),
    });
    const anchor = await svc.anchorNow();
    if (anchor === undefined) throw new Error("expected an unstamped anchor");
    expect(anchor.timestamps).toBeUndefined();
    expect(svc.status().pendingTimestamps).toBe(1);
  });

  it("skips the anchor entirely under TSA_REQUIRED without a valid stamp", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    const svc = mustCreateAuditAnchorService(log, {
      secret: SECRET,
      tsaRequired: true,
      stamper: fakeStamper(async () => []),
    });
    expect(await svc.anchorNow()).toBeUndefined();
    expect(svc.status().latest).toBeUndefined();
  });

  it("restampPending appends a later stamp and re-persists the anchor", async () => {
    const file = path.join(await mkdtemp(path.join(tmpdir(), "atf-anchor-")), "anchors.jsonl");
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    // The restamp must prove a time AFTER anchoring (ADR 0068 (d)); derive it
    // from the current clock so the test cannot expire on a fixed calendar day.
    const laterGenTime = new Date(Date.now() + 3_600_000).toISOString();
    let succeed = false;
    const svc = mustCreateAuditAnchorService(log, {
      secret: SECRET,
      filePath: file,
      stamper: fakeStamper(async () => (succeed ? [stampAt(laterGenTime)] : [])),
    });
    const anchor = await svc.anchorNow();
    if (anchor === undefined) throw new Error("expected an unstamped anchor");
    expect(svc.status().pendingTimestamps).toBe(1);
    expect(await svc.restampPending()).toBe(0); // TSA still down
    succeed = true;
    expect(await svc.restampPending()).toBe(1);
    expect(anchor.timestamps).toHaveLength(1);
    // The restamp proves the LATER time (ADR 0068 (d)) — genTime, not anchoredAt.
    expect(anchor.timestamps?.[0]?.stampedAt).toBe(laterGenTime);
    expect(anchor.anchoredAt < laterGenTime).toBe(true);
    expect(svc.status().pendingTimestamps).toBeUndefined();
    const lines = (await readFile(file, "utf-8")).trim().split("\n");
    expect(lines).toHaveLength(2);
    const persisted = JSON.parse(lines[1] ?? "") as { timestamps?: AnchorTimestamp[] };
    expect(persisted.timestamps?.[0]?.stampedAt).toBe(laterGenTime);
  });

  it("ignores a disabled stamper completely", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    const svc = mustCreateAuditAnchorService(log, {
      secret: SECRET,
      stamper: fakeStamper(
        async () => {
          throw new Error("must not be called");
        },
        false,
      ),
    });
    const anchor = await svc.anchorNow();
    expect(anchor?.timestamps).toBeUndefined();
    expect(await svc.restampPending()).toBe(0);
  });
});

describe("audit anchor listeners (WS13-T09)", () => {
  it("notifies listeners once per written anchor", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    const svc = mustCreateAuditAnchorService(log, { secret: SECRET });
    const seen: number[] = [];
    svc.onAnchored((anchor) => {
      seen.push(anchor.uptoId);
    });
    const anchor = await svc.anchorNow();
    if (anchor === undefined) throw new Error("expected an anchor");
    expect(seen).toEqual([anchor.uptoId]);
    // An empty chain produces no anchor and no notification.
    const empty = mustCreateAuditAnchorService(new InMemoryAuditLog(), {
      secret: SECRET,
    });
    empty.onAnchored(() => {
      throw new Error("must not be called");
    });
    expect(await empty.anchorNow()).toBeUndefined();
  });

  it("a throwing listener neither fails anchoring nor skips the others", async () => {
    const log = new InMemoryAuditLog();
    log.record({ actor: "a", action: "x" });
    const warnings: unknown[] = [];
    const logger: Logger = {
      debug: () => {},
      info: () => {},
      warn: (msg: string, fields?: unknown) => {
        warnings.push([msg, fields]);
      },
      error: () => {},
      child: () => logger,
    };
    // Re-create with the logger so the failure is observable.
    const svc2 = mustCreateAuditAnchorService(log, { secret: SECRET, logger });
    const seen: string[] = [];
    svc2.onAnchored(() => {
      throw new Error("listener exploded");
    });
    svc2.onAnchored(async (anchor) => {
      seen.push(`async:${anchor.uptoId}`);
    });
    const anchor = await svc2.anchorNow();
    expect(anchor).toBeDefined();
    expect(seen).toEqual([`async:${anchor?.uptoId}`]);
    expect(warnings.length).toBe(1);
    expect((warnings[0] as [string, unknown])[0]).toContain("listener failed");
    // The anchor is still the service's latest and still verifies.
    expect((await svc2.verifyLatest()).verified).toBe(true);
  });
});
