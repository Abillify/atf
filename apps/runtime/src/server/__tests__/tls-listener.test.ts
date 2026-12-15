// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Runtime TLS listener with certificate hot reload (ADR 0070 (b)).
 *
 * Two distinct certificates are generated with `openssl`; the listener is
 * started with the first, the files are rotated to the second, and a fresh
 * TLS connection must observe the new certificate without the process
 * restarting. Skipped when `openssl` is not available.
 */

import { execFileSync } from "node:child_process";
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as tls from "node:tls";
import { afterAll, describe, expect, test } from "bun:test";
import { startRuntimeTlsListener } from "../tls-listener.ts";

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

const dir = hasOpenssl() ? mkdtempSync(join(tmpdir(), "atf-runtime-tls-")) : "";
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

if (dir !== "") {
  const openssl = (args: string[]): void => {
    execFileSync("openssl", args, { stdio: "ignore" });
  };
  openssl(["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", "1",
    "-subj", "/CN=atf-runtime-test-ca", "-keyout", join(dir, "ca-key.pem"),
    "-out", join(dir, "ca.pem")]);
  for (const name of ["one", "two"]) {
    openssl(["req", "-newkey", "rsa:2048", "-nodes",
      "-subj", `/CN=${name}.runtime.test`, "-keyout", join(dir, `${name}-key.pem`),
      "-out", join(dir, `${name}.csr`)]);
    const ext = join(dir, `${name}-ext.cnf`);
    writeFileSync(ext, "subjectAltName=DNS:localhost,IP:127.0.0.1\n");
    openssl(["x509", "-req", "-in", join(dir, `${name}.csr`),
      "-CA", join(dir, "ca.pem"), "-CAkey", join(dir, "ca-key.pem"),
      "-CAcreateserial", "-days", "1", "-extfile", ext,
      "-out", join(dir, `${name}-cert.pem`)]);
  }
}

const fixture = (name: string): string => join(dir, name);

describe.skipIf(dir === "")("startRuntimeTlsListener", () => {
  test("serves over TLS and swaps the certificate on rotation", async () => {
    const certFile = fixture("live-cert.pem");
    const keyFile = fixture("live-key.pem");
    writeFileSync(certFile, readFileSync(fixture("one-cert.pem"), "utf8"));
    writeFileSync(keyFile, readFileSync(fixture("one-key.pem"), "utf8"));
    const listener = startRuntimeTlsListener({
      port: 0,
      fetch: () => new Response("pong"),
      tls: { certFile, keyFile },
      onReloadError: () => undefined,
    });
    const port = listener.getServer().port;
    if (port === undefined) throw new Error("listener has no port");
    try {
      // The fixture files were written just before the listener started; on a
      // loaded machine the platform watcher can still report those writes and
      // trigger one reload, which briefly swaps the server. Retry the first
      // request across that window instead of depending on its timing.
      const response = await retry(() =>
        fetch(`https://127.0.0.1:${port}/`, {
          tls: { ca: Bun.file(fixture("ca.pem")) },
        } as RequestInit),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("pong");
      const serialOne = await retry(() => peerSerial(port));
      const rotate = (): void => {
        writeFileSync(certFile, readFileSync(fixture("two-cert.pem"), "utf8"));
        writeFileSync(keyFile, readFileSync(fixture("two-key.pem"), "utf8"));
      };
      rotate();
      // Rotation is proven by the certificate actually served, not by a reload
      // counter (an early spurious reload would satisfy a counter). The write
      // is repeated every second in case the watcher missed the first one.
      const deadline = Date.now() + 15_000;
      let lastRotate = Date.now();
      let served = serialOne;
      while (served === serialOne) {
        if (Date.now() > deadline) throw new Error("rotation was not served");
        await Bun.sleep(50);
        if (Date.now() - lastRotate >= 1_000) {
          rotate();
          lastRotate = Date.now();
        }
        served = await peerSerial(port).catch(() => serialOne);
      }
      expect(served).not.toBe(serialOne);
    } finally {
      listener.stop(true);
    }
  }, 30_000);

  test("rejects a mismatched key before binding the port", () => {
    expect(() =>
      startRuntimeTlsListener({
        port: 0,
        fetch: () => new Response("x"),
        tls: { certFile: fixture("one-cert.pem"), keyFile: fixture("two-key.pem") },
      }),
    ).toThrow(/do not match/);
  });
});

/** Retry a connection attempt a few times across a brief listener swap. */
async function retry<T>(attempt: () => Promise<T>, tries = 20): Promise<T> {
  for (let i = 1; ; i++) {
    try {
      return await attempt();
    } catch (error) {
      if (i >= tries) throw error;
      await Bun.sleep(100);
    }
  }
}

/** Serial number of the certificate served on `port` (chain-validated). */
function peerSerial(port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      { host: "127.0.0.1", port, ca: [readFileSync(fixture("ca.pem"), "utf8")] },
      () => {
        const serial = socket.getPeerCertificate().serialNumber;
        socket.destroy();
        resolve(serial);
      },
    );
    socket.once("error", reject);
  });
}
