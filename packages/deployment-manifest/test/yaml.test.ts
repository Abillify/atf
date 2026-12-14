// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { parseYamlSubset } from "../src/yaml.ts";

describe("parseYamlSubset", () => {
  test("parses a flat mapping of scalars", () => {
    expect(parseYamlSubset("profile: production\nreplicas: 2\non: true\noff: FALSE\nnothing: null\ntilde: ~")).toEqual({
      profile: "production",
      replicas: 2,
      on: true,
      off: false,
      nothing: null,
      tilde: null,
    });
  });

  test("parses nested mappings", () => {
    const doc = parseYamlSubset(`
services:
  runtime:
    url: https://atf.example.com
    replicas: 3
  search:
    replicas: 1
`);
    expect(doc).toEqual({
      services: {
        runtime: { url: "https://atf.example.com", replicas: 3 },
        search: { replicas: 1 },
      },
    });
  });

  test("parses block sequences of scalars", () => {
    expect(parseYamlSubset("items:\n  - a\n  - b\n  - 3")).toEqual({
      items: ["a", "b", 3],
    });
  });

  test("parses block sequences of maps, further keys aligned under the first", () => {
    const doc = parseYamlSubset(`
gate:
  - name: crm
    url: https://crm.example.com
  - name: erp
    url: https://erp.example.com
    configDir: /etc/atf/erp
`);
    expect(doc).toEqual({
      gate: [
        { name: "crm", url: "https://crm.example.com" },
        { name: "erp", url: "https://erp.example.com", configDir: "/etc/atf/erp" },
      ],
    });
  });

  test("parses flow maps and lists on one line", () => {
    const doc = parseYamlSubset(`
issuerTenants: {"https://idp.example/": ["acme", "*"]}
list: [1, 2, three]
empty: {}
`);
    expect(doc).toEqual({
      issuerTenants: { "https://idp.example/": ["acme", "*"] },
      list: [1, 2, "three"],
      empty: {},
    });
  });

  test("honours quoted scalars and escapes", () => {
    const doc = parseYamlSubset(`
plain: hello world
dq: "tab\\there"
sq: 'it''s fine'
url: "https://x.example/a?b=c#d"
`);
    expect(doc).toEqual({
      plain: "hello world",
      dq: "tab\there",
      sq: "it's fine",
      url: "https://x.example/a?b=c#d",
    });
  });

  test("strips comments, inside-word hashes survive", () => {
    const doc = parseYamlSubset(`
# leading comment
a: 1 # trailing comment
b: "#hash-in-quotes"
c: un#hash
`);
    expect(doc).toEqual({ a: 1, b: "#hash-in-quotes", c: "un#hash" });
  });

  test("rejects tabs in indentation with the line number", () => {
    expect(() => parseYamlSubset("a:\n\tb: 1")).toThrow(/line 2: tab in indentation/);
  });

  test("rejects duplicate keys", () => {
    expect(() => parseYamlSubset("a: 1\na: 2")).toThrow(/line 2: duplicate key "a"/);
  });

  test("rejects unterminated quotes", () => {
    expect(() => parseYamlSubset('a: "oops')).toThrow(/line 1: unterminated quoted scalar/);
  });

  test("rejects inconsistent indentation", () => {
    expect(() => parseYamlSubset("a: 1\n  b: 2")).toThrow(/line 2/);
  });

  test("rejects a plain scalar containing ': '", () => {
    expect(() => parseYamlSubset("msg: key: value")).toThrow(/quote it or use a nested mapping/);
  });

  test("empty document is null", () => {
    expect(parseYamlSubset("")).toBeNull();
    expect(parseYamlSubset("# only a comment")).toBeNull();
  });

  test("a sequence directly under a key with deeper indent parses", () => {
    expect(parseYamlSubset("providers:\n- name: a\n  protocol: openai\n- name: b\n  protocol: ollama")).toEqual({
      providers: [
        { name: "a", protocol: "openai" },
        { name: "b", protocol: "ollama" },
      ],
    });
  });
});
