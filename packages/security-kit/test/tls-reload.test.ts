// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * TLS material validation and hot reload (ADR 0070 (b)).
 *
 * Certificates are generated with `openssl` into a temp directory. The
 * reload test starts a real HTTPS server through `startNodeTlsReload`,
 * swaps the certificate files (once in place, once via atomic rename) and
 * asserts that a fresh connection sees the new certificate while the old
 * one keeps serving until then. Skipped when `openssl` is not available.
 */

import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterAll, describe, expect, test } from "bun:test";
import {
  createServerWithOptionalTls,
  readServerTlsMaterial,
  startNodeTlsReload,
  TlsServerConfigError,
  validateServerTlsMaterial,
  watchServerTlsFiles,
} from "../src/index.js";

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = hasOpenssl() ? mkdtempSync(join(tmpdir(), "atf-tls-reload-")) : "";
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

/** CA plus two distinct server certificates (differing serial numbers). */
function generateFixtures(): void {
  const openssl = (args: string[]): void => {
    execFileSync("openssl", args, { stdio: "ignore" });
  };
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=atf-reload-ca", "-keyout", join(dir, "ca-key.pem"),
    "-out", join(dir, "ca.pem")]);
  for (const name of ["one", "two"]) {
    openssl(["req", "-newkey", "rsa:2048", "-nodes",
      "-subj", `/CN=${name}.reload.test`, "-keyout", join(dir, `${name}-key.pem`),
      "-out", join(dir, `${name}.csr`)]);
    const ext = join(dir, `${name}-ext.cnf`);
    writeFileSync(ext, "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
    openssl(["x509", "-req", "-in", join(dir, `${name}.csr`),
      "-CA", join(dir, "ca.pem"), "-CAkey", join(dir, "ca-key.pem"),
      "-CAcreateserial", "-days", "1", "-extfile", ext,
      "-out", join(dir, `${name}-cert.pem`)]);
  }
}

if (dir !== "") generateFixtures();

const fixture = (name: string): string => join(dir, name);

describe.skipIf(dir === "")("validateServerTlsMaterial", () => {
  test("accepts a matching certificate/key pair", () => {
    expect(() =>
      validateServerTlsMaterial(
        readServerTlsMaterial({
          certFile: fixture("one-cert.pem"),
          keyFile: fixture("one-key.pem"),
        }),
      ),
    ).not.toThrow();
  });

  test("rejects a mismatched certificate/key pair", () => {
    expect(() =>
      validateServerTlsMaterial(
        readServerTlsMaterial({
          certFile: fixture("one-cert.pem"),
          keyFile: fixture("two-key.pem"),
        }),
      ),
    ).toThrow(TlsServerConfigError);
  });

  test("rejects an unparseable certificate", () => {
    writeFileSync(fixture("garbage.pem"), "not a certificate\n");
    expect(() =>
      validateServerTlsMaterial({
        cert: "not a certificate\n",
        key: readServerTlsMaterial({
          certFile: fixture("one-cert.pem"),
          keyFile: fixture("one-key.pem"),
        }).key,
      }),
    ).toThrow(/certificate could not be parsed/);
  });

  test("rejects a client CA bundle without certificates", () => {
    expect(() =>
      validateServerTlsMaterial({
        ...readServerTlsMaterial({
          certFile: fixture("one-cert.pem"),
          keyFile: fixture("one-key.pem"),
        }),
        clientCa: "-----BEGIN CERTIFICATE-----\nbroken\n",
      }),
    ).toThrow(/client CA bundle/);
  });

  test("accepts a real client CA bundle", () => {
    expect(() =>
      validateServerTlsMaterial({
        ...readServerTlsMaterial({
          certFile: fixture("one-cert.pem"),
          keyFile: fixture("one-key.pem"),
        }),
        clientCa: readServerTlsMaterial({
          certFile: fixture("ca.pem"),
          keyFile: fixture("ca-key.pem"),
        }).cert,
      }),
    ).not.toThrow();
  });
});

describe.skipIf(dir === "")("watchServerTlsFiles", () => {
  test("delivers validated material after an in-place rewrite", async () => {
    const tlsConfig = {
      certFile: fixture("watch-cert.pem"),
      keyFile: fixture("watch-key.pem"),
    };
    writeFileSync(tlsConfig.certFile, readFileSync(fixture("one-cert.pem")));
    writeFileSync(tlsConfig.keyFile, readFileSync(fixture("one-key.pem")));
    const deliveries: string[] = [];
    const close = watchServerTlsFiles(tlsConfig, {
      onReload: (material) => deliveries.push(material.cert),
      onError: () => undefined,
      debounceMs: 20,
      retryDelayMs: 20,
    });
    try {
      // A rewrite to identical content still triggers the delivery; the
      // assertion is that the watcher fires and the material parses.
      const rewrite = () =>
        writeFileSync(tlsConfig.certFile, readFileSync(fixture("one-cert.pem")));
      rewrite();
      await waitFor(() => deliveries.length > 0, rewrite);
      expect(deliveries[0]).toContain("BEGIN CERTIFICATE");
    } finally {
      close();
    }
  }, 15_000);

  test("keeps retrying and reports through onError when material stays broken", async () => {
    const tlsConfig = {
      certFile: fixture("broken-cert.pem"),
      keyFile: fixture("broken-key.pem"),
    };
    writeFileSync(tlsConfig.certFile, readFileSync(fixture("one-cert.pem")));
    writeFileSync(tlsConfig.keyFile, readFileSync(fixture("one-key.pem")));
    const errors: unknown[] = [];
    const close = watchServerTlsFiles(tlsConfig, {
      onReload: () => undefined,
      onError: (error) => errors.push(error),
      debounceMs: 10,
      retries: 1,
      retryDelayMs: 10,
    });
    try {
      // Break the key so every re-read fails validation.
      const breakKey = () => writeFileSync(tlsConfig.keyFile, "garbage\n");
      breakKey();
      await waitFor(() => errors.length > 0, breakKey);
      expect(errors[0]).toBeInstanceOf(TlsServerConfigError);
    } finally {
      close();
    }
  }, 15_000);
});

describe.skipIf(dir === "")("startNodeTlsReload", () => {
  test("swaps the served certificate on rotation, in place and via rename", async () => {
    const tlsConfig = {
      certFile: fixture("live-cert.pem"),
      keyFile: fixture("live-key.pem"),
    };
    writeFileSync(tlsConfig.certFile, readFileSync(fixture("one-cert.pem")));
    writeFileSync(tlsConfig.keyFile, readFileSync(fixture("one-key.pem")));
    let server = createServerWithOptionalTls((_req, res) => {
      res.writeHead(200);
      res.end("ok");
    }, tlsConfig);
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string")
      throw new Error("no port assigned");
    const port = address.port;
    const close = startNodeTlsReload({
      app: (_req, res) => {
        res.writeHead(200);
        res.end("ok");
      },
      tls: tlsConfig,
      address: { port, host: "127.0.0.1" },
      getServer: () => server,
      setServer: (next) => {
        server = next;
      },
      onError: () => undefined,
    });
    try {
      // Rotation is proven by the certificate actually served, not by a
      // reload counter: the fixture writes just before the watcher started can
      // still be reported on a loaded machine and cause one early reload.
      const serialOne = await servedSerial(port);
      // 1) in-place rewrite of both files
      const rewrite = (): void => {
        writeFileSync(tlsConfig.certFile, readFileSync(fixture("two-cert.pem")));
        writeFileSync(tlsConfig.keyFile, readFileSync(fixture("two-key.pem")));
      };
      rewrite();
      const serialTwo = await waitForServed(port, (s) => s !== serialOne, rewrite);
      expect(serialTwo).not.toBe(serialOne);
      // 2) atomic rename-replace (how a Workload API helper publishes)
      const replace = (): void => {
        writeFileSync(fixture("live-cert.pem.tmp"), readFileSync(fixture("one-cert.pem")));
        writeFileSync(fixture("live-key.pem.tmp"), readFileSync(fixture("one-key.pem")));
        renameSync(fixture("live-cert.pem.tmp"), tlsConfig.certFile);
        renameSync(fixture("live-key.pem.tmp"), tlsConfig.keyFile);
      };
      replace();
      expect(await waitForServed(port, (s) => s === serialOne, replace)).toBe(serialOne);
    } finally {
      close();
      server.closeAllConnections();
      server.close();
    }
  }, 30_000);
});

/**
 * Poll `condition` until it holds. `poke`, when given, repeats the file write
 * every second: a write issued in the same tick the watcher was created can
 * land before the platform watcher (FSEvents on macOS) is armed, and under
 * load that single event is then lost for good. Repeating the write keeps the
 * assertion — the watcher fires and the material is validated — without
 * depending on that race.
 */
async function waitFor(
  condition: () => boolean,
  poke?: () => void,
  timeoutMs = 15_000,
): Promise<void> {
  const start = Date.now();
  let lastPoke = start;
  while (!condition()) {
    const now = Date.now();
    if (now - start > timeoutMs) throw new Error("waitFor timed out");
    if (poke !== undefined && now - lastPoke >= 1_000) {
      poke();
      lastPoke = now;
    }
    await Bun.sleep(25);
  }
}

/** Serial served on `port`, retried across a brief listener swap. */
async function servedSerial(port: number, tries = 20): Promise<string> {
  for (let i = 1; ; i++) {
    try {
      return await peerSerial(port);
    } catch (error) {
      if (i >= tries) throw error;
      await Bun.sleep(100);
    }
  }
}

/**
 * Poll the served serial until `accept` holds, repeating `poke` (the file
 * write) every second in case the watcher missed it.
 */
async function waitForServed(
  port: number,
  accept: (serial: string) => boolean,
  poke: () => void,
  timeoutMs = 15_000,
): Promise<string> {
  const start = Date.now();
  let lastPoke = start;
  for (;;) {
    const serial = await peerSerial(port).catch(() => undefined);
    if (serial !== undefined && accept(serial)) return serial;
    const now = Date.now();
    if (now - start > timeoutMs) throw new Error("rotation was not served");
    if (now - lastPoke >= 1_000) {
      poke();
      lastPoke = now;
    }
    await Bun.sleep(50);
  }
}

/** Serial number of the certificate served on `port` (chain-validated). */
function peerSerial(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: "127.0.0.1", port, ca: [readFileSync(fixture("ca.pem"))] },
      () => {
        const serial = socket.getPeerCertificate().serialNumber;
        socket.destroy();
        resolve(serial);
      },
    );
    socket.once("error", reject);
  });
}
