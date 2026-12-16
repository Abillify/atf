// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * c2pa-sidecar-server.ts
 *
 * The isolated C2PA signer (ADR 0071 decision 2).
 *
 * A minimal RPC server that runs the pinned `c2patool` binary on behalf of the
 * runtime. It exists so the component that parses and rewrites image bytes —
 * the part that touches attacker-influenced upstream output — can run in a
 * container with no network access, a read-only root filesystem, a non-root
 * UID and the default seccomp profile, while the runtime that holds API keys,
 * the database and the signing material keeps its own, smaller attack surface.
 *
 * Deliberately absent, exactly as in the ADR-0028 converter this mirrors:
 *
 *  - Any authentication. The socket is the trust boundary: it lives on a
 *    volume only the runtime and this container mount. The request carries
 *    the key material because the runtime holds it and this process must not
 *    read configuration — a token in front of the socket would add a secret
 *    to the request path without adding a boundary.
 *  - Any image parsing of its own. Format detection is magic-byte sniffing to
 *    pick the file extension `c2patool` needs; every real parse happens
 *    inside the binary.
 *  - Any persistence. Asset, manifest and key files live in a fresh
 *    `mkdtemp` directory per request and are removed when the request ends,
 *    success or failure. Nothing outlives one signing call.
 *
 * Run it as its own process (`dist/compliance/c2pa-sidecar-server.js`),
 * typically as a separate container next to the runtime.
 */

import { spawn } from "node:child_process";
import { createServer, type Socket } from "node:net";
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  c2paAlgForKey,
  C2PA_SIDECAR_MAX_FRAME_BYTES,
  C2PA_SIDECAR_MAX_IMAGE_BYTES,
  DEFAULT_C2PA_SIDECAR_SOCKET,
  encodeFrame,
  FrameDecoder,
  parseC2paSignRequest,
  type C2paSignRequest,
  type C2paSignResponse,
} from "./c2pa-sidecar.js";

/** Socket the sidecar listens on; must match the runtime's C2PA_SIDECAR_SOCKET. */
export { DEFAULT_C2PA_SIDECAR_SOCKET };

/** The signing binary. Pin the image tag; this name is fixed by ADR 0071. */
export const C2PA_SIDECAR_BINARY = "c2patool";

/** Fallback ceiling when a request asks for no timeout of its own. */
const DEFAULT_SIGN_TIMEOUT_MS = 30_000;
/** Hard ceiling for a caller-supplied sign timeout (see runC2patool). */
const MAX_SIGN_TIMEOUT_MS = 120_000;

export interface C2paSidecarServerOptions {
  /** Socket path to listen on. Its parent directory is created if missing. */
  socketPath?: string;
  /** Signing binary; override only for tests. */
  binary?: string;
  /** Log sink; defaults to console. */
  log?: (
    level: "info" | "warn" | "error",
    message: string,
    fields?: Record<string, unknown>,
  ) => void;
}

/**
 * Flatten an error for the wire. `C2paSidecarError` messages are written to
 * be shown (they name the operator action); anything else is reduced to its
 * message so an unexpected internal failure cannot leak a path or key detail
 * beyond what the message already says.
 */
function errorResponse(
  id: number,
  code: string,
  message: string,
): C2paSignResponse {
  return { id, ok: false, error: { code, message } };
}

/**
 * Detect the asset format from magic bytes and return the file extension
 * `c2patool` expects (its `format_from_path` is extension-based, and it
 * rejects output whose extension differs from the source's).
 *
 * Only the formats ADR 0071 commits to (PNG/JPEG/WebP) are accepted; anything
 * else fails as `UNSUPPORTED_FORMAT` rather than being guessed at.
 */
export function imageExtensionForAsset(bytes: Buffer): string {
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47
  ) {
    return "png";
  }
  if (bytes.length >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "jpg";
  }
  if (
    bytes.length >= 12 &&
    bytes.subarray(0, 4).toString("latin1") === "RIFF" &&
    bytes.subarray(8, 12).toString("latin1") === "WEBP"
  ) {
    return "webp";
  }
  throw new Error(
    "only PNG, JPEG and WebP assets can carry a C2PA manifest here",
  );
}

/**
 * Run `c2patool` on one prepared request directory. Resolves with the signed
 * asset bytes (embed) or the external manifest store (sidecar mode).
 *
 * No shell is involved: the binary is spawned with an argument array, so
 * neither the manifest content nor a crafted file name can become a command.
 * The child gets a minimal environment — no inherited secrets.
 */
function runC2patool(
  binary: string,
  dir: string,
  request: C2paSignRequest,
  log: NonNullable<C2paSidecarServerOptions["log"]>,
): Promise<Buffer> {
  // The timeout rides the IPC request, so it is caller-controlled: cap it
  // before it reaches setTimeout. An unbounded value would pin a pending
  // timer per request and outlive any real sign. There is deliberately no
  // lower clamp — callers may ask for a sub-second deadline, and the error
  // must report the timeout that was actually requested.
  const requestedMs = request.timeoutMs > 0 ? request.timeoutMs : DEFAULT_SIGN_TIMEOUT_MS;
  const timeoutMs = Math.min(requestedMs, MAX_SIGN_TIMEOUT_MS);
  const assetName = `asset.${imageExtensionForAsset(Buffer.from(request.imageBase64, "base64"))}`;
  const outName = `out.${assetName.slice(assetName.indexOf(".") + 1)}`;
  const args = [
    assetName,
    "-m",
    "manifest.json",
    // Create intent with the IPTC source type (ADR 0071 decision 4): the
    // content was produced by a generative model, not captured or edited.
    "--create",
    "trainedAlgorithmicMedia",
    "-f",
    "-o",
    outName,
  ];
  if (!request.embed) {
    // External store: c2patool writes <out stem>.c2pa next to the output and
    // leaves the asset bytes untouched.
    args.push("-s");
  }
  const storeName = `${outName.slice(0, outName.lastIndexOf("."))}.c2pa`;

  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(binary, args, {
      cwd: dir,
      env: {
        PATH: process.env["PATH"] ?? "/usr/local/bin:/usr/bin:/bin",
        // Point the binary's settings lookup at the (empty) request
        // directory so a stray c2pa.toml in a shared HOME cannot alter
        // signing behaviour.
        XDG_CONFIG_HOME: dir,
        HOME: dir,
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`c2patool did not finish within ${timeoutMs} ms`));
    }, timeoutMs); // codeql[js/resource-exhaustion] timeoutMs is capped at MAX_SIGN_TIMEOUT_MS above
    timer.unref();
    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      if (stdout.length > 1_000_000) stdout = stdout.slice(0, 1_000_000);
    });
    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
      if (stderr.length > 200_000) stderr = stderr.slice(0, 200_000);
    });
    child.on("error", (err: NodeJS.ErrnoException) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(
        err.code === "ENOENT"
          ? new Error(
              `the signing binary "${binary}" is not installed in the sidecar image`,
            )
          : err,
      );
    });
    child.on("close", (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (code !== 0) {
        // c2patool reports its failures on stderr; keep the tail, it names
        // the reason (bad key, unsupported format, ...).
        const tail = stderr.trim().split("\n").slice(-3).join(" | ");
        log("warn", "c2pa-sidecar: c2patool failed", { code, tail });
        reject(new Error(`c2patool exited with code ${String(code)}: ${tail}`));
        return;
      }
      const produced = request.embed ? outName : storeName;
      readFileBounded(join(dir, produced), C2PA_SIDECAR_MAX_FRAME_BYTES).then(
        resolve,
        reject,
      );
    });
  });
}

/** Read a produced file, refusing anything beyond the frame ceiling. */
async function readFileBounded(path: string, maxBytes: number): Promise<Buffer> {
  const info = await stat(path);
  if (info.size > maxBytes) {
    throw new Error(
      `c2patool produced ${String(info.size)} bytes, above the ${String(maxBytes)} byte frame limit`,
    );
  }
  return readFile(path);
}

/**
 * Sign one request: fresh temp dir, asset + key + cert + manifest written to
 * it, binary invoked, result read back, directory removed. The manifest JSON
 * gains the three signing fields `c2patool`'s `SignConfig` reads (`alg`,
 * `private_key`, `sign_cert` as file names relative to the manifest); the
 * content fields stay exactly as the runtime's builder produced them.
 */
async function handleSignRequest(
  request: C2paSignRequest,
  binary: string,
  log: NonNullable<C2paSidecarServerOptions["log"]>,
): Promise<C2paSignResponse> {
  const image = Buffer.from(request.imageBase64, "base64");
  if (image.length === 0 || image.length > C2PA_SIDECAR_MAX_IMAGE_BYTES) {
    return errorResponse(
      request.id,
      "IMAGE_SIZE",
      `image decodes to ${String(image.length)} bytes, outside the 1..${String(
        C2PA_SIDECAR_MAX_IMAGE_BYTES,
      )} byte signing limit`,
    );
  }
  let dir: string;
  try {
    dir = await mkdtemp(join(tmpdir(), "atf-c2pa-"));
  } catch (err) {
    return errorResponse(
      request.id,
      "SIDECAR_INTERNAL",
      `could not create a scratch directory: ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  try {
    let extension: string;
    try {
      extension = imageExtensionForAsset(image);
    } catch (err) {
      return errorResponse(
        request.id,
        "UNSUPPORTED_FORMAT",
        err instanceof Error ? err.message : String(err),
      );
    }
    let signConfig: Record<string, unknown>;
    try {
      signConfig = {
        ...(JSON.parse(request.manifestJson) as Record<string, unknown>),
        alg: c2paAlgForKey(request.keyPem),
        private_key: "key.pem",
        sign_cert: "cert.pem",
      };
    } catch (err) {
      return errorResponse(
        request.id,
        "KEY_OR_MANIFEST",
        `signing material or manifest rejected before invocation: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
    await writeFile(join(dir, `asset.${extension}`), image);
    // 0o600: the scratch directory is per-request and short-lived, but the
    // key file should never be group- or world-readable even inside it.
    await writeFile(join(dir, "key.pem"), request.keyPem, { mode: 0o600 });
    await writeFile(join(dir, "cert.pem"), request.certChainPem, { mode: 0o600 });
    await writeFile(join(dir, "manifest.json"), JSON.stringify(signConfig));
    const produced = await runC2patool(binary, dir, request, log);
    return request.embed
      ? { id: request.id, ok: true, signedImageBase64: produced.toString("base64") }
      : { id: request.id, ok: true, manifestBase64: produced.toString("base64") };
  } catch (err) {
    return errorResponse(
      request.id,
      "SIGN_FAILED",
      err instanceof Error ? err.message : String(err),
    );
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Handle one connection: read requests until it closes, answering each.
 *
 * A framing violation drops the connection rather than replying — a peer that
 * cannot frame a request cannot be trusted to route a response. Requests on
 * one connection are dispatched without waiting for each other, mirroring the
 * converter server.
 */
function handleConnection(
  socket: Socket,
  binary: string,
  log: NonNullable<C2paSidecarServerOptions["log"]>,
): void {
  const decoder = new FrameDecoder(C2PA_SIDECAR_MAX_FRAME_BYTES);
  socket.on("data", (chunk: Buffer) => {
    let lines: string[];
    try {
      lines = decoder.push(chunk);
    } catch (err) {
      log("warn", "c2pa-sidecar: dropping connection, framing violation", {
        error: err instanceof Error ? err.message : String(err),
      });
      socket.destroy();
      return;
    }
    for (const line of lines) {
      let request: C2paSignRequest;
      try {
        request = parseC2paSignRequest(line);
      } catch (err) {
        // The id is unknown (that is what failed), so 0 is echoed; the client
        // ignores foreign ids and its deadline closes the call.
        socket.write(
          encodeFrame(
            errorResponse(
              0,
              "BAD_REQUEST",
              err instanceof Error ? err.message : String(err),
            ),
          ),
        );
        continue;
      }
      void handleSignRequest(request, binary, log).then(
        (response) => {
          if (socket.writable) socket.write(encodeFrame(response));
        },
        (err: unknown) => {
          log("error", "c2pa-sidecar: unhandled signing failure", {
            error: err instanceof Error ? err.message : String(err),
          });
          if (socket.writable) {
            socket.write(
              encodeFrame(
                errorResponse(
                  request.id,
                  "SIGN_FAILED",
                  err instanceof Error ? err.message : String(err),
                ),
              ),
            );
          }
        },
      );
    }
  });
  socket.on("error", () => {
    // Peer vanished mid-frame; nothing to report to a socket that is gone.
  });
}

/**
 * Start the sidecar listener. Resolves once the socket is ready to accept —
 * the runtime's first signing call then either connects or fails with a clear
 * "not reachable" error, never a race against the listener.
 */
export function startC2paSidecarServer(
  options: C2paSidecarServerOptions = {},
): Promise<{ close(): Promise<void>; socketPath: string }> {
  const socketPath = options.socketPath ?? DEFAULT_C2PA_SIDECAR_SOCKET;
  const binary = options.binary ?? C2PA_SIDECAR_BINARY;
  const log =
    options.log ??
    ((level: "info" | "warn" | "error", message: string) => {
      console[level](`${message}`);
    });
  const server = createServer((socket) => handleConnection(socket, binary, log));
  return (async () => {
    await mkdir(dirname(socketPath), { recursive: true });
    // A stale socket file from a crashed run would block listen().
    await rm(socketPath, { force: true });
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => {
        server.removeListener("error", reject);
        resolve();
      });
    });
    log("info", `c2pa-sidecar listening on ${socketPath}`);
    return {
      socketPath,
      close: () =>
        new Promise<void>((resolve, reject) => {
          server.close((err) => {
            void rm(socketPath, { force: true });
            if (err !== undefined && err !== null) reject(err);
            else resolve();
          });
        }),
    };
  })();
}

const isMainModule =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMainModule) {
  startC2paSidecarServer({
    ...(process.env["C2PA_SIDECAR_SOCKET"] !== undefined
      ? { socketPath: process.env["C2PA_SIDECAR_SOCKET"] }
      : {}),
    ...(process.env["C2PA_SIDECAR_BINARY"] !== undefined
      ? { binary: process.env["C2PA_SIDECAR_BINARY"] }
      : {}),
  }).catch((err: unknown) => {
    console.error("c2pa-sidecar failed to start:", err);
    process.exit(1);
  });

  const shutdown = (signal: string): void => {
    console.info(`c2pa-sidecar shutting down (${signal})`);
    process.exit(0);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}
