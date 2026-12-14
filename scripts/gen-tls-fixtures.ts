#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Generate throwaway mTLS fixtures with SPIFFE URI SANs (ADR 0070 (d)).
 *
 * The certificates exist to exercise the `TLS_ALLOWED_SPIFFE_IDS` path — a
 * local Gate/Search/Extract listener with a client CA, and clients whose
 * identity is a SPIFFE URI SAN — on a development machine or in a Compose
 * smoke test. They are short-lived, self-signed by a throwaway CA, and must
 * never be used anywhere real: the private keys are written unencrypted.
 *
 * Usage:
 *   bun run scripts/gen-tls-fixtures.ts --dir ./tls-fixtures
 *       [--trust-domain trust.example] [--namespace prod]
 *       [--server-sa atf-service] [--server-dns gate,search]
 *       [--client-sa atf-gate,atf-runtime]
 *       [--rogue-sa atf-evil] [--days 1]
 *
 * Output, in `--dir`:
 *   ca.pem / ca-key.pem            the fixture CA (server's TLS_CLIENT_CA_FILE)
 *   server.pem / server-key.pem    server cert, SANs localhost + 127.0.0.1
 *                                  + every --server-dns name, plus its own
 *                                  SPIFFE URI SAN
 *   client-<sa>.pem / .key         one client per --client-sa, URI SAN
 *                                  spiffe://<trust-domain>/ns/<ns>/sa/<sa>
 *   rogue.pem / rogue-key.pem      client with the rogue SPIFFE ID (denied)
 *   anonymous.pem / anonymous-key  client with no URI SAN (denied)
 *   fixtures.json                  every path and SPIFFE ID, so the
 *                                  TLS_ALLOWED_SPIFFE_IDS value can be copied
 *
 * Exit codes: 0 = written, 2 = usage error or `openssl` unavailable.
 */

import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";

export interface GenTlsFixturesOptions {
  /** Target directory; created when missing. */
  dir: string;
  /** SPIFFE trust domain for the URI SANs. Default `trust.example`. */
  trustDomain?: string;
  /** SPIFFE namespace segment. Default `prod`. */
  namespace?: string;
  /** Workload id of the server certificate. Default `atf-service`. */
  serverSa?: string;
  /**
   * Extra DNS SANs on the server certificate — the hostnames clients verify,
   * for example the Compose service name `gate`. `localhost` and `127.0.0.1`
   * are always included.
   */
  serverDns?: string[];
  /** Workload ids of allowed client certificates. Default `atf-gate`, `atf-runtime`. */
  clientSas?: string[];
  /** Workload id of the deliberately-not-allowed client. Default `atf-evil`. */
  rogueSa?: string;
  /** Validity in days. Default 1 — these are fixtures, not credentials. */
  days?: number;
}

export interface FixtureSet {
  dir: string;
  trustDomain: string;
  caCert: string;
  caKey: string;
  serverCert: string;
  serverKey: string;
  serverSpiffeId: string;
  clients: { sa: string; spiffeId: string; cert: string; key: string }[];
  rogue: { sa: string; spiffeId: string; cert: string; key: string };
  anonymous: { cert: string; key: string };
  /** Ready-to-use value for TLS_ALLOWED_SPIFFE_IDS (the allowed clients). */
  allowedSpiffeIds: string;
}

export function spiffeId(
  trustDomain: string,
  namespace: string,
  sa: string,
): string {
  return `spiffe://${trustDomain}/ns/${namespace}/sa/${sa}`;
}

function openssl(args: string[]): void {
  execFileSync("openssl", args, { stdio: "ignore" });
}

/** Issue a certificate for `csr` from the fixture CA, with optional SANs. */
function signWith(
  dir: string,
  name: string,
  days: number,
  sans: string[],
): void {
  const extFile = path.join(dir, `${name}-ext.cnf`);
  if (sans.length > 0) {
    writeFileSync(extFile, `subjectAltName=${sans.join(",")}\n`);
  }
  openssl([
    "x509", "-req",
    "-in", path.join(dir, `${name}.csr`),
    "-CA", path.join(dir, "ca.pem"),
    "-CAkey", path.join(dir, "ca-key.pem"),
    "-CAcreateserial",
    "-days", String(days),
    ...(sans.length > 0 ? ["-extfile", extFile] : []),
    "-out", path.join(dir, `${name}.pem`),
  ]);
}

function issueClient(
  dir: string,
  name: string,
  commonName: string,
  days: number,
  uriSan: string | undefined,
): void {
  openssl([
    "req", "-newkey", "rsa:2048", "-nodes",
    "-subj", `/CN=${commonName}`,
    "-keyout", path.join(dir, `${name}-key.pem`),
    "-out", path.join(dir, `${name}.csr`),
  ]);
  signWith(dir, name, days, uriSan === undefined ? [] : [`URI:${uriSan}`]);
}

/**
 * Generate the fixture set described in the module header. Throws when
 * `openssl` is unavailable or a call fails.
 */
export function generateTlsFixtures(
  options: GenTlsFixturesOptions,
): FixtureSet {
  const dir = path.resolve(options.dir);
  const trustDomain = options.trustDomain ?? "trust.example";
  const namespace = options.namespace ?? "prod";
  const serverSa = options.serverSa ?? "atf-service";
  const serverDns = options.serverDns ?? [];
  const clientSas = options.clientSas ?? ["atf-gate", "atf-runtime"];
  const rogueSa = options.rogueSa ?? "atf-evil";
  const days = options.days ?? 1;

  mkdirSync(dir, { recursive: true });

  // Throwaway CA.
  openssl([
    "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-days", String(days),
    "-subj", "/CN=atf-fixture-ca",
    "-keyout", path.join(dir, "ca-key.pem"),
    "-out", path.join(dir, "ca.pem"),
  ]);

  // Server: hostname SANs for client-side verification plus its own identity.
  const serverSpiffeId = spiffeId(trustDomain, namespace, serverSa);
  openssl([
    "req", "-newkey", "rsa:2048", "-nodes",
    "-subj", "/CN=localhost",
    "-keyout", path.join(dir, "server-key.pem"),
    "-out", path.join(dir, "server.csr"),
  ]);
  signWith(dir, "server", days, [
    "DNS:localhost",
    "IP:127.0.0.1",
    ...serverDns.map((dns) => `DNS:${dns}`),
    `URI:${serverSpiffeId}`,
  ]);

  const clients = clientSas.map((sa) => {
    const id = spiffeId(trustDomain, namespace, sa);
    issueClient(dir, `client-${sa}`, sa, days, id);
    return {
      sa,
      spiffeId: id,
      cert: path.join(dir, `client-${sa}.pem`),
      key: path.join(dir, `client-${sa}-key.pem`),
    };
  });

  const rogueId = spiffeId(trustDomain, namespace, rogueSa);
  issueClient(dir, "rogue", rogueSa, days, rogueId);
  issueClient(dir, "anonymous", "anonymous", days, undefined);

  return {
    dir,
    trustDomain,
    caCert: path.join(dir, "ca.pem"),
    caKey: path.join(dir, "ca-key.pem"),
    serverCert: path.join(dir, "server.pem"),
    serverKey: path.join(dir, "server-key.pem"),
    serverSpiffeId,
    clients,
    rogue: {
      sa: rogueSa,
      spiffeId: rogueId,
      cert: path.join(dir, "rogue.pem"),
      key: path.join(dir, "rogue-key.pem"),
    },
    anonymous: {
      cert: path.join(dir, "anonymous.pem"),
      key: path.join(dir, "anonymous-key.pem"),
    },
    allowedSpiffeIds: clients.map((c) => c.spiffeId).join(","),
  };
}

interface ParsedArgs {
  options?: GenTlsFixturesOptions;
  error?: string;
}

export function parseArgs(argv: readonly string[]): ParsedArgs {
  const out: GenTlsFixturesOptions & { clientSaList?: string } = {
    dir: "",
  };
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (flag === undefined || value === undefined) {
      return { error: `missing value for ${flag ?? "argument"}` };
    }
    switch (flag) {
      case "--dir":
        out.dir = value;
        break;
      case "--trust-domain":
        out.trustDomain = value;
        break;
      case "--namespace":
        out.namespace = value;
        break;
      case "--server-sa":
        out.serverSa = value;
        break;
      case "--server-dns": {
        const list = value
          .split(",")
          .map((s) => s.trim())
          .filter((s) => s.length > 0);
        if (list.length === 0) return { error: "--server-dns needs at least one name" };
        out.serverDns = list;
        break;
      }
      case "--client-sa":
        out.clientSaList = value;
        break;
      case "--rogue-sa":
        out.rogueSa = value;
        break;
      case "--days": {
        const days = Number(value);
        if (!Number.isInteger(days) || days < 1) {
          return { error: "--days must be a positive integer" };
        }
        out.days = days;
        break;
      }
      default:
        return { error: `unknown flag ${flag}` };
    }
  }
  if (out.dir === "") return { error: "--dir is required" };
  if (out.clientSaList !== undefined) {
    const list = out.clientSaList
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    if (list.length === 0) return { error: "--client-sa needs at least one id" };
    out.clientSas = list;
  }
  delete out.clientSaList;
  return { options: out };
}

if (import.meta.main) {
  const parsed = parseArgs(process.argv.slice(2));
  if (parsed.error !== undefined || parsed.options === undefined) {
    process.stderr.write(`gen-tls-fixtures: ${parsed.error ?? "no options"}\n`);
    process.exit(2);
  }
  try {
    const fixtures = generateTlsFixtures(parsed.options);
    writeFileSync(
      path.join(fixtures.dir, "fixtures.json"),
      `${JSON.stringify(fixtures, null, 2)}\n`,
    );
    process.stdout.write(
      `fixtures written to ${fixtures.dir}\n` +
        `TLS_ALLOWED_SPIFFE_IDS=${fixtures.allowedSpiffeIds}\n`,
    );
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(
      `gen-tls-fixtures: ${message.includes("openssl") ? `${message} — is openssl installed?` : message}\n`,
    );
    process.exit(2);
  }
}
