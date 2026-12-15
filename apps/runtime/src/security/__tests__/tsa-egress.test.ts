// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import {
  requestTimestamp,
  TSA_CONTENT_TYPE_QUERY,
  TSA_CONTENT_TYPE_REPLY,
  TsaError,
} from "@atf/security-kit";
import { createRuntimeEgress } from "../egress.js";
import { createEgressTsaFetch, findTsaEgressViolations } from "../tsa-egress.js";

interface QueryRecord {
  contentType: string | undefined;
  body: Buffer;
}

async function startTsaStub(
  onQuery: (body: Buffer) => { status: number; contentType: string; body: Uint8Array },
): Promise<{ baseUrl: string; queries: QueryRecord[]; close: () => Promise<void> }> {
  const queries: QueryRecord[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks);
      queries.push({ contentType: req.headers["content-type"], body });
      const reply = onQuery(body);
      res.writeHead(reply.status, { "Content-Type": reply.contentType });
      res.end(reply.body);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    baseUrl: `http://127.0.0.1:${String(port)}`,
    queries,
    close: () =>
      new Promise<void>((resolve, reject) =>
        server.close((err) => (err ? reject(err) : resolve())),
      ),
  };
}

describe("createEgressTsaFetch", () => {
  test("POSTs the timestamp query through the guard to an allow-listed host", async () => {
    const srv = await startTsaStub(() => ({
      status: 200,
      contentType: TSA_CONTENT_TYPE_REPLY,
      // Not a TimeStampResp — the client fails at parsing, which proves the
      // guarded transport (status + content-type) passed end to end.
      body: new Uint8Array([0xff, 0xff]),
    }));
    try {
      const egress = createRuntimeEgress({
        allowedPrivateHosts: ["127.0.0.1"],
        allowLoopback: true,
      });
      const tsaFetch = createEgressTsaFetch(egress.fetch);
      const err = await requestTimestamp(`${srv.baseUrl}/tsa`, new Uint8Array([1, 2, 3]), {
        fetchFn: tsaFetch,
      }).catch((e: unknown) => e);
      expect((err as Error).message).toContain("not a TimeStampResp");
      expect(srv.queries).toHaveLength(1);
      expect(srv.queries[0]?.contentType).toBe(TSA_CONTENT_TYPE_QUERY);
      expect(srv.queries[0]?.body.equals(Buffer.from([1, 2, 3]))).toBe(true);
    } finally {
      await srv.close();
    }
  });

  test("the guard blocks a TSA host outside EGRESS_ALLOWED_HOSTS", async () => {
    const srv = await startTsaStub(() => ({ status: 200, contentType: TSA_CONTENT_TYPE_REPLY, body: new Uint8Array() }));
    try {
      const egress = createRuntimeEgress({
        allowedPrivateHosts: ["127.0.0.1"],
        allowLoopback: true,
        allowedHosts: ["tsa.example.com"],
      });
      const tsaFetch = createEgressTsaFetch(egress.fetch);
      const err = await requestTimestamp(`${srv.baseUrl}/tsa`, new Uint8Array([1]), {
        fetchFn: tsaFetch,
      }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(TsaError);
      expect((err as TsaError).reason).toBe("network");
      expect((err as Error).message).toContain("outbound host not allowed");
    } finally {
      await srv.close();
    }
  });
});

describe("findTsaEgressViolations", () => {
  test("reports hosts missing from the allow-list and non-http schemes", () => {
    const egress = createRuntimeEgress({ allowedHosts: ["tsa.example.com"] });
    const violations = findTsaEgressViolations(
      ["https://tsa.example.com/tsa", "https://other.example.net/tsa", "ftp://tsa.example.com/x", ""],
      egress,
    );
    expect(violations).toHaveLength(2);
    expect(violations[0]).toContain("other.example.net");
    expect(violations[1]).toContain("protocol not allowed");
  });

  test("URL credentials are reported without leaking them", () => {
    const egress = createRuntimeEgress({});
    const violations = findTsaEgressViolations(["https://user:pw@tsa.example.invalid/tsa"], egress);
    expect(violations).toHaveLength(1);
    expect(violations[0]).not.toContain("pw");
    expect(violations[0]).toContain("credentials");
  });

  test("an unrestricted guard accepts any public TSA host", () => {
    const egress = createRuntimeEgress({});
    expect(findTsaEgressViolations(["https://tsa.example.com/tsa"], egress)).toEqual([]);
  });
});
