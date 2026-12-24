// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Asymmetric transaction tokens end to end (ADR 0063): the Runtime
 * issues an EdDSA transaction token (the default once a signing key is
 * configured), publishes the public key on
 * `/.well-known/atf-transaction-jwks.json`, and both verifiers — the Gate
 * (`MCPGATE_TRANSACTION_JWKS_URI`) and Search (`TRANSACTION_JWKS_URI`) —
 * accept it through that JWKS without ever holding a shared secret.
 *
 * The migration window matters as much as the target state: while a verifier
 * is configured with both a secret and a JWKS URI it must accept HS256 and
 * EdDSA side by side, and an EdDSA-only verifier must reject HS256 tokens.
 *
 * Real issuer, real JWKS route over a loopback HTTP server, real verifiers.
 * In-memory ledgers only; key material is generated per run.
 */

import { describe, expect, test } from "bun:test";
import { createHmac, generateKeyPairSync } from "node:crypto";
import { createTransactionJwksRouter } from "../../apps/runtime/src/routes/transaction-jwks.ts";
import { TransactionTokenIssuer } from "../../apps/runtime/src/transaction/token.ts";
import {
  MemoryInvocationLedger,
  TransactionFabric,
} from "../../apps/gate/src/transaction/fabric.ts";
import {
  isTransactionError,
  verifyTransactionToken,
  type TransactionConfig,
} from "../../apps/search/src/transaction-context.ts";

const ISSUER = "aiperator";
const AUDIENCE = "agent-transaction-fabric";
const HS256_SECRET = "integration-test-hs256-secret-0123456789abcdef";

const { privateKey } = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

/** Serve the Runtime's transaction JWKS route for the EdDSA key. */
function serveRuntimeJwks(): { url: string; stop: () => void } {
  const app = createTransactionJwksRouter({
    env: { TRANSACTION_SIGNING_KEY: privateKey },
  });
  const server = Bun.serve({ fetch: app.fetch, port: 0 });
  return {
    url: `http://127.0.0.1:${server.port}/.well-known/atf-transaction-jwks.json`,
    stop: () => server.stop(),
  };
}

function issueEnvelope(
  issuer: Pick<TransactionTokenIssuer, "issue">,
  invocationId: string,
): Promise<string> {
  return issuer.issue({
    executionId: "execution-eddsa-e2e",
    invocationId,
    userId: "user-1",
    scopes: ["tool:read"],
    groups: ["operators"],
    budget: { maxToolCalls: 2 },
    delegationChain: [],
    trace: { traceId: "trace-eddsa-e2e", deadlineAt: Date.now() + 30_000 },
  });
}

const eddsaIssuer = new TransactionTokenIssuer({
  issuer: ISSUER,
  audience: AUDIENCE,
  signingKeyPem: privateKey,
});
/** A foreign issuer with a shared secret; the Runtime itself no longer signs HS256. */
const hs256Issuer: Pick<TransactionTokenIssuer, "issue"> = {
  issue: async (input) => {
    const iat = Math.floor(Date.now() / 1000);
    const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
    const body = `${encode({ alg: "HS256", typ: "at+jwt" })}.${encode({
      ...input,
      version: "v1",
      iss: ISSUER,
      aud: AUDIENCE,
      iat,
      exp: iat + 60,
      jti: crypto.randomUUID(),
    })}`;
    return `${body}.${createHmac("sha256", HS256_SECRET).update(body).digest("base64url")}`;
  },
};

const okResult = { content: [{ type: "text" as const, text: "done" }] };

describe("EdDSA transaction tokens across Runtime, Gate and Search", () => {
  test("Runtime publishes the EdDSA public key the verifiers resolve", async () => {
    const { url, stop } = serveRuntimeJwks();
    try {
      const res = await fetch(url);
      expect(res.status).toBe(200);
      const set = (await res.json()) as {
        keys: Array<Record<string, unknown>>;
      };
      expect(set.keys).toHaveLength(1);
      const [jwk] = set.keys;
      expect(jwk).toMatchObject({ kty: "OKP", crv: "Ed25519", alg: "EdDSA", use: "sig" });
      expect(jwk).not.toHaveProperty("d");
      expect(typeof jwk?.kid).toBe("string");
    } finally {
      stop();
    }
  });

  test("Gate (JWKS only) executes a Runtime-issued EdDSA token", async () => {
    const { url, stop } = serveRuntimeJwks();
    try {
      const fabric = new TransactionFabric(
        {
          enforcement: "required",
          jwksUri: url,
          issuer: ISSUER,
          audience: AUDIENCE,
          clockToleranceSec: 5,
          maxTtlSec: 3_600,
        },
        new MemoryInvocationLedger(),
      );
      const token = await issueEnvelope(eddsaIssuer, "invocation-gate-eddsa");
      let ran = false;
      const result = await fabric.execute({
        token,
        tool: "vectorsearch",
        args: { query: "eddsa" },
        requiredScopes: ["tool:read"],
        run: async () => {
          ran = true;
          return okResult;
        },
      });
      expect(result.isError).toBeUndefined();
      expect(ran).toBe(true);
    } finally {
      stop();
    }
  });

  test("Gate (JWKS only) rejects an HS256 token — no secret to fall back to", async () => {
    const { url, stop } = serveRuntimeJwks();
    try {
      const fabric = new TransactionFabric(
        {
          enforcement: "required",
          jwksUri: url,
          issuer: ISSUER,
          audience: AUDIENCE,
          clockToleranceSec: 5,
          maxTtlSec: 3_600,
        },
        new MemoryInvocationLedger(),
      );
      const token = await issueEnvelope(hs256Issuer, "invocation-gate-hs256");
      let ran = false;
      const result = await fabric.execute({
        token,
        tool: "vectorsearch",
        args: { query: "hs256" },
        requiredScopes: ["tool:read"],
        run: async () => {
          ran = true;
          return okResult;
        },
      });
      expect(result.isError).toBe(true);
      expect(result.content[0]?.text).toContain("'HS256' is not allowed");
      expect(
        (result.structuredContent as { error: { code: string } }).error.code,
      ).toBe("TRANSACTION_TOKEN_INVALID");
      expect(ran).toBe(false);
    } finally {
      stop();
    }
  });

  test("Gate with secret AND JWKS accepts both algorithms during the migration", async () => {
    const { url, stop } = serveRuntimeJwks();
    try {
      const fabric = new TransactionFabric(
        {
          enforcement: "required",
          secret: HS256_SECRET,
          jwksUri: url,
          issuer: ISSUER,
          audience: AUDIENCE,
          clockToleranceSec: 5,
          maxTtlSec: 3_600,
        },
        new MemoryInvocationLedger(),
      );
      expect(fabric.capabilityDocument().signingAlgorithms).toEqual(
        expect.arrayContaining(["HS256", "EdDSA"]),
      );
      for (const [issuer, invocationId] of [
        [hs256Issuer, "invocation-dual-hs256"],
        [eddsaIssuer, "invocation-dual-eddsa"],
      ] as const) {
        const token = await issueEnvelope(issuer, invocationId);
        const result = await fabric.execute({
          token,
          tool: "vectorsearch",
          args: { query: "dual" },
          requiredScopes: ["tool:read"],
          run: async () => okResult,
        });
        expect(result.isError).toBeUndefined();
      }
    } finally {
      stop();
    }
  });

  test("Search verifies the Runtime-issued EdDSA token via TRANSACTION_JWKS_URI", async () => {
    const { url, stop } = serveRuntimeJwks();
    try {
      // Mirrors apps/search/src/index.ts: the configured JWKS URI becomes a
      // remote key resolver for the asymmetric algorithms.
      const config: TransactionConfig = {
        enforcement: "required",
        secret: null,
        issuer: ISSUER,
        audience: AUDIENCE,
        clockToleranceSeconds: 5,
        maxTtlSeconds: 3_600,
        algorithms: ["EdDSA"],
        jwks: async () => {
          const res = await fetch(url);
          const set = (await res.json()) as {
            keys: Array<Record<string, string>>;
          };
          return crypto.subtle.importKey(
            "jwk",
            set.keys[0] as JsonWebKey,
            { name: "Ed25519" },
            true,
            ["verify"],
          );
        },
      };
      const token = await issueEnvelope(eddsaIssuer, "invocation-search-eddsa");
      const context = await verifyTransactionToken(
        token,
        config,
        { userId: "user-1", userGroups: ["operators"], source: "jwt" as const },
      );
      expect(context.legacy).toBe(false);
      expect(context.envelope?.invocationId).toBe("invocation-search-eddsa");
      expect(context.envelope?.userId).toBe("user-1");
    } finally {
      stop();
    }
  });

  test("Search rejects a tampered EdDSA token and an HS256 token", async () => {
    const { url, stop } = serveRuntimeJwks();
    try {
      const config: TransactionConfig = {
        enforcement: "required",
        secret: null,
        issuer: ISSUER,
        audience: AUDIENCE,
        clockToleranceSeconds: 5,
        maxTtlSeconds: 3_600,
        algorithms: ["EdDSA"],
        jwks: async () => {
          const res = await fetch(url);
          const set = (await res.json()) as {
            keys: Array<Record<string, string>>;
          };
          return crypto.subtle.importKey(
            "jwk",
            set.keys[0] as JsonWebKey,
            { name: "Ed25519" },
            true,
            ["verify"],
          );
        },
      };
      const principal = {
        userId: "user-1",
        userGroups: ["operators"],
        source: "jwt" as const,
      };
      const token = await issueEnvelope(eddsaIssuer, "invocation-search-tamper");
      // The last four characters belong to the base64url signature segment.
      const tampered = `${token.slice(0, -4)}AAAA`;
      const tamperedError = await verifyTransactionToken(
        tampered,
        config,
        principal,
      ).catch((error: unknown) => error);
      expect(isTransactionError(tamperedError)).toBe(true);
      expect((tamperedError as { status: number }).status).toBe(401);

      const hs256Token = await issueEnvelope(
        hs256Issuer,
        "invocation-search-hs256",
      );
      const hs256Error = await verifyTransactionToken(
        hs256Token,
        config,
        principal,
      ).catch((error: unknown) => error);
      expect(isTransactionError(hs256Error)).toBe(true);
      expect((hs256Error as { status: number }).status).toBe(401);
    } finally {
      stop();
    }
  });
});
