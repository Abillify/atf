// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * C2PA signing sidecar client (WS15-T04, ADR 0071).
 *
 * The runtime never parses image bytes and never links a native C2PA library
 * (ADR 0071 decision 2). Signing happens in an isolated sidecar that wraps the
 * pinned `c2patool` binary; this module is the runtime side of that boundary:
 * the wire protocol, the socket client, and `createC2paImageMarking` — the
 * policy glue the images route calls.
 *
 * The framing deliberately mirrors the ADR-0028 converter protocol
 * (`apps/extract/src/converter/protocol.ts`): newline-delimited JSON, one
 * request frame, one response frame with the same `id`, a hard frame-size cap
 * so a wedged or compromised peer cannot make the reader grow without bound.
 * It is a separate copy rather than a shared package because the two sidecars
 * evolve independently and a runtime must not import from `apps/extract`.
 *
 * One deviation from the converter, stated plainly: the converter passes
 * *paths* on a shared volume because both containers mount the same scratch
 * directory. Proxy images exist only in the runtime's memory — there is no
 * shared mount for them and inventing one would put generated tenant content
 * on a volume. So image bytes cross this socket as base64 inside the frame,
 * bounded by `C2PA_SIDECAR_MAX_IMAGE_BYTES`. The cap is the mitigation for the
 * allocation risk the converter avoided by using paths.
 *
 * Failure policy (ADR 0071): when the sidecar is missing, wedged or answers
 * with an error, the request fails visibly with `C2PA_UNAVAILABLE`. An
 * enabled deployment never returns a silently unsigned image.
 */

import { createPrivateKey } from "node:crypto";
import { connect, type Socket } from "node:net";
import { buildC2paManifestJson } from "./c2pa-manifest.js";
import { egressFetch } from "../security/egress.js";

/** Media type of an external (unembedded) C2PA manifest store (C2PA 2.3). */
export const C2PA_MANIFEST_MEDIA_TYPE = "application/c2pa";

/**
 * Default Unix socket of the signing sidecar (`C2PA_SIDECAR_SOCKET`). The
 * sidecar server listens on the same default; both sides must agree.
 */
export const DEFAULT_C2PA_SIDECAR_SOCKET = "/run/atf-c2pa/c2pa.sock";

/**
 * OpenAI-shaped error code the images route returns when marking fails.
 * One code for every marking failure (transport, protocol, oversized input)
 * so clients have exactly one thing to handle; the message distinguishes.
 */
export const C2PA_UNAVAILABLE_CODE = "C2PA_UNAVAILABLE";

/** Largest image the sidecar may be asked to sign, in raw bytes. */
export const C2PA_SIDECAR_MAX_IMAGE_BYTES = 32 * 1024 * 1024;

/** Default wall-clock ceiling for one sidecar signing call. */
export const DEFAULT_C2PA_SIDECAR_TIMEOUT_MS = 10_000;

/**
 * Frame ceiling for both directions: a base64 image (4/3 of the raw cap) plus
 * manifest and key material, rounded up. The server enforces it inbound; the
 * client enforces it on what the sidecar may send back.
 */
export const C2PA_SIDECAR_MAX_FRAME_BYTES = 64 * 1024 * 1024;

/** Raised for every marking failure; the route maps it to `C2PA_UNAVAILABLE`. */
export class C2paSidecarError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "C2paSidecarError";
  }
}

// -------------------------------------------------------------------------
// Wire protocol (mirrors apps/extract/src/converter/protocol.ts)
// -------------------------------------------------------------------------

/** One signing request: asset bytes, manifest content, signing material. */
export interface C2paSignRequest {
  /** Echoed by the response; pairs replies with requests on a shared socket. */
  id: number;
  /** Discriminator for future operations (validation report, WS15-T06/T07). */
  op: "sign";
  /** Image bytes to bind, base64. Capped by the server's frame limit. */
  imageBase64: string;
  /**
   * The manifest definition exactly as `buildC2paManifest` produced it —
   * the builder (WS15-T03) is the single source of truth for manifest
   * content; the sidecar adds signing material and intent, nothing else.
   */
  manifestJson: string;
  /** PKCS#8 PEM private key (the operator's `C2PA_SIGNING_KEY`). */
  keyPem: string;
  /** PEM certificate chain, end-entity first (`C2PA_SIGNING_CERT`). */
  certChainPem: string;
  /** True → signed asset bytes back; false → external manifest store back. */
  embed: boolean;
  /** Wall-clock ceiling enforced by the sidecar on the binary. 0 = none. */
  timeoutMs: number;
}

export type C2paSignResponse =
  | {
      id: number;
      ok: true;
      /** Present iff the request had `embed: true`. */
      signedImageBase64?: string;
      /** Present iff the request had `embed: false` (media type above). */
      manifestBase64?: string;
    }
  | {
      id: number;
      ok: false;
      error: { code?: string; message: string };
    };

/** Encode one frame: compact JSON terminated by a newline. */
export function encodeFrame(value: unknown): string {
  return `${JSON.stringify(value)}\n`;
}

/** Raised when a peer violates the framing; the connection is dropped. */
export class ProtocolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProtocolError";
  }
}

/**
 * Incremental newline-delimited frame reader. A frame larger than
 * `maxFrameBytes` is a protocol violation rather than an allocation — same
 * contract as the converter's decoder.
 */
export class FrameDecoder {
  #buffer: Buffer = Buffer.alloc(0);

  constructor(private readonly maxFrameBytes: number) {}

  /** Append a chunk and return every complete frame it completed. */
  push(chunk: Buffer): string[] {
    this.#buffer =
      this.#buffer.length === 0 ? chunk : Buffer.concat([this.#buffer, chunk]);
    const frames: string[] = [];
    let newline = this.#buffer.indexOf(0x0a);
    while (newline !== -1) {
      const line = this.#buffer.subarray(0, newline);
      this.#buffer = this.#buffer.subarray(newline + 1);
      if (line.length > this.maxFrameBytes) {
        throw new ProtocolError(
          `frame of ${line.length} bytes exceeds the ${this.maxFrameBytes} byte limit`,
        );
      }
      // Blank lines between frames are tolerated; they carry no information.
      if (line.length > 0) frames.push(line.toString("utf8"));
      newline = this.#buffer.indexOf(0x0a);
    }
    if (this.#buffer.length > this.maxFrameBytes) {
      throw new ProtocolError(
        `inbound frame exceeds the ${this.maxFrameBytes} byte limit`,
      );
    }
    return frames;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return (
    typeof value === "object" && value !== null && Array.isArray(value) === false
  );
}

/**
 * Validate the untrusted request shape on the sidecar side, before anything
 * touches the signing binary. `manifestJson` must parse to an object with an
 * `assertions` array — the shape `buildC2paManifest` emits — so a malformed
 * request fails as a protocol error instead of a confusing binary failure.
 */
export function parseC2paSignRequest(line: string): C2paSignRequest {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new ProtocolError("request frame is not valid JSON");
  }
  if (!isRecord(value)) {
    throw new ProtocolError("request frame is not an object");
  }
  const o = value as Record<string, unknown>;
  const bad = (field: string, want: string): never => {
    throw new ProtocolError(`request field "${field}" must be ${want}`);
  };
  if (typeof o["id"] !== "number" || !Number.isInteger(o["id"])) {
    bad("id", "an integer");
  }
  if (o["op"] !== "sign") bad("op", '"sign"');
  for (const field of [
    "imageBase64",
    "manifestJson",
    "keyPem",
    "certChainPem",
  ] as const) {
    if (typeof o[field] !== "string" || (o[field] as string).length === 0) {
      bad(field, "a non-empty string");
    }
  }
  if (typeof o["embed"] !== "boolean") bad("embed", "a boolean");
  if (
    typeof o["timeoutMs"] !== "number" ||
    !Number.isFinite(o["timeoutMs"]) ||
    o["timeoutMs"] < 0
  ) {
    bad("timeoutMs", "a non-negative number");
  }
  let manifest: unknown;
  try {
    manifest = JSON.parse(o["manifestJson"] as string);
  } catch {
    throw new ProtocolError('request field "manifestJson" is not valid JSON');
  }
  if (!isRecord(manifest) || !Array.isArray(manifest["assertions"])) {
    throw new ProtocolError(
      'request field "manifestJson" must hold an object with an "assertions" array',
    );
  }
  return {
    id: o["id"] as number,
    op: "sign",
    imageBase64: o["imageBase64"] as string,
    manifestJson: o["manifestJson"] as string,
    keyPem: o["keyPem"] as string,
    certChainPem: o["certChainPem"] as string,
    embed: o["embed"] as boolean,
    timeoutMs: o["timeoutMs"] as number,
  };
}

/** Validate a response frame from the sidecar (client side, untrusted peer). */
export function parseC2paSignResponse(line: string): C2paSignResponse {
  let value: unknown;
  try {
    value = JSON.parse(line);
  } catch {
    throw new ProtocolError("response frame is not valid JSON");
  }
  if (!isRecord(value)) {
    throw new ProtocolError("response frame is not an object");
  }
  const o = value as Record<string, unknown>;
  if (typeof o["id"] !== "number" || !Number.isInteger(o["id"])) {
    throw new ProtocolError('response field "id" must be an integer');
  }
  if (typeof o["ok"] !== "boolean") {
    throw new ProtocolError('response field "ok" must be a boolean');
  }
  if (o["ok"] === true) {
    const signed = o["signedImageBase64"];
    const manifest = o["manifestBase64"];
    if (signed !== undefined && typeof signed !== "string") {
      throw new ProtocolError('response field "signedImageBase64" must be a string');
    }
    if (manifest !== undefined && typeof manifest !== "string") {
      throw new ProtocolError('response field "manifestBase64" must be a string');
    }
    return {
      id: o["id"],
      ok: true,
      ...(typeof signed === "string" ? { signedImageBase64: signed } : {}),
      ...(typeof manifest === "string" ? { manifestBase64: manifest } : {}),
    };
  }
  const err = o["error"];
  if (!isRecord(err) || typeof err["message"] !== "string") {
    throw new ProtocolError(
      'failed response must carry an "error" object with a message',
    );
  }
  return {
    id: o["id"],
    ok: false,
    error: {
      ...(typeof err["code"] === "string" ? { code: err["code"] } : {}),
      message: err["message"],
    },
  };
}

// -------------------------------------------------------------------------
// COSE algorithm selection
// -------------------------------------------------------------------------

/**
 * Map the operator's signing key to the COSE algorithm `c2patool` must use.
 *
 * `c2patool` defaults to `es256`; an RSA or Ed25519 key signed with the wrong
 * `alg` fails deep inside the binary, so the mapping lives here (shared by
 * client and server) and fails with a readable message instead.
 */
export function c2paAlgForKey(keyPem: string): string {
  let key: ReturnType<typeof createPrivateKey>;
  try {
    key = createPrivateKey(keyPem);
  } catch (err) {
    throw new C2paSidecarError(
      "C2PA_SIGNING_KEY: cannot parse the private key for algorithm selection",
      { cause: err },
    );
  }
  switch (key.asymmetricKeyType) {
    case "ec": {
      const curve = key.asymmetricKeyDetails?.["namedCurve"];
      switch (curve) {
        case "prime256v1":
          return "es256";
        case "secp384r1":
          return "es384";
        case "secp521r1":
          return "es512";
        default:
          throw new C2paSidecarError(
            `C2PA_SIGNING_KEY: EC curve "${String(curve)}" has no C2PA signing algorithm; use P-256, P-384 or P-521`,
          );
      }
    }
    case "rsa": {
      const size = key.asymmetricKeyDetails?.["modulusLength"];
      if (typeof size !== "number" || size < 2048) {
        throw new C2paSidecarError(
          "C2PA_SIGNING_KEY: RSA keys must be at least 2048 bits",
        );
      }
      return size >= 4096 ? "ps512" : size >= 3072 ? "ps384" : "ps256";
    }
    case "ed25519":
      return "ed25519";
    default:
      throw new C2paSidecarError(
        `C2PA_SIGNING_KEY: key type "${String(key.asymmetricKeyType)}" cannot sign C2PA claims; use EC, RSA or Ed25519`,
      );
  }
}

// -------------------------------------------------------------------------
// Socket client
// -------------------------------------------------------------------------

/** One sidecar signing call; mirrors the converter client's connection model. */
export interface C2paSignImageArgs {
  socketPath: string;
  /** Raw image bytes; must not exceed `C2PA_SIDECAR_MAX_IMAGE_BYTES`. */
  image: Buffer;
  manifestJson: string;
  keyPem: string;
  certChainPem: string;
  embed: boolean;
  timeoutMs?: number;
  signal?: AbortSignal;
  /** Request id; tests use it to interleave, production passes none. */
  id?: number;
}

export interface C2paSignedResult {
  /** Set when `embed` was requested: the asset with the manifest embedded. */
  signedImageBase64?: string;
  /** Set when `embed` was false: the external manifest store (base64). */
  manifestBase64?: string;
}

let nextRequestId = 1;

/**
 * Sign one image through the sidecar over a Unix socket.
 *
 * One connection per call, exactly like the converter client: connecting to a
 * Unix socket is a microsecond-scale syscall next to the signing work, and it
 * keeps cancellation trivial. A missing or refusing socket is the same
 * operator action as a missing binary — start the sidecar container — and
 * surfaces as `C2paSidecarError`.
 */
export function signImageViaSidecar(
  args: C2paSignImageArgs,
): Promise<C2paSignedResult> {
  const timeoutMs = args.timeoutMs ?? DEFAULT_C2PA_SIDECAR_TIMEOUT_MS;
  if (args.image.length === 0) {
    return Promise.reject(new C2paSidecarError("cannot sign an empty image"));
  }
  if (args.image.length > C2PA_SIDECAR_MAX_IMAGE_BYTES) {
    return Promise.reject(
      new C2paSidecarError(
        `image of ${args.image.length} bytes exceeds the ${C2PA_SIDECAR_MAX_IMAGE_BYTES} byte signing limit`,
      ),
    );
  }
  const request: C2paSignRequest = {
    id: args.id ?? nextRequestId++,
    op: "sign",
    imageBase64: args.image.toString("base64"),
    manifestJson: args.manifestJson,
    keyPem: args.keyPem,
    certChainPem: args.certChainPem,
    embed: args.embed,
    timeoutMs,
  };

  return new Promise<C2paSignedResult>((resolve, reject) => {
    const socket: Socket = connect({ path: args.socketPath });
    socket.setNoDelay(true);
    const decoder = new FrameDecoder(C2PA_SIDECAR_MAX_FRAME_BYTES);
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;

    const finish = (fn: () => void): void => {
      if (settled) return;
      settled = true;
      if (deadline !== undefined) clearTimeout(deadline);
      args.signal?.removeEventListener("abort", onAbort);
      socket.destroy();
      fn();
    };
    const fail = (error: unknown): void =>
      finish(() => reject(error instanceof Error ? error : new Error(String(error))));
    const succeed = (result: C2paSignedResult): void =>
      finish(() => resolve(result));

    function onAbort(): void {
      fail(new C2paSidecarError("C2PA signing was aborted"));
    }

    if (timeoutMs > 0) {
      deadline = setTimeout(() => {
        fail(
          new C2paSidecarError(
            `the C2PA sidecar did not answer within ${timeoutMs} ms`,
          ),
        );
      }, timeoutMs);
      deadline.unref();
    }
    if (args.signal !== undefined) {
      if (args.signal.aborted) {
        onAbort();
        return;
      }
      args.signal.addEventListener("abort", onAbort, { once: true });
    }

    socket.on("error", (err: NodeJS.ErrnoException) => {
      // A missing or refusing socket means the sidecar is not there. The
      // request already succeeded upstream, but an enabled deployment must
      // not answer unsigned — the route turns this into C2PA_UNAVAILABLE.
      if (
        err.code === "ENOENT" ||
        err.code === "ECONNREFUSED" ||
        err.code === "EACCES"
      ) {
        fail(
          new C2paSidecarError(
            `the C2PA sidecar is not reachable on ${args.socketPath} (${err.code}). ` +
              "Start the c2pa-sidecar container or set C2PA_MODE=off.",
            { cause: err },
          ),
        );
        return;
      }
      fail(new C2paSidecarError(`the C2PA sidecar socket failed: ${err.message}`, { cause: err }));
    });

    socket.on("end", () => {
      fail(new C2paSidecarError("the C2PA sidecar closed the connection before answering"));
    });

    socket.on("data", (chunk: Buffer) => {
      let frames: string[];
      try {
        frames = decoder.push(chunk);
      } catch (err) {
        fail(err);
        return;
      }
      for (const frame of frames) {
        let response: C2paSignResponse;
        try {
          response = parseC2paSignResponse(frame);
        } catch (err) {
          fail(err);
          return;
        }
        if (response.id !== request.id) continue; // another caller's reply
        if (response.ok === false) {
          fail(
            new C2paSidecarError(
              `the C2PA sidecar rejected the request${
                response.error.code !== undefined
                  ? ` (${response.error.code})`
                  : ""
              }: ${response.error.message}`,
            ),
          );
          return;
        }
        if (args.embed && response.signedImageBase64 === undefined) {
          fail(
            new C2paSidecarError(
              "the C2PA sidecar answered an embed request without signed image bytes",
            ),
          );
          return;
        }
        if (!args.embed && response.manifestBase64 === undefined) {
          fail(
            new C2paSidecarError(
              "the C2PA sidecar answered a sidecar request without a manifest store",
            ),
          );
          return;
        }
        succeed({
          ...(response.signedImageBase64 !== undefined
            ? { signedImageBase64: response.signedImageBase64 }
            : {}),
          ...(response.manifestBase64 !== undefined
            ? { manifestBase64: response.manifestBase64 }
            : {}),
        });
        return;
      }
    });

    socket.write(encodeFrame(request));
  });
}

// -------------------------------------------------------------------------
// Images-route marking policy
// -------------------------------------------------------------------------

/**
 * The contract the images route depends on: given the items of one upstream
 * images response plus the receipt binding, return items that all carry a
 * C2PA manifest — or throw. The route never inspects image bytes itself.
 */
export interface C2paImageMarking {
  readonly mode: "embed" | "sidecar";
  mark(args: {
    /** Resolved model id for the manifest's software agent. */
    model: string;
    /** The proxy Decision_Receipt this asset set is linked to. */
    receiptId: string;
    /** The receipt's response hash, carried in `io.atf.receipt`. */
    responseHash?: string;
    items: readonly Record<string, unknown>[];
    signal?: AbortSignal;
  }): Promise<Record<string, unknown>[]>;
}

export interface C2paMarkingOptions {
  mode: "embed" | "sidecar";
  socketPath: string;
  keyPem: string;
  certChainPem: string;
  timeoutMs?: number;
  maxImageBytes?: number;
  /** Transport for `url` items; production uses the Egress_Guard. */
  fetchFn?: typeof fetch;
}

/**
 * Build the marking implementation the images route uses.
 *
 * Per item (ADR 0071 decision 3):
 * - `b64_json` + `embed` mode → the sidecar returns the asset with the
 *   manifest embedded (PNG `caBX` / JPEG APP12 / WebP RIFF — parsed and
 *   written by the isolated binary, never here);
 * - `b64_json` + `sidecar` mode → the bytes stay untouched and the signed
 *   manifest store travels as a base64 `c2pa_manifest` field;
 * - `url` → the manifest is always the sidecar field. ATF does not serve
 *   proxy images from its own storage, so it must not rewrite third-party
 *   URLs; the bytes are fetched (through the Egress_Guard) only to compute
 *   the manifest's hard binding over them. The documented consequence: the
 *   binding is only as good as the provider serving identical bytes at that
 *   URL — see `docs/runbooks/c2pa-certificates.md`.
 *
 * Items carry neither field → the upstream answered something an images API
 * must not answer; with marking enabled that fails the request rather than
 * passing an unmarkable item through unsigned.
 */
export function createC2paImageMarking(
  options: C2paMarkingOptions,
): C2paImageMarking {
  const maxImageBytes = options.maxImageBytes ?? C2PA_SIDECAR_MAX_IMAGE_BYTES;
  const fetchFn = options.fetchFn ?? egressFetch;
  // Fail fast at wiring time, not on the first generation request: the same
  // key the sidecar will use must map to a COSE algorithm here.
  c2paAlgForKey(options.keyPem);
  return {
    mode: options.mode,
    async mark(args) {
      // One manifest per call: same model, same receipt, same instant — the
      // images of one request are one provenance event.
      const manifestJson = buildC2paManifestJson({
        model: args.model,
        receiptId: args.receiptId,
        ...(args.responseHash !== undefined
          ? { responseHash: args.responseHash }
          : {}),
        timestamp: new Date().toISOString(),
      });
      const marked: Record<string, unknown>[] = [];
      // Sequential on purpose: the sidecar is one process and the runtime
      // holds the images in memory; parallel calls would multiply peak
      // memory for no measurable gain.
      for (const item of args.items) {
        const b64 = item["b64_json"];
        const url = item["url"];
        if (typeof b64 === "string" && b64.length > 0) {
          const image = Buffer.from(b64, "base64");
          if (image.length === 0 || image.length > maxImageBytes) {
            throw new C2paSidecarError(
              `image of ${image.length} bytes is outside the 1..${maxImageBytes} byte signing limit`,
            );
          }
          const result = await signImageViaSidecar({
            socketPath: options.socketPath,
            image,
            manifestJson,
            keyPem: options.keyPem,
            certChainPem: options.certChainPem,
            embed: options.mode === "embed",
            ...(options.timeoutMs !== undefined
              ? { timeoutMs: options.timeoutMs }
              : {}),
            ...(args.signal !== undefined ? { signal: args.signal } : {}),
          });
          marked.push(
            options.mode === "embed"
              ? { ...item, b64_json: result.signedImageBase64 }
              : { ...item, c2pa_manifest: result.manifestBase64 },
          );
          continue;
        }
        if (typeof url === "string" && url.length > 0) {
          // Fetch only to bind: the manifest's hash must cover the asset the
          // URL points at. The URL itself is never rewritten.
          const image = await fetchImageBytes(fetchFn, url, maxImageBytes, args.signal);
          const result = await signImageViaSidecar({
            socketPath: options.socketPath,
            image,
            manifestJson,
            keyPem: options.keyPem,
            certChainPem: options.certChainPem,
            embed: false,
            ...(options.timeoutMs !== undefined
              ? { timeoutMs: options.timeoutMs }
              : {}),
            ...(args.signal !== undefined ? { signal: args.signal } : {}),
          });
          marked.push({ ...item, c2pa_manifest: result.manifestBase64 });
          continue;
        }
        throw new C2paSidecarError(
          "the images upstream returned an item without `b64_json` or `url`; " +
            "nothing to mark — refusing to answer with an unsigned item",
        );
      }
      return marked;
    },
  };
}

/**
 * Download one `url` item's bytes through the guarded transport. The URL
 * comes from an upstream provider response, so it crosses the same Egress_Guard
 * every other outbound call uses — no direct fetch, no private-network hops.
 */
async function fetchImageBytes(
  fetchFn: typeof fetch,
  url: string,
  maxBytes: number,
  signal: AbortSignal | undefined,
): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetchFn(url, {
      method: "GET",
      ...(signal !== undefined ? { signal } : {}),
    });
  } catch (err) {
    throw new C2paSidecarError(
      `could not fetch the image at ${url} to bind its manifest: ${
        err instanceof Error ? err.message : String(err)
      }`,
      { cause: err },
    );
  }
  if (!response.ok) {
    throw new C2paSidecarError(
      `the image URL answered ${response.status}; cannot bind a manifest to an unreachable asset`,
    );
  }
  const declared = response.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) {
    throw new C2paSidecarError(
      `image URL declares ${declared} bytes, above the ${maxBytes} byte signing limit`,
    );
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.length === 0 || bytes.length > maxBytes) {
    throw new C2paSidecarError(
      `image URL returned ${bytes.length} bytes, outside the 1..${maxBytes} byte signing limit`,
    );
  }
  return bytes;
}
