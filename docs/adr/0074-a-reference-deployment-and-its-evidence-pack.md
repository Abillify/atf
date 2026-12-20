<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 74. A reference deployment and its evidence pack

Date: 2026-12-16

## Status

Proposed. Implementation is WS-20 of the current plan: the collection script,
the pure pack module and the verifier mode land in this repository; rolling the
pack out against a real `ATF_PROFILE=production` deployment and measuring with
real models is a manual operator task. Per D-11 the reference deployment must
reach `POSTURE_MIN_SCORE=90` with no open critical check
(`postureCriticalFailures` empty).

## Context

The product promises "you can stand in front of an auditor with this", but no
deployment today demonstrates the full production profile: TSA timestamps, C2PA,
SPIFFE/mTLS, Cedar-SMT and gVisor run nowhere, and the open rows in
[BENCHMARKS.md](../BENCHMARKS.md) ("Not measured") are exactly the numbers an
auditor or buyer asks for first. The individual pieces exist and are signed or
signable — the posture report (`compliance/posture.ts`), the compliance dossier
(`compliance/dossier.ts`, itself unsigned but embedding signed parts such as the
audit anchor and the Cedar-SMT report), the per-flow-revision AI-BOM
(ADR 0069, `GET /admin/flows/:id/aibom`), the service version and contract pair
on `GET /health` (ADR 0066) — but there is no artifact that gathers them at one
point in time, signs the set as a whole, and can be handed to a third party who
does not trust the operator.

Two constraints shape the design. First, D-12: measured numbers are published
in `docs/BENCHMARKS.md` in this repository, anonymised (deployment class
instead of name, no document or collection names), together with the SHA-256 of
the signed pack; raw customer data stays in the deployment repository. Second,
new environment variables are expensive (Section 1.3 of the plan): this plan
allows exactly two new ones (`EVIDENCE_PQ_SIGNING_KEY` and its `_FILE` form,
WS-27) and the pack must not be a third.

## Decision

**1. A reference evidence pack is a directory of artifacts plus a signed
manifest.** The manifest has `schema: "atf.reference-pack/1"` and contains
`createdAt`, `atfVersion`, `postureScore`, `criticalFailures` and a `files` list
of `{ name, sha256, bytes }`; a part the server did not return is listed with
`missing: true` instead of bytes, so a partial pack is still verifiable and
honest about what is absent. The pack contains:

| Artifact | Source | Why it is in the pack |
| --- | --- | --- |
| Posture report | `GET /monitoring/posture` | The D-11 claim: score ≥ 90, no critical failure open. |
| Compliance dossier | `GET /admin/compliance/dossier` | The policy-as-code evaluation (ADR 0009); embeds the signed audit anchor and, when configured, the Cedar-SMT report (ADR 0067) — there is no separate SMT route, so the pack gets SMT through the dossier. |
| AI-BOM per loaded flow revision | `GET /admin/flows/:id/aibom` | CycloneDX 1.6 ML-BOM per revision (ADR 0069), already Ed25519-signed; the pack binds the set of revisions that were live at collection time. |
| Version and compatibility info | `GET /health` (`{ version, contracts }`, ADR 0066) | Pins which build and contract wire versions the evidence refers to. |
| `manifest.json` + `manifest.sig.json` | Produced by `scripts/reference-pack.ts` | The signature over the set (decision 2). |

**2. Signing follows the AI-BOM pattern exactly.** Ed25519
(`observability/evidence-key.ts`, `signEvidenceBytes`) over the canonical JSON
of the manifest without its `signature` member (`@atf/canonical-json`). The
content digest — canonical JSON without `createdAt` and `signature`, mirroring
`aibomContentDigest` — is the stable binding published alongside measured
numbers; `createdAt` records when the pack was collected but never enters the
content digest, so the same artifacts always hash to the same value. The key is
the existing `EVIDENCE_SIGNING_KEY` (ADR 0030, file-based form per ADR 0040);
the collection script takes it as `--signing-key-file <pem>` and never logs it.

**3. Verification is a new mode of `atf-verify`.** `--reference-pack <dir>`
checks the manifest signature (against `--jwks`/`--kid` like every other mode),
re-hashes every file in `files`, and checks `postureScore >= --min-score`
(default 0; the reference run uses 90 per D-11). Exit codes follow the existing
convention: 0 verified, 1 well-formed but failed, 2 usage or unreadable input.
A tampered file, a missing file, a wrong signature or a score below the
threshold all exit 1.

**4. What the pack does not prove.** It proves that *at `createdAt`, on the
instance the script talked to, these exact bytes were served* and that the
signing key endorsed them. It does not prove the deployment is in that state
now, ever was continuously, or that the artifacts are truthful — hashes bind
bytes, not facts. Continuous attestation is out of scope; an RFC 3161 timestamp
over the manifest digest (D-03, manual task WS20-M02) extends the *not-before*
claim but changes nothing else. WS-27 will add hybrid post-quantum signatures
over this artifact additively (a second signature file), not replace Ed25519.

**5. Anonymisation rules (D-12).** The pack is collected inside the deployment
and stays there by default. What may be published is the manifest digest, the
posture score, and benchmark numbers transcribed into `docs/BENCHMARKS.md`
under a deployment *class* (e.g. "reference, 2 replicas, gVisor") — never host
names, customer names, collection names, document names or raw responses. The
collection script itself adds no names beyond artifact filenames derived from
flow ids; flow ids in a public pack must be the deployment's own choice.

**6. No new environment variable.** The server token is `--token` or the
existing `ATF_TOKEN` convention already used by `scripts/atf-witness.ts`; the
output directory is `--out`; the score threshold is `--min-score` (the
server-side `POSTURE_MIN_SCORE` stays a deployment config, the verifier flag is
per-run). None of these is a service configuration knob, so a CLI flag is the
right home; the signing key reuses `EVIDENCE_SIGNING_KEY`. A new variable would
create a second source of truth with no consumer outside one script run.

**7. The gVisor tier is verified in CI; Kata is not, and cannot be.** The CI
job `sandbox-gvisor` installs `runsc` from the official gVisor apt repository
following the install guide (read 2026-12-16, not recalled): the archive
signing key is downloaded and its fingerprint checked against a pinned
constant *before* it is dearmored into the keyring — trust is established
deliberately, never on first use — and the package is pinned to an exact
version (`runsc=20261207.4`) from the matching release date channel, because
the `release` channel silently moves to newer point releases. `runsc install`
registers the runtime with the Docker daemon, a `hello-world` smoke run fails
the job immediately if it did not take effect, and only
`docker-backend.gvisor.integration.test.ts` runs — against a minimal
digest-pinned Python image (`deploy/examples/Dockerfile.sandbox`) supplied via
`ATF_TEST_SANDBOX_IMAGE`. Because that test self-skips when `runsc` is absent,
a skip would make the job green without exercising anything, so the job parses
the JUnit report and fails on any skipped test (the rule
`c2pa-reference` already uses). gVisor works on GitHub-hosted runners because
its default `systrap` platform needs no hardware virtualization — the runner
*is* a VM, and gVisor's production guide is explicit that a userspace platform
is the right choice inside one. Kata Containers is the alternative ADR 0064
names for the same tier, and it is deliberately not verified here: Kata runs
each container in a micro-VM, which needs nested hardware virtualization
(`/dev/kvm`), and GitHub-hosted runners do not expose it — there is no
configuration that changes this. The kata tier therefore stays what it was:
implemented, unit-tested at the argument level, and verified only on operator
hardware that provides `/dev/kvm` (WS20-M06). This is a statement about where
the evidence can be produced, not a preference between the two runtimes.

## Consequences

- New pure module `apps/runtime/src/compliance/reference-pack.ts` (manifest
  build + verify, no I/O), new script `scripts/reference-pack.ts` (root
  `package.json` script `reference:pack`), and a new mode in
  `scripts/atf-verify.ts`. All additive; nothing existing changes behaviour.
- A pack is only as fresh as its `createdAt`. Documentation must present it as
  a point-in-time snapshot, and `docs/BENCHMARKS.md` rows carry the pack digest
  so a reader can see which snapshot a number came from.
- Because missing parts are recorded rather than fatal, a pack from a
  deployment without, say, Cedar-SMT configured is still valid — the manifest
  says so. The D-11 bar (score ≥ 90, no critical failure) is enforced at
  verification time, not collection time, so the same script works in every
  profile.
- The manual side (rolling out `ATF_PROFILE=production`, enabling TSA/C2PA/
  SPIFFE/DPoP where sensible, running the measurements) stays with the operator
  (WS20-M01…M06); this repository only provides the tools, the example
  production configuration, the measurement runbook and the CI job for gVisor
  (decision 7).
