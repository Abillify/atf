// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Peer version compatibility over a real socket (ADR 0066 decision 4).
 *
 * Where the Runtime unit tests stub the fetch seam, this is the system-level
 * check the hardening plan asks for: a peer service is simulated by a real
 * HTTP server reporting an older contract wire version, probed through the
 * real Egress_Guard, classified by the real `service-info.ts` constants of
 * this build, and the verdict is asserted where it lands — on
 * `/health/ready`. The three outcomes must stay distinct:
 *
 *   older wire version the accept list does not cover → fail → 503 not_ready
 *   older wire version the accept list covers          → ok   → 200 ready
 *   older product version outside the window           → warn → 200 ready
 *   peer not answering at all                          → warn → 200 ready
 *
 * Synthetic data only: loopback endpoints (port 0) and version identifiers.
 */

import { afterAll, describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { ServiceVersionReport } from "@atf/contract-adapter";
import { createPeerVersionsChecker } from "../../apps/runtime/src/observability/peer-versions.ts";
import {
  SERVICE_CONTRACTS,
  SERVICE_VERSION,
} from "../../apps/runtime/src/service-info.ts";
import { createHealthRouter } from "../../apps/runtime/src/routes/health.ts";
import { createRuntimeEgress } from "../../apps/runtime/src/security/egress.ts";

/**
 * The production probe path: the checker's default fetch is `egressFetch`,
 * which delegates to the process guard. Here the same guard is constructed
 * explicitly with the loopback exception a non-production `APP_ENV` gets from
 * the composition root, so the probe really traverses the SSRF checks.
 */
const egress = createRuntimeEgress({
  allowedPrivateHosts: ["127.0.0.1"],
  allowLoopback: true,
});

const closers: (() => Promise<void>)[] = [];

afterAll(async () => {
  for (const close of closers) await close();
});

/** Serve one fixed health body on a free loopback port; return its URL. */
async function startPeer(
  report: unknown,
  status = 200,
): Promise<{ url: string; stop: () => Promise<void> }> {
  const server: Server = createServer((_req, res) => {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(report));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (address === null || typeof address === "string") {
    throw new Error("peer stub did not bind a TCP port");
  }
  let stopped = false;
  const stop = async (): Promise<void> => {
    if (stopped) return;
    stopped = true;
    await new Promise<void>((resolve, reject) => {
      server.closeAllConnections();
      server.close((err) => (err ? reject(err) : resolve()));
    });
  };
  closers.push(stop);
  return { url: `http://127.0.0.1:${address.port}/health`, stop };
}

/** This build's own report, exactly as its `/health` answers it. */
const own: ServiceVersionReport = {
  version: SERVICE_VERSION,
  contracts: SERVICE_CONTRACTS,
};

/** Own contracts with one wire version replaced — what an older peer sends. */
function peerContractReport(
  name: string,
  version: string,
  productVersion = SERVICE_VERSION,
): ServiceVersionReport {
  return {
    version: productVersion,
    contracts: own.contracts.map((contract) =>
      contract.name === name
        ? { name: contract.name, version }
        : { name: contract.name, version: contract.version },
    ),
  };
}

function checkerFor(url: string) {
  return createPeerVersionsChecker({
    own,
    urls: [url],
    fetchFn: egress.fetch,
  });
}

interface ReadinessBody {
  status: string;
  checks: {
    peer_versions?: { status?: string; reason?: string };
  };
}

async function readiness(
  checker: ReturnType<typeof checkerFor>,
): Promise<{ status: number; body: ReadinessBody }> {
  const router = createHealthRouter(undefined, {
    database: { query: async () => [], close: async () => {} } as never,
    peerVersions: () => checker.report(),
  });
  const res = await router.request("/health/ready");
  return { status: res.status, body: (await res.json()) as ReadinessBody };
}

describe("peer speaking an older contract wire version (ADR 0066)", () => {
  test("an older atf-transaction wire version fails the check and the replica is not ready", async () => {
    // The real mixed-version incident shape: a peer still on the previous
    // major of the transaction wire. The accept list does not cover it, so
    // every request across that boundary would fail on the wire anyway.
    const peer = await startPeer(peerContractReport("atf-transaction", "0.9.0"));
    const checker = checkerFor(peer.url);
    await checker.refresh();

    const report = checker.report();
    expect(report.status).toBe("fail");
    expect(report.details[0]).toContain("atf-transaction");
    expect(checker.contractIncompatible()).toBe(true);

    const { status, body } = await readiness(checker);
    expect(status).toBe(503);
    expect(body.status).toBe("not_ready");
    expect(body.checks.peer_versions?.status).toBe("unavailable");
    expect(body.checks.peer_versions?.reason).toContain("atf-transaction");

    await peer.stop();
  });

  test("an older identity wire version covered by the accept list stays ok", async () => {
    // atf-identity-principal is the contract with a declared accept list
    // (SUPPORTED_IDENTITY_PRINCIPAL_CONTRACT_VERSIONS). A peer one wire
    // version behind inside that list must not move readiness at all.
    const peer = await startPeer(
      peerContractReport("atf-identity-principal", "1.0.0"),
    );
    const checker = checkerFor(peer.url);
    await checker.refresh();

    expect(checker.report().status).toBe("ok");
    const { status, body } = await readiness(checker);
    expect(status).toBe(200);
    expect(body.checks.peer_versions?.status).toBe("ok");

    await peer.stop();
  });

  test("an older product version outside the window warns but keeps serving", async () => {
    // The documented operational case (Runtime 0.37 beside services on 0.35):
    // before 1.0.0 the window is the same minor, so 0.35 is outside it. The
    // replica must degrade visibly, never leave rotation for that alone.
    const peer = await startPeer(
      peerContractReport("atf-transaction", "1.0.0", "0.35.0"),
    );
    const checker = checkerFor(peer.url);
    await checker.refresh();

    const report = checker.report();
    expect(report.status).toBe("warn");
    expect(report.details[0]).toContain("outside the window");

    const { status, body } = await readiness(checker);
    expect(status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.checks.peer_versions?.status).toBe("degraded");

    await peer.stop();
  });

  test("a peer that stops answering warns and never flips readiness", async () => {
    const peer = await startPeer(peerContractReport("atf-transaction", "1.0.0"));
    const checker = checkerFor(peer.url);
    await checker.refresh();
    expect(checker.report().status).toBe("ok");

    await peer.stop();
    await checker.refresh();
    expect(checker.report().status).toBe("warn");

    const { status, body } = await readiness(checker);
    expect(status).toBe(200);
    expect(body.status).toBe("ready");
    expect(body.checks.peer_versions?.status).toBe("degraded");
  });

  test("a health endpoint without the version report is treated as unreachable", async () => {
    // A service predating ADR 0066 answers /health without {version,
    // contracts}. It must surface as a warn, not as a compatible peer.
    const peer = await startPeer({ status: "ok" });
    const checker = checkerFor(peer.url);
    await checker.refresh();

    expect(checker.report().status).toBe("warn");
    expect(checker.report().details[0]).toContain("health report");
    const { status } = await readiness(checker);
    expect(status).toBe(200);

    await peer.stop();
  });
});
