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
 * Transaction-token signing algorithms (Req 7.11). Asymmetric only, so
 * verifiers (the Gate) need the public JWKS and never a signing secret.
 */
export type TransactionSigningAlg = "ES256" | "EdDSA";
const TRANSACTION_SIGNING_ALGS: readonly TransactionSigningAlg[] = [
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
  /** Signing algorithm; defaults to EdDSA. */
  alg?: TransactionSigningAlg;
  /** PKCS8 PEM private key (TRANSACTION_SIGNING_KEY). */
  signingKeyPem?: string;
  ttlSeconds?: number;
  enforcement?: EnforcementMode;
  /**
   * PEM file of the mTLS client certificate the Runtime presents outbound
   * (`TLS_CLIENT_CERT_FILE`). When set, every issued token carries
   * `cnf: { "x5t#S256": <thumbprint> }` so verifiers can bind the token to
   * the certificate they actually see on the connection (ADR 0070 (c),
   * RFC 8705). Unset keeps plain bearer tokens.
   */
  clientCertFile?: string;
  /**
   * RFC 7638 thumbprint (`jkt`) of the process-local DPoP key pair
   * (ADR 0070 (c), RFC 9449). When set — and no mTLS binding
   * applies — every issued token carries `cnf: { jkt: ... }` and outbound
   * requests prove possession with a `DPoP` header. Supplied by
   * `transactionTokenConfigFromEnv` from the process singleton holder.
   */
  dpopJkt?: Promise<string>;
  /**
   * Explicit sender-constraint mode (`TRANSACTION_TOKEN_BINDING`).
   * `none` issues plain bearer tokens, `mtls` requires `clientCertFile`,
   * `dpop` binds via `dpopJkt` even when a client certificate is configured.
   * Unset keeps the implicit precedence: mTLS wins, DPoP otherwise.
   */
  bindingMode?: TransactionTokenBindingMode;
}
export type UnsignedTransactionEnvelope = Omit<TransactionEnvelope, "version" | "iss" | "aud" | "iat" | "exp" | "jti"> & { jti?: string };

function ttl(value = DEFAULT_TTL_SECONDS): number {
  if (!Number.isInteger(value) || value < 1 || value > MAX_TTL_SECONDS) throw new Error(`Transaction token TTL must be between 1 and ${MAX_TTL_SECONDS} seconds`);
  return value;
}

function algOf(config: { alg?: TransactionSigningAlg }): TransactionSigningAlg {
  return config.alg ?? "EdDSA";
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
   * broken file fails at construction (ADR 0070 (c)).
   */
  readonly bindingThumbprintS256: string | undefined;
  private imported: Promise<{ key: ImportedKey; kid: string }> | undefined;
  constructor(
    private readonly config: TransactionTokenConfig,
    private readonly now = () => Date.now(),
  ) {
    this.alg = algOf(config);
    if ((config.signingKeyPem ?? "").trim().length === 0) {
      throw new Error(
        `Transaction signing key (PKCS8 PEM, TRANSACTION_SIGNING_KEY) is required when TRANSACTION_SIGNING_ALG=${this.alg}`,
      );
    }
    this.enforcement = config.enforcement ?? "optional";
    ttl(config.ttlSeconds);
    // Explicit binding mode: `mtls` is a promise the token layer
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
    // Sender constraint (ADR 0070 (c)): an explicit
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
    const verifyKey = await this.asymmetricKey();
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
  const removed = transactionHs256Finding(env);
  if (removed !== undefined) throw new Error(removed);
  const signingKeyPem = env.TRANSACTION_SIGNING_KEY || undefined;
  const algRaw = env.TRANSACTION_SIGNING_ALG ?? "EdDSA";
  if (!isTransactionSigningAlg(algRaw))
    throw new Error("Invalid TRANSACTION_SIGNING_ALG (must be ES256 or EdDSA)");
  // Explicit sender-constraint mode, validated before the
  // unconfigured short-circuit below: a typo in a security switch must fail
  // loudly even when transaction tokens are otherwise off.
  const bindingMode = transactionTokenBindingMode(env);
  if (bindingMode === "mtls" && env.TLS_CLIENT_CERT_FILE === undefined) {
    throw new Error(
      "TRANSACTION_TOKEN_BINDING=mtls requires an outbound client certificate (TLS_CLIENT_CERT_FILE)",
    );
  }
  if (signingKeyPem === undefined) {
    if (env.TRANSACTION_SIGNING_ALG === undefined) return undefined;
    throw new Error(
      `TRANSACTION_SIGNING_KEY (PKCS8 PEM) is required when TRANSACTION_SIGNING_ALG=${algRaw}`,
    );
  }
  const mode = env.AGENT_TRANSACTION_ENFORCEMENT;
  if (mode !== undefined && mode !== "off" && mode !== "optional" && mode !== "required") throw new Error("Invalid AGENT_TRANSACTION_ENFORCEMENT");
  return {
    ...(bindingMode !== undefined ? { bindingMode } : {}),
    alg: algRaw,
    signingKeyPem,
    issuer: env.AGENT_TRANSACTION_ISSUER ?? "aiperator",
    audience: env.AGENT_TRANSACTION_AUDIENCE ?? "agent-transaction-fabric",
    ...(env.AGENT_TRANSACTION_TTL_SECONDS
      ? { ttlSeconds: Number(env.AGENT_TRANSACTION_TTL_SECONDS) }
      : {}),
    ...(mode ? { enforcement: mode } : {}),
    // mTLS sender constraint: a configured outbound client
    // certificate binds every token to it. The pairing with
    // TLS_CLIENT_KEY_FILE is validated by the config layer (load.ts). With
    // an explicit mode, only `mtls`/implicit stamp the
    // certificate: `none` binds nothing, `dpop` binds the DPoP key instead
    // while the certificate still secures the connection.
    ...(env.TLS_CLIENT_CERT_FILE !== undefined &&
    bindingMode !== "none" &&
    bindingMode !== "dpop"
      ? { clientCertFile: env.TLS_CLIENT_CERT_FILE }
      : {}),
    // DPoP sender constraint: without an mTLS client certificate,
    // the process-local ephemeral key pair binds tokens via `cnf.jkt`. The
    // explicit TRANSACTION_TOKEN_BINDING switch is honoured
    // inside `dpopBindingActive`: only `dpop` (or implicit) activates it.
    ...(() => {
      const holder = getProcessDpopHolder(env);
      return holder !== undefined ? { dpopJkt: holder.jkt } : {};
    })(),
  };
}

/** Text `atf-doctor` recognises this finding by. */
export const TRANSACTION_HS256_FINDING_MARKER =
  "HS256 transaction tokens were removed";

/**
 * Why this environment cannot start since HS256 signing was removed, or
 * `undefined`. `AGENT_TRANSACTION_SECRET` without a signing key used to select
 * HS256. The variable still attests the execution context of replays and
 * recovered jobs, so it is valid alone only when transaction tokens are
 * switched off explicitly; otherwise tokens would silently stop being issued.
 */
export function transactionHs256Finding(
  env: Record<string, string | undefined>,
): string | undefined {
  const explicit = env.TRANSACTION_SIGNING_ALG?.trim().toUpperCase() === "HS256";
  const secretOnly =
    Boolean(env.AGENT_TRANSACTION_SECRET) &&
    !env.TRANSACTION_SIGNING_KEY &&
    env.TRANSACTION_SIGNING_ALG === undefined &&
    env.AGENT_TRANSACTION_ENFORCEMENT !== "off";
  if (!explicit && !secretOnly) return undefined;
  return (
    `${TRANSACTION_HS256_FINDING_MARKER}: ` +
    (explicit
      ? "TRANSACTION_SIGNING_ALG=HS256 is not accepted any more. "
      : "AGENT_TRANSACTION_SECRET no longer signs them. ") +
    "Set TRANSACTION_SIGNING_KEY or TRANSACTION_SIGNING_KEY_FILE to a PKCS8 key " +
    "(`bun run scripts/cli.ts keys generate --purpose transaction`) and remove " +
    "TRANSACTION_SIGNING_ALG or set it to EdDSA or ES256; verifiers read the public key from " +
    "/.well-known/atf-transaction-jwks.json. To run without transaction tokens, set " +
    "AGENT_TRANSACTION_ENFORCEMENT=off. See docs/runbooks/transaction-token-rotation.md."
  );
}
