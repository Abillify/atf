// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Sender-constrained transaction tokens end to end (ADR 0070 (c)):
 * the Runtime mints tokens under each explicit `TRANSACTION_TOKEN_BINDING`
 * mode — `none`, `mtls` and `dpop` — and both verifiers, the Gate and Search,
 * accept exactly what the mode promises: the mTLS token only from a
 * connection presenting the bound certificate, the DPoP token only with a
 * matching per-request proof, and the unbound token only while the verifier
 * does not require a binding.
 *
 * The contract side matters as much as the crypto: every minted envelope —
 * with or without `cnf` — must satisfy the consumer contract, and a pre-1.2.0
 * envelope without `cnf` must keep parsing after the minor bump.
 *
 * Real issuer from the real environment parser, real JWKS route over
 * loopback HTTP, real verifiers. In-memory ledgers and caches only; key
 * material is generated per run.
 */

import { describe, expect, test } from "bun:test";
import { createPublicKey, generateKeyPairSync, X509Certificate } from "node:crypto";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseTransactionEnvelopeConsumer } from "@atf/contract-adapter";
import {
  certificateThumbprintS256,
  createMemoryDpopReplayCache,
  runWithDpopRequest,
  runWithPeerCertificate,
  type PeerIdentitySocket,
} from "@atf/security-kit";
import { createTransactionJwksRouter } from "../../apps/runtime/src/routes/transaction-jwks.ts";
import {
  getProcessDpopHolder,
  resetProcessDpopHolder,
} from "../../apps/runtime/src/transaction/dpop.ts";
import {
  TransactionTokenIssuer,
  transactionTokenConfigFromEnv,
  type UnsignedTransactionEnvelope,
} from "../../apps/runtime/src/transaction/token.ts";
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
const DPOP_URL = "http://gate.invalid/mcp";

const { privateKey } = generateKeyPairSync("ed25519", {
  privateKeyEncoding: { type: "pkcs8", format: "pem" },
  publicKeyEncoding: { type: "spki", format: "pem" },
});

// Self-signed test certificate (CN=atf-t07-test, public material only) —
// the same fixture the runtime unit tests bind against.
const CLIENT_CERT_PEM = `-----BEGIN CERTIFICATE-----
MIIC7jCCAdagAwIBAgIUKwT/kFGpp9+DykaZol5MZA+CznYwDQYJKoZIhvcNAQEL
BQAwFzEVMBMGA1UEAwwMYXRmLXQwNy10ZXN0MB4XDTI2MTIxNDA0NTg0OVoXDTM2
MTIxMTA0NTg0OVowFzEVMBMGA1UEAwwMYXRmLXQwNy10ZXN0MIIBIjANBgkqhkiG
9w0BAQEFAAOCAQ8AMIIBCgKCAQEAwizvBZfllm0l92scmJxs/DVs8qJMzpTMjcn+
HQDlk9CWihJR9pd4gpFxzdHSlc22Oywcbm7hoJIFf1AAPebDO/84zVY6SZ+Td0t5
jAju/yfh8dW7lJqZrIdik2jU2fzmaJfzrQskFb4VNE4dm5VzxUMwl8Jv4/L2jfkx
1R5Cxe6kbN6luZodz6a+PiTlbo5AVVDoaLy2DJgCizMTTfyAQiTKW25X9V1RcDZ1
jmttKICsvqYNPGsN3hvM9gu1N6yAFHve2pPbIX6sBp0YSjwYKqqi3O97bs7D31FK
LTiJi0aSFA5a8c9Spqp0IJw3IOAGtXpNL7bWHn0nLQTnaP+v0wIDAQABozIwMDAd
BgNVHQ4EFgQU3D8qn6Ip4NmZMNAAWwh1TYnjZsEwDwYDVR0TAQH/BAUwAwEB/zAN
BgkqhkiG9w0BAQsFAAOCAQEAOshZZq/iMQaJzdGIPby7q5FSrpkxUZaH820/5CQv
ubxXTPBzyTmJ0+jFSigBU3RFYDIwgJ0kyUzytQGBH8Ra1s6Lv2ufqSOSHaXzfYJf
4XE/O70vMXJXfOEUD5z09UK0PMCYsdlgiDBGalS//g1RLbMdMkCGanOKmIbFfeD4
p2VzFsj8+EPdh5YjjxBENPP0/jj1FFhogvTnJruIqujyWIL3ZqS59+xhrA3KO97K
Hh3XuN0Fx3mEHpSjxa+bMDr4PJugQSKHuMftVfn/gPBcioK/JOiQZZpeGe4Bqjwe
rGzxxxUHu9uvWk2utbKJp8YZcqO2VLGF1+BQPCAfHLakpg==
-----END CERTIFICATE-----
`;

function clientCertFile(): string {
  const dir = mkdtempSync(join(tmpdir(), "atf-t11-binding-"));
  const file = join(dir, "client.pem");
  writeFileSync(file, CLIENT_CERT_PEM, "utf8");
  return file;
}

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

/** Fake connection presenting `pem` as its peer certificate (composite shape). */
function socketPresenting(pem: string): PeerIdentitySocket {
  return {
    getPeerX509Certificate: () => ({ raw: new X509Certificate(pem).raw }),
  };
}

/** The envelope claims a JWT carries, without verifying it (verification is
 * the verifier's job under test; this only feeds the contract schemas). */
function decodePayload(jwt: string): Record<string, unknown> {
  const [, payload] = jwt.split(".");
  if (!payload) throw new Error(`not a JWT: ${jwt.slice(0, 12)}...`);
  return JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
}

const issueInput: UnsignedTransactionEnvelope = {
  executionId: "execution-binding-e2e",
  invocationId: "invocation-binding-e2e",
  userId: "user-1",
  scopes: ["tool:read"],
  groups: ["operators"],
  budget: { maxToolCalls: 2 },
  delegationChain: [],
  trace: { traceId: "trace-binding-e2e", deadlineAt: Date.now() + 30_000 },
};

function issueFromEnv(env: Record<string, string>): Promise<string> {
  const config = transactionTokenConfigFromEnv(env);
  if (config === undefined) throw new Error("expected a transaction token config");
  return new TransactionTokenIssuer(config).issue(issueInput);
}

const gateBase = {
  enforcement: "required" as const,
  issuer: ISSUER,
  audience: AUDIENCE,
  clockToleranceSec: 5,
  maxTtlSec: 3_600,
};

const searchBase: Omit<TransactionConfig, "secret" | "algorithms"> = {
  enforcement: "required",
  issuer: ISSUER,
  audience: AUDIENCE,
  clockToleranceSeconds: 5,
  maxTtlSeconds: 3_600,
};

const principal = {
  userId: "user-1",
  userGroups: ["operators"],
  source: "jwt" as const,
};

const okResult = { content: [{ type: "text" as const, text: "done" }] };

function runGate(
  fabric: TransactionFabric,
  token: string,
  run = async () => okResult,
) {
  return fabric.execute({
    token,
    tool: "vectorsearch",
    args: { query: "binding" },
    requiredScopes: ["tool:read"],
    run,
  });
}

describe("TRANSACTION_TOKEN_BINDING across Runtime, Gate and Search", () => {
  test("none: plain bearer token, contract-valid, refused once binding is required", async () => {
    const token = await issueFromEnv({
      TRANSACTION_SIGNING_KEY: privateKey,
      AGENT_TRANSACTION_ISSUER: ISSUER,
      AGENT_TRANSACTION_AUDIENCE: AUDIENCE,
      TRANSACTION_TOKEN_BINDING: "none",
    });
    const envelope = decodePayload(token);
    expect(envelope.cnf).toBeUndefined();
    expect(parseTransactionEnvelopeConsumer(envelope).ok).toBe(true);

    const { url, stop } = serveRuntimeJwks();
    try {
      const fabric = new TransactionFabric(
        { ...gateBase, jwksUri: url, requireBinding: true },
        new MemoryInvocationLedger(),
      );
      const denied = await runGate(fabric, token);
      expect(denied.structuredContent).toMatchObject({
        error: { code: "TRANSACTION_TOKEN_INVALID" },
      });
      expect(JSON.stringify(denied)).toContain("no sender constraint");

      // Without the switch the unbound token keeps working on both verifiers.
      const permissive = new TransactionFabric(
        { ...gateBase, jwksUri: url },
        new MemoryInvocationLedger(),
      );
      expect((await runGate(permissive, token)).isError).toBeFalsy();
      const context = await verifyTransactionToken(token, {
        ...searchBase,
        secret: null,
        algorithms: ["EdDSA"],
        jwks: async () => createPublicKey(privateKey),
      }, principal);
      expect(context.legacy).toBe(false);
      let refused: unknown;
      try {
        await verifyTransactionToken(token, {
          ...searchBase,
          secret: null,
          algorithms: ["EdDSA"],
          jwks: async () => createPublicKey(privateKey),
          requireBinding: true,
        }, principal);
      } catch (err) {
        refused = err;
      }
      expect(isTransactionError(refused)).toBe(true);
    } finally {
      stop();
    }
  });

  test("mtls: x5t#S256 token verifies only against the bound certificate", async () => {
    const certFile = clientCertFile();
    const token = await issueFromEnv({
      TRANSACTION_SIGNING_KEY: privateKey,
      AGENT_TRANSACTION_ISSUER: ISSUER,
      AGENT_TRANSACTION_AUDIENCE: AUDIENCE,
      TRANSACTION_TOKEN_BINDING: "mtls",
      TLS_CLIENT_CERT_FILE: certFile,
    });
    const envelope = decodePayload(token);
    expect(envelope.cnf).toEqual({ "x5t#S256": certificateThumbprintS256(CLIENT_CERT_PEM) });
    expect(parseTransactionEnvelopeConsumer(envelope).ok).toBe(true);

    const { url, stop } = serveRuntimeJwks();
    try {
      const fabric = new TransactionFabric(
        { ...gateBase, jwksUri: url, requireBinding: true },
        new MemoryInvocationLedger(),
      );
      const accepted = await runWithPeerCertificate(socketPresenting(CLIENT_CERT_PEM), () =>
        runGate(fabric, token),
      );
      expect(accepted.isError).toBeFalsy();
      // A connection presenting no certificate (or another one) is not the holder.
      const bare = await runGate(fabric, token);
      expect(bare.structuredContent).toMatchObject({
        error: { code: "TRANSACTION_TOKEN_INVALID" },
      });

      const searchConfig: TransactionConfig = {
        ...searchBase,
        secret: null,
        algorithms: ["EdDSA"],
        requireBinding: true,
        jwks: async () => {
          const res = await fetch(url);
          const set = (await res.json()) as { keys: Array<Record<string, string>> };
          return crypto.subtle.importKey(
            "jwk",
            set.keys[0] as JsonWebKey,
            { name: "Ed25519" },
            true,
            ["verify"],
          );
        },
      };
      const context = await runWithPeerCertificate(socketPresenting(CLIENT_CERT_PEM), () =>
        verifyTransactionToken(token, searchConfig, principal),
      );
      expect(context.envelope?.invocationId).toBe("invocation-binding-e2e");
      // A connection without the bound certificate is not the holder. The
      // rejection must be observed before the JWKS server stops, so it is
      // awaited here rather than through a matcher helper.
      let refused: unknown;
      try {
        await verifyTransactionToken(token, searchConfig, principal);
      } catch (err) {
        refused = err;
      }
      expect(isTransactionError(refused)).toBe(true);
    } finally {
      stop();
    }
  });

  test("dpop: jkt token verifies only with a matching per-request proof", async () => {
    resetProcessDpopHolder();
    try {
      const env = {
        TRANSACTION_SIGNING_KEY: privateKey,
        AGENT_TRANSACTION_ISSUER: ISSUER,
        AGENT_TRANSACTION_AUDIENCE: AUDIENCE,
        TRANSACTION_TOKEN_BINDING: "dpop",
      };
      const token = await issueFromEnv(env);
      const holder = getProcessDpopHolder(env);
      if (holder === undefined) throw new Error("expected the process DPoP holder");
      const envelope = decodePayload(token);
      expect(envelope.cnf).toEqual({ jkt: await holder.jkt });
      expect(parseTransactionEnvelopeConsumer(envelope).ok).toBe(true);

      const { url, stop } = serveRuntimeJwks();
      try {
        const fabric = new TransactionFabric(
          {
            ...gateBase,
            jwksUri: url,
            requireBinding: true,
            dpopReplayCache: createMemoryDpopReplayCache(),
          },
          new MemoryInvocationLedger(),
        );
        const proof = await holder.proof({ htm: "POST", htu: DPOP_URL, accessToken: token });
        const accepted = await runWithDpopRequest(
          { header: proof, method: "POST", url: DPOP_URL },
          () => runGate(fabric, token),
        );
        expect(accepted.isError).toBeFalsy();
        // Without the proof the bound token is refused (fail closed).
        const bare = await runGate(fabric, token);
        expect(bare.structuredContent).toMatchObject({
          error: { code: "TRANSACTION_TOKEN_INVALID" },
        });

        const searchConfig: TransactionConfig = {
          ...searchBase,
          secret: null,
          algorithms: ["EdDSA"],
          requireBinding: true,
          dpopReplayCache: createMemoryDpopReplayCache(),
          jwks: async () => {
            const res = await fetch(url);
            const set = (await res.json()) as { keys: Array<Record<string, string>> };
            return crypto.subtle.importKey(
              "jwk",
              set.keys[0] as JsonWebKey,
              { name: "Ed25519" },
              true,
              ["verify"],
            );
          },
        };
        const searchProof = await holder.proof({
          htm: "POST",
          htu: DPOP_URL,
          accessToken: token,
        });
        const context = await runWithDpopRequest(
          { header: searchProof, method: "POST", url: DPOP_URL },
          () => verifyTransactionToken(token, searchConfig, principal),
        );
        expect(context.envelope?.invocationId).toBe("invocation-binding-e2e");
      } finally {
        stop();
      }
    } finally {
      resetProcessDpopHolder();
    }
  });

  test("the 1.2.0 contract still accepts pre-bump envelopes without cnf", () => {
    // Minor bump: `cnf` is additive, so a consumer on the new
    // contract keeps accepting envelopes a 1.1.0 producer minted.
    const now = Math.floor(Date.now() / 1000);
    const legacyEnvelope = {
      version: "v1",
      iss: ISSUER,
      aud: AUDIENCE,
      iat: now,
      exp: now + 60,
      jti: "legacy-jti",
      executionId: "execution-legacy",
      invocationId: "invocation-legacy",
      scopes: [],
      groups: [],
      budget: {},
      delegationChain: [],
      trace: {},
    };
    expect(parseTransactionEnvelopeConsumer(legacyEnvelope).ok).toBe(true);
    expect(
      parseTransactionEnvelopeConsumer({
        ...legacyEnvelope,
        cnf: { "x5t#S256": "thumb", jkt: "thumb" },
      }).ok,
    ).toBe(true);
  });
});
