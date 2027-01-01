// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "vitest";
import { buildVerifiedEvidencePack, type VerifiedEvidence } from "../src/evidence-pack.js";
import { evidencePackSigningBytes } from "../src/evidence-signing.js";
import type { SearchResult } from "../src/postgres-client.js";

const instant = new Date("2026-03-01T00:00:00.000Z");

function result(validFrom: Date | null): SearchResult {
  return {
    id: "1",
    score: 0.9,
    content: "policy text",
    metadata: { version: "v1" },
    reference: "policy_v1",
    base_ref: "policy",
    created: instant,
    modified: instant,
    valid_from: validFrom,
    effective_valid_from: instant,
  };
}

function pack(validFrom: Date | null, over: Partial<SearchResult> = {}) {
  return buildVerifiedEvidencePack({
    collection: "policies",
    query: "retention",
    effectiveQuery: "retention",
    accessScopeFingerprint: "scope",
    results: [{ ...result(validFrom), ...over }],
    requestedLimit: 10,
    retrievedAt: "2026-09-11T00:00:00.000Z",
    hybrid: false,
    hydeApplied: false,
    reranked: false,
    includeAllVersions: false,
    candidateMultiplier: 4,
    fetchLimit: 10,
    sparseApplied: false,
  });
}

describe("verified evidence temporal provenance", () => {
  it("binds explicit valid_from separately from the created-time fallback", () => {
    const legacy = pack(null);
    const explicit = pack(instant);

    expect(legacy.evidence[0]?.provenance.effectiveValidFrom).toBe(
      explicit.evidence[0]?.provenance.effectiveValidFrom,
    );
    expect(legacy.evidence[0]?.provenance.validFrom).toBeNull();
    expect(explicit.evidence[0]?.provenance.validFrom).toBe(instant.toISOString());
    expect(legacy.evidence[0]?.provenance.snapshotHash).not.toBe(
      explicit.evidence[0]?.provenance.snapshotHash,
    );
    expect(legacy.evidencePackHash).not.toBe(explicit.evidencePackHash);
  });
});

describe("evidence pack document version", () => {
  const v2 = { metadata: {}, revision_id: "r1" };
  const stored = { label: "3.7.1", date: "2026-12-31", source: "explicit" as const };

  it("reports the stored version without changing version, ids or hashes", () => {
    const plain = pack(null, v2);
    const versioned = pack(null, { ...v2, document_version: stored });
    const { documentVersion, ...provenance }: Partial<VerifiedEvidence["provenance"]> = versioned.evidence[0]?.provenance ?? {};

    expect(documentVersion).toEqual(stored);
    // Everything else, snapshotHash included, is what the pack carried before.
    expect(provenance).toEqual(plain.evidence[0]?.provenance);
    expect(provenance).toMatchObject({
      version: instant.toISOString(),
      versionSource: "modified_at",
    });
    expect(versioned.evidence[0]?.evidenceId).toBe(plain.evidence[0]?.evidenceId);
    expect(versioned.evidencePackHash).toBe(plain.evidencePackHash);
    expect(versioned.schemaVersion).toBe("v2");
  });

  it("omits the field without a stored version, even with a metadata version", () => {
    expect(pack(null, v2).evidence[0]?.provenance).not.toHaveProperty("documentVersion");
    expect(pack(null).evidence[0]?.provenance).not.toHaveProperty("documentVersion");
  });

  it("is covered by the pack signature", () => {
    expect(
      evidencePackSigningBytes(pack(null, { ...v2, document_version: stored })),
    ).not.toEqual(evidencePackSigningBytes(pack(null, v2)));
  });
});
