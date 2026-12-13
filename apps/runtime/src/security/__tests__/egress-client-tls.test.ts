// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Client-side mTLS in the Egress_Guard (ADR 0070, WS16-T04).
 *
 * A real `node:https` server with `requestCert`/`rejectUnauthorized` stands in
 * for Gate/Search. The assertions are handshake outcomes, not certificate
 * echoes: Bun's `node:https` server enforces client certificates (a client
 * without one gets a TLS `certificate required` alert) but does not expose the
 * verified peer certificate through `getPeerCertificate()` — so "200 with a
 * valid client cert, handshake failure without one, handshake failure with a
 * cert from an unknown CA" is the strongest available proof that the guard
 * presents the configured certificate. Both the keep-alive path (`fetch`) and
 * the fresh-socket path (`fetchWithoutKeepAlive`) must carry it, and a server
 * signed by a private CA must only be reachable when `caCertFile` trusts it.
 * Certificates are generated with `openssl`; skipped when it is unavailable.
 */

import { execFileSync } from "node:child_process";
import * as https from "node:https";
import {
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AddressInfo } from "node:net";
import { afterAll, describe, expect, test } from "bun:test";
import { createRuntimeEgress } from "../egress.js";

function hasOpenssl(): boolean {
	try {
		execFileSync("openssl", ["version"], { stdio: "ignore" });
		return true;
	} catch {
		return false;
	}
}

const dir = hasOpenssl() ? mkdtempSync(join(tmpdir(), "atf-egress-mtls-")) : "";
afterAll(() => {
	if (dir !== "") rmSync(dir, { recursive: true, force: true });
});

/** CA, one server cert (SAN IP:127.0.0.1) and one client cert. */
function generateFixtures(): void {
	const openssl = (args: string[]): void => {
		execFileSync("openssl", args, { stdio: "ignore" });
	};
	// Two CAs: the workload CA (server + legitimate client) and a rogue CA
	// whose client certificate the server must reject.
	for (const ca of ["ca", "rogue-ca"]) {
		openssl([
			"req",
			"-x509",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-days",
			"1",
			"-subj",
			`/CN=${ca}`,
			"-keyout",
			join(dir, `${ca}-key.pem`),
			"-out",
			join(dir, `${ca}.pem`),
		]);
	}
	for (const [caName, name, cn, ext] of [
		["ca", "server", "server.egress.test", "subjectAltName=IP:127.0.0.1\n"],
		["ca", "client", "spiffe-client", "keyUsage=digitalSignature\n"],
		["rogue-ca", "rogue", "rogue-client", "keyUsage=digitalSignature\n"],
	] as const) {
		openssl([
			"req",
			"-newkey",
			"rsa:2048",
			"-nodes",
			"-subj",
			`/CN=${cn}`,
			"-keyout",
			join(dir, `${name}-key.pem`),
			"-out",
			join(dir, `${name}.csr`),
		]);
		const extFile = join(dir, `${name}-ext.cnf`);
		writeFileSync(extFile, ext);
		openssl([
			"x509",
			"-req",
			"-in",
			join(dir, `${name}.csr`),
			"-CA",
			join(dir, `${caName}.pem`),
			"-CAkey",
			join(dir, `${caName}-key.pem`),
			"-CAcreateserial",
			"-days",
			"1",
			"-extfile",
			extFile,
			"-out",
			join(dir, `${name}-cert.pem`),
		]);
	}
}

if (dir !== "") generateFixtures();

const fixture = (name: string): string => join(dir, name);

/** mTLS-enforcing HTTPS server; 200 only after a verified client cert. */
async function startMtlsServer(): Promise<{
	baseUrl: string;
	close: () => Promise<void>;
}> {
	const server = https.createServer(
		{
			cert: readFileSync(fixture("server-cert.pem"), "utf8"),
			key: readFileSync(fixture("server-key.pem"), "utf8"),
			ca: readFileSync(fixture("ca.pem"), "utf8"),
			requestCert: true,
			rejectUnauthorized: true,
		},
		(_req, res) => {
			res.writeHead(200, { "Content-Type": "text/plain" });
			res.end("mtls-ok");
		},
	);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = (server.address() as AddressInfo).port;
	return {
		baseUrl: `https://127.0.0.1:${port}`,
		close: () =>
			new Promise<void>((resolve, reject) =>
				server.close((err) => (err ? reject(err) : resolve())),
			),
	};
}

function mtlsEgress(clientTls: object) {
	return createRuntimeEgress({
		allowedPrivateHosts: ["127.0.0.1"],
		allowLoopback: true,
		...(clientTls !== undefined ? { clientTls: clientTls as never } : {}),
	});
}

describe.skipIf(dir === "")("Egress_Guard client mTLS (WS16-T04)", () => {
	test("presents the client certificate on the keep-alive path", async () => {
		const srv = await startMtlsServer();
		try {
			const egress = mtlsEgress({
				caCertFile: fixture("ca.pem"),
				clientCertFile: fixture("client-cert.pem"),
				clientKeyFile: fixture("client-key.pem"),
			});
			const res = await egress.fetch(`${srv.baseUrl}/run`);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe("mtls-ok");
		} finally {
			await srv.close();
		}
	});

	test("presents the client certificate without keep-alive too", async () => {
		const srv = await startMtlsServer();
		try {
			const egress = mtlsEgress({
				caCertFile: fixture("ca.pem"),
				clientCertFile: fixture("client-cert.pem"),
				clientKeyFile: fixture("client-key.pem"),
			});
			const res = await egress.fetchWithoutKeepAlive(`${srv.baseUrl}/run`);
			expect(res.status).toBe(200);
			expect(await res.text()).toBe("mtls-ok");
		} finally {
			await srv.close();
		}
	});

	test("fails the handshake when no client certificate is configured", async () => {
		const srv = await startMtlsServer();
		try {
			const egress = mtlsEgress({
				caCertFile: fixture("ca.pem"),
			});
			await expect(egress.fetch(`${srv.baseUrl}/run`)).rejects.toThrow();
		} finally {
			await srv.close();
		}
	});

	test("fails the handshake with a certificate from an unknown CA", async () => {
		const srv = await startMtlsServer();
		try {
			const egress = mtlsEgress({
				caCertFile: fixture("ca.pem"),
				clientCertFile: fixture("rogue-cert.pem"),
				clientKeyFile: fixture("rogue-key.pem"),
			});
			await expect(egress.fetch(`${srv.baseUrl}/run`)).rejects.toThrow();
		} finally {
			await srv.close();
		}
	});

	test("rejects the private CA unless caCertFile trusts it", async () => {
		const srv = await startMtlsServer();
		try {
			const egress = mtlsEgress({
				clientCertFile: fixture("client-cert.pem"),
				clientKeyFile: fixture("client-key.pem"),
			});
			await expect(egress.fetch(`${srv.baseUrl}/run`)).rejects.toThrow();
		} finally {
			await srv.close();
		}
	});

	test("an unreadable client TLS file fails construction, not first request", () => {
		expect(() =>
			createRuntimeEgress({
				allowedPrivateHosts: ["127.0.0.1"],
				allowLoopback: true,
				clientTls: { clientCertFile: "/nonexistent/svid.pem" },
			}),
		).toThrow(/client certificate/);
	});
});
