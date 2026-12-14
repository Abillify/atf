// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RFC 3161 TSP client (ADR 0068 (a)): build a `TimeStampReq`, POST it as
 * `application/timestamp-query`, parse the `TimeStampResp`.
 *
 * Transport is an injected `fetch` seam (default `globalThis.fetch`) so the
 * runtime can pass its Egress-Guard-wrapped fetch (SSRF allowlist, DNS
 * pinning) without this package depending on the runtime. No URL is ever
 * fetched that the caller has not passed in.
 */

import { AsnParser, AsnSerializer } from "@peculiar/asn1-schema";
import { AlgorithmIdentifier } from "@peculiar/asn1-x509";
import {
  MessageImprint,
  OID_SHA256,
  PKI_STATUS,
  type PkiStatusValue,
  decodePkiFailureInfo,
  TimeStampReq,
  TimeStampResp,
} from "./schema.ts";
import { type TimestampToken, parseTimestampToken } from "./token.ts";

export const TSA_CONTENT_TYPE_QUERY = "application/timestamp-query";
export const TSA_CONTENT_TYPE_REPLY = "application/timestamp-reply";

/** Default per-request timeout; `TSA_TIMEOUT_MS` overrides at the call site. */
export const DEFAULT_TSA_TIMEOUT_MS = 10_000;

/** Default cap on a timestamp reply; real tokens are well under 100 KiB. */
export const DEFAULT_TSA_MAX_RESPONSE_BYTES = 262_144;

export class TsaError extends Error {
  override readonly name = "TsaError";
  /** Machine-readable failure reason, stable for metrics/logs. */
  readonly reason: TsaFailureReason;

  constructor(reason: TsaFailureReason, message: string) {
    super(message);
    this.reason = reason;
  }
}

export type TsaFailureReason =
  | "network"
  | "timeout"
  | "http_status"
  | "content_type"
  | "too_large"
  | "malformed"
  | "rejected";

/** Minimal `fetch` surface this module depends on. Injectable for tests. */
export type TsaFetch = (
  input: string,
  init: {
    method: string;
    headers: Record<string, string>;
    body: Uint8Array;
    signal?: AbortSignal;
  },
) => Promise<{
  ok: boolean;
  status: number;
  headers: { get(name: string): string | null };
  arrayBuffer: () => Promise<ArrayBuffer>;
}>;

/**
 * Generates a random 64-bit nonce as raw big-endian bytes with the high bit
 * clear, so the value is a positive ASN.1 INTEGER in the shortest encoding
 * without a leading zero byte (RFC 3161 requires nonce > 0).
 */
export function generateTsaNonce(): ArrayBuffer {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  bytes[0] = (bytes[0] ?? 0) & 0x7f;
  if (bytes.every((b) => b === 0)) bytes[7] = 1; // nonce must be non-zero
  return bytes.buffer;
}

export interface BuildRequestOptions {
  /** Random nonce; generated when omitted. */
  nonce?: ArrayBuffer;
  /** Requested TSA policy OID (`TSA_POLICY_OID`); omitted when unset. */
  policyOid?: string;
}

/**
 * Builds a `TimeStampReq` (v1) for a SHA-256 imprint with `certReq = true`
 * and a nonce, and returns it together with the nonce so the caller can
 * check the reply. `hash` must be exactly 32 bytes (SHA-256).
 */
export function buildTimestampRequest(
  hash: Uint8Array,
  options: BuildRequestOptions = {},
): { der: Uint8Array; nonce: ArrayBuffer } {
  if (hash.length !== 32) {
    throw new TsaError("malformed", `message imprint must be 32 bytes, got ${hash.length}`);
  }
  const nonce = options.nonce ?? generateTsaNonce();
  const req = new TimeStampReq({
    version: 1,
    messageImprint: new MessageImprint({
      hashAlgorithm: new AlgorithmIdentifier({ algorithm: OID_SHA256 }),
      hashedMessage: hash.slice().buffer,
    }),
    reqPolicy: options.policyOid,
    nonce,
    certReq: true,
  });
  return { der: new Uint8Array(AsnSerializer.serialize(req)), nonce };
}

export interface TsaTransportOptions {
  /** Fetch implementation; the runtime passes its Egress-Guard fetch. */
  fetchFn?: TsaFetch;
  /** Abort + timeout budget for the round trip. */
  timeoutMs?: number;
  /** Response size cap. */
  maxResponseBytes?: number;
  /** Extra abort signal combined with the timeout. */
  signal?: AbortSignal;
}

/**
 * POSTs a `TimeStampReq` to `url` and returns the parsed `TimeStampResp`.
 * Throws `TsaError` with a stable `reason` on transport, content-type, size,
 * parse, and TSA-side rejection failures. A granted response is NOT
 * cryptographically verified here — that is `verifyTsaToken` (T03).
 */
export async function requestTimestamp(
  url: string,
  requestDer: Uint8Array,
  options: TsaTransportOptions = {},
): Promise<TimeStampResp> {
  const fetchFn: TsaFetch = options.fetchFn ?? (globalThis.fetch as unknown as TsaFetch);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TSA_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? DEFAULT_TSA_MAX_RESPONSE_BYTES;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(new Error("tsa request timed out")), timeoutMs);
  const onOuterAbort = () => controller.abort(options.signal?.reason);
  options.signal?.addEventListener("abort", onOuterAbort, { once: true });

  let response: Awaited<ReturnType<TsaFetch>>;
  try {
    response = await fetchFn(url, {
      method: "POST",
      headers: {
        "content-type": TSA_CONTENT_TYPE_QUERY,
        accept: `${TSA_CONTENT_TYPE_REPLY}, application/asn.1, */*`,
      },
      body: requestDer,
      signal: controller.signal,
    });
  } catch (error) {
    if (controller.signal.aborted) {
      throw new TsaError("timeout", `TSA request to ${redactUrl(url)} timed out`);
    }
    throw new TsaError("network", `TSA request to ${redactUrl(url)} failed: ${errorMessage(error)}`);
  } finally {
    clearTimeout(timer);
    options.signal?.removeEventListener("abort", onOuterAbort);
  }

  if (!response.ok) {
    throw new TsaError(
      "http_status",
      `TSA ${redactUrl(url)} replied HTTP ${String(response.status)}`,
    );
  }
  const contentType = (response.headers.get("content-type") ?? "").split(";", 1)[0]?.trim() ?? "";
  if (contentType !== TSA_CONTENT_TYPE_REPLY && contentType !== "application/asn.1") {
    throw new TsaError(
      "content_type",
      `TSA ${redactUrl(url)} replied content-type "${contentType}"`,
    );
  }

  let body: ArrayBuffer;
  try {
    body = await response.arrayBuffer();
  } catch (error) {
    throw new TsaError("network", `TSA body read failed: ${errorMessage(error)}`);
  }
  if (body.byteLength > maxBytes) {
    throw new TsaError(
      "too_large",
      `TSA reply is ${String(body.byteLength)} bytes, cap is ${String(maxBytes)}`,
    );
  }

  let parsed: TimeStampResp;
  try {
    parsed = parseTimestampResponse(new Uint8Array(body));
  } catch (error) {
    throw new TsaError("malformed", `TSA reply is not a TimeStampResp: ${errorMessage(error)}`);
  }
  if (!isGrantedStatus(parsed.status.status)) {
    const failures = decodePkiFailureInfo(parsed.status.failInfo).join(",");
    throw new TsaError(
      "rejected",
      `TSA rejected the request (status ${String(parsed.status.status)}${failures === "" ? "" : `, failInfo ${failures}`})`,
    );
  }
  return parsed;
}

/** Parses `TimeStampResp` DER; throws on malformed input. */
export function parseTimestampResponse(bytes: Uint8Array): TimeStampResp {
  return AsnParser.parse(bytes, TimeStampResp);
}

/** True for `granted` and `grantedWithMods` (RFC 3161 §2.4.2). */
export function isGrantedStatus(status: number): status is 0 | 1 {
  return status === PKI_STATUS.granted || status === PKI_STATUS.grantedWithMods;
}

/**
 * Requests a timestamp for `hash` and returns the verified-shape token
 * (parsed, not yet cryptographically verified). Convenience wrapper over
 * `buildTimestampRequest` + `requestTimestamp`.
 */
export async function timestampHash(
  url: string,
  hash: Uint8Array,
  options: TsaTransportOptions & BuildRequestOptions = {},
): Promise<{ token: TimestampToken; nonce: ArrayBuffer; response: TimeStampResp }> {
  const { der, nonce } = buildTimestampRequest(hash, { policyOid: options.policyOid });
  const response = await requestTimestamp(url, der, options);
  const tokenDer = response.timeStampTokenRaw;
  if (tokenDer === undefined) {
    throw new TsaError("malformed", "granted response carries no timeStampToken");
  }
  const token = parseTimestampToken(new Uint8Array(tokenDer));
  return { token, nonce, response };
}

/** Keeps credentials or query noise out of logs. */
function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return "<invalid-url>";
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export type { PkiStatusValue };
