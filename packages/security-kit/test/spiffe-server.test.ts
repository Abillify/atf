// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * SPIFFE identity enforcement on the mTLS listener (ADR 0070 (d)).
 *
 * Unit tests cover the allowlist parsing and the URI-SAN extraction from both
 * certificate shapes Node exposes. The end-to-end tests generate ephemeral
 * certificates with `scripts/gen-tls-fixtures.ts` (spawned, so the real CLI is
 * exercised) and start a real listener: a client whose SPIFFE ID is allowlisted
 * must be served, a client with a different SPIFFE ID and one without a URI SAN
 * must get 401, a client without any certificate must fail the handshake, and
 * the plain-HTTPS path (chain trust, no allowlist) must keep working. Skipped
 * when `openssl` is not available.
 */

import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  certificateThumbprintS256,
  createServerWithOptionalTls,
  parseAllowedSpiffeIds,
  peerCertificateThumbprintS256,
  peerMatchesSpiffeAllowlist,
  peerSpiffeIds,
  SpiffeMtlsServer,
  startNodeTlsReload,
  TlsServerConfigError,
  type RequestListener,
  type ServerTlsConfig,
} from "../src/index.js";

function hasOpenssl(): boolean {
  try {
    execFileSync("openssl", ["version"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

// ── parseAllowedSpiffeIds ────────────────────────────────────────────────────

describe("parseAllowedSpiffeIds", () => {
  test("unset or empty yields undefined (chain-trust-only)", () => {
    expect(parseAllowedSpiffeIds(undefined)).toBeUndefined();
    expect(parseAllowedSpiffeIds(null)).toBeUndefined();
    expect(parseAllowedSpiffeIds("")).toBeUndefined();
    expect(parseAllowedSpiffeIds("   ")).toBeUndefined();
    expect(parseAllowedSpiffeIds(",,")).toBeUndefined();
  });

  test("splits on commas and trims entries", () => {
    expect(
      parseAllowedSpiffeIds(
        " spiffe://t/ns/prod/sa/a ,, spiffe://t/ns/prod/sa/b ",
      ),
    ).toEqual(["spiffe://t/ns/prod/sa/a", "spiffe://t/ns/prod/sa/b"]);
  });
});

// ── peerSpiffeIds / allowlist matching ───────────────────────────────────────

describe("peerSpiffeIds", () => {
  test("reads URI entries from the modern X509 shape", () => {
    const socket = {
      getPeerX509Certificate: () => ({
        subjectAltName: "DNS:localhost,URI:spiffe://t/ns/prod/sa/a,IP:1.2.3.4",
      }),
    };
    expect(peerSpiffeIds(socket)).toEqual(["spiffe://t/ns/prod/sa/a"]);
  });

  test("falls back to the legacy lower-case SAN string", () => {
    const socket = {
      getPeerCertificate: () => ({
        subjectaltname: "URI:spiffe://t/ns/prod/sa/a, DNS:localhost",
      }),
    };
    expect(peerSpiffeIds(socket)).toEqual(["spiffe://t/ns/prod/sa/a"]);
  });

  test("no socket, no certificate or unauthorised chain yields no identity", () => {
    expect(peerSpiffeIds(undefined)).toEqual([]);
    expect(peerSpiffeIds({})).toEqual([]);
    expect(peerSpiffeIds({ getPeerCertificate: () => null })).toEqual([]);
    expect(
      peerSpiffeIds({
        authorized: false,
        getPeerX509Certificate: () => ({
          subjectAltName: "URI:spiffe://t/ns/prod/sa/a",
        }),
      }),
    ).toEqual([]);
  });

  test("a certificate without URI entries yields no identity", () => {
    expect(
      peerSpiffeIds({
        getPeerX509Certificate: () => ({ subjectAltName: "DNS:localhost" }),
      }),
    ).toEqual([]);
  });
});

describe("peerMatchesSpiffeAllowlist", () => {
  const socketWith = (uri: string | undefined) => ({
    getPeerX509Certificate: () =>
      uri === undefined
        ? { subjectAltName: "DNS:localhost" }
        : { subjectAltName: `URI:${uri}` },
  });

  test("an absent or empty allowlist never denies", () => {
    expect(peerMatchesSpiffeAllowlist(undefined, undefined)).toBe(true);
    expect(peerMatchesSpiffeAllowlist(socketWith(undefined), [])).toBe(true);
  });

  test("prefix match admits, anything else denies", () => {
    const allowed = ["spiffe://t/ns/prod/sa/a"];
    expect(
      peerMatchesSpiffeAllowlist(socketWith("spiffe://t/ns/prod/sa/a"), allowed),
    ).toBe(true);
    expect(
      peerMatchesSpiffeAllowlist(
        socketWith("spiffe://t/ns/prod/sa/a/extra"),
        allowed,
      ),
    ).toBe(true);
    expect(
      peerMatchesSpiffeAllowlist(socketWith("spiffe://t/ns/prod/sa/b"), allowed),
    ).toBe(false);
    expect(peerMatchesSpiffeAllowlist(socketWith(undefined), allowed)).toBe(false);
  });
});

// ── End-to-end: real listener, real certificates ─────────────────────────────

const FIXTURE_SCRIPT = join(
  import.meta.dir,
  "..",
  "..",
  "..",
  "scripts",
  "gen-tls-fixtures.ts",
);

const dir = hasOpenssl() ? mkdtempSync(join(tmpdir(), "atf-spiffe-")) : "";
afterAll(() => {
  if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

interface FixturePaths {
  ca: string;
  server: string;
  serverKey: string;
  gate: string;
  gateKey: string;
  runtime: string;
  runtimeKey: string;
  rogue: string;
  rogueKey: string;
  anon: string;
  anonKey: string;
}

const paths: FixturePaths = {
  ca: join(dir, "ca.pem"),
  server: join(dir, "server.pem"),
  serverKey: join(dir, "server-key.pem"),
  gate: join(dir, "client-atf-gate.pem"),
  gateKey: join(dir, "client-atf-gate-key.pem"),
  runtime: join(dir, "client-atf-runtime.pem"),
  runtimeKey: join(dir, "client-atf-runtime-key.pem"),
  rogue: join(dir, "rogue.pem"),
  rogueKey: join(dir, "rogue-key.pem"),
  anon: join(dir, "anonymous.pem"),
  anonKey: join(dir, "anonymous-key.pem"),
};

const GATE_ID = "spiffe://trust.example/ns/prod/sa/atf-gate";
const RUNTIME_ID = "spiffe://trust.example/ns/prod/sa/atf-runtime";

beforeAll(() => {
  if (dir === "") return;
  const proc = Bun.spawnSync([
    process.execPath,
    "run",
    FIXTURE_SCRIPT,
    "--dir",
    dir,
  ]);
  if (proc.exitCode !== 0) {
    throw new Error(
      `gen-tls-fixtures failed: ${proc.stderr.toString().slice(0, 400)}`,
    );
  }
});

/** Client TLS options for one fixture identity (PEM content, not paths). */
function clientTls(cert: string, key: string): RequestInit {
  return {
    tls: {
      ca: Bun.file(paths.ca),
      cert: Bun.file(cert),
      key: Bun.file(key),
    },
  } as RequestInit;
}

async function listen(
  tls: ServerTlsConfig,
  allowedSpiffeIds?: readonly string[],
): Promise<{ url: string; close: () => void }> {
  const server = createServerWithOptionalTls(
    (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    },
    tls,
    allowedSpiffeIds,
  );
  server.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", () => resolve()));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("no port assigned");
  }
  return {
    url: `https://localhost:${address.port}`,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const mtlsTls = (): ServerTlsConfig => ({
  certFile: paths.server,
  keyFile: paths.serverKey,
  clientCaFile: paths.ca,
});

describe.skipIf(dir === "")("SPIFFE allowlist on the mTLS listener", () => {
  test("serves a client whose SPIFFE ID is allowlisted", async () => {
    const { url, close } = await listen(mtlsTls(), [GATE_ID]);
    try {
      const response = await fetch(url, clientTls(paths.gate, paths.gateKey));
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("ok");
    } finally {
      close();
    }
  });

  test("rejects a valid-chain client with a different SPIFFE ID with 401", async () => {
    const { url, close } = await listen(mtlsTls(), [GATE_ID]);
    try {
      const response = await fetch(url, clientTls(paths.rogue, paths.rogueKey));
      expect(response.status).toBe(401);
      const body = (await response.json()) as { error?: string };
      expect(body.error).toBe("unauthorized");
    } finally {
      close();
    }
  });

  test("rejects a client certificate without a URI SAN with 401", async () => {
    const { url, close } = await listen(mtlsTls(), [GATE_ID]);
    try {
      const response = await fetch(url, clientTls(paths.anon, paths.anonKey));
      expect(response.status).toBe(401);
    } finally {
      close();
    }
  });

  test("serves every client whose ID matches one of several prefixes", async () => {
    const { url, close } = await listen(mtlsTls(), [GATE_ID, RUNTIME_ID]);
    try {
      expect((await fetch(url, clientTls(paths.gate, paths.gateKey))).status).toBe(
        200,
      );
      expect(
        (await fetch(url, clientTls(paths.runtime, paths.runtimeKey))).status,
      ).toBe(200);
      expect((await fetch(url, clientTls(paths.rogue, paths.rogueKey))).status).toBe(
        401,
      );
    } finally {
      close();
    }
  });

  test("a prefix entry admits every longer sibling (documented semantics)", async () => {
    // Deliberately prefix matching: "…/sa/atf-" covers atf-gate AND atf-evil,
    // while the certificate without a URI SAN stays denied.
    const { url, close } = await listen(mtlsTls(), [
      "spiffe://trust.example/ns/prod/sa/atf-",
    ]);
    try {
      expect((await fetch(url, clientTls(paths.gate, paths.gateKey))).status).toBe(
        200,
      );
      expect((await fetch(url, clientTls(paths.rogue, paths.rogueKey))).status).toBe(
        200,
      );
      expect((await fetch(url, clientTls(paths.anon, paths.anonKey))).status).toBe(
        401,
      );
    } finally {
      close();
    }
  });

  test("POST bodies and repeated requests survive the parser facade", async () => {
    const { url, close } = await listen(mtlsTls(), [GATE_ID]);
    try {
      const post = await fetch(url, {
        ...clientTls(paths.gate, paths.gateKey),
        method: "POST",
        body: "hello",
      });
      expect(post.status).toBe(200);
      expect(await post.text()).toBe("ok");
      const again = await fetch(url, clientTls(paths.gate, paths.gateKey));
      expect(again.status).toBe(200);
    } finally {
      close();
    }
  });

  test("without an allowlist, chain trust alone still serves any valid client", async () => {
    const { url, close } = await listen(mtlsTls());
    try {
      expect((await fetch(url, clientTls(paths.rogue, paths.rogueKey))).status).toBe(
        200,
      );
      expect((await fetch(url, clientTls(paths.anon, paths.anonKey))).status).toBe(
        200,
      );
    } finally {
      close();
    }
  });

  // WS16-T07: every mTLS listener is the composite, even without an allowlist,
  // because sender-constrained tokens need the peer certificate in the request
  // handler. Under Bun's plain `node:https` server this read would come back
  // empty; the composite exposes the real TLSSocket to the handler.
  test("without an allowlist the handler still reads the peer certificate", async () => {
    const app: RequestListener = (req, res) => {
      const thumbprint = peerCertificateThumbprintS256(
        req.socket as unknown as Parameters<
          typeof peerCertificateThumbprintS256
        >[0],
      );
      res.writeHead(200, { "content-type": "text/plain" });
      res.end(thumbprint ?? "none");
    };
    const server = createServerWithOptionalTls(app, mtlsTls());
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("no port assigned");
    }
    const url = `https://localhost:${address.port}`;
    try {
      const gateThumbprint = certificateThumbprintS256(
        readFileSync(paths.gate, "utf8"),
      );
      const served = await fetch(url, clientTls(paths.gate, paths.gateKey));
      expect(served.status).toBe(200);
      expect(await served.text()).toBe(gateThumbprint);
    } finally {
      server.closeAllConnections();
      server.close();
    }
  });

  test("the handshake itself still fails without any client certificate", async () => {
    const { url, close } = await listen(mtlsTls(), [GATE_ID]);
    try {
      const outcome = await fetch(url, {
        tls: { ca: Bun.file(paths.ca) },
      } as RequestInit).catch((error: unknown) => String(error));
      if (typeof outcome !== "string") {
        throw new Error("expected the handshake to fail without a client cert");
      }
      expect(outcome).toMatch(/closed|certificate|required|ssl|tls|alert|conn/i);
    } finally {
      close();
    }
  });

  test("an allowlist without a client CA is a configuration error", () => {
    expect(() =>
      createServerWithOptionalTls(
        (_req, res) => {
          res.end();
        },
        { certFile: paths.server, keyFile: paths.serverKey },
        [GATE_ID],
      ),
    ).toThrow(TlsServerConfigError);
  });

  test("close() releases the port so a reload can rebind it", async () => {
    const first = await listen(mtlsTls(), [GATE_ID]);
    const port = new URL(first.url).port;
    first.close();
    const second = createServerWithOptionalTls(
      (_req, res) => {
        res.writeHead(200);
        res.end("rebound");
      },
      mtlsTls(),
      [GATE_ID],
    );
    second.listen(Number(port), "127.0.0.1");
    await new Promise<void>((resolve) => second.once("listening", () => resolve()));
    try {
      const response = await fetch(
        `https://localhost:${port}/`,
        clientTls(paths.gate, paths.gateKey),
      );
      expect(response.status).toBe(200);
      expect(await response.text()).toBe("rebound");
    } finally {
      second.closeAllConnections();
      second.close();
    }
  });

  // A rotation must not silently downgrade the composite listener to plain
  // HTTPS: the rebuilt server keeps enforcing the same allowlist (ADR 0070
  // (b) + (d)). Rewriting the server material in place triggers the swap;
  // if the reload dropped the allowlist, the rebuilt server would be plain
  // HTTPS and the rogue client would be served instead of rejected.
  test("a TLS rotation rebuilds the composite listener, allowlist intact", async () => {
    const app: RequestListener = (_req, res) => {
      res.writeHead(200, { "content-type": "text/plain" });
      res.end("ok");
    };
    const tlsConfig: ServerTlsConfig = {
      certFile: paths.server,
      keyFile: paths.serverKey,
      clientCaFile: paths.ca,
    };
    let server = createServerWithOptionalTls(app, tlsConfig, [GATE_ID]);
    server.listen(0, "127.0.0.1");
    await new Promise<void>((resolve) => server.once("listening", () => resolve()));
    const address = server.address();
    if (address === null || typeof address === "string") {
      throw new Error("no port assigned");
    }
    const port = address.port;
    let reloads = 0;
    const stop = startNodeTlsReload({
      app,
      tls: tlsConfig,
      address: { port, host: "127.0.0.1" },
      allowedSpiffeIds: [GATE_ID],
      getServer: () => server,
      setServer: (next) => {
        server = next;
      },
      onReloaded: () => {
        reloads += 1;
      },
      onError: () => undefined,
    });
    try {
      expect(
        (await fetch(`https://localhost:${port}/`, clientTls(paths.gate, paths.gateKey)))
          .status,
      ).toBe(200);
      // Rewrite the server material in place (a Workload API helper republishes
      // the SVID this way); the watcher fires and the swap rebuilds the server.
      const serverPem = readFileSync(paths.server);
      const serverKey = readFileSync(paths.serverKey);
      writeFileSync(paths.server, serverPem);
      writeFileSync(paths.serverKey, serverKey);
      await waitFor(() => reloads === 1);
      expect(server).toBeInstanceOf(SpiffeMtlsServer);
      expect(
        (await fetch(`https://localhost:${port}/`, clientTls(paths.gate, paths.gateKey)))
          .status,
      ).toBe(200);
      expect(
        (await fetch(`https://localhost:${port}/`, clientTls(paths.rogue, paths.rogueKey)))
          .status,
      ).toBe(401);
    } finally {
      stop();
      server.closeAllConnections();
      server.close();
    }
  }, 30_000);
});

async function waitFor(
  condition: () => boolean,
  timeoutMs = 15_000,
): Promise<void> {
  const start = Date.now();
  while (!condition()) {
    if (Date.now() - start > timeoutMs) throw new Error("waitFor timed out");
    await Bun.sleep(25);
  }
}
