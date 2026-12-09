// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Asymmetric approval-token signing (ADR-0045).
 *
 * Approval tokens are one-shot capabilities minted by the Gate when an
 * approval is resolved. Historically they are HMAC-signed, which means every
 * holder of `approval.secret` / `MCPGATE_APPROVAL_SECRET` can also forge
 * them. An optional Ed25519 key (`policies.approval.signingKey` or
 * `MCPGATE_APPROVAL_SIGNING_KEY`, ADR-0040 `*_FILE` pointer supported)
 * switches minting to compact JWS (`alg: EdDSA`, `kid` = RFC 7638 thumbprint)
 * with byte-identical payload claims, and the public key is published at
 * `/.well-known/atf-approval-jwks.json`. Verification branches on the token
 * shape — three segments are JWS, two are HMAC — with no fallback between the
 * two during the transition.
 */

import { createPublicKey } from "node:crypto";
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
 * `undefined` keeps the HMAC path — the default.
 */
export function resolveApprovalSigningKey(
  configPem: string | undefined,
  env: Record<string, string | undefined> = process.env,
): string | undefined {
  const pem = configPem || env.MCPGATE_APPROVAL_SIGNING_KEY;
  return pem && pem.trim() !== "" ? pem : undefined;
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
 * Sign the payload claims (the exact JSON string the HMAC token base64url-
 * encodes into its second segment) as a compact JWS with `alg: EdDSA` and the
 * key's `kid`. The JWS payload is the decoded JSON, so the JWS's second
 * segment is byte-identical to the HMAC token's payload segment.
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
 * exactly the string the HMAC path signs). Checks the protected header
 * strictly: `alg` must be exactly `EdDSA` and `kid` must match the configured
 * key — this key is the only trust input, a foreign `kid` is refused before
 * any cryptographic check (ADR-0045 §3). Claim checks run in
 * `verifyApproval` exactly as for HMAC tokens. `undefined` on any failure.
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
