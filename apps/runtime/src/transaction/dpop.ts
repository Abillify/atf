// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * DPoP sender constraint (ADR 0070 (c), RFC 9449, WS16-T08).
 *
 * Without mTLS the Runtime holds one process-local Ed25519 key pair —
 * generated on first use, never persisted, so a restart simply rebinds — and
 * stamps its RFC 7638 thumbprint (`cnf.jkt`) into every transaction token.
 * Each outbound request that presents such a token carries a fresh `DPoP`
 * proof JWT (RFC 9449 §4.2): `typ: dpop+jwt`, `alg: EdDSA`, the public `jwk`
 * (never private material), a single-use `jti`, the request's `htm`/`htu`
 * and `iat`, plus `ath` — the SHA-256 of the transaction token it proves
 * possession of. Verification is the verifier's job (WS16-T09,
 * `@atf/security-kit`); this module only produces proofs.
 */

import {
  createHash,
  createPublicKey,
  generateKeyPairSync,
  randomUUID,
} from "node:crypto";
import { calculateJwkThumbprint, importPKCS8, SignJWT } from "jose";

/** Imported asymmetric key (jose 6 dropped the `KeyLike` alias). */
type ImportedKey = Awaited<ReturnType<typeof importPKCS8>>;

/**
 * Meta key carrying the transaction token in an MCP JSON-RPC request body
 * (`buildTransactionMeta` in the MCP wrapper). Kept as a literal here so the
 * transaction layer does not import from `mcp/wrapper` (layering).
 */
const TRANSACTION_TOKEN_META_KEYS = [
  "transaction/token",
  // Rolling-upgrade compatibility alias of the same value.
  "aiperator/transactionToken",
] as const;

/**
 * Public JWK members that may appear in a proof header. Mirrors the whitelist
 * in `token.ts`; duplicated deliberately — importing it there would create a
 * cycle (the issuer consults this module for its `cnf.jkt`). Structurally,
 * node:crypto's JWK export of a public key can only contain public members,
 * and `d`/`k` are excluded by this filter as a second line of defence
 * (RFC 9449 §11.7).
 */
const PUBLIC_JWK_MEMBERS = ["kty", "crv", "x", "y", "n", "e"] as const;

export interface DpopProofInput {
  /** HTTP method of the request the proof accompanies (RFC 9449 §4.2, `htm`). */
  htm: string;
  /** Request URI without query or fragment (`htu`). */
  htu: string;
  /** The transaction token the proof binds to; hashed into `ath`. */
  accessToken: string;
}

/** `ath` = base64url(SHA-256(ASCII(token))) — RFC 9449 §4.2, RFC 9449 §4.3 item 11. */
export function dpopAtHash(token: string): string {
  return createHash("sha256").update(token, "ascii").digest("base64url");
}

/**
 * One process-local DPoP key pair. Ephemeral by design (ADR 0070 (c)): the
 * key is generated lazily on first use and exists only in memory — tokens
 * rebound by a restart carry a new `cnf.jkt`, and proofs of the old key stop
 * mattering when the short-lived tokens expire.
 */
export class DpopHolder {
  private keys: { privateKeyPem: string; jwk: Record<string, unknown> } | undefined;
  private imported: Promise<ImportedKey> | undefined;
  /** RFC 7638 thumbprint of the public key — the `cnf.jkt` value. */
  readonly jkt: Promise<string>;

  constructor(private readonly now = () => Date.now()) {
    this.jkt = Promise.resolve(this.keyPair().jwk).then((jwk) =>
      calculateJwkThumbprint(jwk as Parameters<typeof calculateJwkThumbprint>[0]),
    );
  }

  private keyPair(): { privateKeyPem: string; jwk: Record<string, unknown> } {
    this.keys ??= (() => {
      const { privateKey } = generateKeyPairSync("ed25519", {
        privateKeyEncoding: { type: "pkcs8", format: "pem" },
        publicKeyEncoding: { type: "spki", format: "pem" },
      });
      // The public JWK is derived through node:crypto, which structurally
      // only exposes public material (Bun's WebCrypto export is non-extractable).
      const exported = createPublicKey(privateKey).export({
        format: "jwk",
      }) as Record<string, unknown>;
      const jwk: Record<string, unknown> = {};
      for (const member of PUBLIC_JWK_MEMBERS) {
        if (typeof exported[member] === "string") jwk[member] = exported[member];
      }
      return { privateKeyPem: privateKey, jwk };
    })();
    return this.keys;
  }

  private signingKey(): Promise<ImportedKey> {
    this.imported ??= importPKCS8(this.keyPair().privateKeyPem, "EdDSA");
    return this.imported;
  }

  /**
   * Build one DPoP proof JWT. Every call produces a fresh `jti` — proofs are
   * single-use, and a retry after a failure must never resend an old proof
   * (RFC 9449 §7.3), so there is deliberately no caching here.
   */
  async proof(input: DpopProofInput): Promise<string> {
    const { jwk } = this.keyPair();
    return await new SignJWT({
      jti: randomUUID(),
      htm: input.htm.toUpperCase(),
      htu: input.htu,
      iat: Math.floor(this.now() / 1000),
      ath: dpopAtHash(input.accessToken),
    })
      .setProtectedHeader({ typ: "dpop+jwt", alg: "EdDSA", jwk })
      .sign(await this.signingKey());
  }
}

/**
 * Sender-constraint modes for issued transaction tokens (ADR 0070 (c),
 * WS16-T10): `mtls` binds via the outbound client certificate (`x5t#S256`),
 * `dpop` via the process-local DPoP key (`jkt`), `none` issues plain bearer
 * tokens. Unset keeps the implicit precedence of WS16-T07/T08: mTLS when
 * `TLS_CLIENT_CERT_FILE` is configured, DPoP otherwise.
 */
export const TRANSACTION_TOKEN_BINDING_MODES = ["none", "mtls", "dpop"] as const;
export type TransactionTokenBindingMode =
  (typeof TRANSACTION_TOKEN_BINDING_MODES)[number];

/**
 * The configured `TRANSACTION_TOKEN_BINDING` mode, or `undefined` when unset
 * (implicit precedence). Trimmed and case-insensitive; anything else is a
 * configuration error rather than a silent fallback — a typo in a security
 * switch must not quietly change the binding.
 */
export function transactionTokenBindingMode(
  env: Record<string, string | undefined> = process.env,
): TransactionTokenBindingMode | undefined {
  const raw = env.TRANSACTION_TOKEN_BINDING?.trim().toLowerCase();
  if (raw === undefined || raw === "") return undefined;
  if ((TRANSACTION_TOKEN_BINDING_MODES as readonly string[]).includes(raw)) {
    return raw as TransactionTokenBindingMode;
  }
  throw new Error(
    "Invalid TRANSACTION_TOKEN_BINDING (must be none, mtls, or dpop)",
  );
}

/**
 * Whether DPoP binding applies to this process. With an explicit
 * `TRANSACTION_TOKEN_BINDING` (WS16-T10) the mode decides: only `dpop` binds
 * this way, and it does so even when an mTLS client certificate is configured
 * (the certificate still secures the connection, the token binds to the DPoP
 * key). Without the switch, mTLS wins over DPoP (ADR 0070 (c)) and DPoP
 * applies whenever transaction tokens are configured at all.
 */
export function dpopBindingActive(
  env: Record<string, string | undefined> = process.env,
): boolean {
  const mode = transactionTokenBindingMode(env);
  if (mode !== undefined && mode !== "dpop") return false;
  if (mode === undefined && env.TLS_CLIENT_CERT_FILE !== undefined) return false;
  return (
    env.AGENT_TRANSACTION_SECRET !== undefined ||
    env.TRANSACTION_SIGNING_KEY !== undefined
  );
}

let processHolder: DpopHolder | undefined;

/**
 * The process-local holder, or `undefined` when DPoP does not apply. One
 * instance for the whole process: the orchestrator creates a new issuer per
 * invocation, and every token must carry the same `cnf.jkt` that the proofs
 * presented with those tokens verify against.
 */
export function getProcessDpopHolder(
  env: Record<string, string | undefined> = process.env,
): DpopHolder | undefined {
  if (!dpopBindingActive(env)) return undefined;
  processHolder ??= new DpopHolder();
  return processHolder;
}

/** Test seam: forget the process-local key pair (a restart rebinds anyway). */
export function resetProcessDpopHolder(): void {
  processHolder = undefined;
}

/** Strip query and fragment — the `htu` a verifier can reproduce (RFC 9449 §4.2.2). */
function requestUriWithoutQuery(input: RequestInfo | URL): string {
  const raw =
    typeof input === "string"
      ? input
      : input instanceof URL
        ? input.href
        : (input as Request).url;
  const url = new URL(raw);
  url.search = "";
  url.hash = "";
  return url.toString();
}

function mergeHeaders(
  headers: HeadersInit | undefined,
  extra: Record<string, string>,
): Record<string, string> {
  if (headers === undefined) return { ...extra };
  if (Array.isArray(headers)) {
    return { ...Object.fromEntries(headers), ...extra };
  }
  if (headers instanceof Headers) {
    return { ...Object.fromEntries(headers.entries()), ...extra };
  }
  return { ...(headers as Record<string, string>), ...extra };
}

/** Pull the transaction token out of an outgoing JSON-RPC body, if present. */
function transactionTokenFromBody(body: string): string | undefined {
  if (!TRANSACTION_TOKEN_META_KEYS.some((key) => body.includes(key))) {
    return undefined;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const meta = (parsed as { params?: { _meta?: unknown } })?.params?._meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  for (const key of TRANSACTION_TOKEN_META_KEYS) {
    const value = (meta as Record<string, unknown>)[key];
    if (typeof value === "string" && value.length > 0) return value;
  }
  return undefined;
}

/**
 * Wrap an outbound `fetch` so every POST that presents a transaction token
 * (carried in the JSON-RPC `_meta`) gains a fresh `DPoP` proof header bound
 * to that token (RFC 9449 §7). Applied once per transport path — the MCP
 * wrapper's guarded fetch and the stateless 2026 client — so all legs
 * (StreamableHTTP, SSE POST-back, 2026 stateless) are covered while GETs and
 * token-free requests pass through untouched. The proof is built per request,
 * never reused, including across retries (§7.3).
 */
export function withDpopProof(
  base: typeof fetch,
  holder: () => DpopHolder | undefined = () => getProcessDpopHolder(),
): typeof fetch {
  // Typed as `typeof fetch` (which carries static members such as
  // `preconnect`); the interceptor only implements the callable part, like
  // `egressFetch` in `security/egress.ts`.
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const active = holder();
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? init.body : undefined;
    if (active === undefined || method !== "POST" || body === undefined) {
      return base(input, init);
    }
    const token = transactionTokenFromBody(body);
    if (token === undefined) return base(input, init);
    const proof = await active.proof({
      htm: method,
      htu: requestUriWithoutQuery(input),
      accessToken: token,
    });
    return base(input, {
      ...init,
      headers: mergeHeaders(init?.headers, { DPoP: proof }),
    });
  }) as typeof fetch;
}
