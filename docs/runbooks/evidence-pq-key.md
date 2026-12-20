<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: Post-quantum evidence key (`EVIDENCE_PQ_SIGNING_KEY`)

`EVIDENCE_PQ_SIGNING_KEY` is the optional post-quantum companion to
`EVIDENCE_SIGNING_KEY` ([ADR 0080](../adr/0080-hybrid-post-quantum-signatures-for-long-lived-evidence.md)).
It is an ML-DSA-65 key (FIPS 204), configured as the **base64 of its 32-byte
seed** — the only private form RFC 9964 allows. With it set, every artefact the
evidence key signs (audit chain anchors, Evidence Bundles, Erasure Receipts,
per-flow AI-BOMs, release receipts, the reference pack, the OSCAL export, the
IFC proof) carries a hybrid `signatures[]` envelope: the Ed25519 signature plus
an ML-DSA-65 signature over the same bytes. Without it, nothing changes —
artefacts sign Ed25519-only, and the posture report mentions the missing PQ key
as information, never as a deduction.

Enabling it protects evidence **forward**: artefacts signed before the key was
configured stay Ed25519-only. ATF does not re-sign history, and a verifier that
must refuse that (a regulator contract, a handover checklist) enforces it with
`atf-verify --require-pq` on the artefacts it accepts from that point on.

## Generate the key

The seed is 32 random bytes; any 32-byte value is a valid ML-DSA-65 seed, so a
random generator is all the tooling needed:

```bash
openssl rand -base64 32
```

Put the result in the secret store and set it on the Runtime as
`EVIDENCE_PQ_SIGNING_KEY` (or `evidencePqSigningKey` in the config file). A
malformed value (not base64, or not 32 bytes after decoding) stops startup —
a misconfigured PQ key must fail loudly, never silently downgrade to
Ed25519-only while an operator believes PQ is on.

Two constraints from ADR 0080:

- The PQ envelope is emitted **only on the Ed25519 path**. A deployment that
  still signs with the legacy HMAC secrets (`AUDIT_ANCHOR_SECRET`,
  `EVIDENCE_BUNDLE_SECRET`) and has no `EVIDENCE_SIGNING_KEY` produces no PQ
  signatures at all; the posture report says the PQ key "has no effect without
  EVIDENCE_SIGNING_KEY". Migrate to `EVIDENCE_SIGNING_KEY` first
  ([key-rotation.md](key-rotation.md), "Evidence chain").
- The key signs, it does not encrypt. Losing it does not lose data; leaking it
  lets an attacker sign new artefacts as the platform — same custody class as
  `EVIDENCE_SIGNING_KEY`.

## Verify it is live

1. `curl -fsS <runtime>/.well-known/atf-evidence-jwks.json` lists **two** keys:
   the Ed25519 `OKP` entry and an RFC 9964 `AKP` entry
   (`{"kty":"AKP","alg":"ML-DSA-65","pub":"…"}`, `kid` = base64url SHA-256 of
   the raw 1952-byte public key). Never the private part.
2. Produce a fresh artefact (an anchor, a bundle via `GET
   /monitoring/explain/:executionId/bundle`, or `bun run scripts/cli.ts compliance
   oscal --out <dir>` with the evidence key configured) and check it carries a
   `signatures[]` array with both entries — `alg` `EdDSA` and `ML-DSA-65`.
3. Verify offline:
   `bun run scripts/atf-verify.ts --bundle <bundle.json> --jwks <url>
   --require-pq` (or the matching mode: `--erasure-receipt`,
   `--release-receipt`, `--audit-export <file> --anchor`, `--aibom`,
   `--reference-pack`, `--ifc-proof`, `--oscal`). Without `--require-pq` the
   command also accepts Ed25519-only artefacts but still refuses a present-but-
   broken PQ signature; with it, a missing PQ signature fails (exit 1).

## Rotate it

Rotation follows the evidence-key rules in
[key-rotation.md](key-rotation.md) ("Evidence chain"): the JWKS publishes only
the **current** key, so artefacts signed with the old key verify only against
the archived JWKS.

1. Save the current JWKS response next to the evidence and anchor archives and
   note both `kid`s. This is the only way a third party verifies artefacts from
   the old-key period.
2. Generate a new seed (`openssl rand -base64 32`), replace
   `EVIDENCE_PQ_SIGNING_KEY` in the secret store, rolling-restart the Runtime.
3. Verify: the JWKS shows the new `kid` on the `AKP` entry; a fresh artefact
   verifies with `--require-pq` against the live endpoint; an archived artefact
   verifies against the archived JWKS file (`--jwks <file>`, which selects the
   key by the artefact's own `kid`).
4. Keep every retired **public** key (the archived JWKS files) indefinitely —
   the whole point of the envelope is verification years later. The retired
   private seed can go once the rotation log records its `kid`.

Rotating `EVIDENCE_SIGNING_KEY` and the PQ key at the same moment is allowed
(both halves of the envelope change together) but not required; they are
independent secrets with independent `kid`s.

## Cost

Measured on the synchronous `node:crypto` path (Apple M4 Pro, Bun 1.4.4,
median over 1 000 runs, [BENCHMARKS.md](../BENCHMARKS.md) "Results: hybrid
post-quantum signing"): a hybrid sign costs ~0.14–0.22 ms per artefact, a
hybrid verify ~0.06–0.12 ms; the ML-DSA-65 signature is 3 309 bytes (Ed25519:
64), its public key 1 952 bytes (Ed25519: 32). Artefacts grow by ~3.3 KB raw
(~4.5 KB base64url) each, the JWKS by one entry. All of it is off the request
path — artefacts sign once per anchor, bundle, release or export.
