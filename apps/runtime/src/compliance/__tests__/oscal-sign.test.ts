// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T11: detached Ed25519 signatures for OSCAL exports (ADR 0078
 * decision 6). The signature covers the canonical JSON of the document, so
 * re-serialization (key order, whitespace) never changes what is signed; a
 * changed byte always invalidates; the signature file shape is closed so an
 * untrusted `.sig.json` cannot smuggle extra members into verification.
 * WS27-T08 adds the hybrid ML-DSA-65 envelope (ADR 0080) to the detached
 * file — the OSCAL document itself is never touched.
 */

import { describe, expect, test } from "bun:test";

import { parseEvidenceSigningKey } from "../../observability/evidence-key.js";
import {
  MLDSA65_ALG,
  parseEvidencePqSigningKey,
} from "../../observability/evidence-key-pq.js";
import {
  isOscalDetachedSignature,
  oscalSignatureFileName,
  serializeOscalSignatureFile,
  signOscalDocument,
  verifyOscalDocumentSignature,
} from "../oscal/sign.js";

const SEED_B64 = Buffer.alloc(32, 7).toString("base64");
// Fixed ML-DSA-65 seed (bytes 200-i) for the hybrid fixtures (ADR 0080).
const PQ_SEED_B64 = Buffer.from(
  Array.from({ length: 32 }, (_, i) => 200 - i),
).toString("base64");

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

describe("oscal hybrid signatures (ADR 0080, WS27-T08)", () => {
  const key = parseEvidenceSigningKey(SEED_B64);
  if (key === undefined) throw new Error("signing key missing");
  const pqKey = parseEvidencePqSigningKey(PQ_SEED_B64);
  if (pqKey === undefined) throw new Error("PQ signing key missing");

  test("with the PQ key both signatures are present over the same bytes", () => {
    const json = documentJson();
    const signature = signOscalDocument(key, json, pqKey);
    expect(signature.signatures?.map((s) => s.alg)).toEqual(["EdDSA", MLDSA65_ALG]);
    expect(signature.signatures?.[0]?.kid).toBe(key.kid);
    expect(signature.signatures?.[1]?.kid).toBe(pqKey.kid);
    // The legacy members keep covering the same canonical bytes.
    expect(signature.keyId).toBe(key.kid);
    expect(isOscalDetachedSignature(signature)).toBe(true);
    expect(
      verifyOscalDocumentSignature(key.publicKeyRaw, json, signature, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: pqKey.kid,
        requirePq: true,
      }),
    ).toBe(true);
  });

  test("without the PQ key the signature file stays byte-identical", () => {
    const json = documentJson();
    const hybrid = signOscalDocument(key, json, pqKey);
    const edOnly = signOscalDocument(key, json);
    expect(edOnly.signatures).toBeUndefined();
    expect(serializeOscalSignatureFile(edOnly)).not.toContain("signatures");
    // The Ed25519-only serialization is exactly the pre-ADR-0080 shape.
    expect(serializeOscalSignatureFile(edOnly)).toBe(
      `${JSON.stringify({ algorithm: "Ed25519", keyId: key.kid, value: edOnly.value }, null, 2)}\n`,
    );
    expect(verifyOscalDocumentSignature(key.publicKeyRaw, json, edOnly)).toBe(true);
    expect(hybrid.signatures).toBeDefined();
  });

  test("a tampered document invalidates both signature forms", () => {
    const signature = signOscalDocument(key, documentJson(), pqKey);
    const tampered = documentJson().replace('"version":"1.0.0"', '"version":"9.9.9"');
    expect(tampered).not.toBe(documentJson());
    expect(
      verifyOscalDocumentSignature(key.publicKeyRaw, tampered, signature, {
        pqPublicKey: pqKey.publicKeyRaw,
      }),
    ).toBe(false);
  });

  test("a present-but-invalid PQ entry fails despite the valid Ed25519 one", () => {
    const json = documentJson();
    const signature = signOscalDocument(key, json, pqKey);
    const signers = signature.signatures;
    if (signers === undefined) throw new Error("fixture envelope missing");
    const broken: typeof signature = {
      ...signature,
      signatures: [
        signers[0] as (typeof signers)[number],
        {
          alg: MLDSA65_ALG,
          kid: pqKey.kid,
          sig: Buffer.alloc(3309, 5).toString("base64url"),
        },
      ],
    };
    expect(
      verifyOscalDocumentSignature(key.publicKeyRaw, json, broken, {
        pqPublicKey: pqKey.publicKeyRaw,
        pqKid: pqKey.kid,
      }),
    ).toBe(false);
  });

  test("a PQ envelope without a PQ verification key fails (no downgrade)", () => {
    const json = documentJson();
    const signature = signOscalDocument(key, json, pqKey);
    expect(verifyOscalDocumentSignature(key.publicKeyRaw, json, signature)).toBe(false);
  });

  test("requirePq demands a valid PQ entry", () => {
    const json = documentJson();
    const edOnly = signOscalDocument(key, json);
    expect(
      verifyOscalDocumentSignature(key.publicKeyRaw, json, edOnly, {
        pqPublicKey: pqKey.publicKeyRaw,
        requirePq: true,
      }),
    ).toBe(false);
  });

  test("the envelope serializes with stable keys and re-parses", () => {
    const json = documentJson();
    const signature = signOscalDocument(key, json, pqKey);
    const text = serializeOscalSignatureFile(signature);
    const parsed = JSON.parse(text) as unknown;
    expect(isOscalDetachedSignature(parsed)).toBe(true);
    expect(
      verifyOscalDocumentSignature(
        key.publicKeyRaw,
        json,
        parsed as Parameters<typeof verifyOscalDocumentSignature>[2],
        { pqPublicKey: pqKey.publicKeyRaw, pqKid: pqKey.kid, requirePq: true },
      ),
    ).toBe(true);
    // A smuggled entry member is still rejected by the closed shape.
    expect(
      isOscalDetachedSignature({
        ...signature,
        signatures: [{ alg: MLDSA65_ALG, kid: "k", sig: "aaa", extra: 1 }],
      }),
    ).toBe(false);
  });
});
