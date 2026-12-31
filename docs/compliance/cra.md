<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Cyber Resilience Act: which obligations ATF serves and which stay with the manufacturer or operator

> **Mapping, not legal advice.** Article and annex numbers refer to Regulation (EU) 2024/2847
> as published in the Official Journal.
>
> The *Reference* column carries a clause reference only where the row's topic maps to exactly
> one provision without interpretation. Each such reference is marked *unverified*: nobody has
> checked it against the official text yet. Every other row keeps `TODO(human)`. See
> [compliance/README.md](README.md) for why this mapping cannot be generated from the repository.
> Topic headings are paraphrases for orientation, not quotations. The support-period model is
> decided in [ADR 0062](../adr/0062-support-period-and-vulnerability-handling.md).

## 1. Who the CRA addresses, and where ATF sits

The Cyber Resilience Act (Regulation (EU) 2024/2847) regulates **products with digital elements**
and, through them, the **manufacturer** that places them on the market. ATF is such a product:
software delivered as container images, a Helm chart, a desktop binary and an npm workspace, with
remote data processing. That splits the obligations differently than NIS2 or DORA do:

- **The manufacturer's duties travel with the product.** Security-by-default construction,
  vulnerability handling, advisories, SBOM, support period, technical documentation and the
  Article 14 reporting path are obligations of whoever places ATF on the market — for the
  upstream project, that is the vendor, not the operator of a deployment.
- **The operator's duties are practical, not regulatory, under this file.** The CRA does not make
  a self-hosting operator a manufacturer — unless they substantially modify ATF and put it back
  on the market under their own name, which flips the roles. What the operator owes the
  deployment is applying the manufacturer's updates, running the configuration the documentation
  declares production-safe, and operating the incident process on their side.
- **Timing.** Article 14 reporting has applied since 11 September 2026; the product obligations
  of Annex I and Article 13 apply from 11 December 2027. ATF's tooling described below exists
  on `main` today.

This file states, per obligation topic, what ATF ships as evidence and what it explicitly does
**not** ship: there is no EU Declaration of Conformity, no CE marking, no conformity-assessment
documentation and no product registration in this repository. Those are manufacturer acts, not
repository artefacts, and they are listed in section 5 rather than glossed over.

## 2. Capability areas cited in this mapping

Every ATF control named in the tables below is documented in one of these sections of
[../CAPABILITIES.md](../CAPABILITIES.md), in a runbook, or in a repository artefact named in the
row.

| Capability area / artefact | Controls cited in this file |
| --- | --- |
| [Orchestration and model access](../CAPABILITIES.md#orchestration-and-model-access) | model access through the LLM gateway, external components and remote data processing |
| [Multi-tenancy and identity](../CAPABILITIES.md#multi-tenancy-and-identity) | JWT verification with issuer-to-tenant binding, operator roles |
| [Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety) | input guardrails, injection detection, taint propagation, sandboxing with network off by default |
| [Compliance and evidence](../CAPABILITIES.md#compliance-and-evidence) | tamper-evident hash-chained audit log with signed anchors, policy as code |
| [Governed tool and data access](../CAPABILITIES.md#governed-tool-and-data-access) | fail-closed tool authorization, egress allowlists, SSRF defences |
| [Privacy and the PII vault](../CAPABILITIES.md#privacy-and-the-pii-vault) | placeholder substitution before the provider call, output-side redaction |
| [Observability](../CAPABILITIES.md#observability) | degradation and fail-open counters, offline configuration preflight |
| [Cost and reliability control](../CAPABILITIES.md#cost-and-reliability-control) | bounded queues, per-run budgets, shared rate-limit state, checkpointed runs |
| Release pipeline | `.github/workflows/release.yml`: keyless cosign signatures, SLSA build provenance, SBOM and VEX attestations, immutable releases |
| CI security gates | `.github/workflows/ci.yml`: Trivy image scan, OSV lockfile scan, gitleaks, CodeQL, zizmor; `scorecard.yml` |
| Vulnerability handling | `SECURITY.md`, `security/advisories/` (CSAF 2.0), `security/vex/` (OpenVEX), `docs/runbooks/vulnerability-reporting.md` |

## 3. Annex I Part I — product cybersecurity requirements

| Requirement topic | ATF control | Configuration | Evidence | Reference |
| --- | --- | --- | --- | --- |
| Products without known exploitable vulnerabilities | Dependency and image vulnerability scans gate every merge: Trivy (`--scanners vuln`, CRITICAL blocks), OSV over `bun.lock` and `Cargo.lock` (CRITICAL blocks), `cargo audit` in the outpost job, Dependabot with a 7-day adoption cooldown | — (CI, not runtime) | CI job results; SARIF in code scanning | `Annex I, Part I(2)(a)` — unverified |
| Security-by-default configuration | Production-readiness gates refuse unsafe startup configuration; presets collapse the measure set into one setting. Since 0.38 the secure-default flip of [ADR 0063](../adr/0063-secure-defaults-for-1-0.md) is implemented: HS256 transaction tokens are fatal in production (Ed25519 via `/.well-known/atf-transaction-jwks.json`), `MEMORY_CAPTURE_ON_TAINT` defaults to `skip`, and the production profile defaults `TAINT_MODE=on-untrusted-source` / `TAINT_AGENT_HARNESS=on` | `ATF_PROFILE=production`, `ATF_PRESET=regulated` / `regulated-multitenant` | Gate output at startup; `GET /monitoring/posture`; `bun run atf-doctor --service …` | `Annex I, Part I(2)(b)` — unverified |
| Protection from unauthorised access | JWT verification with issuer-to-tenant binding, operator roles, fail-closed tool authorization, approval gates | see [CAPABILITIES.md](../CAPABILITIES.md#multi-tenancy-and-identity) | Posture report; audit log entries per decision | `Annex I, Part I(2)(d)` — unverified |
| Confidentiality and integrity of data, commands and configuration | TLS-terminating deployment expected (deployment docs); transport between services documented; signed evidence and receipts (Ed25519, JWKS endpoints) protect integrity of records at rest | `EVIDENCE_SIGNING_KEY`, `RECEIPT_SIGNING_KEY` | `/.well-known/atf-jwks.json`; offline verification of evidence bundles | `TODO(human)` |
| Logging and monitoring of security-relevant events | Append-only hash-chained audit log with signed anchors; every fail-open path is a metric, not a log line | `EVIDENCE_SIGNING_KEY` | `aiperator_degraded_total` and service counters; audit chain verification | `Annex I, Part I(2)(l)` — unverified |
| Minimisation of attack surface | Egress guard rejects private/link-local ranges per request with optional allowlist; sandboxed plugin execution; the example stack is documented as an unauthenticated local quickstart, not a production template | `EGRESS_ALLOWED_HOSTS`, `PLUGINS_SANDBOX` | [../THREAT-MODEL.md](../THREAT-MODEL.md); posture report | `Annex I, Part I(2)(j)` — unverified |
| Protection against availability impact (DoS) | Bounded queues, per-run budgets, shared rate-limit state, checkpointed runs | see [CAPABILITIES.md](../CAPABILITIES.md#cost-and-reliability-control) | Metrics; load benchmarks in [../BENCHMARKS.md](../BENCHMARKS.md) | `Annex I, Part I(2)(h)` — unverified |
| Data minimisation / personal data protection | PII vault substitutes placeholders before the provider call; output-side redaction; erasure receipts | see [CAPABILITIES.md](../CAPABILITIES.md#privacy-and-the-pii-vault) | [../METRICS-AND-RETENTION.md](../METRICS-AND-RETENTION.md); erasure receipts | `TODO(human)` |

## 4. Annex I Part II — vulnerability handling requirements

| Requirement topic | ATF control | Configuration | Evidence | Reference |
| --- | --- | --- | --- | --- |
| Coordinated vulnerability disclosure policy | Published CVD process: private intake (GitHub private reporting, security@abillify.me), stated acknowledgement/assessment/fix targets, no-bounty good-faith safe harbour | — | [../../SECURITY.md](../../SECURITY.md) | `Annex I, Part II(5)` — unverified |
| Identification and documentation of vulnerabilities | OSV, Trivy, cargo audit, CodeQL and gitleaks run on every merge; findings land in code scanning as SARIF | — | CI runs; code scanning tab | `Annex I, Part II(1)` — unverified |
| Remediation in timely security updates | Fixes ship in the latest release (Article 13(10): free upgrade without adjustment costs); pre-1.0 the two most recent minors get patch releases from `release/X.Y` branches for 90 days; breaking changes are gated so upgrades stay cheap | — | Releases; `scripts/release-preflight.ts` breaking-change gate | `Annex I, Part II(2)` — unverified |
| Security updates separate from feature updates where feasible | Patch releases from maintenance branches carry security fixes and release metadata only (backport rules in `CONTRIBUTING.md`) | — | `release/X.Y` branch history | `Annex I, Part II(2)` — unverified |
| Advisories with vulnerability identifiers, severity, description, affected versions | CSAF 2.0 documents in `security/advisories/` (`atf-YYYY-NNNN.json`), in addition to the GitHub advisory. Provider metadata for the CSAF well-known URL lives in the website repository, not here (recorded in ADR 0062) | — | [../../security/advisories/README.md](../../security/advisories/README.md) | `Annex I, Part II(4)` — unverified |
| Machine-readable vulnerability status (VEX) | Curated OpenVEX statements under `security/vex/` (`not_affected` only with a justification) merge into one document per release, attached as a release asset and attested; Trivy consumes the VEX so justified findings do not block builds | `bun run vex` / `bun run vex:check` | `atf-vex-<tag>.json` release asset; `gh attestation verify` | `TODO(human)` |
| SBOM per product/release | Root `sbom.cdx.json` (CycloneDX 1.6) committed and CI-verified; per-image CycloneDX SBOM generated at release and attested to the image digest | `bun run supply-chain:check` | `sbom.cdx.json`, `THIRD_PARTY_NOTICES.md`; image attestations | `Annex I, Part II(1)` — unverified |
| Support period with security updates (Article 13(8), (9), (19)) | From 1.0.0 at least five years from the date of purchase, end date stated at sale, fulfilled by the latest release with free upgrades; pre-1.0 the last two minors, 90 days each; released artefacts stay available for at least ten years | — | [../../SECURITY.md](../../SECURITY.md) "Supported versions" | `TODO(human)` |

## 5. Article 13 — manufacturer obligations, and what the repository hands over

| Obligation topic | What ATF provides | What stays with the manufacturer | Reference |
| --- | --- | --- | --- |
| Risk assessment proportionate to risks | [../THREAT-MODEL.md](../THREAT-MODEL.md) (STRIDE per service), scheduled red-team suite, posture tracked over time | The documented risk-assessment act itself, kept for ten years | `Art. 13(2)` — unverified |
| Technical documentation | [../../ARCHITECTURE.md](../../ARCHITECTURE.md), [../CAPABILITIES.md](../CAPABILITIES.md), [../CONFIGURATION.md](../CONFIGURATION.md), generated flow/route references — the structure is mapped to Annex VII in section 7 | Assembling and signing the technical documentation as the conformity artefact | `TODO(human)` |
| Instructions and information to the operator | [../../DEPLOYMENT.md](../../DEPLOYMENT.md), [../runbooks/](../runbooks/), [../UPGRADE.md](../UPGRADE.md), support-period statement in `SECURITY.md` | The published product documentation package at the point of sale, incl. the support-period end date | `Art. 13(18)` — unverified |
| Security-update and advisory process | CVD, CSAF, VEX, signed immutable releases with provenance — the machinery produces the artefacts | Publishing the advisories and updates under the manufacturer's name | `TODO(human)` |
| Conformities, declarations, registration | — nothing in this repository | EU Declaration of Conformity, CE marking, conformity-assessment procedure, market surveillance interaction | `TODO(human)` |

## 6. Article 14 — reporting duties

Reporting under Article 14 is a **manufacturer** duty: an actively exploited vulnerability gets a
24-hour early warning and a 72-hour vulnerability notification, a final report within 14 days of
a corrective measure being available; a severe incident gets a notification within 24 hours, an
incident report within 72 hours and a final report within one month — all through ENISA's Single
Reporting Platform to the coordinating CSIRT of the main establishment (Germany: BSI).

| Piece | Where it lives |
| --- | --- |
| Deadlines, roles, escalation, templates | [../runbooks/vulnerability-reporting.md](../runbooks/vulnerability-reporting.md) |
| Link from the public policy | [../../SECURITY.md](../../SECURITY.md) "Regulatory reporting" |
| Signals that feed the 24-hour clock | `aiperator_degraded_total` and the incident runbook's severity ladder ([../runbooks/incident.md](../runbooks/incident.md)) |
| The filing itself | — manufacturer act; no repository artefact, and none should be invented |

`SECURITY.md` is the intake for reports to the manufacturer; the Article 14 path above is the
manufacturer's own regulatory duty and does not restrict anyone from contacting a CSIRT directly.
The runbook keeps that separation explicit.

## 7. Technical documentation structure (Annex VII)

Annex VII lists what the technical documentation must contain. The items below are the Annex VII
structure as paraphrase; each row names the repository artefacts that already carry the content,
so assembling the conformity file is an act of collection, not of first writing. The
*Status* column distinguishes *complete* (the artefact exists and is maintained in-repo) from
*assembly* (a manufacturer act that collects repo facts into a signed document).

| Annex VII item | Repository artefacts | Status |
| --- | --- | --- |
| 1. General description: intended purpose, software versions affecting compliance, user information and instructions (Annex II) | [README.md](../../README.md), [../../ARCHITECTURE.md](../../ARCHITECTURE.md) (services, delivery as images/chart/binaries), `CHANGELOG.md` + `scripts/check-product-version.ts` (version discipline), [../STABILITY.md](../STABILITY.md); user information: [../../DEPLOYMENT.md](../../DEPLOYMENT.md), [../CONFIGURATION-ESSENTIALS.md](../CONFIGURATION-ESSENTIALS.md), [../runbooks/](../runbooks/), [../UPGRADE.md](../UPGRADE.md) | complete |
| 2. Design, development and production, including vulnerability handling (SBOM, coordinated vulnerability disclosure policy, secure update distribution) | [../../ARCHITECTURE.md](../../ARCHITECTURE.md) (service topology, LLM gateway and tool providers as external components), [../CAPABILITIES.md](../CAPABILITIES.md#orchestration-and-model-access), [../adr/](../adr/); vulnerability handling: [../../SECURITY.md](../../SECURITY.md), `security/advisories/`, `security/vex/`, `sbom.cdx.json`; update distribution: `.github/workflows/release.yml` (signed, attested, immutable releases) | complete |
| 3. Cybersecurity risk assessment (Article 13) | [../THREAT-MODEL.md](../THREAT-MODEL.md) (STRIDE per service, mitigations, residual risk), scheduled red-team suite in the runtime (`RED_TEAM_ENABLED`, `RED_TEAM_SCHEDULE_FLOWS`), [../BENCHMARKS.md](../BENCHMARKS.md) | complete as engineering artefact; the signed risk-assessment act is assembly |
| 4. Information used to determine the support period (Article 13(8)) | [ADR 0062](../adr/0062-support-period-and-vulnerability-handling.md) (rationale and model), [../../SECURITY.md](../../SECURITY.md) "Product support period" | complete; the end date per purchase is stated in the sales documents (assembly) |
| 5. Harmonised standards, common specifications or certification schemes applied, or descriptions of the solutions adopted | No harmonised standard is applied at present; the solutions adopted are described in the capability areas of section 2 and in [../adr/](../adr/) (each security-relevant decision is an ADR) | complete as descriptions; the standards list is assembly |
| 6. Reports of the tests carried out to verify conformity | CI security gates (section 2) with SARIF in code scanning, `bun run release:preflight` (every release gate in one run), `atf-doctor` and the posture report as configuration checks, red-team results, [../BENCHMARKS.md](../BENCHMARKS.md) | complete as CI and tool output; the signed test report for a conformity assessment is assembly |
| 7. Copy of the EU declaration of conformity | — nothing in this repository (manufacturer act, see section 5) | assembly |
| 8. Software bill of materials, on reasoned request of a market surveillance authority | `sbom.cdx.json` (CycloneDX 1.6, CI-verified) and per-image SBOM attestations | complete |

Items 3 to 7 each contain a signed manufacturer act or a document that only exists at sale
(support end date, standards list, test report, declaration of conformity); everything else in
Annex VII has a maintained home in this checkout.

## 8. The honest summary

The CRA's product half (Annex I) is where ATF is genuinely strong, because it asks for properties
a hardened runtime either has or does not: default-deny gates, audit chains, egress control,
scanned dependencies, signed releases. The repository produces the artefacts — SBOM, VEX, CSAF,
provenance, advisories — in machine-readable form, which is more than most products of this size
hand over.

The CRA's process half (Article 13 documentation acts, Article 14 filings, conformity assessment)
is not a repository deliverable and this file does not pretend otherwise: those are dated, signed
decisions by a named manufacturer. What the repository contributes to them is that every factual
claim they will contain is checkable from the checkout.
