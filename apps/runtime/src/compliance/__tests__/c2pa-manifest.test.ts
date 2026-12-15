// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { ZodError } from "zod";
import {
  ATF_RECEIPT_ASSERTION_LABEL,
  buildC2paManifest,
  buildC2paManifestJson,
  C2PA_ACTIONS_ASSERTION_LABEL,
  C2PA_DIGITAL_SOURCE_TYPE,
  C2paManifestSchema,
} from "../c2pa-manifest.ts";

const base = {
  model: "openai/gpt-image-1",
  receiptId: "0f2c1b3a-6d4e-4a52-9a1f-7c2e8b9d0a11",
  responseHash: "a".repeat(64),
  timestamp: "2026-06-25T10:15:30.000Z",
};

describe("buildC2paManifest", () => {
  test("emits a c2pa.created action with the AI source type and model", () => {
    const manifest = buildC2paManifest(base);
    const actions = manifest.assertions.find(
      (a) => a.label === C2PA_ACTIONS_ASSERTION_LABEL,
    );
    expect(actions?.data.actions).toHaveLength(1);
    const action = actions?.data.actions[0];
    expect(action?.action).toBe("c2pa.created");
    expect(action?.digitalSourceType).toBe(C2PA_DIGITAL_SOURCE_TYPE);
    expect(action?.softwareAgent.name).toBe("openai/gpt-image-1");
    expect(action?.when).toBe("2026-06-25T10:15:30.000Z");
  });

  test("carries the receipt linkage assertion", () => {
    const manifest = buildC2paManifest(base);
    const linkage = manifest.assertions.find(
      (a) => a.label === ATF_RECEIPT_ASSERTION_LABEL,
    );
    expect(linkage?.data.receipt_id).toBe(base.receiptId);
    expect(linkage?.data.response_hash).toBe(base.responseHash);
  });

  test("omits response_hash when the receipt has none", () => {
    const manifest = buildC2paManifest({
      model: base.model,
      receiptId: base.receiptId,
      timestamp: base.timestamp,
    });
    const linkage = manifest.assertions.find(
      (a) => a.label === ATF_RECEIPT_ASSERTION_LABEL,
    );
    expect(linkage?.data.response_hash).toBeUndefined();
  });

  test("records the runtime version as claim generator", () => {
    const manifest = buildC2paManifest(base);
    // Sequence form per C2PA 2.x — the reference validator rejects a map.
    expect(manifest.claim_generator_info).toHaveLength(1);
    expect(manifest.claim_generator_info[0]?.name).toBe("atf-runtime");
    expect(manifest.claim_generator_info[0]?.version).toMatch(/^\d+\.\d+\.\d+/);
  });

  test("defaults the timestamp to now when not supplied", () => {
    const before = Date.now();
    const manifest = buildC2paManifest({
      model: base.model,
      receiptId: base.receiptId,
    });
    const action = manifest.assertions.find(
      (a) => a.label === C2PA_ACTIONS_ASSERTION_LABEL,
    )?.data.actions[0];
    const when = Date.parse(action?.when ?? "");
    expect(when).toBeGreaterThanOrEqual(before - 1000);
    expect(when).toBeLessThanOrEqual(Date.now() + 1000);
  });

  test("accepts an RFC 3339 timestamp with offset", () => {
    const manifest = buildC2paManifest({
      ...base,
      timestamp: "2026-06-25T12:15:30+02:00",
    });
    const action = manifest.assertions.find(
      (a) => a.label === C2PA_ACTIONS_ASSERTION_LABEL,
    )?.data.actions[0];
    expect(action?.when).toBe("2026-06-25T12:15:30+02:00");
  });

  test("output satisfies the verifier-side schema", () => {
    const manifest = buildC2paManifest(base);
    expect(() => C2paManifestSchema.parse(manifest)).not.toThrow();
  });

  test("JSON encoding is stable for a fixed timestamp", () => {
    const first = buildC2paManifestJson(base);
    const second = buildC2paManifestJson(base);
    expect(first).toBe(second);
    expect(JSON.parse(first).assertions.map((a: { label: string }) => a.label)).toEqual([
      C2PA_ACTIONS_ASSERTION_LABEL,
      ATF_RECEIPT_ASSERTION_LABEL,
    ]);
  });

  test("rejects an empty model id", () => {
    expect(() => buildC2paManifest({ ...base, model: "" })).toThrow(ZodError);
  });

  test("rejects an empty receipt id", () => {
    expect(() => buildC2paManifest({ ...base, receiptId: "" })).toThrow(ZodError);
  });

  test("rejects a malformed timestamp", () => {
    expect(() =>
      buildC2paManifest({ ...base, timestamp: "25.06.2026 12:15" }),
    ).toThrow(ZodError);
  });

  test("has no field that could carry a prompt", () => {
    // The input type is closed: an unknown key (e.g. a prompt) is stripped,
    // so a prompt cannot reach the manifest without a type change here.
    const manifest = buildC2paManifest({
      ...base,
      prompt: "secret customer text",
    } as typeof base & { prompt: string });
    expect(JSON.stringify(manifest)).not.toContain("secret");
    expect(JSON.stringify(manifest)).not.toContain("prompt");
  });
});
