<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Cyber Resilience Act: which obligations ATF serves and which stay with the manufacturer or operator

> **Draft mapping. Not legal advice. Clause references must be verified against the official text
> before use.** The support-period model this file describes rests on an assumption that is not
> legally verified — see the "Open legal question" in
> [ADR 0062](../adr/0062-support-period-and-vulnerability-handling.md) — and must be confirmed by
> counsel before this page or `SECURITY.md` is published as a commitment.
>
> The *Reference* column is `TODO(human)` in every row by design; see
> [compliance/README.md](README.md) for why this mapping cannot be generated from the repository.
> Topic headings are paraphrases for orientation, not quotations. Article and annex citations in
> the prose follow [ADR 0062](../adr/0062-support-period-and-vulnerability-handling.md) and are
> part of the draft, not a verified legal opinion.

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
- **Timing.** The manufacturer obligations referenced here apply from 11 September 2026
  (Article 14 reporting) and 11 December 2027 (the product obligations of Annex I and Article 13).
  ATF's tooling described below exists on `main` today; the dates say when they stop being good
  practice and become law.

This file states, per obligation topic, what ATF ships as evidence and what it explicitly does
**not** ship: there is no EU Declaration of Conformity, no CE marking, no conformity-assessment
documentation and no product registration in this repository. Those are manufacturer acts, not
repository artefacts, and they are listed in section 6 rather than glossed over.

## 2. Capability areas cited in this mapping

Every ATF control named in the tables below is documented in one of these sections of
[../CAPABILITIES.md](../CAPABILITIES.md), in a runbook, or in a repository artefact named in the
row.

| Capability area / artefact | Controls cited in this file |
| --- | --- |
| [Multi-tenancy and identity](../CAPABILITIES.md#multi-tenancy-and-identity) | JWT verification with issuer-to-tenant binding, operator roles |
| [Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety) | input guardrails, injection detection, taint propagation, sandboxing with network off by default |
| [Compliance and evidence](../CAPABILITIES.md#compliance-and-evidence) | tamper-evident hash-chained audit log with signed anchors, policy as code |
| [Governed tool and data access](../CAPABILITIES.md#governed-tool-and-data-access) | fail-closed tool authorization, egress allowlists, SSRF defences |
| [Privacy and the PII vault](../CAPABILITIES.md#privacy-and-the-pii-vault) | placeholder substitution before the provider call, output-side redaction |
| [Observability](../CAPABILITIES.md#observability) | degradation and fail-open counters, offline configuration preflight |
| Release pipeline | `.github/workflows/release.yml`: keyless cosign signatures, SLSA build provenance, SBOM and VEX attestations, immutable releases |
| CI security gates | `.github/workflows/ci.yml`: Trivy image scan, OSV lockfile scan, gitleaks, CodeQL, zizmor; `scorecard.yml` |
| Vulnerability handling | `SECURITY.md`, `security/advisories/` (CSAF 2.0), `security/vex/` (OpenVEX), `docs/runbooks/vulnerability-reporting.md` |

## 3. Annex I Part I — product cybersecurity requirements

| Requirement topic | ATF control | Configuration | Evidence | Reference |
| --- | --- | --- | --- | --- |
| Products without known exploitable vulnerabilities | Dependency and image vulnerability scans gate every merge: Trivy (`--scanners vuln`, CRITICAL blocks), OSV over `bun.lock` and `Cargo.lock` (CRITICAL blocks), `cargo audit` in the outpost job, Dependabot with a 7-day adoption cooldown | — (CI, not runtime) | CI job results; SARIF in code scanning | `TODO(human)` |
| Security-by-default configuration | Production-readiness gates refuse unsafe startup configuration; presets collapse the measure set into one setting. Since 0.38 the secure-default flip of ADR 0063 is implemented: HS256 transaction tokens are fatal in production (Ed25519 via `/.well-known/atf-transaction-jwks.json`), `MEMORY_CAPTURE_ON_TAINT` defaults to `skip`, and the production profile defaults `TAINT_MODE=on-untrusted-source` / `TAINT_AGENT_HARNESS=on` | `ATF_PROFILE=production`, `ATF_PRESET=regulated` / `regulated-multitenant` | Gate output at startup; `GET /monitoring/posture`; `bun run atf-doctor --service …` | `TODO(human)` |
| Protection from unauthorised access | JWT verification with issuer-to-tenant binding, operator roles, fail-closed tool authorization, approval gates | see [CAPABILITIES.md](../CAPABILITIES.md#multi-tenancy-and-identity) | Posture report; audit log entries per decision | `TODO(human)` |
| Confidentiality and integrity of data, commands and configuration | TLS-terminating deployment expected (deployment docs); transport between services documented; signed evidence and receipts (Ed25519, JWKS endpoints) protect integrity of records at rest | `EVIDENCE_SIGNING_KEY`, `RECEIPT_SIGNING_KEY` | `/.well-known/atf-jwks.json`; offline verification of evidence bundles | `TODO(human)` |
| Logging and monitoring of security-relevant events | Append-only hash-chained audit log with signed anchors; every fail-open path is a metric, not a log line | `EVIDENCE_SIGNING_KEY` | `aiperator_degraded_total` and service counters; audit chain verification | `TODO(human)` |
| Minimisation of attack surface | Egress guard rejects private/link-local ranges per request with optional allowlist; sandboxed plugin execution; the example stack is documented as an unauthenticated local quickstart, not a production template | `EGRESS_ALLOWED_HOSTS`, `PLUGINS_SANDBOX` | [../THREAT-MODEL.md](../THREAT-MODEL.md); posture report | `TODO(human)` |
| Protection against availability impact (DoS) | Bounded queues, per-run budgets, shared rate-limit state, checkpointed runs | see [CAPABILITIES.md](../CAPABILITIES.md#cost-and-reliability-control) | Metrics; load benchmarks in [../BENCHMARKS.md](../BENCHMARKS.md) | `TODO(human)` |
| Data minimisation / personal data protection | PII vault substitutes placeholders before the provider call; output-side redaction; erasure receipts | see [CAPABILITIES.md](../CAPABILITIES.md#privacy-and-the-pii-vault) | [../METRICS-AND-RETENTION.md](../METRICS-AND-RETENTION.md); erasure receipts | `TODO(human)` |

## 4. Annex I Part II — vulnerability handling requirements

| Requirement topic | ATF control | Configuration | Evidence | Reference |
| --- | --- | --- | --- | --- |
| Coordinated vulnerability disclosure policy | Published CVD process: private intake (GitHub private reporting, security@abillify.me), stated acknowledgement/assessment/fix targets, no-bounty good-faith safe harbour | — | [../../SECURITY.md](../../SECURITY.md) | `TODO(human)` |
| Identification and documentation of vulnerabilities | OSV, Trivy, cargo audit, CodeQL and gitleaks run on every merge; findings land in code scanning as SARIF | — | CI runs; code scanning tab | `TODO(human)` |
| Remediation in timely security updates | Fixes ship in the latest release; pre-1.0 the two most recent minors get patch releases from `release/X.Y` branches for 90 days; breaking changes are gated so upgrades stay cheap | — | Releases; `scripts/release-preflight.ts` breaking-change gate | `TODO(human)` |
| Security updates separate from feature updates where feasible | Patch releases from maintenance branches carry security fixes and release metadata only (backport rules in `CONTRIBUTING.md`) | — | `release/X.Y` branch history | `TODO(human)` |
| Advisories with vulnerability identifiers, severity, description, affected versions | CSAF 2.0 documents in `security/advisories/` (`atf-YYYY-NNNN.json`), in addition to the GitHub advisory. Provider metadata for the CSAF well-known URL lives in the website repository, not here (recorded in ADR 0062) | — | [../../security/advisories/README.md](../../security/advisories/README.md) | `TODO(human)` |
| Machine-readable vulnerability status (VEX) | Curated OpenVEX statements under `security/vex/` (`not_affected` only with a justification) merge into one document per release, attached as a release asset and attested; Trivy consumes the VEX so justified findings do not block builds | `bun run vex` / `bun run vex:check` | `atf-vex-<tag>.json` release asset; `gh attestation verify` | `TODO(human)` |
| SBOM per product/release | Root `sbom.cdx.json` (CycloneDX 1.6) committed and CI-verified; per-image CycloneDX SBOM generated at release and attested to the image digest | `bun run supply-chain:check` | `sbom.cdx.json`, `THIRD_PARTY_NOTICES.md`; image attestations | `TODO(human)` |
| Support period with security updates | Five-year product support period from 1.0.0, fulfilled by the latest release with free upgrades; pre-1.0 the last two minors, 90 days each. **Draft — pending legal review** (ADR 0062 open question) | — | [../../SECURITY.md](../../SECURITY.md) "Supported versions" | `TODO(human)` |

## 5. Article 13 — manufacturer obligations, and what the repository hands over

| Obligation topic | What ATF provides | What stays with the manufacturer | Reference |
| --- | --- | --- | --- |
| Risk assessment proportionate to risks | [../THREAT-MODEL.md](../THREAT-MODEL.md) (STRIDE per service), scheduled red-team suite, posture tracked over time | The documented risk-assessment act itself, kept for ten years | `TODO(human)` |
| Technical documentation | [../../ARCHITECTURE.md](../../ARCHITECTURE.md), [../CAPABILITIES.md](../CAPABILITIES.md), [../CONFIGURATION.md](../CONFIGURATION.md), generated flow/route references — the structure is mapped to Annex VII in section 7 | Assembling and signing the technical documentation as the conformity artefact | `TODO(human)` |
| Instructions and information to the operator | [../../DEPLOYMENT.md](../../DEPLOYMENT.md), [../runbooks/](../runbooks/), [../UPGRADE.md](../UPGRADE.md), support-period statement in `SECURITY.md` | The published product documentation package at the point of sale, incl. the support-period end date | `TODO(human)` |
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

Researchers report to the vendor through `SECURITY.md` channels, never to a CSIRT; the runbook
keeps that separation explicit.

## 7. Technical documentation structure (Annex VII)

Annex VII lists what the technical documentation must contain. The items below are the Annex VII
structure as paraphrase; each row names the repository artefacts that already carry the content,
so assembling the conformity file is an act of collection, not of first writing. The
*Status* column distinguishes *complete* (the artefact exists and is maintained in-repo) from
*assembly* (a manufacturer act that collects repo facts into a signed document).

| Annex VII item | Repository artefacts | Status |
| --- | --- | --- |
| 1. General description of the product (intended purpose, versions, delivery form) | [README.md](../../README.md), [../../ARCHITECTURE.md](../../ARCHITECTURE.md) (services, delivery as images/chart/binaries), `CHANGELOG.md` + `scripts/check-product-version.ts` (version discipline), [../STABILITY.md](../STABILITY.md) | complete |
| 2. Description of interaction with other components, remote data processing, types of data processed | [../../ARCHITECTURE.md](../../ARCHITECTURE.md) (service topology, LLM gateway and tool providers as external components), [../CAPABILITIES.md](../CAPABILITIES.md#orchestration-and-model-access) (model access), [../METRICS-AND-RETENTION.md](../METRICS-AND-RETENTION.md) (what is retained, what is not), [../TRUST-PROXY.md](../TRUST-PROXY.md) | complete |
| 3. Applied harmonised standards, common specifications, or solutions where none applied | Not yet applicable — no harmonised standards for the CRA exist yet; descriptions of solutions are the capability areas in section 2 plus [../adr/](../adr/) (each security-relevant decision is an ADR) | complete as descriptions; standards list is an assembly item |
| 4. Risk assessment under Article 13(2) | [../THREAT-MODEL.md](../THREAT-MODEL.md) (STRIDE per service, mitigations, residual risk), scheduled red-team suite in the runtime (`RED_TEAM_ENABLED`, `RED_TEAM_SCHEDULE_FLOWS`), [../BENCHMARKS.md](../BENCHMARKS.md) | complete as engineering artefact; the signed risk-assessment act is assembly |
| 5. Statement on privacy requirements the product meets | [../CAPABILITIES.md](../CAPABILITIES.md#privacy-and-the-pii-vault) (PII vault, output redaction), [../METRICS-AND-RETENTION.md](../METRICS-AND-RETENTION.md), [../DSFA-VORLAGE.md](../DSFA-VORLAGE.md) (operator-facing data-protection worksheet) | complete |
| 6. Description of access and content necessary for vulnerability assessment, where appropriate | [../CAPABILITIES.md](../CAPABILITIES.md) (documented behaviour per capability), generated references [../FLOWS.md](../FLOWS.md) and the route reference, [../openapi/](../openapi/) (machine-readable API surface), `sbom.cdx.json` (component inventory) | complete |
| 7. Support period, including the month and year of the end date | [../../SECURITY.md](../../SECURITY.md) "Product support period" (five years from 1.0.0 GA; end date stated at sale), [ADR 0062](../adr/0062-support-period-and-vulnerability-handling.md) | draft — pending legal review of ADR 0062 |
| 8. User's responsibilities for secure deployment and use | [../../DEPLOYMENT.md](../../DEPLOYMENT.md), [../CONFIGURATION-ESSENTIALS.md](../CONFIGURATION-ESSENTIALS.md), [../runbooks/](../runbooks/), [../UPGRADE.md](../UPGRADE.md), posture report and `atf-doctor` as self-service checks | complete |

The two assembly items (3 and 7) and the signed acts around items 4 and 7 are the open work for
the manufacturer; everything else in Annex VII has a maintained home in this checkout.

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
