// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the C2PA sidecar server.
 *
 * The real `c2patool` binary is deliberately not required here: the server's
 * job is the contract around the binary (argument shape, scratch-directory
 * hygiene, error mapping, framing), and a stub script proves that contract
 * deterministically. `c2pa-reference-validator.test.ts` runs the reference
 * validator against the pinned binary itself.
 */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  C2PA_SIDECAR_MAX_FRAME_BYTES,
  encodeFrame,
  FrameDecoder,
  parseC2paSignResponse,
  signImageViaSidecar,
  type C2paSignResponse,
} from "../c2pa-sidecar.js";
import {
  imageExtensionForAsset,
  startC2paSidecarServer,
} from "../c2pa-sidecar-server.js";

// -------------------------------------------------------------------------
// Fixtures
// -------------------------------------------------------------------------

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
const JPEG = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3]);
const WEBP = Buffer.concat([
  Buffer.from("RIFF", "latin1"),
  Buffer.alloc(4),
  Buffer.from("WEBPVP8 ", "latin1"),
]);

const KEY_PEM = generateKeyPairSync("ec", { namedCurve: "prime256v1" })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString();
const CERT_PEM = "-----BEGIN CERTIFICATE-----\nstub\n-----END CERTIFICATE-----\n";
const MANIFEST = JSON.stringify({
  claim_generator_info: [{ name: "atf-runtime", version: "0.0.0-test" }],
  assertions: [{ label: "c2pa.actions.v2", data: { actions: [] } }],
});

let workDir: string;

/**
 * Write a stub signing binary. It records its argv, the manifest it was
 * given and whether the key/cert files existed, then produces output like
 * `c2patool` would: `-o out.<ext>` always, plus `<stem>.c2pa` when `-s`
 * (external store) was passed.
 */
async function writeStubBinary(
  name: string,
  body: string,
): Promise<{ binary: string; record: () => Promise<string> }> {
  const dir = await mkdtemp(join(workDir, `${name}-`));
  const binary = join(dir, "c2patool");
  const recordPath = join(dir, "record.txt");
  await writeFile(
    binary,
    `#!/bin/bash
record() { printf '%s\\n' "$*" >> "${recordPath}"; }
record "ARGV:$*"
[ -f key.pem ] && record "KEY_FILE_PRESENT" || record "KEY_FILE_MISSING"
[ -f cert.pem ] && record "CERT_FILE_PRESENT" || record "CERT_FILE_MISSING"
[ -f manifest.json ] && record "MANIFEST:$(cat manifest.json)" || record "MANIFEST_MISSING"
${body}
`,
  );
  await chmod(binary, 0o755);
  return {
    binary,
    record: async () => {
      try {
        return await readFile(recordPath, "utf8");
      } catch {
        return "";
      }
    },
  };
}

const SUCCESS_BODY = `
out=""
store=0
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2"; shift 2 ;;
    -s) store=1; shift ;;
    *) shift ;;
  esac
done
printf 'SIGNEDBYTES' > "$out"
if [ "$store" = "1" ]; then printf 'STOREBYTES' > "\${out%.*}.c2pa"; fi
exit 0
`;

beforeAll(async () => {
  workDir = await mkdtemp(join(tmpdir(), "atf-c2pa-server-test-"));
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
});

async function withServer<T>(
  binary: string,
  fn: (socketPath: string) => Promise<T>,
): Promise<T> {
  const socketPath = join(await mkdtemp(join(workDir, "run-")), "c2pa.sock");
  const server = await startC2paSidecarServer({
    socketPath,
    binary,
    log: () => undefined,
  });
  try {
    return await fn(server.socketPath);
  } finally {
    await server.close();
  }
}

function signArgs(socketPath: string, overrides: Record<string, unknown> = {}) {
  return {
    socketPath,
    image: PNG,
    manifestJson: MANIFEST,
    keyPem: KEY_PEM,
    certChainPem: CERT_PEM,
    embed: true,
    ...overrides,
  };
}

/**
 * Send one raw frame and collect frames back. Resolves once `stopAfterFrames`
 * replies arrived (the sidecar keeps the connection open otherwise) or when
 * the deadline passes — the deadline case is what proves "no reply".
 */
function rawExchange(
  socketPath: string,
  frame: string,
  closeAfterMs = 1500,
  stopAfterFrames = 1,
): Promise<string[]> {
  return new Promise((resolve, reject) => {
    const socket: Socket = connect(socketPath);
    const decoder = new FrameDecoder(C2PA_SIDECAR_MAX_FRAME_BYTES);
    const frames: string[] = [];
    const timer = setTimeout(() => {
      socket.destroy();
      resolve(frames);
    }, closeAfterMs);
    socket.on("connect", () => socket.write(frame));
    socket.on("data", (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        frames.push(line);
        if (frames.length >= stopAfterFrames) {
          clearTimeout(timer);
          socket.destroy();
          resolve(frames);
          return;
        }
      }
    });
    socket.on("close", () => {
      clearTimeout(timer);
      resolve(frames);
    });
    socket.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
  });
}

// -------------------------------------------------------------------------
// Format sniffing
// -------------------------------------------------------------------------

describe("imageExtensionForAsset", () => {
  test("recognises the committed formats by magic bytes", () => {
    expect(imageExtensionForAsset(PNG)).toBe("png");
    expect(imageExtensionForAsset(JPEG)).toBe("jpg");
    expect(imageExtensionForAsset(WEBP)).toBe("webp");
  });

  test("refuses anything else instead of guessing", () => {
    expect(() => imageExtensionForAsset(Buffer.from("GIF89a"))).toThrow(
      /only PNG, JPEG and WebP/,
    );
    expect(() => imageExtensionForAsset(Buffer.alloc(0))).toThrow(/only PNG/);
    // A RIFF container that is not WebP.
    expect(() =>
      imageExtensionForAsset(
        Buffer.concat([Buffer.from("RIFF", "latin1"), Buffer.alloc(4), Buffer.from("AVI ", "latin1")]),
      ),
    ).toThrow(/only PNG/);
  });
});

// -------------------------------------------------------------------------
// End-to-end through the socket, against the stub binary
// -------------------------------------------------------------------------

describe("startC2paSidecarServer", () => {
  test("embed mode invokes c2patool with the signing fields and returns the asset", async () => {
    const stub = await writeStubBinary("embed", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      const result = await signImageViaSidecar(signArgs(socketPath));
      expect(result.signedImageBase64).toBe(
        Buffer.from("SIGNEDBYTES").toString("base64"),
      );
      const record = await stub.record();
      expect(record).toContain("ARGV:asset.png -m manifest.json --create trainedAlgorithmicMedia -f -o out.png");
      expect(record).not.toContain("-s");
      expect(record).toContain("KEY_FILE_PRESENT");
      expect(record).toContain("CERT_FILE_PRESENT");
      // The manifest on disk carries the SignConfig fields c2patool reads.
      const manifestLine = record.split("\n").find((l) => l.startsWith("MANIFEST:"));
      const manifest = JSON.parse((manifestLine ?? "").slice("MANIFEST:".length)) as Record<string, unknown>;
      expect(manifest["alg"]).toBe("es256");
      expect(manifest["private_key"]).toBe("key.pem");
      expect(manifest["sign_cert"]).toBe("cert.pem");
      expect(manifest["assertions"]).toBeDefined();
    });
  });

  test("sidecar mode passes -s and returns the external store", async () => {
    const stub = await writeStubBinary("sidecar", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      const result = await signImageViaSidecar(
        signArgs(socketPath, { embed: false }),
      );
      expect(result.manifestBase64).toBe(
        Buffer.from("STOREBYTES").toString("base64"),
      );
      const record = await stub.record();
      expect(record).toContain("-s");
      expect(record).toContain("-o out.png");
    });
  });

  test("a JPEG asset becomes asset.jpg and out.jpg", async () => {
    const stub = await writeStubBinary("jpeg", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      await signImageViaSidecar(signArgs(socketPath, { image: JPEG }));
      expect(await stub.record()).toContain("ARGV:asset.jpg");
    });
  });

  test("a failing binary maps to SIGN_FAILED with the stderr tail", async () => {
    const stub = await writeStubBinary(
      "fail",
      `echo 'first line of noise' >&2
echo 'Error: bad certificate chain' >&2
exit 4`,
    );
    await withServer(stub.binary, async (socketPath) => {
      await expect(signImageViaSidecar(signArgs(socketPath))).rejects.toThrow(
        /SIGN_FAILED.*c2patool exited with code 4.*bad certificate chain/s,
      );
    });
  });

  test("a missing binary names the deployment fix", async () => {
    await withServer(join(workDir, "definitely-not-c2patool"), async (socketPath) => {
      await expect(signImageViaSidecar(signArgs(socketPath))).rejects.toThrow(
        /is not installed in the sidecar image/,
      );
    });
  });

  test("an unsupported asset never reaches the binary", async () => {
    const stub = await writeStubBinary("unsupported", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      await expect(
        signImageViaSidecar(signArgs(socketPath, { image: Buffer.from("GIF89a..") })),
      ).rejects.toThrow(/UNSUPPORTED_FORMAT/);
      expect(await stub.record()).toBe("");
    });
  });

  test("unusable key material fails before the binary runs", async () => {
    const stub = await writeStubBinary("badkey", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      await expect(
        signImageViaSidecar(signArgs(socketPath, { keyPem: "not a key" })),
      ).rejects.toThrow(/KEY_OR_MANIFEST/);
      expect(await stub.record()).toBe("");
    });
  });

  test("a binary that overruns its deadline is killed and reported", async () => {
    const stub = await writeStubBinary("slow", "sleep 5");
    await withServer(stub.binary, async (socketPath) => {
      // Raw frame: the client's own deadline equals the request timeout, so
      // only a direct exchange proves the *server* killed the child and
      // reported it, instead of the client giving up first.
      const frame = encodeFrame({
        id: 9,
        op: "sign",
        imageBase64: PNG.toString("base64"),
        manifestJson: MANIFEST,
        keyPem: KEY_PEM,
        certChainPem: CERT_PEM,
        embed: true,
        timeoutMs: 150,
      });
      const frames = await rawExchange(socketPath, frame, 3000);
      expect(frames).toHaveLength(1);
      const response = parseC2paSignResponse(frames[0] ?? "") as Extract<
        C2paSignResponse,
        { ok: false }
      >;
      expect(response.error.code).toBe("SIGN_FAILED");
      expect(response.error.message).toContain("did not finish within 150 ms");
    });
  });

  test("a malformed frame is rejected with BAD_REQUEST, id 0", async () => {
    const stub = await writeStubBinary("badreq", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      const frames = await rawExchange(socketPath, "this is not a request\n");
      expect(frames).toHaveLength(1);
      const response = parseC2paSignResponse(frames[0] ?? "") as Extract<
        C2paSignResponse,
        { ok: false }
      >;
      expect(response.ok).toBe(false);
      expect(response.id).toBe(0);
      expect(response.error.code).toBe("BAD_REQUEST");
    });
  });

  test("an image that decodes to zero bytes is refused with IMAGE_SIZE", async () => {
    const stub = await writeStubBinary("zerosize", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      // " " is a non-empty base64 field that decodes to nothing — the
      // client-side validator would never send this, the server must still
      // not hand an empty asset to the binary.
      const frame = encodeFrame({
        id: 1,
        op: "sign",
        imageBase64: " ",
        manifestJson: MANIFEST,
        keyPem: KEY_PEM,
        certChainPem: CERT_PEM,
        embed: true,
        timeoutMs: 1000,
      });
      const frames = await rawExchange(socketPath, frame);
      expect(frames).toHaveLength(1);
      const response = parseC2paSignResponse(frames[0] ?? "") as Extract<
        C2paSignResponse,
        { ok: false }
      >;
      expect(response.error.code).toBe("IMAGE_SIZE");
    });
  });

  test("a frame over the cap drops the connection without a reply", async () => {
    const stub = await writeStubBinary("oversize", SUCCESS_BODY);
    await withServer(stub.binary, async (socketPath) => {
      const frames = await rawExchange(
        socketPath,
        `${"x".repeat(C2PA_SIDECAR_MAX_FRAME_BYTES + 10)}\n`,
        500,
        1,
      );
      expect(frames).toHaveLength(0);
    });
  });

  test("close() removes the socket file", async () => {
    const stub = await writeStubBinary("cleanup", SUCCESS_BODY);
    const dir = await mkdtemp(join(workDir, "cleanup-"));
    const socketPath = join(dir, "c2pa.sock");
    const server = await startC2paSidecarServer({
      socketPath,
      binary: stub.binary,
      log: () => undefined,
    });
    await server.close();
    await expect(readFile(socketPath)).rejects.toThrow();
  });
});
