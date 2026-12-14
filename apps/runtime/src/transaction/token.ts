// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { readFileSync } from "node:fs";
import { createPublicKey } from "node:crypto";
import { certificateThumbprintS256 } from "@atf/security-kit";
import {
  getProcessDpopHolder,
  transactionTokenBindingMode,
  type TransactionTokenBindingMode,
} from "./dpop.js";
import {
  calculateJwkThumbprint,
  importPKCS8,
  importSPKI,
  jwtVerify,
  SignJWT,
} from "jose";

/** Imported asymmetric key (jose 6 dropped the `KeyLike` alias). */
type ImportedKey = Awaited<ReturnType<typeof importPKCS8>>;
import { TransactionEnvelopeV1Schema } from "@atf/transaction-contract";
import { TRANSACTION_PROTOCOL_VERSION } from "./types.js";
import type { EnforcementMode, TransactionEnvelope } from "./types.js";

const DEFAULT_TTL_SECONDS = 60;
const MAX_TTL_SECONDS = 300;

/**
 * Transaction-token signing algorithms (Req 7.11). HS256 stays configurable
 * for backward compatibility; ES256 and EdDSA are the asymmetric options so
 * verifiers (the Gate) only need the public JWKS, never the signing secret.
 */
export type TransactionSigningAlg = "HS256" | "ES256" | "EdDSA";
const TRANSACTION_SIGNING_ALGS: readonly TransactionSigningAlg[] = [
  "HS256",
  "ES256",
  "EdDSA",
];

export function isTransactionSigningAlg(
  value: string,
): value is TransactionSigningAlg {
  return (TRANSACTION_SIGNING_ALGS as readonly string[]).includes(value);
}

export interface TransactionTokenConfig {
  issuer: string;
  audience: string;
  /** HMAC secret — required for HS256, unused for asymmetric algorithms. */
  secret?: string;
  /**
   * Signing algorithm; defaults to EdDSA when a signing key is configured,
   * HS256 for the legacy secret-only configuration (ADR 0063).
   */
  alg?: TransactionSigningAlg;
  /** PKCS8 PEM private key — required for ES256/EdDSA (TRANSACTION_SIGNING_KEY). */
  signingKeyPem?: string;
  ttlSeconds?: number;
  enforcement?: EnforcementMode;
  /**
   * PEM file of the mTLS client certificate the Runtime presents outbound
   * (`TLS_CLIENT_CERT_FILE`, WS16-T04). When set, every issued token carries
   * `cnf: { "x5t#S256": <thumbprint> }` so verifiers can bind the token to
   * the certificate they actually see on the connection (ADR 0070 (c),
   * RFC 8705). Unset keeps plain bearer tokens.
   */
  clientCertFile?: string;
  /**
   * RFC 7638 thumbprint (`jkt`) of the process-local DPoP key pair
   * (ADR 0070 (c), RFC 9449, WS16-T08). When set — and no mTLS binding
   * applies — every issued token carries `cnf: { jkt: ... }` and outbound
   * requests prove possession with a `DPoP` header. Supplied by
   * `transactionTokenConfigFromEnv` from the process singleton holder.
   */
  dpopJkt?: Promise<string>;
  /**
   * Explicit sender-constraint mode (`TRANSACTION_TOKEN_BINDING`, WS16-T10).
   * `none` issues plain bearer tokens, `mtls` requires `clientCertFile`,
   * `dpop` binds via `dpopJkt` even when a client certificate is configured.
   * Unset keeps the implicit precedence: mTLS wins, DPoP otherwise.
   */
  bindingMode?: TransactionTokenBindingMode;
}
export type UnsignedTransactionEnvelope = Omit<TransactionEnvelope, "version" | "iss" | "aud" | "iat" | "exp" | "jti"> & { jti?: string };

function key(secret: string): Uint8Array { return new TextEncoder().encode(secret); }
function ttl(value = DEFAULT_TTL_SECONDS): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TTL_SECONDS) throw new Error(`Transaction token TTL must be between 1 and ${MAX_TTL_SECONDS} seconds`);
  return value;
}

/**
 * Resolve the configured algorithm. Without an explicit `alg`, a configured
 * PKCS8 signing key selects EdDSA (ADR 0063); HS256 remains the fallback only
 * for the legacy secret-only configuration.
 */
function algOf(config: {
  alg?: TransactionSigningAlg;
  signingKeyPem?: string;
}): TransactionSigningAlg {
  return config.alg ?? (config.signingKeyPem ? "EdDSA" : "HS256");
}

/** Import a PKCS8 PEM private key for the given asymmetric algorithm. */
async function importSigningKey(
  pem: string,
  alg: TransactionSigningAlg,
): Promise<ImportedKey> {
  try {
    return await importPKCS8(pem, alg);
  } catch (cause) {
    throw new Error(
      `Transaction signing key could not be imported as a PKCS8 PEM key for ${alg}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/**
 * Import the verification (public) key for a PKCS8 PEM private key. Bun's
 * jose rejects private CryptoKeys for verification ("must be of type
 * public"), so the SPKI public key is derived via node:crypto first.
 */
async function importVerificationKey(
  pem: string,
  alg: TransactionSigningAlg,
): Promise<ImportedKey> {
  let spkiPem: string;
  try {
    spkiPem = createPublicKey(pem).export({
      type: "spki",
      format: "pem",
    }) as string;
  } catch (cause) {
    throw new Error(
      `Transaction signing key could not be read as a PKCS8 PEM key for ${alg}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
  try {
    return await importSPKI(spkiPem, alg);
  } catch (cause) {
    throw new Error(
      `Transaction verification key could not be imported for ${alg}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}

/**
 * JWK members that may be published. Private/secret scalar (`d`), symmetric
 * key material (`k`), and CRT exponents (`p`,`q`,`dp`,`dq`,`qi`) are never
 * part of this whitelist.
 */
const PUBLIC_JWK_MEMBERS = ["kty", "crv", "x", "y", "n", "e"] as const;

/**
 * Derive the public JWK and its JWK-thumbprint `kid` from a PKCS8 PEM private
 * key. jose's `exportJWK` is NOT usable here: Bun's WebCrypto `importPKCS8`
 * returns a non-extractable CryptoKey, so the public members are read through
 * node:crypto instead — which structurally only ever exposes public material.
 */
export async function transactionPublicJwk(
  pem: string,
  alg: TransactionSigningAlg,
): Promise<{ jwk: Record<string, unknown>; kid: string }> {
  if (alg === "HS256") {
    throw new Error("HS256 has no public JWK — only ES256/EdDSA publish one");
  }
  try {
    const exported = createPublicKey(pem).export({
      format: "jwk",
    }) as Record<string, unknown>;
    const jwk: Record<string, unknown> = {};
    for (const member of PUBLIC_JWK_MEMBERS) {
      if (typeof exported[member] === "string") jwk[member] = exported[member];
    }
    const kid = await calculateJwkThumbprint(
      jwk as Parameters<typeof calculateJwkThumbprint>[0],
    );
    return { jwk, kid };
  } catch (cause) {
    throw new Error(
      `Transaction signing key could not be read as a PKCS8 PEM key for ${alg}: ${cause instanceof Error ? cause.message : String(cause)}`,
    );
  }
}
export class TransactionTokenIssuer {
  readonly enforcement: EnforcementMode;
  readonly alg: TransactionSigningAlg;
  /**
   * `x5t#S256` of the outbound mTLS client certificate, computed once so a
   * broken file fails at construction (ADR 0070 (c), WS16-T07).
   */
  readonly bindingThumbprintS256: string | undefined;
  private imported: Promise<{ key: ImportedKey; kid: string }> | undefined;
  constructor(
    private readonly config: TransactionTokenConfig,
    private readonly now = () => Date.now(),
  ) {
    this.alg = algOf(config);
    if (this.alg === "HS256") {
      if ((config.secret ?? "").length < 32)
        throw new Error(
          "Transaction signing secret must contain at least 32 characters",
        );
    } else if ((config.signingKeyPem ?? "").trim().length === 0) {
      throw new Error(
        `Transaction signing key (PKCS8 PEM, TRANSACTION_SIGNING_KEY) is required when TRANSACTION_SIGNING_ALG=${this.alg}`,
      );
    }
    this.enforcement = config.enforcement ?? "optional";
    ttl(config.ttlSeconds);
    // Explicit binding mode (WS16-T10): `mtls` is a promise the token layer
    // must be able to keep, so a missing certificate fails at construction;
    // `none` never stamps a binding, even when a certificate is configured
    // (it still secures the connection through the config layer).
    if (config.bindingMode === "mtls" && config.clientCertFile === undefined) {
      throw new Error(
        "TRANSACTION_TOKEN_BINDING=mtls requires an outbound client certificate (TLS_CLIENT_CERT_FILE)",
      );
    }
    if (
      config.clientCertFile !== undefined &&
      config.bindingMode !== "none" &&
      config.bindingMode !== "dpop"
    ) {
      let pem: string;
      try {
        pem = readFileSync(config.clientCertFile, "utf8");
      } catch (cause) {
        throw new Error(
          `Transaction token binding could not read TLS_CLIENT_CERT_FILE (${config.clientCertFile}): ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
      try {
        this.bindingThumbprintS256 = certificateThumbprintS256(pem);
      } catch (cause) {
        throw new Error(
          `TLS_CLIENT_CERT_FILE (${config.clientCertFile}) is not a readable X.509 PEM certificate: ${cause instanceof Error ? cause.message : String(cause)}`,
        );
      }
    }
  }
  /** Import the asymmetric key once and derive its JWK thumbprint as `kid`. */
  private asymmetricKey(): Promise<{ key: ImportedKey; kid: string }> {
    this.imported ??= (async () => {
      const pem = this.config.signingKeyPem ?? "";
      const signingKey = await importSigningKey(pem, this.alg);
      const { kid } = await transactionPublicJwk(pem, this.alg);
      return { key: signingKey, kid };
    })();
    return this.imported;
  }
  async issue(input: UnsignedTransactionEnvelope): Promise<string> {
    const issuedAt = Math.floor(this.now() / 1000);
    // Sender constraint (ADR 0070 (c), WS16-T10): an explicit
    // `TRANSACTION_TOKEN_BINDING` decides — `none` stamps nothing, `dpop`
    // binds via `jkt` even with a client certificate on the wire. Without
    // the switch, mTLS wins over DPoP. An explicit `cnf` on the input wins
    // over all of it. Verifiers compare the thumbprint against what they
    // actually see on the connection (RFC 8705) or against the DPoP proof
    // presented with the token (RFC 9449); a stolen token stays useless
    // without the certificate or the (ephemeral) DPoP key.
    const jktCnf =
      this.config.dpopJkt !== undefined
        ? { jkt: await this.config.dpopJkt }
        : undefined;
    const defaultCnf =
      this.config.bindingMode === "none"
        ? undefined
        : this.config.bindingMode === "dpop"
          ? jktCnf
          : this.bindingThumbprintS256 !== undefined
            ? { "x5t#S256": this.bindingThumbprintS256 }
            : jktCnf;
    const builder = new SignJWT({
      ...input,
      ...(defaultCnf !== undefined && input.cnf === undefined
        ? { cnf: defaultCnf }
        : {}),
      version: TRANSACTION_PROTOCOL_VERSION,
    })
      .setIssuer(this.config.issuer)
      .setAudience(this.config.audience)
      .setIssuedAt(issuedAt)
      .setExpirationTime(issuedAt + ttl(this.config.ttlSeconds))
      .setJti(input.jti ?? crypto.randomUUID());
    if (this.alg === "HS256") {
      return builder
        .setProtectedHeader({ alg: "HS256", typ: "at+jwt" })
        .sign(key(this.config.secret ?? ""));
    }
    const { key: signingKey, kid } = await this.asymmetricKey();
    return builder
      .setProtectedHeader({ alg: this.alg, typ: "at+jwt", kid })
      .sign(signingKey);
  }
}
export class TransactionTokenValidator {
  private imported: Promise<ImportedKey> | undefined;
  constructor(
    private readonly config: TransactionTokenConfig,
    private readonly now = () => Date.now(),
  ) {}
  private asymmetricKey(): Promise<ImportedKey> {
    // Verification uses the derived PUBLIC key — Bun's jose refuses private
    // CryptoKey instances when verifying ES256/EdDSA signatures.
    this.imported ??= importVerificationKey(
      this.config.signingKeyPem ?? "",
      algOf(this.config),
    );
    return this.imported;
  }
  async validate(
    token: string | undefined,
  ): Promise<TransactionEnvelope | undefined> {
    const mode = this.config.enforcement ?? "optional";
    if (!token) {
      if (mode === "required") throw new Error("Transaction token is required");
      return undefined;
    }
    if (mode === "off") return undefined;
    const alg = algOf(this.config);
    const verifyKey =
      alg === "HS256"
        ? key(this.config.secret ?? "")
        : await this.asymmetricKey();
    const { payload, protectedHeader } = await jwtVerify(token, verifyKey, {
      issuer: this.config.issuer,
      audience: this.config.audience,
      algorithms: [alg],
      currentDate: new Date(this.now()),
    });
    if (
      protectedHeader.typ !== "at+jwt" ||
      payload.version !== TRANSACTION_PROTOCOL_VERSION
    )
      throw new Error("Unsupported transaction token protocol");
    // Envelope structure is validated by the shared contract schema (Req 11.3)
    // instead of the runtime's former hand-written field checks.
    const parsed = TransactionEnvelopeV1Schema.safeParse(payload);
    if (!parsed.success) throw new Error("Invalid transaction envelope");
    return parsed.data;
  }
}
export function transactionTokenConfigFromEnv(env: Record<string, string | undefined> = process.env): TransactionTokenConfig | undefined {
  const signingKeyPem = env.TRANSACTION_SIGNING_KEY;
  const secret = env.AGENT_TRANSACTION_SECRET;
  // A configured signing key without an explicit algorithm selects EdDSA
  // (ADR 0063); HS256 stays the implicit algorithm of the legacy
  // secret-only configuration.
  const algRaw =
    env.TRANSACTION_SIGNING_ALG ?? (signingKeyPem ? "EdDSA" : "HS256");
  if (!isTransactionSigningAlg(algRaw))
    throw new Error(
      "Invalid TRANSACTION_SIGNING_ALG (must be HS256, ES256, or EdDSA)",
    );
  // Explicit sender-constraint mode (WS16-T10), validated before the
  // unconfigured short-circuit below: a typo in a security switch must fail
  // loudly even when transaction tokens are otherwise off.
  const bindingMode = transactionTokenBindingMode(env);
  if (bindingMode === "mtls" && env.TLS_CLIENT_CERT_FILE === undefined) {
    throw new Error(
      "TRANSACTION_TOKEN_BINDING=mtls requires an outbound client certificate (TLS_CLIENT_CERT_FILE)",
    );
  }
  // HS256 keeps the legacy gate: no secret, no transaction tokens.
  // Asymmetric modes key off TRANSACTION_SIGNING_KEY instead.
  if (algRaw === "HS256") {
    if (!secret) return undefined;
  } else if (!signingKeyPem) {
    throw new Error(
      `TRANSACTION_SIGNING_KEY (PKCS8 PEM) is required when TRANSACTION_SIGNING_ALG=${algRaw}`,
    );
  }
  const mode = env.AGENT_TRANSACTION_ENFORCEMENT;
  if (mode !== undefined && mode !== "off" && mode !== "optional" && mode !== "required") throw new Error("Invalid AGENT_TRANSACTION_ENFORCEMENT");
  return {
    ...(bindingMode !== undefined ? { bindingMode } : {}),
    ...(secret ? { secret } : {}),
    alg: algRaw,
    ...(signingKeyPem ? { signingKeyPem } : {}),
    issuer: env.AGENT_TRANSACTION_ISSUER ?? "aiperator",
    audience: env.AGENT_TRANSACTION_AUDIENCE ?? "agent-transaction-fabric",
    ...(env.AGENT_TRANSACTION_TTL_SECONDS
      ? { ttlSeconds: Number(env.AGENT_TRANSACTION_TTL_SECONDS) }
      : {}),
    ...(mode ? { enforcement: mode } : {}),
    // mTLS sender constraint (WS16-T07): a configured outbound client
    // certificate binds every token to it. The pairing with
    // TLS_CLIENT_KEY_FILE is validated by the config layer (load.ts). With
    // an explicit mode (WS16-T10), only `mtls`/implicit stamp the
    // certificate: `none` binds nothing, `dpop` binds the DPoP key instead
    // while the certificate still secures the connection.
    ...(env.TLS_CLIENT_CERT_FILE !== undefined &&
    bindingMode !== "none" &&
    bindingMode !== "dpop"
      ? { clientCertFile: env.TLS_CLIENT_CERT_FILE }
      : {}),
    // DPoP sender constraint (WS16-T08): without an mTLS client certificate,
    // the process-local ephemeral key pair binds tokens via `cnf.jkt`. The
    // explicit TRANSACTION_TOKEN_BINDING switch (WS16-T10) is honoured
    // inside `dpopBindingActive`: only `dpop` (or implicit) activates it.
    ...(() => {
      const holder = getProcessDpopHolder(env);
      return holder !== undefined ? { dpopJkt: holder.jkt } : {};
    })(),
  };
}

/**
 * Stable marker identifying the HS256 migration finding across the Runtime
 * production gate, `atf-doctor` and their tests (ADR 0063). The finding
 * message always contains it; consumers match on it instead of the full text.
 */
export const TRANSACTION_HS256_FINDING_MARKER =
  "Transaction tokens are signed with HS256";

/**
 * The HS256 → EdDSA migration finding for an environment (ADR 0063): fatal in
 * the production profile since 0.38, a deprecation warning elsewhere. Shared
 * by the Runtime production gate and `atf-doctor` so both show the identical
 * message. Returns `undefined` when transaction tokens are unconfigured or
 * already asymmetric; throws when the algorithm configuration itself is
 * invalid — the caller reports that separately.
 */
export function transactionHs256Finding(
  env: Record<string, string | undefined>,
  isProduction: boolean,
): { status: "fail" | "warn"; message: string } | undefined {
  const config = transactionTokenConfigFromEnv(env);
  if (config === undefined || (config.alg ?? "HS256") !== "HS256")
    return undefined;
  const message =
    `${TRANSACTION_HS256_FINDING_MARKER} — every verifier must hold the ` +
    "shared AGENT_TRANSACTION_SECRET, so a leak anywhere can mint valid tokens. " +
    "Set TRANSACTION_SIGNING_ALG=EdDSA (or ES256) with a PKCS8 key in " +
    "TRANSACTION_SIGNING_KEY or TRANSACTION_SIGNING_KEY_FILE " +
    "(`bun run scripts/cli.ts keys generate --purpose transaction`): the runtime " +
    "then publishes the public key under /.well-known/atf-transaction-jwks.json " +
    "and verifiers (Gate: MCPGATE_TRANSACTION_JWKS_URI) never need the secret. " +
    "Step-by-step migration: docs/runbooks/transaction-token-rotation.md.";
  return isProduction
    ? {
        status: "fail",
        message: `HS256 transaction tokens are not supported in production since 0.38. ${message}`,
      }
    : {
        status: "warn",
        message:
          `${message} HS256 transaction tokens are deprecated outside production ` +
          "and will be removed in 1.0.0.",
      };
}
