// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Asymmetric approval-token signing (ADR-0045).
 *
 * Approval tokens are one-shot capabilities minted by the Gate when an
 * approval is resolved. They are compact JWS (`alg: EdDSA`, `kid` = RFC 7638
 * thumbprint) signed with an Ed25519 key (`policies.approval.signingKey` or
 * `MCPGATE_APPROVAL_SIGNING_KEY`, ADR-0040 `*_FILE` pointer supported), and the
 * public key is published at `/.well-known/atf-approval-jwks.json`.
 */

import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
  calculateJwkThumbprint,
  compactVerify,
  CompactSign,
  importPKCS8,
  importSPKI,
} from "jose";

/** Imported asymmetric key (jose 6 dropped the `KeyLike` alias). */
type ImportedKey = Awaited<ReturnType<typeof importPKCS8>>;

/** The only asymmetric algorithm approval tokens use (ADR-0045). */
export const APPROVAL_SIGNING_ALG = "EdDSA";

/**
 * The signing key material: PKCS#8 PEM from YAML
 * (`policies.approval.signingKey`) or the environment
 * (`MCPGATE_APPROVAL_SIGNING_KEY`, materialised from `*_FILE` by the loader).
 * `undefined` when none is configured.
 */
export function resolveApprovalSigningKey(
  configPem: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const pem = configPem || env.MCPGATE_APPROVAL_SIGNING_KEY;
  return pem && pem.trim() !== "" ? pem : undefined;
}

let processKey: string | undefined;

/**
 * The key approval tokens are signed and verified with: the configured one, or
 * one generated for this process. The generated key never leaves the process;
 * the production gate refuses to rely on it (a restart or a second replica
 * would refuse open approvals).
 */
export function approvalSigningKey(configPem: string | undefined): string {
  const configured = resolveApprovalSigningKey(configPem);
  if (configured !== undefined) return configured;
  processKey ??= generateKeyPairSync("ed25519")
    .privateKey.export({ format: "pem", type: "pkcs8" })
    .toString();
  return processKey;
}

interface LoadedApprovalKey {
  key: ImportedKey;
  /**
   * Public half as a verify-only key. Bun's WebCrypto refuses a private
   * CryptoKey for EdDSA verification, so `compactVerify` must never see the
   * imported private key.
   */
  verifyKey: ImportedKey;
  kid: string;
  /** Public JWK members (kty/crv/x) for the JWKS endpoint. */
  publicJwk: Record<string, string>;
}

const keyCache = new Map<string, Promise<LoadedApprovalKey>>();

/**
 * Import the PKCS#8 Ed25519 key and derive its `kid` and public JWK, cached
 * per PEM so hot-reload and per-call verification do not re-import. The
 * public members are exported through `node:crypto` — jose's `exportJWK`
 * fails on non-extractable imported keys (same recipe as the runtime's
 * transaction JWKS).
 */
export function loadApprovalSigningKey(pem: string): Promise<LoadedApprovalKey> {
  let loaded = keyCache.get(pem);
  if (loaded === undefined) {
    loaded = (async () => {
      const key = await importPKCS8(pem, APPROVAL_SIGNING_ALG);
      const publicKey = createPublicKey(pem);
      const verifyKey = await importSPKI(
        publicKey.export({ format: "pem", type: "spki" }).toString(),
        APPROVAL_SIGNING_ALG,
      );
      const exported = publicKey.export({
        format: "jwk",
      }) as Record<string, unknown>;
      const publicJwk: Record<string, string> = {};
      for (const member of ["kty", "crv", "x"]) {
        if (typeof exported[member] === "string") publicJwk[member] = exported[member];
      }
      if (publicJwk.kty !== "OKP" || publicJwk.crv !== "Ed25519") {
        throw new Error(
          "approval signing key must be an Ed25519 PKCS#8 PEM (got " +
            `${publicJwk.kty ?? "?"}/${publicJwk.crv ?? "?"})`,
        );
      }
      const kid = await calculateJwkThumbprint(
        publicJwk as Parameters<typeof calculateJwkThumbprint>[0],
      );
      return { key, verifyKey, kid, publicJwk };
    })();
    keyCache.set(pem, loaded);
  }
  return loaded;
}

/**
 * Sign the payload claims as a compact JWS with `alg: EdDSA` and the key's `kid`.
 */
export async function signApprovalPayload(
  payloadJson: string,
  pem: string,
): Promise<string> {
  const { key, kid } = await loadApprovalSigningKey(pem);
  return new CompactSign(new TextEncoder().encode(payloadJson))
    .setProtectedHeader({ alg: APPROVAL_SIGNING_ALG, kid })
    .sign(key);
}

/**
 * Verify a compact-JWS approval token's signature against the configured
 * signing key and return the verified payload segment (the base64url claims,
 * as signed). Checks the protected header
 * strictly: `alg` must be exactly `EdDSA` and `kid` must match the configured
 * key — this key is the only trust input, a foreign `kid` is refused before
 * any cryptographic check (ADR-0045 §3). Claim checks run in
 * `verifyApproval`. `undefined` on any failure.
 */
export async function verifyApprovalJws(
  token: string,
  pem: string,
): Promise<string | undefined> {
  try {
    const { verifyKey, kid } = await loadApprovalSigningKey(pem);
    const [headerSegment, payloadSegment] = token.split(".");
    if (!headerSegment || !payloadSegment) return undefined;
    const header = JSON.parse(
      Buffer.from(headerSegment, "base64url").toString("utf8"),
    ) as { alg?: unknown; kid?: unknown };
    if (header.alg !== APPROVAL_SIGNING_ALG || header.kid !== kid) return undefined;
    const { payload } = await compactVerify(token, verifyKey, {
      algorithms: [APPROVAL_SIGNING_ALG],
    });
    // The verified bytes must re-encode to the segment we return — defence
    // against a rewrapped token whose signature covers different claims.
    if (Buffer.from(payload).toString("base64url") !== payloadSegment) {
      return undefined;
    }
    return payloadSegment;
  } catch {
    return undefined;
  }
}

/**
 * The `/.well-known/atf-approval-jwks.json` document: the active signing
 * key with `kid`, `alg` and `use`, or `{"keys":[]}` when no signing key is
 * configured (verifiers poll uniformly, mirroring the runtime's transaction
 * JWKS). Throws when the configured key cannot be read — the route fails
 * closed rather than serving a partial set.
 */
export async function approvalPublicJwks(
  pem: string | undefined,
): Promise<{ keys: unknown[] }> {
  if (pem === undefined) return { keys: [] };
  const { kid, publicJwk } = await loadApprovalSigningKey(pem);
  return {
    keys: [{ ...publicJwk, kid, alg: APPROVAL_SIGNING_ALG, use: "sig", ext: true }],
  };
}
