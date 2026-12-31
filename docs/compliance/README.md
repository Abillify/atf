<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Compliance frameworks beyond the EU AI Act and GDPR

> **Draft mapping. Not legal advice. Clause references must be verified against the official text
> before use.**
>
> The *Reference* column of the framework files in this directory carries a clause reference only
> where the row's topic maps to exactly one provision without interpretation. Each such reference
> is marked *unverified*: nobody has checked it against the official text yet. Every other row keeps
> `TODO(human)`, on purpose, because a mapping that cites a number nobody can defend is worse than
> no mapping. The requirement topics are paraphrases written for orientation, not quotations.
> Whoever uses these files in an audit, a tender or a gap analysis verifies the filled references
> and fills the rest from the standard text they hold — or deletes the row. Three files are the
> deliberate exception: the two OWASP files, whose category ids (`LLM01`–`LLM10`, `ASI01`–`ASI10`)
> are exact and quotable from the published catalogues, and
> [nist-ai-rmf.md](nist-ai-rmf.md), whose subcategory ids (`GOVERN_1.1`, `MEASURE_2.8`, …) are
> exact because NIST publishes the AI RMF catalog and ATF vendors it verbatim. Those three carry no
> `TODO(human)` column.

## Why this mapping cannot be generated

ATF documents itself from source. [CAPABILITIES.md](../CAPABILITIES.md) describes behaviour that
exists in the code, [CONFIGURATION.md](../CONFIGURATION.md) lists every variable a service reads,
[METRICS-AND-RETENTION.md](../METRICS-AND-RETENTION.md) states where data lives, for how long, and
under which setting, and both are checked in CI.

No framework text is in this repository, and none of them is freely quotable. That splits any
compliance document into two halves with different epistemic status:

| Half | Source of truth | Status here |
| --- | --- | --- |
| *"What does ATF do?"* — the control, the setting, the endpoint, the metric | the code and the generated documentation | stated, and checkable by anyone with the checkout |
| *"What does the framework require, and where?"* — topic, clause, wording | the standard, directive or regulation, which an auditor and an operator hold and this repository does not | paraphrased topic headings; a reference only where the topic maps to one provision without interpretation, marked unverified, otherwise `TODO(human)` |

The columns are deliberately separated so nobody mistakes a confident middle column for a verified
right column.

## Files

| File | Framework | Character |
| --- | --- | --- |
| [iso-iec-42001.md](iso-iec-42001.md) | ISO/IEC 42001 — AI management system | certifiable standard; organisation-level, so most of it is management process rather than product |
| [nis2.md](nis2.md) | NIS2 — EU cybersecurity and incident reporting | law; binds essential and important entities in named sectors, and applies to the operator, not to ATF |
| [dora.md](dora.md) | DORA — EU digital operational resilience for financial entities | law; ICT risk, testing, incident reporting, third-party risk, information sharing |
| [bsi-c5.md](bsi-c5.md) | BSI C5 — German catalogue of security requirements | attestation catalogue for cloud providers; recognised in the public sector |
| [cra.md](cra.md) | Cyber Resilience Act — EU product cybersecurity law | law; addresses the manufacturer of the product itself, unlike the operator-facing frameworks above — support period per [ADR 0062](../adr/0062-support-period-and-vulnerability-handling.md) |
| [owasp-llm-top10.md](owasp-llm-top10.md) | OWASP Top 10 for LLM Applications 2026 | risk catalogue, not an obligation framework: nothing certifies against it; ids are exact, so the file maps each category to ATF controls and names the residual risk instead of a `TODO(human)` reference |
| [owasp-agentic-top10.md](owasp-agentic-top10.md) | OWASP Top 10 for Agentic Applications 2026 | risk catalogue for agentic systems; same shape as the LLM file, cross-referencing it rather than repeating shared controls |
| [nist-ai-rmf.md](nist-ai-rmf.md) | NIST AI RMF 1.0 (NIST AI 100-1) | voluntary guidance, not law and not certifiable; subcategory ids are exact because NIST publishes the catalog as OSCAL and ATF vendors it, so the file maps each subcategory to ATF mechanisms and names the organisational remainder instead of a `TODO(human)` reference |

Related documents that already exist and are not repeated here:
[EU-AI-ACT.md](../EU-AI-ACT.md) (obligations of the AI Act, with article numbers verified against
the published regulation), [DSFA-VORLAGE.md](../DSFA-VORLAGE.md) and
[VVT-VORLAGE.md](../VVT-VORLAGE.md) (GDPR Art. 35 and Art. 30 templates),
[THREAT-MODEL.md](../THREAT-MODEL.md) (STRIDE per service), and
[METRICS-AND-RETENTION.md](../METRICS-AND-RETENTION.md).

## Reading the tables

Each file uses the same shape:

| Column | Content | Provenance |
| --- | --- | --- |
| **Requirement topic** | what the framework asks for, as a topic heading | paraphrase, not a quotation; the clause, where known, is in *Reference* |
| **ATF control** | the implemented capability that serves the topic | [CAPABILITIES.md](../CAPABILITIES.md), linked to the section |
| **Configuration** | the settings that turn the control on or make it binding | [CONFIGURATION.md](../CONFIGURATION.md) |
| **Evidence** | endpoint, artefact or metric an auditor can be handed | the three files named above |
| **Reference** | the framework clause behind the topic | a single provision marked `— unverified` where the topic maps to it without interpretation, otherwise `TODO(human)` |

The constraints below apply to every framework file above (the OWASP and NIST AI RMF mappings
follow the same honesty rules, and state their gaps in a *Restrisiko* / gap section instead of a
reference column):

- **A control that is off by default is stated as off by default.** Several of the strongest
  controls (PII vault, input guardrails, sandboxing, tool egress, decision receipts, retention
  sweeps, audit anchors) are warnings or opt-in unless a preset or the production profile turns
  them on. A framework row satisfied by a switch nobody flipped is a finding waiting to happen, so
  the switch is named in the *Configuration* column rather than hidden.
- **Every positive control is linked to where it is documented.** Each section of
  [CAPABILITIES.md](../CAPABILITIES.md) a file cites is listed in that file's *Capability areas*
  table, and every row names its section directly, so a claim can be checked without reading the
  whole capability document. The one exception is stated in the row itself: a few topics — the
  dependency and licence inventory, for instance — rest on a build artefact rather than on a
  runtime control, and CAPABILITIES.md does not cover build output. Those rows say so instead of
  linking to a section that does not make the claim.
- **Management-system duties are marked as not covered.** A product does not have a policy
  committee, a scope statement or a training programme. Writing "not covered" is the useful answer,
  because it tells the operator where their own documentation has to start.
- **ATF is a component, not a certified organisation.** Nothing in this directory is an
  attestation. ATF holds no certification, no C5 type-1 or type-2 report, and no NIS2 or DORA
  registration; it supplies controls and evidence to the entity that operates it, which is the
  party the framework addresses.

## Machine-readable: the OSCAL export

The Markdown files in this directory are the human-facing narrative. The same state also leaves the
system in [NIST OSCAL](https://github.com/usnistgov/OSCAL) 1.2.3 JSON, so an auditor with an OSCAL
toolchain does not retype it ([ADR 0078](../adr/0078-oscal-export-and-continuous-control-monitoring.md)):

| What | Where | Notes |
| --- | --- | --- |
| Component definition | `GET /admin/compliance/oscal/component-definition` | one ATF component with `control-implementations` per framework; status is at most `partial` wherever an auditor cannot verify from an artefact on the system |
| Assessment results | `GET /admin/compliance/oscal/assessment-results` | generated from the current posture report: one observation per posture check that produced evidence, one finding per assessed control (`satisfied` / `not-satisfied`). A control without an assigned posture check was not assessed: it has no finding and is listed under `exclude-controls` |
| File export | `bun run scripts/cli.ts compliance oscal --out <dir>` | writes each document plus a detached `oscal/<name>.json.sig.json` signature (Ed25519, `EVIDENCE_SIGNING_KEY`), verified with `atf-verify --oscal` — the signature never enters the JSON, so the documents stay schema-valid |
| Continuous monitoring | audit log, `atf_compliance_control_status`, `ALERT_SINKS` | the posture report is recomputed every 15 minutes; a framework control whose status changed writes one `compliance.control_status_changed` audit entry, and a fall to not-satisfied emits a `control_not_satisfied` alert (recovery is silent — the gauge shows it) |

Both routes answer on `application/oscal+json` and carry an `X-OSCAL-Digest` header, so two
consumers can tell whether they hold the same document. Every `uuid` in the export is UUIDv5 under
a fixed namespace: two exports of the same state are byte-identical apart from timestamps, and a
diff of two exports shows real changes only.

Two catalogs ship with ATF: `eu-ai-act` (ATF-owned, one control per covered article, titles
paraphrased — the article numbers are verified in [../EU-AI-ACT.md](../EU-AI-ACT.md)) and
`nist-ai-rmf` (NIST's own OSCAL catalog, vendored verbatim; ATF's assessment of each subcategory is
data in
[`compliance/oscal/catalogs/nist-ai-rmf.yaml`](../../apps/runtime/src/compliance/oscal/catalogs/nist-ai-rmf.yaml)).
ISO/IEC 42001, BSI C5, DORA, NIS2 and CRA are **not** modeled as OSCAL catalogs: their control text
is not freely redistributable, and retyping it into a shipped artefact would create a licensing and
staleness liability. They stay Markdown mappings, and the export asserts nothing beyond what the
posture checks and the dossier already prove.

## The honest summary

What these frameworks ask for and what ATF is genuinely strong at overlaps in four places, and
those four are the reason these documents exist:

| Topic | Why ATF is unusually well placed |
| --- | --- |
| Logging and record-keeping | append-only, hash-chained audit log with signed anchors, verifiable offline by a third party (`EVIDENCE_SIGNING_KEY`, `/.well-known/atf-evidence-jwks.json`) |
| Point-in-time provability of the control set | `GET /monitoring/posture` answers "which governance controls were active" for one moment, including the production-gate result |
| Change control over AI behaviour | flow version and digest in every execution trace, CI-blocked version bumps, bench-gated and signed flow release receipts |
| Incidents, failures and degradation | every fail-open path is a metric (`aiperator_degraded_total`), not a log line, and the incident runbook is organized around severity and evidence |

Where the overlap is weak, it is weak in the same direction: the frameworks ask for **process,
people, and reporting to an external authority over time**, and a runtime cannot own a process,
name a person, or file a report. Every "gap" in these files is an instance of that.

## Conventions

- Settings are written as `UPPER_SNAKE_CASE` as in the reference; metrics carry their service
  prefix (`aiperator_*`, `mcpgate_*`, `vectorsearch_*`, `extract_*`).
- `—` means the topic has no ATF-side contribution worth naming, not that nothing exists.
- Framework names are written the way their own documents write them. Filled references follow
  each framework's own numbering: `Art. 21(2)(b)` for NIS2, DORA and the CRA (CRA annex points as
  `Annex I, Part I(2)(a)`), `Clause 9.2` for ISO/IEC 42001 main clauses (never Annex A), and a
  domain identifier such as `C5:2020 IDM` for BSI C5 (never a criterion number).
