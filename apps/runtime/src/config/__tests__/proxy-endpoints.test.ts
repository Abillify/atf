// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Unit tests for the `PROXY_ENDPOINTS` / `PROXY_ENDPOINT_MODELS` parsers
 * (T14.14). The important contract is rule R1: unset means "no endpoints, no
 * routes", and a malformed value must fail at startup rather than degrade.
 */

import { describe, expect, test } from "bun:test";
import type { ProxyConfigResult } from "../proxy-endpoints.js";
import {
  findProxyEndpointEntry,
  isProxyConfigError,
  parseProxyEndpointModels,
  parseProxyEndpoints,
  unmappedProxyEndpointKinds,
} from "../proxy-endpoints.js";

function ok<T>(result: ProxyConfigResult<T>): T {
  if (isProxyConfigError(result)) {
    throw new Error(`unexpected parse error: ${result.issues.join("; ")}`);
  }
  return result.value;
}

function failed(result: ProxyConfigResult<unknown>): string[] {
  if (!isProxyConfigError(result)) {
    throw new Error("expected a parse error");
  }
  return result.issues;
}

describe("parseProxyEndpoints", () => {
  test("unset and blank mean no endpoints", () => {
    expect(ok(parseProxyEndpoints(undefined))).toEqual([]);
    expect(ok(parseProxyEndpoints("   "))).toEqual([]);
  });

  test("parses a comma list and drops blanks and duplicates", () => {
    expect(ok(parseProxyEndpoints(" embeddings , , rerank,embeddings "))).toEqual([
      "embeddings",
      "rerank",
    ]);
  });

  test("rejects an unknown kind instead of ignoring it", () => {
    const issues = failed(parseProxyEndpoints("embeddings,audio"));
    expect(issues).toHaveLength(1);
    expect(issues[0]).toContain("audio");
    expect(issues[0]).toContain("embeddings");
  });
});

describe("parseProxyEndpointModels", () => {
  test("unset means no mappings", () => {
    expect(ok(parseProxyEndpointModels(undefined))).toEqual([]);
  });

  test("rejects non-JSON and non-arrays", () => {
    expect(failed(parseProxyEndpointModels("embeddings"))[0]).toContain(
      "not valid JSON",
    );
    expect(failed(parseProxyEndpointModels('{"kind":"rerank"}'))[0]).toContain(
      "not an array",
    );
  });

  test("accepts a valid mapping and keeps an optional upstream", () => {
    const entries = ok(
      parseProxyEndpointModels(
        JSON.stringify([
          {
            kind: "rerank",
            match: "bge-*",
            provider: "tei-main",
            model: "bge-reranker-v2",
            upstream: "tei",
          },
          {
            kind: "embeddings",
            match: "embed",
            provider: "openai-main",
            model: "text-embedding-3-small",
          },
        ]),
      ),
    );
    expect(entries).toHaveLength(2);
    expect(entries[0]?.upstream).toBe("tei");
    expect(entries[1]?.upstream).toBeUndefined();
  });

  test("reports one issue per bad entry with the entry index", () => {
    const issues = failed(
      parseProxyEndpointModels(
        JSON.stringify([
          { kind: "nope", match: "a", provider: "p", model: "m" },
          { kind: "images", match: "a*b", provider: "p", model: "m" },
          { kind: "images", match: "a", provider: "", model: "m" },
          { kind: "images", match: "a", provider: "p", model: "m", extra: 1 },
        ]),
      ),
    );
    expect(issues).toHaveLength(4);
    expect(issues[0]).toContain("entry 0");
    expect(issues[1]).toContain("prefix ending in a single *");
    expect(issues[2]).toContain("provider");
    expect(issues[3]).toContain("unknown field \"extra\"");
  });

  test("tei is only valid for rerank", () => {
    const issues = failed(
      parseProxyEndpointModels(
        JSON.stringify([
          {
            kind: "images",
            match: "a",
            provider: "p",
            model: "m",
            upstream: "tei",
          },
        ]),
      ),
    );
    expect(issues[0]).toContain("only valid for kind \"rerank\"");
  });
});

describe("findProxyEndpointEntry", () => {
  const entries = ok(
    parseProxyEndpointModels(
      JSON.stringify([
        { kind: "rerank", match: "bge-*", provider: "tei", model: "bge" },
        { kind: "embeddings", match: "embed", provider: "oai", model: "emb" },
      ]),
    ),
  );

  test("matches a prefix within its own kind only", () => {
    expect(findProxyEndpointEntry(entries, "rerank", "bge-reranker-v2")?.model).toBe(
      "bge",
    );
    expect(findProxyEndpointEntry(entries, "embeddings", "bge-x")).toBeUndefined();
  });

  test("an exact match does not act as a prefix", () => {
    expect(findProxyEndpointEntry(entries, "embeddings", "embed")?.model).toBe(
      "emb",
    );
    expect(findProxyEndpointEntry(entries, "embeddings", "embed-large")).toBeUndefined();
  });
});

describe("unmappedProxyEndpointKinds", () => {
  test("lists kinds that have entries but are not enabled", () => {
    const entries = ok(
      parseProxyEndpointModels(
        JSON.stringify([
          { kind: "rerank", match: "a", provider: "p", model: "m" },
          { kind: "images", match: "b", provider: "p", model: "m" },
        ]),
      ),
    );
    expect(unmappedProxyEndpointKinds(entries, ["rerank"])).toEqual(["images"]);
    expect(unmappedProxyEndpointKinds(entries, ["rerank", "images"])).toEqual([]);
  });
});
