// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the C2PA sidecar client and marking policy.
 *
 * The fake sidecar speaks the real protocol (frames in, frames out) so the
 * client's framing, id matching, deadline and failure paths are exercised
 * against a socket, not a mock function. The signing binary itself is
 * covered by `c2pa-sidecar-server.test.ts` with a stub; the reference
 * validator runs in `c2pa-reference-validator.test.ts`.
 */

import { describe, expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  c2paAlgForKey,
  C2PA_SIDECAR_MAX_FRAME_BYTES,
  C2PA_SIDECAR_MAX_IMAGE_BYTES,
  C2paSidecarError,
  createC2paImageMarking,
  encodeFrame,
  FrameDecoder,
  parseC2paSignRequest,
  parseC2paSignResponse,
  ProtocolError,
  signImageViaSidecar,
  type C2paSignRequest,
  type C2paSignResponse,
} from "../c2pa-sidecar.js";

// -------------------------------------------------------------------------
// Helpers
// -------------------------------------------------------------------------

function ecKeyPem(): string {
  return generateKeyPairSync("ec", { namedCurve: "prime256v1" })
    .privateKey.export({ type: "pkcs8", format: "pem" })
    .toString();
}

const DUMMY_CERT = "-----BEGIN CERTIFICATE-----\ndummy\n-----END CERTIFICATE-----\n";

const VALID_MANIFEST = JSON.stringify({
  claim_generator_info: [{ name: "atf-runtime", version: "0.0.0-test" }],
  assertions: [{ label: "c2pa.actions.v2", data: { actions: [] } }],
});

interface FakeSidecar {
  socketPath: string;
  requests: C2paSignRequest[];
  close(): Promise<void>;
}

/**
 * A sidecar stand-in on a real Unix socket. `onRequest` returns the frame to
 * answer with, or `null` to stay silent (for timeout/abort tests).
 */
async function startFakeSidecar(
  onRequest: (request: C2paSignRequest) => C2paSignResponse | null,
): Promise<FakeSidecar> {
  const dir = await mkdtemp(join(tmpdir(), "atf-c2pa-fake-"));
  const socketPath = join(dir, "c2pa.sock");
  const requests: C2paSignRequest[] = [];
  const server: Server = createServer((socket: Socket) => {
    const decoder = new FrameDecoder(C2PA_SIDECAR_MAX_FRAME_BYTES);
    socket.on("data", (chunk: Buffer) => {
      for (const line of decoder.push(chunk)) {
        const request = parseC2paSignRequest(line);
        requests.push(request);
        const response = onRequest(request);
        if (response !== null && socket.writable) {
          socket.write(encodeFrame(response));
        }
      }
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>((resolve) => server.listen(socketPath, resolve));
  return {
    socketPath,
    requests,
    close: () =>
      new Promise<void>((resolve) => {
        server.close(() => {
          void rm(dir, { recursive: true, force: true });
          resolve();
        });
      }),
  };
}

const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4,
]);

function baseSignArgs(
  socketPath: string,
  overrides: Partial<Parameters<typeof signImageViaSidecar>[0]> = {},
): Parameters<typeof signImageViaSidecar>[0] {
  return {
    socketPath,
    image: PNG_BYTES,
    manifestJson: VALID_MANIFEST,
    keyPem: ecKeyPem(),
    certChainPem: DUMMY_CERT,
    embed: true,
    ...overrides,
  };
}

// -------------------------------------------------------------------------
// Framing
// -------------------------------------------------------------------------

describe("FrameDecoder", () => {
  test("returns complete frames and buffers partial ones", () => {
    const decoder = new FrameDecoder(1024);
    expect(decoder.push(Buffer.from('{"a":1}\n{"b":'))).toEqual(['{"a":1}']);
    expect(decoder.push(Buffer.from("2}\n"))).toEqual(['{"b":2}']);
    expect(decoder.push(Buffer.from("\n"))).toEqual([]); // blank lines tolerated
  });

  test("a frame over the cap is a protocol violation, not an allocation", () => {
    const decoder = new FrameDecoder(16);
    expect(() => decoder.push(Buffer.from(`${"x".repeat(20)}\n`))).toThrow(
      ProtocolError,
    );
    // Incomplete but already over-cap input fails on arrival, not on newline.
    expect(() => decoder.push(Buffer.from("x".repeat(17)))).toThrow(
      ProtocolError,
    );
  });

  test("encodeFrame emits one compact JSON line", () => {
    expect(encodeFrame({ a: 1 })).toBe('{"a":1}\n');
  });
});

// -------------------------------------------------------------------------
// Request validation (server side of the boundary)
// -------------------------------------------------------------------------

describe("parseC2paSignRequest", () => {
  const good: C2paSignRequest = {
    id: 7,
    op: "sign",
    imageBase64: PNG_BYTES.toString("base64"),
    manifestJson: VALID_MANIFEST,
    keyPem: "key",
    certChainPem: "cert",
    embed: false,
    timeoutMs: 1000,
  };

  test("accepts a well-formed request", () => {
    expect(parseC2paSignRequest(JSON.stringify(good))).toEqual(good);
  });

  const negatives: [string, Record<string, unknown>][] = [
    ["missing id", { ...good, id: undefined }],
    ["non-integer id", { ...good, id: 1.5 }],
    ["wrong op", { ...good, op: "verify" }],
    ["empty image", { ...good, imageBase64: "" }],
    ["non-string key", { ...good, keyPem: 42 }],
    ["missing cert chain", { ...good, certChainPem: undefined }],
    ["non-boolean embed", { ...good, embed: "yes" }],
    ["negative timeout", { ...good, timeoutMs: -1 }],
    ["non-number timeout", { ...good, timeoutMs: "1000" }],
  ];
  for (const [name, value] of negatives) {
    test(`rejects ${name}`, () => {
      expect(() => parseC2paSignRequest(JSON.stringify(value))).toThrow(
        ProtocolError,
      );
    });
  }

  test("rejects a manifest without an assertions array", () => {
    expect(() =>
      parseC2paSignRequest(
        JSON.stringify({ ...good, manifestJson: JSON.stringify({ title: "x" }) }),
      ),
    ).toThrow(/assertions/);
  });

  test("rejects non-JSON frames and non-objects", () => {
    expect(() => parseC2paSignRequest("not json")).toThrow(ProtocolError);
    expect(() => parseC2paSignRequest("[1,2]")).toThrow(ProtocolError);
  });
});

describe("parseC2paSignResponse", () => {
  test("accepts ok responses with either payload", () => {
    expect(
      parseC2paSignResponse(JSON.stringify({ id: 1, ok: true, signedImageBase64: "AAA=" })),
    ).toEqual({ id: 1, ok: true, signedImageBase64: "AAA=" });
    expect(
      parseC2paSignResponse(JSON.stringify({ id: 2, ok: true, manifestBase64: "AAA=" })),
    ).toEqual({ id: 2, ok: true, manifestBase64: "AAA=" });
  });

  test("accepts a failure with a message", () => {
    expect(
      parseC2paSignResponse(
        JSON.stringify({ id: 3, ok: false, error: { code: "X", message: "boom" } }),
      ),
    ).toEqual({ id: 3, ok: false, error: { code: "X", message: "boom" } });
  });

  test("rejects malformed responses", () => {
    expect(() => parseC2paSignResponse("nope")).toThrow(ProtocolError);
    expect(() => parseC2paSignResponse(JSON.stringify({ id: 1 }))).toThrow(/ok/);
    expect(() =>
      parseC2paSignResponse(JSON.stringify({ id: 1, ok: false, error: {} })),
    ).toThrow(/message/);
    expect(() =>
      parseC2paSignResponse(
        JSON.stringify({ id: 1, ok: true, signedImageBase64: 7 }),
      ),
    ).toThrow(/string/);
  });
});

// -------------------------------------------------------------------------
// COSE algorithm mapping
// -------------------------------------------------------------------------

describe("c2paAlgForKey", () => {
  test("maps EC curves to their ES algorithms", () => {
    for (const [curve, alg] of [
      ["prime256v1", "es256"],
      ["secp384r1", "es384"],
      ["secp521r1", "es512"],
    ] as const) {
      const pem = generateKeyPairSync("ec", { namedCurve: curve })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString();
      expect(c2paAlgForKey(pem)).toBe(alg);
    }
  });

  test("maps RSA sizes to their PS algorithms", () => {
    for (const [size, alg] of [
      [2048, "ps256"],
      [3072, "ps384"],
    ] as const) {
      const pem = generateKeyPairSync("rsa", { modulusLength: size })
        .privateKey.export({ type: "pkcs8", format: "pem" })
        .toString();
      expect(c2paAlgForKey(pem)).toBe(alg);
    }
  });

  test("maps Ed25519", () => {
    const pem = generateKeyPairSync("ed25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(c2paAlgForKey(pem)).toBe("ed25519");
  });

  test("rejects a key type without a C2PA algorithm", () => {
    const pem = generateKeyPairSync("x25519")
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(() => c2paAlgForKey(pem)).toThrow(/cannot sign C2PA claims/);
  });

  test("rejects an undersized RSA key", () => {
    // The 1024-bit key exists only to prove c2paAlgForKey rejects undersized
    // keys — the test asserts the rejection. It never signs or protects
    // anything.
    // codeql[js/insufficient-key-size]
    const pem = generateKeyPairSync("rsa", { modulusLength: 1024 })
      .privateKey.export({ type: "pkcs8", format: "pem" })
      .toString();
    expect(() => c2paAlgForKey(pem)).toThrow(/at least 2048 bits/);
  });

  test("rejects unparseable key material", () => {
    expect(() => c2paAlgForKey("-----BEGIN PRIVATE KEY-----\nnope\n")).toThrow(
      C2paSidecarError,
    );
  });
});

// -------------------------------------------------------------------------
// Socket client
// -------------------------------------------------------------------------

describe("signImageViaSidecar", () => {
  test("embed round trip returns the signed asset", async () => {
    const sidecar = await startFakeSidecar((request) => ({
      id: request.id,
      ok: true,
      signedImageBase64: `SIGNED:${request.imageBase64}`,
    }));
    try {
      const result = await signImageViaSidecar(baseSignArgs(sidecar.socketPath));
      expect(result.signedImageBase64).toBe(`SIGNED:${PNG_BYTES.toString("base64")}`);
      expect(sidecar.requests).toHaveLength(1);
      expect(sidecar.requests[0]?.embed).toBe(true);
      expect(sidecar.requests[0]?.manifestJson).toBe(VALID_MANIFEST);
    } finally {
      await sidecar.close();
    }
  });

  test("sidecar mode returns the manifest store", async () => {
    const sidecar = await startFakeSidecar((request) => ({
      id: request.id,
      ok: true,
      manifestBase64: "AAEC",
    }));
    try {
      const result = await signImageViaSidecar(
        baseSignArgs(sidecar.socketPath, { embed: false }),
      );
      expect(result.manifestBase64).toBe("AAEC");
      expect(result.signedImageBase64).toBeUndefined();
    } finally {
      await sidecar.close();
    }
  });

  test("a sidecar error answer surfaces its code and message", async () => {
    const sidecar = await startFakeSidecar((request) => ({
      id: request.id,
      ok: false,
      error: { code: "UNSUPPORTED_FORMAT", message: "only PNG, JPEG and WebP" },
    }));
    try {
      await expect(
        signImageViaSidecar(baseSignArgs(sidecar.socketPath)),
      ).rejects.toThrow(/UNSUPPORTED_FORMAT.*only PNG, JPEG and WebP/s);
    } finally {
      await sidecar.close();
    }
  });

  test("an embed answer without image bytes is a protocol failure", async () => {
    const sidecar = await startFakeSidecar((request) => ({
      id: request.id,
      ok: true,
    }));
    try {
      await expect(
        signImageViaSidecar(baseSignArgs(sidecar.socketPath)),
      ).rejects.toThrow(/without signed image bytes/);
    } finally {
      await sidecar.close();
    }
  });

  test("replies for other ids are skipped until the matching one arrives", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-c2pa-ids-"));
    const socketPath = join(dir, "c2pa.sock");
    const server = createServer((socket) => {
      const decoder = new FrameDecoder(C2PA_SIDECAR_MAX_FRAME_BYTES);
      socket.on("data", (chunk: Buffer) => {
        for (const line of decoder.push(chunk)) {
          const request = parseC2paSignRequest(line);
          // A foreign reply first (another caller's), then the real one.
          socket.write(
            encodeFrame({
              id: request.id + 100,
              ok: true,
              signedImageBase64: "Rk9SRUlHTg==",
            }),
          );
          socket.write(
            encodeFrame({ id: request.id, ok: true, signedImageBase64: "RA==" }),
          );
        }
      });
      socket.on("error", () => undefined);
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      const result = await signImageViaSidecar(
        baseSignArgs(socketPath, { id: 1 }),
      );
      expect(result.signedImageBase64).toBe("RA==");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a missing socket is a visible deployment error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "atf-c2pa-gone-"));
    try {
      await expect(
        signImageViaSidecar(baseSignArgs(join(dir, "absent.sock"))),
      ).rejects.toThrow(/not reachable.*Start the c2pa-sidecar container/s);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a peer that closes before answering fails the call", async () => {
    const sidecar = await startFakeSidecar(() => null);
    // Replace the silent handler with one that hangs up on receipt.
    await sidecar.close();
    const dir = await mkdtemp(join(tmpdir(), "atf-c2pa-hangup-"));
    const socketPath = join(dir, "c2pa.sock");
    const server = createServer((socket) => {
      socket.on("data", () => socket.destroy());
    });
    await new Promise<void>((resolve) => server.listen(socketPath, resolve));
    try {
      await expect(
        signImageViaSidecar(baseSignArgs(socketPath)),
      ).rejects.toThrow(/closed the connection before answering/);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the deadline fires when the sidecar stays silent", async () => {
    const sidecar = await startFakeSidecar(() => null);
    try {
      await expect(
        signImageViaSidecar(baseSignArgs(sidecar.socketPath, { timeoutMs: 60 })),
      ).rejects.toThrow(/did not answer within 60 ms/);
    } finally {
      await sidecar.close();
    }
  });

  test("an abort signal cancels a pending call", async () => {
    const sidecar = await startFakeSidecar(() => null);
    try {
      const controller = new AbortController();
      setTimeout(() => controller.abort(), 20);
      await expect(
        signImageViaSidecar(
          baseSignArgs(sidecar.socketPath, {
            timeoutMs: 5000,
            signal: controller.signal,
          }),
        ),
      ).rejects.toThrow(/aborted/);
    } finally {
      await sidecar.close();
    }
  });

  test("empty and oversized images are refused before connecting", async () => {
    await expect(
      signImageViaSidecar({
        ...baseSignArgs("/nonexistent/sock"),
        image: Buffer.alloc(0),
      }),
    ).rejects.toThrow(/empty image/);
    await expect(
      signImageViaSidecar({
        ...baseSignArgs("/nonexistent/sock"),
        image: Buffer.alloc(C2PA_SIDECAR_MAX_IMAGE_BYTES + 1),
      }),
    ).rejects.toThrow(/signing limit/);
  });
});

// -------------------------------------------------------------------------
// Marking policy (images route contract)
// -------------------------------------------------------------------------

describe("createC2paImageMarking", () => {
  test("embed mode replaces b64_json with the signed asset", async () => {
    const sidecar = await startFakeSidecar((request) => ({
      id: request.id,
      ok: true,
      signedImageBase64: `SIGNED:${request.imageBase64}`,
    }));
    try {
      const marking = createC2paImageMarking({
        mode: "embed",
        socketPath: sidecar.socketPath,
        keyPem: ecKeyPem(),
        certChainPem: DUMMY_CERT,
      });
      const marked = await marking.mark({
        model: "draw-model",
        receiptId: "rec-1",
        responseHash: "a".repeat(64),
        items: [{ b64_json: PNG_BYTES.toString("base64") }],
      });
      expect(marked).toEqual([
        { b64_json: `SIGNED:${PNG_BYTES.toString("base64")}` },
      ]);
      // One manifest for the whole call, carrying the receipt linkage.
      expect(sidecar.requests).toHaveLength(1);
      const manifest = JSON.parse(sidecar.requests[0]?.manifestJson ?? "{}") as {
        assertions: { label: string; data: Record<string, unknown> }[];
      };
      const receipt = manifest.assertions.find((a) => a.label === "io.atf.receipt");
      expect(receipt?.data["receipt_id"]).toBe("rec-1");
      expect(receipt?.data["response_hash"]).toBe("a".repeat(64));
    } finally {
      await sidecar.close();
    }
  });

  test("sidecar mode keeps the bytes and adds c2pa_manifest", async () => {
    const sidecar = await startFakeSidecar((request) => ({
      id: request.id,
      ok: true,
      manifestBase64: "TUFOSUVTVA==",
    }));
    try {
      const marking = createC2paImageMarking({
        mode: "sidecar",
        socketPath: sidecar.socketPath,
        keyPem: ecKeyPem(),
        certChainPem: DUMMY_CERT,
      });
      const b64 = PNG_BYTES.toString("base64");
      const marked = await marking.mark({
        model: "draw-model",
        receiptId: "rec-2",
        items: [{ b64_json: b64 }],
      });
      expect(marked).toEqual([{ b64_json: b64, c2pa_manifest: "TUFOSUVTVA==" }]);
      expect(sidecar.requests[0]?.embed).toBe(false);
    } finally {
      await sidecar.close();
    }
  });

  test("url items are fetched through the guarded transport and get the sidecar field", async () => {
    const sidecar = await startFakeSidecar((request) => ({
      id: request.id,
      ok: true,
      manifestBase64: "TUFO",
    }));
    const fetched: string[] = [];
    try {
      const marking = createC2paImageMarking({
        mode: "embed", // even embed mode must not rewrite a third-party URL
        socketPath: sidecar.socketPath,
        keyPem: ecKeyPem(),
        certChainPem: DUMMY_CERT,
        fetchFn: (async (input: string | URL | Request) => {
          fetched.push(String(input));
          return new Response(PNG_BYTES, {
            status: 200,
            headers: { "content-type": "image/png" },
          });
        }) as unknown as typeof fetch,
      });
      const marked = await marking.mark({
        model: "draw-model",
        receiptId: "rec-3",
        items: [{ url: "https://provider.invalid/img.png" }],
      });
      expect(fetched).toEqual(["https://provider.invalid/img.png"]);
      expect(marked).toEqual([
        { url: "https://provider.invalid/img.png", c2pa_manifest: "TUFO" },
      ]);
    } finally {
      await sidecar.close();
    }
  });

  test("an unreachable url item fails the request instead of passing it through", async () => {
    const sidecar = await startFakeSidecar(() => null);
    try {
      const marking = createC2paImageMarking({
        mode: "sidecar",
        socketPath: sidecar.socketPath,
        keyPem: ecKeyPem(),
        certChainPem: DUMMY_CERT,
        fetchFn: (async () => new Response("gone", { status: 410 })) as unknown as typeof fetch,
      });
      await expect(
        marking.mark({
          model: "draw-model",
          receiptId: "rec-4",
          items: [{ url: "https://provider.invalid/gone.png" }],
        }),
      ).rejects.toThrow(/answered 410/);
    } finally {
      await sidecar.close();
    }
  });

  test("an item without b64_json or url is refused, not passed unsigned", async () => {
    const sidecar = await startFakeSidecar(() => null);
    try {
      const marking = createC2paImageMarking({
        mode: "embed",
        socketPath: sidecar.socketPath,
        keyPem: ecKeyPem(),
        certChainPem: DUMMY_CERT,
      });
      await expect(
        marking.mark({ model: "draw-model", receiptId: "rec-5", items: [{ revised_prompt: "?" }] }),
      ).rejects.toThrow(/refusing to answer with an unsigned item/);
    } finally {
      await sidecar.close();
    }
  });

  test("an oversized b64 item is refused before the sidecar is asked", async () => {
    const sidecar = await startFakeSidecar(() => null);
    try {
      const marking = createC2paImageMarking({
        mode: "embed",
        socketPath: sidecar.socketPath,
        keyPem: ecKeyPem(),
        certChainPem: DUMMY_CERT,
        maxImageBytes: 8,
      });
      await expect(
        marking.mark({
          model: "draw-model",
          receiptId: "rec-6",
          items: [{ b64_json: Buffer.alloc(9).toString("base64") }],
        }),
      ).rejects.toThrow(/outside the 1\.\.8 byte signing limit/);
      expect(sidecar.requests).toHaveLength(0);
    } finally {
      await sidecar.close();
    }
  });

  test("wiring fails fast on a key with no C2PA algorithm", () => {
    expect(() =>
      createC2paImageMarking({
        mode: "embed",
        socketPath: "/nonexistent/sock",
        keyPem: "-----BEGIN PRIVATE KEY-----\nbroken\n-----END PRIVATE KEY-----\n",
        certChainPem: DUMMY_CERT,
      }),
    ).toThrow(C2paSidecarError);
  });
});
