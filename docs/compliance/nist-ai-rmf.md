<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# NIST AI RMF 1.0: which topics ATF supports and which it cannot

> **Draft mapping. Not legal advice, and not a claim of conformance.**
>
> Subcategory identifiers (`GOVERN_1.1`, `MEASURE_2.8`, …) are taken from the official OSCAL
> catalog of the NIST AI RMF (NIST AI 100-1), which NIST publishes and which ATF vendors verbatim
> at
> [`apps/runtime/schemas/oscal/NIST_AI-RMF_v1_catalog.json`](../../apps/runtime/schemas/oscal/NIST_AI-RMF_v1_catalog.json)
> (provenance and SHA-256 in the [README there](../../apps/runtime/schemas/oscal/README.md)). The
> identifier *is* the reference, so this file needs no `TODO(human)` column — the same exception the
> two OWASP files make. What is *not* quoted is the framework text itself: the topic headings below
> are paraphrases, and NIST AI 100-1 should be read before using this file in an audit or tender.
>
> The AI RMF is **voluntary guidance, not law and not a certifiable standard**. Nothing here
> certifies anything; NIST publishes no conformity scheme for the AI RMF. The complete,
> machine-readable mapping — every one of the 72 subcategories with its status and rationale — is
> data in the repository:
> [`compliance/oscal/catalogs/nist-ai-rmf.yaml`](../../apps/runtime/src/compliance/oscal/catalogs/nist-ai-rmf.yaml).
> Companion: [../EU-AI-ACT.md](../EU-AI-ACT.md) for the legal obligations,
> [README.md](README.md) for why this mapping cannot be generated from the repository.

## 1. What this framework is, and where ATF sits

The AI RMF organises risk work into four functions — **GOVERN**, **MANAGE**, **MAP**, **MEASURE** —
and each function into subcategories. The functions describe what an *organisation* does: policies,
decisions, trained people, feedback channels. A runtime carries almost none of that. So the mapping
below answers one question per subcategory: is there a concrete ATF software mechanism (a posture
check, a documented capability, an auditable artefact) that genuinely supports it — or is it an
organisational process the deploying organisation carries alone?

The honest headline: of 72 subcategories, ATF supports **25** — concentrated in MEASURE (13 of 22),
where continuous measurement, evidence and verification are what the framework asks for and what a
runtime actually produces. GOVERN (3 of 19) and MAP (3 of 18) are mostly governance and scoping work
outside the software. MANAGE (6 of 13) sits in between: the framework's respond-monitor-recover loop
has real technical counterparts.

| Function | Subcategories | Supported by ATF | Character of the rest |
| --- | --- | --- | --- |
| GOVERN | 19 | 3 | policy, roles, training, culture, third-party due diligence — organisational |
| MANAGE | 13 | 6 | risk-response decisions are management's; the monitoring and deactivation mechanisms are ATF's |
| MAP | 18 | 3 | intended purpose, stakeholder work, impact judgement — provider and operator activity |
| MEASURE | 22 | 13 | the measurement function is where a runtime contributes most; model-level validity, fairness and environmental impact stay outside |

A subcategory marked *supported* means a mechanism exists and is checkable on a running system — not
that it is enabled by default. The *Configuration* column names the settings; the
[posture report](../CAPABILITIES.md#governance-posture-score) shows what a deployment actually runs.

## Capability areas cited in this mapping

Every ATF control named below is documented in one of these sections of
[../CAPABILITIES.md](../CAPABILITIES.md). A row that begins with `—` names no capability.

| Capability area | Controls cited in this file |
| --- | --- |
| [Compliance and evidence](../CAPABILITIES.md#compliance-and-evidence) | tamper-evident audit log with signed anchors, compliance dossier, OSCAL export, offline-verifiable evidence key |
| [Human-in-the-loop approvals](../CAPABILITIES.md#human-in-the-loop-approvals) | fail-closed approval gate, approver rules, separate-approver rule |
| [Multi-tenancy and identity](../CAPABILITIES.md#multi-tenancy-and-identity) | verified identity for approval decisions, operator roles from token claims |
| [Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety) | taint propagation, guardrails, disclosure markers, sandboxing |
| [Governed tool and data access](../CAPABILITIES.md#governed-tool-and-data-access) | egress guard, tool authorization, policy enforcement |
| [Orchestration and model access](../CAPABILITIES.md#orchestration-and-model-access) | model identity and version recorded per execution |
| [Retrieval](../CAPABILITIES.md#retrieval) | grounded answers with citations tying output to sources |
| [Quality: evaluation, canary, shadow, replay](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay) | eval harness with pinned metrics, canary and shadow comparison, replay, red-team attack registry |
| [Privacy and the PII vault](../CAPABILITIES.md#privacy-and-the-pii-vault) | PII vault, DLP checks, DSAR endpoints, signed erasure receipts |
| [Cost and reliability control](../CAPABILITIES.md#cost-and-reliability-control) | replica and peer posture/version checks, failover, budgets |
| [Observability](../CAPABILITIES.md#observability) | posture report and its continuous recomputation, per-execution traces, metrics and alerting |

## 2. GOVERN: three subcategories, sixteen processes

GOVERN is the organisational layer — legal awareness, policies, roles, training, culture,
third-party due diligence. ATF carries no role in any of it except where a technical mechanism
enforces a governance decision.

| Subcategory | Topic (paraphrase) | ATF control | Configuration | Evidence |
| --- | --- | --- | --- | --- |
| `GOVERN_3.2` | Roles and responsibilities differentiated between humans and AI, with communication lines | Roles are enforced technically, not documented on paper: the approval gate requires a distinct human approver per policy, approver rules bind who may approve, and every decision is written to the audit log ([Human-in-the-loop approvals](../CAPABILITIES.md#human-in-the-loop-approvals), [Multi-tenancy and identity](../CAPABILITIES.md#multi-tenancy-and-identity)) | `APPROVAL_GATE_ENABLED`, `APPROVAL_REQUIRE_DIFFERENT_APPROVER`, approver rules in `tool-authz.json` | Audit entries for each approval decision; compliance dossier (`GET /admin/compliance/dossier?format=json`) |
| `GOVERN_4.3` | AI testing and incident identification processes in place | Red-team engine with attack registry and posture scoring, observability and alerting, documented incident handling. The *process* of acting on findings stays with the operator ([Quality](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay), [Observability](../CAPABILITIES.md#observability)) | `RED_TEAM_ENABLED`, `RED_TEAM_INTERVAL_MS`, `ALERT_SINKS` | Red-team run history; [../runbooks/incident.md](../runbooks/incident.md); [../THREAT-MODEL.md](../THREAT-MODEL.md) |
| `GOVERN_6.2` | Contingency processes for third-party and infrastructure failures | Replica and peer posture/version checks, health monitoring and alerting, incident runbooks ([Cost and reliability control](../CAPABILITIES.md#cost-and-reliability-control), [Observability](../CAPABILITIES.md#observability)) | `PEER_HEALTH_URLS`, `POSTURE_PEER_URLS`, `ALERT_SINKS` | SLO alerting history; [../runbooks/incident.md](../runbooks/incident.md) |

The remaining sixteen GOVERN subcategories (`GOVERN_1.1`–`GOVERN_1.7`, `GOVERN_2.1`–`GOVERN_2.3`,
`GOVERN_3.1`, `GOVERN_4.1`–`GOVERN_4.2`, `GOVERN_5.1`–`GOVERN_5.2`, `GOVERN_6.1`) are organisational
processes outside the software: regulatory analysis, policy authoring, risk-tolerance decisions,
training, diverse teams, safety culture, feedback channels and supplier due diligence. ATF's
artefacts (dossier, ADRs, SBOM, AI-BOM, orientation docs) *feed* these processes; they do not
perform them. Each rationale is recorded per id in the
[YAML mapping](../../apps/runtime/src/compliance/oscal/catalogs/nist-ai-rmf.yaml).

## 3. MANAGE: the respond-monitor-recover loop has real counterparts

MANAGE asks for risk responses to be implemented, monitored and undone when needed. The monitoring
and deactivation halves are technical; the deciding half is management's.

| Subcategory | Topic (paraphrase) | ATF control | Configuration | Evidence |
| --- | --- | --- | --- | --- |
| `MANAGE_2.2` | Deployed systems keep their intended value over time | Evaluation, canary, shadow and replay against pinned baselines, plus SLO monitoring and alerting ([Quality](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay), [Observability](../CAPABILITIES.md#observability)) | `shadow.yaml`, `REPLAY_ENABLED`, flow `slo` | Dossier model-quality and security-posture sections; SLO alerting history |
| `MANAGE_2.3` | New and previously unknown risks get documented responses | Red-team findings become taint rules and guardrail updates; flows are versioned and roll back as an audited action; incident handling is documented ([Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety)) | `TAINT_MODE=on-untrusted-source`, `FLOWS_DIR` | Red-team run history; [../runbooks/incident.md](../runbooks/incident.md); flow publishing as a regulated, audited action |
| `MANAGE_2.4` | Misbehaving systems can be deactivated or withdrawn | Approval gates can hold any regulated step, policy and guardrails can block tool use and outputs, and flows can be disabled centrally with the change audited ([Human-in-the-loop approvals](../CAPABILITIES.md#human-in-the-loop-approvals), [Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety)) | `APPROVAL_GATE_ENABLED`, `APPROVAL_REQUIRE_TOOLS`, `OUTPUT_GUARDRAILS_ENABLED` | Audit entries for each approval decision; flow publishing as a regulated, audited action |
| `MANAGE_3.1` | Third-party exposure monitored | Egress guard on outbound tool and model traffic, peer version and peer posture checks, all reflected in the posture report ([Governed tool and data access](../CAPABILITIES.md#governed-tool-and-data-access), [Observability](../CAPABILITIES.md#observability)) | `EGRESS_ALLOWED_HOSTS`, `POSTURE_PEER_URLS` | `GET /admin/compliance/dossier` (security-posture section) |
| `MANAGE_3.2` | Connected models treated as monitored components | Model identity and version recorded per execution, model quality tracked in the dossier, canary and replay detect regressions after model changes ([Orchestration and model access](../CAPABILITIES.md#orchestration-and-model-access), [Quality](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay)) | `PROVIDERS`, `FALLBACK_CHAIN` | Dossier model-quality section; execution debug traces with `flow_version` and `flow_digest` |
| `MANAGE_4.1` | Post-deployment monitoring, with user feedback feeding back in | Per-execution traces and explain endpoints, posture recomputation on a fixed interval ([ADR 0078](../adr/0078-oscal-export-and-continuous-control-monitoring.md)), alerting on degradation. Feedback *capture* stays with the operator's application ([Observability](../CAPABILITIES.md#observability)) | `ALERT_SINKS`, `METRICS_ENABLED` | Explain endpoints under `/monitoring/`; `GET /admin/compliance/dossier` (security-posture section) |

The remaining seven (`MANAGE_1.1`–`MANAGE_1.4`, `MANAGE_2.1`, `MANAGE_4.2`–`MANAGE_4.3`) are
management decisions — whether the system achieves its purpose, how risks are prioritised and
resourced, improvement programmes, communication to affected communities — and continual-improvement
processes the operator runs. ATF supplies the evidence they consume, not the decisions.

## 4. MAP: scoping is the provider's work

MAP asks an organisation to understand its context, purpose, stakeholders and impacts. Almost all of
it happens before and around the software. Three subcategories have technical counterparts:

| Subcategory | Topic (paraphrase) | ATF control | Configuration | Evidence |
| --- | --- | --- | --- | --- |
| `MAP_2.2` | Knowledge limits surfaced, humans kept in the loop over outputs | Retrieval-grounded answers with citations, explain endpoints exposing which sources and steps produced an output, approval gates for regulated actions ([Retrieval](../CAPABILITIES.md#retrieval), [Observability](../CAPABILITIES.md#observability), [Human-in-the-loop approvals](../CAPABILITIES.md#human-in-the-loop-approvals)) | `APPROVAL_GATE_ENABLED`, `MIN_RERANK_SCORE` | Explain report (`GET /monitoring/explain/{executionId}`) |
| `MAP_3.5` | Human oversight implemented and auditable | Approval gates with per-policy approver rules, every oversight decision recorded in the hash-chained audit log ([Human-in-the-loop approvals](../CAPABILITIES.md#human-in-the-loop-approvals), [Compliance and evidence](../CAPABILITIES.md#compliance-and-evidence)) | `APPROVAL_GATE_ENABLED`, `APPROVAL_REQUIRE_DIFFERENT_APPROVER`, `EVIDENCE_SIGNING_KEY` | Audit entries for each approval decision; audit export and chain verification (`GET /monitoring/audit…`) |
| `MAP_4.2` | Internal risk controls over system components, including third parties | Egress guard, tool sandboxing, taint propagation and policy enforcement, all posture-checked ([Governed tool and data access](../CAPABILITIES.md#governed-tool-and-data-access), [Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety)) | `SANDBOX_ENABLED`, `EGRESS_ALLOWED_HOSTS`, `TAINT_MODE=on-untrusted-source`, `TOOL_AUTHZ_FAIL_CLOSED` | `GET /admin/compliance/dossier` (security-posture section) |

The remaining fifteen (`MAP_1.1`–`MAP_1.6`, `MAP_2.1`, `MAP_2.3`, `MAP_3.1`–`MAP_3.4`, `MAP_4.1`,
`MAP_5.1`–`MAP_5.2`) define intended purpose, mission, business value, risk tolerances, task design,
TEVV planning, benefits, scope, proficiency, legal mapping of components, and impact judgement. A
flow *implements* a scope; it does not define one. The AI-BOM
([ADR 0069](../adr/0069-an-ai-bill-of-materials-per-flow-revision.md)) enumerates components; the
legal analysis of what they mean stays with the provider.

## 5. MEASURE: where a runtime contributes most

MEASURE asks for risks to be measured, tracked and reported in context. Thirteen of its 22
subcategories have genuine software counterparts — this is the function whose verbs a runtime
shares.

| Subcategory | Topic (paraphrase) | ATF control | Configuration | Evidence |
| --- | --- | --- | --- | --- |
| `MEASURE_1.1` | Measurement approaches identified | Governance posture score with weighted checks per flow, evaluation harness with pinned metrics. *Which* risks to measure stays with the operator ([Observability](../CAPABILITIES.md#observability), [Quality](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay)) | `POSTURE_MIN_SCORE` | `GET /admin/compliance/dossier` (security-posture section) |
| `MEASURE_1.2` | Control effectiveness reassessed continuously | The posture report is recomputed on a fixed 15-minute interval; control status changes are recorded in the audit log and as metrics ([ADR 0078](../adr/0078-oscal-export-and-continuous-control-monitoring.md), [Observability](../CAPABILITIES.md#observability)) | — (interval fixed in code) | Audit entries with action `compliance.control_status_changed`; `atf_compliance_control_status` in [../METRICS-AND-RETENTION.md](../METRICS-AND-RETENTION.md) |
| `MEASURE_2.1` | TEVV methods documented | Evaluation stack, red-team attack registry and replay harness documented; runs recorded with digests ([Quality](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay)) | — | Red-team run history; [../BENCHMARKS.md](../BENCHMARKS.md) |
| `MEASURE_2.3` | Performance criteria measured quantitatively | Evaluation runs with thresholds gate flow changes; canary and shadow compare candidates before rollout ([Quality](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay)) | bench file `flows/bench/<flowId>.bench.yaml`, `GROUNDEDNESS_PASS_THRESHOLD` | Dossier model-quality section; signed flow release receipts |
| `MEASURE_2.4` | Behaviour of system and components measured | Flow validation at load, per-flow static information-flow proofs ([ADR 0077](../adr/0077-static-information-flow-verification-of-flows.md)), per-execution traces ([Observability](../CAPABILITIES.md#observability)) | `informationFlow.enforcement` in `compliance-policy.yaml` | Per-flow information-flow proof (`GET /admin/flows/:id/ifc-proof`); execution debug traces |
| `MEASURE_2.6` | Safety risks evaluated regularly | Recurring red-team runs against the attack registry, guardrails (PII, blocked patterns, tool-egress DLP), taint rule after prompt-injection findings ([Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety), [Quality](../CAPABILITIES.md#quality-evaluation-canary-shadow-replay)) | `RED_TEAM_ENABLED`, `INPUT_GUARDRAILS_ENABLED`, `TOOL_EGRESS_GUARDRAIL`, `AI_DISCLOSURE` | Red-team run history; `GET /admin/compliance/dossier` (security-posture section) |
| `MEASURE_2.7` | Security and resilience measured | Published threat model, supply-chain checks, transport and replica posture checks, red-team verification of the attack surface ([Compliance and evidence](../CAPABILITIES.md#compliance-and-evidence), [Observability](../CAPABILITIES.md#observability)) | `ATF_PROFILE=production` | [../THREAT-MODEL.md](../THREAT-MODEL.md); audit report (`GET /admin/compliance-policy/report`) |
| `MEASURE_2.8` | Transparency and accountability measured | Signed evidence chain, disclosure markers on generated content, decision receipts, hash-chained audit log verifiable offline by third parties ([Compliance and evidence](../CAPABILITIES.md#compliance-and-evidence)) | `EVIDENCE_SIGNING_KEY`, `AUDIT_ANCHOR_FILE`, `AI_DISCLOSURE` | `GET /.well-known/atf-evidence-jwks.json`; `atf-verify`; response markers (`X-AI-Generated`) |
| `MEASURE_2.9` | Outputs interpretable in context | Retrieval citations tie answers to sources; the explain endpoint reconstructs which steps and inputs produced an output. Model-internal explanation stays with the model ([Retrieval](../CAPABILITIES.md#retrieval), [Observability](../CAPABILITIES.md#observability)) | — | Explain report (`GET /monitoring/explain/{executionId}`) |
| `MEASURE_2.10` | Privacy risk measured and controlled | PII vault with pseudonymised audit data, disclosure and DLP checks, DSAR endpoints, signed erasure receipts ([Privacy and the PII vault](../CAPABILITIES.md#privacy-and-the-pii-vault)) | `PII_VAULT_ENABLED`, `PII_DETECTOR_FAIL_MODE=closed`, `GUARDRAIL_REDACT_PII` | DSAR endpoints (`GET/DELETE /v1/me/data`); signed erasure receipts (`GET /v1/me/data/erasures/{id}`) |
| `MEASURE_3.1` | Emerging risks tracked | Posture recomputation with status changes in the audit log, alerting on degradation, red-team findings fed back into guardrails and taint rules ([Observability](../CAPABILITIES.md#observability), [Guardrails and safety](../CAPABILITIES.md#guardrails-and-safety)) | `ALERT_SINKS`, `RED_TEAM_ENABLED` | Red-team run history; `GET /admin/compliance/dossier` (security-posture section) |
| `MEASURE_4.1` | Measurement connected to deployment context | Posture is computed per flow against the active configuration and deployment profile, not in the abstract ([Observability](../CAPABILITIES.md#observability)) | `ATF_PROFILE`, `AUTHN_MODE` | `GET /monitoring/posture`; `GET /admin/compliance/dossier` |
| `MEASURE_4.2` | Measurement results recorded in usable, verifiable form | Posture history in the hash-chained audit log, metrics exposed for monitoring, the compliance dossier as a machine-readable summary, and the OSCAL export of both ([ADR 0078](../adr/0078-oscal-export-and-continuous-control-monitoring.md), [Compliance and evidence](../CAPABILITIES.md#compliance-and-evidence)) | `EVIDENCE_SIGNING_KEY` | `GET /admin/compliance/oscal/assessment-results`; `GET /admin/compliance/dossier?format=json` |

The remaining nine split two ways. Four are properties of the *model*, not the runtime:
`MEASURE_2.5` (validity and reliability of the underlying model), `MEASURE_2.11` (fairness and bias
of model outputs), `MEASURE_2.12` (environmental impact of training), and the model half of
`MEASURE_2.9`'s sibling questions — ATF neither trains nor selects the models it orchestrates. Five
are organisational: independent assessors (`MEASURE_1.3`), human-subject protections
(`MEASURE_2.2`), programme-level TEVV effectiveness (`MEASURE_2.13`), tracking-method choices
(`MEASURE_3.2`), complaint and appeal channels (`MEASURE_3.3`), and consultation with affected
actors (`MEASURE_4.3`).

## 6. Configuration that changes the answer

The supported rows above describe mechanisms that exist; these settings decide whether a deployment
runs them:

| Setting | Effect |
| --- | --- |
| `ATF_PROFILE=production` | the operating profile the gates and defaults are written against |
| `ATF_PRESET=regulated` / `regulated-multitenant` | turns on taint mode, AI disclosure and mandatory compliance policies, and makes missing anchors, egress allowlist or evidence key fatal in the production profile |
| `APPROVAL_GATE_ENABLED` + `APPROVAL_REQUIRE_DIFFERENT_APPROVER` | the human-oversight rows (`GOVERN_3.2`, `MAP_3.5`, `MANAGE_2.4`) are off without the gate |
| `RED_TEAM_ENABLED` + `RED_TEAM_INTERVAL_MS` | the testing rows (`GOVERN_4.3`, `MEASURE_2.6`, `MEASURE_3.1`) need the recurring suite, not a one-off run |
| `EVIDENCE_SIGNING_KEY` | without it, the accountability rows (`MEASURE_2.8`, `MEASURE_4.2`) are platform-asserted, not third-party verifiable |
| `PII_VAULT_ENABLED` + `PII_DETECTOR_FAIL_MODE=closed` | `MEASURE_2.10` is a warning by default; the vault must be on and fail-closed to carry the row |
| `EGRESS_ALLOWED_HOSTS` | an empty allowlist means every public host, which empties `MANAGE_3.1` and `MAP_4.2` of meaning |

## 7. Gaps to plan for

- **The Generative AI Profile (NIST AI 600-1) is not mapped.** It is not published as OSCAL, so ATF
  does not model it ([ADR 0078](../adr/0078-oscal-export-and-continuous-control-monitoring.md)).
  Work on agentic and generative risks in this repository is documented against OWASP
  ([owasp-llm-top10.md](owasp-llm-top10.md), [owasp-agentic-top10.md](owasp-agentic-top10.md))
  instead.
- **Fairness, bias and model validity** (`MEASURE_2.11`, `MEASURE_2.5`) are model properties and
  not measured. The same gap [../EU-AI-ACT.md](../EU-AI-ACT.md) records for Art. 10.
- **Governance is not a feature.** 47 of 72 subcategories are organisational. An operator adopting
  the AI RMF still writes the policy, names the roles, trains the people and runs the review
  cycles; ATF's contribution is that the technical half becomes provable rather than asserted.
- **No conformity scheme exists.** Unlike ISO/IEC 42001, the AI RMF has no certification — and ATF
  makes no conformance claim of any kind from this mapping.
- **The mapping is an engineering assessment.** Every status and rationale in the
  [YAML](../../apps/runtime/src/compliance/oscal/catalogs/nist-ai-rmf.yaml) needs human review
  before external use; it was written from the vendored catalog ids and the ATF source, not from a
  NIST interpretive document.

## See also

- [README.md](README.md) — scope, conventions, and why the other files carry `TODO(human)`
- [../EU-AI-ACT.md](../EU-AI-ACT.md) — the legal obligations the AI RMF is often paired with
- [../adr/0078-oscal-export-and-continuous-control-monitoring.md](../adr/0078-oscal-export-and-continuous-control-monitoring.md) — why the catalog is vendored and how the export uses it
- [../CAPABILITIES.md](../CAPABILITIES.md) — what each cited control actually does
