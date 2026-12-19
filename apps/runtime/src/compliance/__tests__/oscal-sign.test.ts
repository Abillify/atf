// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T11: detached Ed25519 signatures for OSCAL exports (ADR 0078
 * decision 6). The signature covers the canonical JSON of the document, so
 * re-serialization (key order, whitespace) never changes what is signed; a
 * changed byte always invalidates; the signature file shape is closed so an
 * untrusted `.sig.json` cannot smuggle extra members into verification.
 */

import { describe, expect, test } from "bun:test";

import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import {
  isOscalDetachedSignature,
  oscalSignatureFileName,
  serializeOscalSignatureFile,
  signOscalDocument,
  verifyOscalDocumentSignature,
} from "../oscal/sign.js";

const SEED_B64 = Buffer.alloc(32, 7).toString("base64");

function documentJson(): string {
  return JSON.stringify({
    "component-definition": {
      uuid: "2f3a9b6c-0000-5000-8000-000000000001",
      metadata: {
        title: "acme component definition",
        "last-modified": "2026-12-19T10:00:00Z",
        version: "1.0.0",
        "oscal-version": "1.2.3",
      },
      components: [],
    },
  });
}

describe("oscal detached signatures (WS24-T11)", () => {
  test("sign/verify round trip over the exact document bytes", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("signing key missing");
    const json = documentJson();
    const signature = signOscalDocument(key, json);
    expect(signature.algorithm).toBe("Ed25519");
    expect(signature.keyId).toBe(key.kid);
    expect(verifyOscalDocumentSignature(key.publicKeyRaw, json, signature)).toBe(true);
  });

  test("re-serialized (key order / whitespace) document still verifies", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("signing key missing");
    const signature = signOscalDocument(key, documentJson());
    // Same content, different serialization: canonical JSON normalizes both.
    const reshuffled = JSON.stringify(
      JSON.parse(
        `{"component-definition": {"components": [], "metadata": {
            "oscal-version": "1.2.3", "version": "1.0.0",
            "last-modified": "2026-12-19T10:00:00Z",
            "title": "acme component definition"},
          "uuid": "2f3a9b6c-0000-5000-8000-000000000001"}}`,
      ),
      null,
      4,
    );
    expect(reshuffled).not.toBe(documentJson());
    expect(verifyOscalDocumentSignature(key.publicKeyRaw, reshuffled, signature)).toBe(
      true,
    );
  });

  test("a changed document byte invalidates the signature", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("signing key missing");
    const signature = signOscalDocument(key, documentJson());
    const tampered = documentJson().replace('"version":"1.0.0"', '"version":"9.9.9"');
    expect(verifyOscalDocumentSignature(key.publicKeyRaw, tampered, signature)).toBe(
      false,
    );
    // A different key never verifies, and invalid JSON input fails closed.
    const other = parseEvidenceSigningKey(Buffer.alloc(32, 9).toString("base64"));
    if (other === undefined) throw new Error("other key missing");
    expect(verifyOscalDocumentSignature(other.publicKeyRaw, documentJson(), signature)).toBe(
      false,
    );
    expect(
      verifyOscalDocumentSignature(key.publicKeyRaw, "{not json", signature),
    ).toBe(false);
  });

  test("signature file shape is closed and serializes with stable keys", () => {
    const key = parseEvidenceSigningKey(SEED_B64);
    if (key === undefined) throw new Error("signing key missing");
    const signature = signOscalDocument(key, documentJson());
    expect(isOscalDetachedSignature(signature)).toBe(true);
    expect(
      isOscalDetachedSignature({ ...signature, extra: "smuggled" }),
    ).toBe(false);
    expect(isOscalDetachedSignature({ algorithm: "RSA", value: "aaa" })).toBe(false);
    expect(isOscalDetachedSignature({ algorithm: "Ed25519", value: "!!!" })).toBe(false);
    expect(isOscalDetachedSignature(null)).toBe(false);
    expect(serializeOscalSignatureFile(signature)).toBe(
      `${JSON.stringify({ algorithm: "Ed25519", keyId: key.kid, value: signature.value }, null, 2)}\n`,
    );
  });

  test("sibling file name follows the <document>.sig.json convention", () => {
    expect(oscalSignatureFileName("oscal/component-definition.json")).toBe(
      "oscal/component-definition.json.sig.json",
    );
  });
});
