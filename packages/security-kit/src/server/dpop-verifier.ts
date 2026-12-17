// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * DPoP proof verification for sender-constrained transaction tokens
 * (ADR 0070 (c), RFC 9449 §4.3, `cnf.jkt` per RFC 7800 / RFC 7638).
 *
 * A transaction token bound with `cnf.jkt` may only be used together with a
 * DPoP proof sent in the `DPoP` header of the *same* request, signed by the
 * private key whose public half hashes to that thumbprint. The verifier
 * applies the RFC 9449 §4.3 checklist:
 *
 * 1. exactly one `DPoP` header (§4.3 no. 1);
 * 2. a well-formed JWS with `typ: "dpop+jwt"` (§11.5);
 * 3. an asymmetric `alg` from the deployment allow-list — `none` and every
 *    MAC algorithm are rejected before any key material is touched (§4.3 no. 3);
 * 4. the `jwk` header member is present, contains no private key material
 *    (§4.3 no. 4 + no. 6), and verifies the signature (§4.3 no. 5);
 * 5. `htm` matches the request method and `htu` matches the request URI
 *    without query or fragment (§4.3 no. 7-8);
 * 6. `iat` is inside a short acceptance window — proofs are valid only
 *    briefly (§4.3 no. 9, §11.1);
 * 7. `ath` equals the base64url SHA-256 of the access/transaction token the
 *    proof is presented with (§4.3 no. 11);
 * 8. the `jti` has not been seen inside the window — replay rejection
 *    (§11.1, backed by Redis across replicas when configured, otherwise an
 *    in-process cache).
 *
 * The caller then compares the returned thumbprint against the token's
 * `cnf.jkt` (§4.3 no. 12) — kept separate so both verifiers (Gate fabric,
 * Search) report their own error codes, mirroring the mTLS path.
 *
 * Failures are always fail-closed, including a failing replay store: replay
 * protection is a security control, so an unavailable store rejects rather
 * than skips the check.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { createHash } from "node:crypto";
import {
  calculateJwkThumbprint,
  decodeProtectedHeader,
  importJWK,
  jwtVerify,
  type JWK,
} from "jose";

/** Machine-readable rejection reasons (logged, never leaked to clients verbatim). */
export type DpopRejectionReason =
  | "missing_header"
  | "multiple_headers"
  | "malformed"
  | "typ"
  | "alg"
  | "private_jwk"
  | "signature"
  | "htm"
  | "htu"
  | "iat"
  | "ath"
  | "jti"
  | "replay"
  | "replay_store_unavailable";

export class DpopVerificationError extends Error {
  /** Machine-readable rejection reason; explicit field so Node type-stripping works. */
  readonly reason: DpopRejectionReason;

  constructor(reason: DpopRejectionReason, message?: string) {
    super(message ?? `DPoP proof rejected: ${reason}`);
    this.reason = reason;
    this.name = "DpopVerificationError";
  }
}

/**
 * Asymmetric algorithms accepted for DPoP proofs by default. The Runtime
 * holder issues EdDSA; ES256 is the RFC 9449 §5.2 recommended
 * fallback for stacks without Ed25519. Symmetric algorithms can never appear:
 * the allow-list check runs before any key import.
 */
export const DEFAULT_DPOP_ALGORITHMS: readonly string[] = ["EdDSA", "ES256"];

/** JWK members that only exist on private/secret keys (RFC 7518 §6). */
const PRIVATE_JWK_MEMBERS = ["d", "p", "q", "dp", "dq", "qi", "k"] as const;

/** `ath`: base64url of the SHA-256 over the ASCII bytes of the token (RFC 9449 §4.2). */
export function dpopAtHash(token: string): string {
  return createHash("sha256").update(token, "ascii").digest("base64url");
}

/**
 * Normalise an `htu` to the comparable form: absolute URL without query or
 * fragment. `undefined` when the value is not an absolute URL — a relative
 * `htu` is rejected by §4.2, not silently matched.
 */
export function normalizeDpopHtu(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  try {
    const url = new URL(value);
    url.search = "";
    url.hash = "";
    return url.toString();
  } catch {
    return undefined;
  }
}

/**
 * Replay store for DPoP `jti` values (RFC 9449 §11.1): each proof identifier
 * may be accepted at most once inside the acceptance window. Implementations
 * must be safe under concurrent use on one process; cross-replica safety
 * requires the Redis backend.
 */
export interface DpopReplayCache {
  /**
   * Record `jti` as used until `expiresAtMs` (epoch ms). Returns `true` when
   * the identifier was fresh, `false` when it was already recorded. A store
   * failure must throw — callers treat that as a rejection (fail closed).
   */
  remember(jti: string, expiresAtMs: number): Promise<boolean>;
}

export interface MemoryDpopReplayCacheOptions {
  /**
   * Hard cap on tracked identifiers (default 100 000). Sized generously for
   * the proof window; when exceeded, the oldest entries are evicted first
   * (insertion order), which can only shrink the replay window, never widen it.
   */
  maxEntries?: number;
}

/**
 * In-process replay cache for single-replica deployments and tests. Expired
 * entries are swept lazily on insert — no timers, nothing to clean up.
 */
export function createMemoryDpopReplayCache(
  options: MemoryDpopReplayCacheOptions = {},
): DpopReplayCache {
  const maxEntries = options.maxEntries ?? 100_000;
  const seen = new Map<string, number>();
  return {
    async remember(jti, expiresAtMs) {
      const now = Date.now();
      const previous = seen.get(jti);
      if (previous !== undefined && previous > now) return false;
      if (seen.size >= maxEntries) {
        for (const [key, expiry] of seen) {
          if (expiry > now) seen.delete(key);
          if (seen.size < maxEntries) break;
        }
      }
      seen.set(jti, expiresAtMs);
      return true;
    },
  };
}

/**
 * Structural shape of the `redis` client calls the replay backend needs
 * (v4/v5/v6). The option keys are the uppercase Redis argument names, which is
 * what the `redis` package's options-object form expects: it maps the keys of
 * the options object straight onto the command, so `{ nx: true }` is NOT the
 * NX flag — it is silently dropped and the `SET` overwrites unconditionally,
 * which would make the replay cache accept every replay.
 */
export interface RedisSetNxClient {
  set(
    key: string,
    value: string,
    options: { NX: true; PX: number },
  ): Promise<unknown>;
}

interface RedisClientLike extends RedisSetNxClient {
  connect(): Promise<unknown>;
  on?(event: string, listener: (err: Error) => void): void;
  quit?(): Promise<unknown>;
}

interface RedisModuleLike {
  createClient(options: { url: string }): RedisClientLike;
}

export interface RedisDpopReplayCacheOptions {
  /** Key prefix to avoid collisions with other users of the same Redis. */
  keyPrefix?: string;
  /** Error hook for logging/metrics. */
  onError?: (err: unknown) => void;
}

/**
 * Redis replay cache over `SET key 1 NX PX ttl`: the atomic set-if-absent is
 * exactly the "first use wins" semantics §11.1 needs, and the row expires by
 * itself once the proof could not be replayed anyway.
 */
export function createRedisDpopReplayCache(
  client: RedisSetNxClient,
  options: RedisDpopReplayCacheOptions = {},
): DpopReplayCache {
  const keyPrefix = options.keyPrefix ?? "atf:dpop:jti:";
  const onError = options.onError;
  return {
    async remember(jti, expiresAtMs) {
      const ttlMs = Math.max(expiresAtMs - Date.now(), 1);
      try {
        const result = await client.set(`${keyPrefix}${jti}`, "1", {
          NX: true,
          PX: ttlMs,
        });
        // redis v4/v5 resolve to "OK" when the key was absent, null when it existed.
        return result === "OK";
      } catch (err) {
        onError?.(err);
        throw new DpopVerificationError(
          "replay_store_unavailable",
          "DPoP replay store is unavailable",
        );
      }
    },
  };
}

export interface LazyRedisDpopReplayCacheOptions extends RedisDpopReplayCacheOptions {
  /** Connection URL, e.g. `redis://:pw@host:6379/0`. */
  redisUrl: string;
  /** Called once after the client connects successfully. */
  onConnect?: () => void;
  /**
   * Loader for the `redis` package. The kit keeps no dependency on it, so the
   * default bare `import("redis")` resolves relative to THIS file — which
   * fails in container images that install app dependencies into the app's
   * own `node_modules` (e.g. the Gate image, where `redis` lives under
   * `apps/gate/node_modules` and is unreachable from
   * `packages/security-kit`). Services in that layout must pass a thunk
   * defined in their own code — `importRedis: () => import("redis")` — so
   * resolution starts at the caller's module URL instead.
   */
  importRedis?: () => Promise<unknown>;
}

export interface DpopReplayCacheWithClose extends DpopReplayCache {
  /** Quit the Redis client if it was ever connected. Idempotent. */
  close(): Promise<void>;
}

/**
 * Redis replay cache that connects lazily (first `remember()`), mirroring
 * {@link createLazyRedisRateLimitBackend}: server construction stays
 * synchronous and startup does not hard-depend on Redis. The `redis` package
 * is imported by name so the kit keeps no dependency on it — see
 * {@link LazyRedisDpopReplayCacheOptions.importRedis} for why services in
 * monorepo container images must pass their own loader.
 */
export function createLazyRedisDpopReplayCache(
  options: LazyRedisDpopReplayCacheOptions,
): DpopReplayCacheWithClose {
  let connecting: Promise<{ cache: DpopReplayCache; client: RedisClientLike }> | null =
    null;
  const connect = () => {
    if (!connecting) {
      connecting = (async () => {
        const redisName = "redis";
        let redisMod: RedisModuleLike;
        try {
          redisMod = (await (options.importRedis
            ? options.importRedis()
            : import(redisName))) as unknown as RedisModuleLike;
        } catch {
          throw new Error(
            `A Redis DPoP replay cache is configured but the "${redisName}" package is not installed. Install it with: bun add redis`,
          );
        }
        const client = redisMod.createClient({ url: options.redisUrl });
        client.on?.("error", (err) => options.onError?.(err));
        await client.connect();
        options.onConnect?.();
        return {
          cache: createRedisDpopReplayCache(client, options),
          client,
        };
      })();
      connecting.catch(() => {
        connecting = null;
      });
    }
    return connecting;
  };
  return {
    async remember(jti, expiresAtMs) {
      const { cache } = await connect();
      return cache.remember(jti, expiresAtMs);
    },
    close: async () => {
      const pending = connecting;
      if (!pending) return;
      const settled = await pending.catch(() => null);
      if (settled) await settled.client.quit?.();
    },
  };
}

export interface DpopVerifyOptions {
  /** HTTP method the proof must match (RFC 9449 §4.3 no. 7). */
  htm: string;
  /** Absolute request URI; query/fragment are stripped before comparison. */
  htu: string;
  /** The access/transaction token the proof is presented with (`ath` binding). */
  accessToken: string;
  /** Algorithms accepted for the proof header (default {@link DEFAULT_DPOP_ALGORITHMS}). */
  algorithms?: readonly string[];
  /** Maximum accepted proof age in seconds (§11.1 — proofs live briefly). */
  maxIatAgeSec?: number;
  /** Tolerated future clock skew in seconds. */
  maxIatSkewSec?: number;
  /** Replay store for `jti` values; required for §11.1 replay rejection. */
  replayCache?: DpopReplayCache;
  /** Clock injection for tests. */
  now?: () => number;
}

export interface DpopVerifiedProof {
  /** RFC 7638 thumbprint of the proof's `jwk` — compare against `cnf.jkt`. */
  jkt: string;
  jti: string;
}

/**
 * Verify a DPoP proof header against the request it was presented on
 * (RFC 9449 §4.3, items 1-11). The `cnf.jkt` comparison (§4.3 no. 12) is the
 * caller's job via the returned thumbprint, so each verifier keeps its own
 * error code. Throws {@link DpopVerificationError} with the failing check.
 */
export async function verifyDpopProof(
  header: string | string[] | undefined,
  options: DpopVerifyOptions,
): Promise<DpopVerifiedProof> {
  if (header === undefined || header === "")
    throw new DpopVerificationError("missing_header");
  // Express folds repeated headers into an array; §4.3 no. 1 allows exactly one.
  if (Array.isArray(header))
    throw new DpopVerificationError("multiple_headers");
  const nowMs = (options.now ?? (() => Date.now()))();
  const nowSec = Math.floor(nowMs / 1000);
  const maxAge = options.maxIatAgeSec ?? 60;
  const skew = options.maxIatSkewSec ?? 5;
  const algorithms = options.algorithms ?? DEFAULT_DPOP_ALGORITHMS;

  let protectedHeader: ReturnType<typeof decodeProtectedHeader>;
  try {
    protectedHeader = decodeProtectedHeader(header);
  } catch {
    throw new DpopVerificationError("malformed");
  }
  // §11.5: the typ must be exactly "dpop+jwt" — a JWT of another type riding
  // the DPoP header is not a proof.
  if (protectedHeader.typ !== "dpop+jwt")
    throw new DpopVerificationError("typ");
  const alg = protectedHeader.alg;
  if (alg === undefined || !algorithms.includes(alg))
    throw new DpopVerificationError("alg");
  const jwk = protectedHeader.jwk;
  if (jwk === undefined || typeof jwk !== "object" || jwk === null)
    throw new DpopVerificationError("malformed");
  // §4.3 no. 6: the header must carry the public key only. Any private/secret
  // member (even alongside valid public members) rejects the proof.
  const jwkRecord = jwk as Record<string, unknown>;
  if (PRIVATE_JWK_MEMBERS.some((member) => jwkRecord[member] !== undefined))
    throw new DpopVerificationError("private_jwk");

  let jkt: string;
  let key: Awaited<ReturnType<typeof importJWK>>;
  try {
    jkt = await calculateJwkThumbprint(jwk as JWK);
    key = await importJWK(jwk as JWK, alg);
  } catch {
    throw new DpopVerificationError("malformed");
  }

  let payload: Record<string, unknown>;
  try {
    // jose verifies the signature against the embedded public key and checks
    // `iat` against the skew bound; the age bound is checked below explicitly.
    ({ payload } = await jwtVerify(header, key, {
      algorithms: [alg],
      clockTolerance: skew,
    }));
  } catch (err) {
    const claimInvalid = (err as { code?: string }).code === "JWT_CLAIM_INVALID";
    throw new DpopVerificationError(claimInvalid ? "iat" : "signature");
  }

  const htm = payload["htm"];
  if (typeof htm !== "string" || htm.toUpperCase() !== options.htm.toUpperCase())
    throw new DpopVerificationError("htm");
  const htu = normalizeDpopHtu(payload["htu"]);
  const expectedHtu = normalizeDpopHtu(options.htu);
  if (htu === undefined || expectedHtu === undefined || htu !== expectedHtu)
    throw new DpopVerificationError("htu");
  const iat = payload["iat"];
  if (typeof iat !== "number" || !Number.isFinite(iat))
    throw new DpopVerificationError("iat");
  if (iat > nowSec + skew || iat < nowSec - maxAge)
    throw new DpopVerificationError("iat");
  if (payload["ath"] !== dpopAtHash(options.accessToken))
    throw new DpopVerificationError("ath");
  const jti = payload["jti"];
  if (typeof jti !== "string" || jti.length === 0)
    throw new DpopVerificationError("jti");

  // §11.1: remember the identifier for the full acceptance window so a
  // captured proof cannot be replayed inside it. A missing store means no
  // replay protection — for a sender-constrained token that is a hard error,
  // not a skip.
  if (options.replayCache === undefined)
    throw new DpopVerificationError("replay_store_unavailable");
  const fresh = await options.replayCache.remember(
    jti,
    (iat + maxAge + skew) * 1000,
  );
  if (!fresh) throw new DpopVerificationError("replay");
  return { jkt, jti };
}

/** The per-request DPoP facts available to transaction verification. */
export interface DpopRequestContext {
  /** Raw `DPoP` header value (an array means repeated headers — rejected). */
  readonly header?: string | string[];
  /** HTTP method of the request carrying the proof. */
  readonly method?: string;
  /** Absolute request URI of the request carrying the proof. */
  readonly url?: string;
}

const dpopStorage = new AsyncLocalStorage<DpopRequestContext>();

/**
 * Run `fn` with the request's DPoP header, method and URL available to
 * anything it awaits (the transaction verification deep inside the MCP
 * dispatch). Called at the transport boundary of each service, mirroring
 * {@link runWithPeerCertificate}.
 */
export function runWithDpopRequest<T>(
  context: DpopRequestContext,
  fn: () => T,
): T {
  return dpopStorage.run(context, fn);
}

/**
 * The DPoP request facts bound by {@link runWithDpopRequest} for the current
 * request, or `undefined` outside a bound scope (plain HTTP, unit tests,
 * background jobs).
 */
export function currentDpopRequest(): DpopRequestContext | undefined {
  return dpopStorage.getStore();
}
