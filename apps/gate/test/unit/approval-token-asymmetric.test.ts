// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Asymmetric approval tokens (ADR-0045): EdDSA minting, dual-format
 * verification during the transition, the JWKS document, and the strict
 * envelope rules (no fallback between the two key sources).
 */

import { describe, expect, it } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { calculateJwkThumbprint } from "jose";
import type { AuthContext } from "../../src/auth/context.ts";
import {
  approvalPublicJwks,
  APPROVAL_SIGNING_ALG,
  resolveApprovalSigningKey,
  signApprovalPayload,
  verifyApprovalJws,
} from "../../src/crypto/approval-signing.ts";
import {
  approvalArgsFingerprint,
  approvalOwner,
  GovernancePolicy,
  mintApprovalToken,
} from "../../src/mcp/governance.ts";

function ed25519Pem(): string {
  return generateKeyPairSync("ed25519").privateKey.export({
    format: "pem",
    type: "pkcs8",
  });
}

const KEY_A = ed25519Pem();
const KEY_B = ed25519Pem();
const SECRET = "transition-hmac-secret-0123456789";

const ctx: AuthContext = {
  method: "static",
  subject: "requester",
  username: "requester",
  scopes: ["tools:read", "tools:write"],
  claims: { tenant: "acme" },
  headers: {},
  rawToken: "x",
};

function policyFor(approval: Record<string, unknown>): GovernancePolicy {
  return new GovernancePolicy({
    defaultEffect: "approval",
    rules: [],
    approval: { ttlMs: 300_000, maxPending: 10, ...approval },
  } as never);
}

async function mintEddsa(overrides: Record<string, unknown> = {}): Promise<string> {
  const request = {
    subject: approvalOwner(ctx),
    tool: "approved_orders",
    argsFingerprint: approvalArgsFingerprint({ id: 7 }),
    requestState: "state-eddsa",
  };
  return mintApprovalToken({
    ...request,
    ...overrides,
    approver: "approver@example.test",
    secret: SECRET,
    signingKey: KEY_A,
    ttlMs: 300_000,
  });
}

describe("approval signing key resolution", () => {
  it("prefers the YAML key, falls back to the env var, undefined by default", () => {
    expect(resolveApprovalSigningKey("yaml-key", {})).toBe("yaml-key");
    expect(resolveApprovalSigningKey(undefined, { MCPGATE_APPROVAL_SIGNING_KEY: "env-key" })).toBe("env-key");
    expect(resolveApprovalSigningKey("yaml-key", { MCPGATE_APPROVAL_SIGNING_KEY: "env-key" })).toBe("yaml-key");
    expect(resolveApprovalSigningKey(undefined, {})).toBeUndefined();
    expect(resolveApprovalSigningKey("   ", { MCPGATE_APPROVAL_SIGNING_KEY: " " })).toBeUndefined();
  });
});

describe("EdDSA approval tokens", () => {
  it("mints a compact JWS with alg EdDSA and the key's kid", async () => {
    const token = await mintEddsa();
    const segments = token.split(".");
    expect(segments.length).toBe(3);
    const header = JSON.parse(Buffer.from(segments[0] ?? "", "base64url").toString()) as {
      alg: string;
      kid: string;
    };
    expect(header.alg).toBe(APPROVAL_SIGNING_ALG);
    const expectedKid = await calculateJwkThumbprint(
      (await approvalPublicJwks(KEY_A)).keys[0] as never,
    );
    expect(header.kid).toBe(expectedKid);
  });

  it("carries byte-identical payload claims to the HMAC token", async () => {
    const request = {
      subject: approvalOwner(ctx),
      tool: "approved_orders",
      argsFingerprint: approvalArgsFingerprint({ id: 7 }),
      requestState: "state-same",
    };
    const base = {
      ...request,
      approver: "approver@example.test",
      jti: "fixed-jti",
      now: 1_700_000_000_000,
      ttlMs: 300_000,
    };
    const hmac = await mintApprovalToken({ ...base, secret: SECRET });
    const eddsa = await mintApprovalToken({ ...base, secret: SECRET, signingKey: KEY_A });
    expect(eddsa.split(".")[1]).toBe(hmac.split(".")[0]);
  });

  it("verifies against the configured signing key and consumes the jti once", async () => {
    const policy = policyFor({ signingKey: KEY_A });
    const token = await mintEddsa();
    expect(await policy.verifyApproval(token, ctx, "approved_orders", { id: 7 })).toBe(true);
    // One-shot: the second spend is refused (same store semantics as HMAC).
    expect(await policy.verifyApproval(token, ctx, "approved_orders", { id: 7 })).toBe(false);
  });

  it("refuses a wrong tool, wrong args and an expired token", async () => {
    const policy = policyFor({ signingKey: KEY_A });
    const token = await mintEddsa();
    expect(await policy.verifyApproval(token, ctx, "other_tool", { id: 7 }, undefined, false)).toBe(false);
    expect(await policy.verifyApproval(token, ctx, "approved_orders", { id: 8 }, undefined, false)).toBe(false);
    const expired = await mintEddsa({ now: Date.now() - 600_000, requestState: "state-expired" });
    expect(
      await policy.verifyApproval(expired, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(false);
  });

  it("refuses a token signed by a different key and a tampered payload", async () => {
    const policy = policyFor({ signingKey: KEY_A });
    const foreign = await mintApprovalToken({
      subject: approvalOwner(ctx),
      tool: "approved_orders",
      argsFingerprint: approvalArgsFingerprint({ id: 7 }),
      requestState: "state-foreign",
      approver: "approver@example.test",
      secret: SECRET,
      signingKey: KEY_B,
      ttlMs: 300_000,
    });
    expect(
      await policy.verifyApproval(foreign, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(false);
    const token = await mintEddsa({ requestState: "state-tamper" });
    const [header, payload, sig] = token.split(".");
    const evil = Buffer.from(
      JSON.stringify({
        jti: "evil",
        approver: "evil@example.test",
        sub: approvalOwner(ctx),
        tool: "approved_orders",
        args: approvalArgsFingerprint({ id: 7 }),
        fp: 2,
        requestState: "state-tamper",
        iat: Date.now(),
        exp: Date.now() + 300_000,
      }),
    ).toString("base64url");
    expect(evil).not.toBe(payload);
    expect(
      await policy.verifyApproval(
        `${header}.${evil}.${sig}`,
        ctx,
        "approved_orders",
        { id: 7 },
        undefined,
        false,
      ),
    ).toBe(false);
  });

  it("enforces requireDifferentApprover on EdDSA tokens too", async () => {
    const policy = policyFor({ signingKey: KEY_A, requireDifferentApprover: true });
    const self = await mintEddsa({
      approver: approvalOwner(ctx),
      approverOwner: approvalOwner(ctx),
      requestState: "state-self-eddsa",
    });
    expect(
      await policy.verifyApproval(self, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(false);
  });
});

describe("transition: both formats verify while both are configured", () => {
  it("accepts HMAC and EdDSA tokens with secret + signingKey", async () => {
    const policy = policyFor({ secret: SECRET, signingKey: KEY_A });
    const hmac = await mintApprovalToken({
      subject: approvalOwner(ctx),
      tool: "approved_orders",
      argsFingerprint: approvalArgsFingerprint({ id: 7 }),
      requestState: "state-hmac",
      approver: "approver@example.test",
      secret: SECRET,
      ttlMs: 300_000,
    });
    const eddsa = await mintEddsa({ requestState: "state-eddsa-both" });
    expect(await policy.verifyApproval(hmac, ctx, "approved_orders", { id: 7 }, undefined, false)).toBe(true);
    expect(await policy.verifyApproval(eddsa, ctx, "approved_orders", { id: 7 }, undefined, false)).toBe(true);
  });

  it("keeps in-flight HMAC approvals redeemable after switching to a signing key", async () => {
    // The migration window of ADR 0063 / D-02: an approval requested before
    // the switch carries an HMAC token (minted with the secret only); after
    // the operator configures `signingKey`, new requests mint EdDSA while
    // the already-issued HMAC token must stay redeemable until its TTL
    // expires — as long as the secret remains configured.
    const before = policyFor({ secret: SECRET });
    const inflight = await mintApprovalToken({
      subject: approvalOwner(ctx),
      tool: "approved_orders",
      argsFingerprint: approvalArgsFingerprint({ id: 7 }),
      requestState: "state-inflight",
      approver: "approver@example.test",
      secret: SECRET,
      ttlMs: 300_000,
    });
    expect(inflight.split(".").length).toBe(2);
    expect(
      await before.verifyApproval(inflight, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(true);
    const after = policyFor({ secret: SECRET, signingKey: KEY_A });
    expect(
      await after.verifyApproval(inflight, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(true);
    // New approvals under the switched configuration mint EdDSA.
    const fresh = await mintEddsa({ requestState: "state-after-switch" });
    expect(fresh.split(".").length).toBe(3);
    expect(
      await after.verifyApproval(fresh, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(true);
  });

  it("refuses an EdDSA token when no signing key is configured", async () => {
    const policy = policyFor({ secret: SECRET });
    const token = await mintEddsa({ requestState: "state-no-key" });
    expect(
      await policy.verifyApproval(token, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(false);
  });

  it("refuses an HMAC token when no secret is configured (EdDSA only)", async () => {
    const policy = policyFor({ signingKey: KEY_A });
    const token = await mintApprovalToken({
      subject: approvalOwner(ctx),
      tool: "approved_orders",
      argsFingerprint: approvalArgsFingerprint({ id: 7 }),
      requestState: "state-hmac-only-secret",
      approver: "approver@example.test",
      secret: SECRET,
      ttlMs: 300_000,
    });
    expect(
      await policy.verifyApproval(token, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(false);
  });

  it("refuses everything when neither is configured", async () => {
    const policy = policyFor({});
    const token = await mintEddsa({ requestState: "state-none" });
    expect(
      await policy.verifyApproval(token, ctx, "approved_orders", { id: 7 }, undefined, false),
    ).toBe(false);
  });
});

describe("verifyApprovalJws envelope rules", () => {
  it("returns the payload segment for a valid token and undefined otherwise", async () => {
    const claims = JSON.stringify({ hello: "world" });
    const token = await signApprovalPayload(claims, KEY_A);
    expect(await verifyApprovalJws(token, KEY_A)).toBe(
      Buffer.from(claims).toString("base64url"),
    );
    expect(await verifyApprovalJws(token, KEY_B)).toBeUndefined();
    expect(await verifyApprovalJws(`${token}.extra`, KEY_A)).toBeUndefined();
    expect(await verifyApprovalJws("only.one", KEY_A)).toBeUndefined();
    expect(await verifyApprovalJws("garbage", KEY_A)).toBeUndefined();
    expect(await verifyApprovalJws(`${token.split(".")[0]}.aGVsbG8.${token.split(".")[2]}`, KEY_A)).toBeUndefined();
  });

  it("refuses an alg other than EdDSA before touching the key", async () => {
    // Header says HS256 — the strict header check must reject it even though
    // the signature bytes would otherwise be ignored by a naive verifier.
    const header = Buffer.from(JSON.stringify({ alg: "HS256", kid: "x" })).toString("base64url");
    expect(await verifyApprovalJws(`${header}.aGVsbG8.c2ln`, KEY_A)).toBeUndefined();
  });
});

describe("approval JWKS document", () => {
  it("is the empty key set without a signing key", async () => {
    expect(await approvalPublicJwks(undefined)).toEqual({ keys: [] });
  });

  it("publishes the active public key with kid, alg and use", async () => {
    const set = await approvalPublicJwks(KEY_A);
    expect(set.keys.length).toBe(1);
    const key = set.keys[0] as Record<string, unknown>;
    expect(key.kty).toBe("OKP");
    expect(key.crv).toBe("Ed25519");
    expect(key.alg).toBe(APPROVAL_SIGNING_ALG);
    expect(key.use).toBe("sig");
    expect(typeof key.kid).toBe("string");
    expect(typeof key.x).toBe("string");
    // No private material.
    expect(key.d).toBeUndefined();
  });

  it("rejects a non-Ed25519 key", async () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({
      format: "pem",
      type: "pkcs8",
    });
    // jose refuses the key for EdDSA before our own kty check runs — either
    // way the JWKS must fail closed rather than publish a foreign key.
    expect(approvalPublicJwks(rsa)).rejects.toThrow(/Ed25519|Invalid key type/);
  });
});
