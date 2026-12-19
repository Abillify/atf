<!-- SPDX-License-Identifier: Elastic-2.0 -->
# EU AI Act: roles, scope, and how ATF supports the obligations

> Orientation for operators and their data-protection and compliance staff. It is **not legal advice**:
> whether a system is a high-risk system, and who carries which duty, depends on the deployment and
> the use case, not on ATF. It maps obligations to the controls ATF provides, says what ATF does **not**
> do, and points at the evidence each control produces. Companion documents:
> [DSFA-VORLAGE.md](DSFA-VORLAGE.md) (Art. 35 GDPR), [VVT-VORLAGE.md](VVT-VORLAGE.md) (Art. 30 GDPR),
> [THREAT-MODEL.md](THREAT-MODEL.md). For the voluntary NIST AI RMF and the other frameworks beyond
> the AI Act, see [compliance/README.md](compliance/README.md) — the AI RMF mapping is
> [compliance/nist-ai-rmf.md](compliance/nist-ai-rmf.md).

## 1. Who is who

ATF is infrastructure: a flow runtime, a tool gateway, a retrieval service and a document-extraction
service. It is not an AI system with an intended purpose of its own. The purpose comes from the flows an
operator builds on it.

| Role (AI Act) | Typically | Consequence |
| --- | --- | --- |
| **Provider** of a general-purpose model | The model vendor (cloud API or self-hosted weights) | Model-level duties (technical documentation, copyright policy, GPAI duties) lie with them, not with ATF or with you |
| **Provider** of an AI system | The party that puts a flow or application built on ATF on the market or into service under its own name | Art. 16 and the high-risk requirements apply to **you** if the use case is high-risk |
| **Deployer** | The organisation that uses such a system under its own authority | Art. 26 duties (use per instructions, human oversight, log retention, informing affected people) |
| ATF itself | Software component | Supplies controls and evidence; does not carry the role |

If you integrate ATF into your own product and sell it, you are the provider of that product. If you
run flows for your own staff, you are the deployer, and also the provider if you built the flow yourself
and put it into service.

## 2. Is your use case high-risk?

ATF does not decide this. Check **Annex III** against what the flow does, not against the technology:
employment and worker management (screening, task allocation, monitoring, evaluation), access to
essential services (credit, insurance, benefits), education, biometric identification, law enforcement,
migration, administration of justice. A helpdesk flow that answers questions from product manuals is
normally not in scope; a flow that ranks applicants or flags employees is.

Pointers that help the assessment:

- `dataClasses` on each flow declares what it processes (`personal`, `sensitive`, `health`, …), see
  [FLOWS.md](FLOWS.md). The data-flow map (`GET /admin/compliance/ropa`, the Art. 30 record of processing) lists flows, providers
  and the classes that reach them, and flags flows that declare none.
- A flow that touches **employee data** (time recording, absence, payouts) is a strong signal to look at
  Annex III point 4, whatever the model does with it.
- Write the assessment down per flow. ATF cannot produce it for you.

## 3. Obligations and the ATF controls behind them

"Applies if high-risk" marks duties that bind high-risk systems only. Art. 50 and Art. 4 apply
regardless of risk class.

| Article | Duty | What ATF provides | Evidence | What stays with you |
| --- | --- | --- | --- | --- |
| **Art. 9** risk management | Continuous risk process over the lifecycle (applies if high-risk) | Red-team engine with attack registry and posture score per flow; tool authorization (`tool-authz.json`) and approvals; guardrails (PII, blocked patterns, tool-egress DLP); taint rule after prompt-injection findings | `GET /admin/compliance/dossier` security-posture section; red-team run history | The risk assessment, residual-risk decision, testing against your intended purpose |
| **Art. 10** data and data governance (applies if high-risk) | Quality, relevance, bias examination of training/validation data | Retrieval corpora are your data: ingestion with provenance (source digest, revision, collection ACL), erasure by reference/subject, retention settings | Extract job records, Search document metadata, erasure receipts | Choice and curation of the corpus, bias checks; ATF does not train models |
| **Art. 12** record-keeping (applies if high-risk) | Automatic logging over the lifetime | Hash-chained, append-only audit log with external anchors (`AUDIT_ANCHOR_FILE`); execution debug traces with `flow_version`, `flow_digest`, `subflow_versions`; decision provenance ("explainability card", ADR 0017) | Audit export and chain verification (`/monitoring/audit…`), dossier section "audit trail integrity" | Retention period (Art. 19/26: at least six months for deployers of high-risk systems), off-host anchor storage |
| **Art. 13** transparency to deployers (applies if high-risk) | Instructions for use, characteristics, limits | This documentation set; per-flow explainability card (why this answer, which model, which sources) | [FLOWS.md](FLOWS.md), ADR 0017, `/monitoring/...` explain endpoints | Instructions for *your* system's use, accuracy figures for *your* purpose |
| **Art. 14** human oversight (applies if high-risk) | Natural persons can oversee, intervene, override | Human approval for consequential tools (`requiresApproval`, fail-closed on timeout), operator approval queue, separate operator plane, abstention (`MIN_RERANK_SCORE`) | Audit entries for each approval decision | Naming and training the people who oversee; deciding which tools are consequential |
| **Art. 15** accuracy, robustness, cybersecurity (applies if high-risk) | Declared accuracy, resilience, protection against manipulation | Eval harness with run history per dataset (quotable pass rates); red-team posture score; prod-gates that refuse insecure configuration; STRIDE model ([THREAT-MODEL.md](THREAT-MODEL.md)); prompt-injection defences (data fencing in Extract prompts, `content_trust` in Search results) | Dossier model-quality and security-posture sections | Test sets that represent your use, acceptance thresholds, penetration tests |
| **Art. 26** deployer duties (applies if high-risk) | Use per instructions, oversight, input-data relevance, monitor, keep logs, inform workers and affected persons | Monitoring, SLO and alerting, audit export, DSAR self-service (`GET/DELETE /v1/me/data`) | Audit report (`GET /admin/compliance-policy/report`) | Informing works councils, workers and affected persons; incident reporting to the provider/authority |
| **Art. 50** transparency obligations | Tell people they interact with an AI system; mark synthetic content; disclose deep fakes | Machine-readable marker, on by default: `AI_DISCLOSURE=header\|field` flags successful completions as AI-generated. For generated images: C2PA Content Credentials when `C2PA_MODE` is enabled (see below). No notice or watermark in the text itself, and no invisible watermark in images (see below) | — | Disclosure in the user interface or channel you operate; keeping the marker through your own delivery chain where Art. 50(2) applies |
| **Art. 4** AI literacy | Staff have sufficient AI literacy | — | — | Training of the people operating and using the system |

### Art. 50: what ATF does and does not do

Art. 50 has applied since 2 August 2026; for systems already on the market by then, the marking duty
of Art. 50(2) follows on 2 December 2026 (section 6). ATF returns model output through its chat-completions and
retrieval APIs unchanged: it does **not** insert a notice or a watermark into the text. What it can do,
when you ask for it, is flag the response as AI-generated for the systems downstream (below). For
generated images the machine-readable marking is real content credentials, not a marker on the API
response — but they are opt-in (`C2PA_MODE`, below), and they are provenance metadata, not an
invisible watermark.

- **Interaction with a person (Art. 50(1))**: the disclosure belongs to the front end or channel that
  talks to the user (Open WebUI, your application, a voicebot). Put it there.
- **Synthetic text published to inform the public (Art. 50(4))**: if flows generate such text, the
  disclosure or the human-review exemption is your decision. The execution record shows which flow, model
  and version produced a text (`flow_version`, explainability card), which is the evidence for the
  exemption "human review or editorial control".
- **Machine-readable marking (Art. 50(2))**: set `AI_DISCLOSURE` on the Runtime. `header` adds
  `X-AI-Generated: true` to every successful `/v1/chat/completions` and `/v1/responses` response;
  `field` adds `metadata.ai_generated: "true"` to a non-streaming JSON body and, because a stream has no
  single body, the header to a streamed response. `/v1/responses/*` is marked like `/v1/responses`, and
  every successful flow served as an MCP tool carries `_meta["io.atf/ai-generated"]: "true"`. Error responses are not marked; the default is
  `header`, `off` switches it off. This marks the API response, not the content once it is
  copied out: a marker that has to survive in a document, an e-mail or an image is applied at the
  point where the text leaves your system. Whether your use case needs it, and which of the two
  forms, is your assessment, not the product's.
- **Generated images (Art. 50(2)): content credentials, no invisible watermark**. With
  `C2PA_MODE=embed` or `C2PA_MODE=sidecar` (ADR 0071), every image the images proxy endpoint
  returns carries C2PA Content Credentials: a signed manifest declaring the content
  `trainedAlgorithmicMedia` (C2PA 2.3), naming the model, and linking the asset to its
  Decision_Receipt (`io.atf.receipt`). `embed` puts the manifest in the image itself (PNG/JPEG/WebP);
  `sidecar` ships it as a separate `c2pa_manifest` field, which is also the only option for
  third-party `url` items — ATF never rewrites those. An enabled deployment never answers
  unsigned: when signing is unavailable the endpoint answers 503 `C2PA_UNAVAILABLE`. Third parties
  verify an asset offline with `atf-verify --c2pa <image>` (pinned `c2patool` reference
  implementation; a tampered image fails with `assertion.dataHash.mismatch`). Two honest limits:
  C2PA is provenance metadata, **not steganography** — there is no invisible watermark, and a
  re-encode that strips metadata removes the credentials (the receipt linkage in your audit trail
  remains). And with `C2PA_MODE=off` (the default) images carry no marking at all — see section 6.
  Self-signed certificates produce *Valid* but not *Trusted* manifests; trust-list recognition
  needs a CA-issued credential ([runbooks/c2pa-certificates.md](runbooks/c2pa-certificates.md)).

### Art. 25: when a deployer can become a provider

A distributor, importer, deployer or other third party is treated as the provider of a high-risk
system if it puts its name or trademark on the system, substantially modifies it, or changes its
intended purpose so it becomes high-risk. In ATF terms, re-purposing a flow — or building one whose
purpose differs essentially from the documented intended purpose — can shift provider duties onto
you. The flow versioning and audit trail (`flow_version`, `flow_digest`) help show who changed what.

### Art. 27: fundamental-rights impact assessment

Certain deployers (public bodies, and private operators of public services, credit-scoring,
life/health insurance and similar high-risk uses) must run a fundamental-rights impact assessment
before first use. ATF contributes the technical inputs — the compliance dossier, data-class and
residency rules (`compliance-policy.yaml`), audit trail and explainability cards — but the
assessment itself is performed by the deployer with its data-protection officer.

### Art. 72/73: post-market monitoring and serious-incident reporting

Providers of high-risk systems run a post-market monitoring plan and report serious incidents and
malfunctions to authorities on tight deadlines. Deployers feed that process by monitoring operation
and reporting to the provider. ATF's building blocks for both sides are the hash-chained audit log,
the explain report (`GET /monitoring/explain/{executionId}`), SLO alerting, and the incident
runbook (`runbooks/incident.md`). Which events count as serious incidents, and to whom you report,
is outside the product's scope.

### Art. 86: right to explanation of decisions

Persons affected by decisions taken on the basis of a high-risk AI system have a right to
explanation of the role the system played in the decision. The decision-provenance explainability
card — `GET /monitoring/explain/{executionId}` — records why the answer came about: flow and
version, models, sources and approval steps. Serving the explanation to the affected person, in
your context and language, remains your process.

## 4. Evidence an auditor can be handed

| Question | Where it is answered |
| --- | --- |
| What was deployed when | `flow_version`, `flow_digest`, `subflow_versions` in the execution debug trace; flow publishing is a regulated, audited action |
| Who approved what | Audit log entries for approvals (`actor`, `target`, `outcome`), hash-chained |
| Was the log altered | Chain verification and the anchor file; `EVIDENCE_SIGNING_KEY` (Ed25519) makes anchors and bundles verifiable offline via `/.well-known/atf-evidence-jwks.json` |
| Was personal data erased | Signed erasure receipts (`GET /v1/me/data/erasures/{id}`); receipts carry pseudonymous hashes (SHA-256 of tenant id and identifier — pseudonymous personal data, not anonymous), never the identifier |
| How good is the flow | Eval run history per dataset, shown in the dossier |
| Was a flow version tested before release | Ed25519-signed release receipts from `bun run scripts/cli.ts flows release` (in `apps/runtime`) (bench gate over recorded conversations, SemVer check, baseline comparison) prove that a specific flow version and digest passed its bench; third parties verify them offline with `atf-verify --release-receipt <file> --jwks <url|file>` || What is a flow built from | Per-flow AI-BOM in CycloneDX 1.6 (ADR 0069): models with provider and protocol, prompt file paths with SHA-256 hashes (content never embedded), retrieval collections, tools, policy digests, last release receipt — Ed25519-signed at `GET /admin/flows/:id/aibom` or `cli.ts aibom`, verified offline with `atf-verify --aibom <file> --jwks <url\|file>`; decision receipts optionally carry the AI-BOM content digest, so one execution's provenance ties to one inventory || Which controls are active | Governance posture report — `GET /monitoring/posture` or `cli.ts posture` scores evidence key, anchors, egress, taint, disclosure, policy, receipts, shared state, flow load, audit pseudonym pepper, PII vault, approval gate, authentication mode and replicas as ok/warn/fail, and embeds the production-gate result |
| The same state, machine-readable | OSCAL 1.2.3 export — `GET /admin/compliance/oscal/component-definition` and `GET /admin/compliance/oscal/assessment-results`, or `cli.ts compliance oscal --out <dir>` with detached Ed25519 signatures (`atf-verify --oscal`); the EU AI Act catalog behind it is ATF-owned with the article ids of the table above (ADR 0078, [compliance/README.md](compliance/README.md#machine-readable-the-oscal-export)) |
| Everything in one place | `GET /admin/compliance/dossier?format=json\|markdown` |

## 5. Switches that make the controls binding

Several of these are warnings by default so existing systems keep starting; tighten them for a system
you classify as high-risk:

| Setting | Effect |
| --- | --- |
| `ATF_PRESET=regulated` / `regulated-multitenant` | Preset that fills the control bundle above (`TAINT_MODE=on-untrusted-source`, `AI_DISCLOSURE=header`, `COMPLIANCE_POLICY_REQUIRED=true` and the guardrail/PII/retention flags); explicit env values still win. In the production operational profile the preset makes a missing `AUDIT_ANCHOR_FILE`, an empty `EGRESS_ALLOWED_HOSTS` and a missing `EVIDENCE_SIGNING_KEY` fatal instead of warnings |
| `ATF_PROFILE=production` | Turns the production-readiness gates on (authentication, tenant isolation, RLS, audit anchoring warnings) |
| `COMPLIANCE_POLICY_REQUIRED=true` | Production refuses to start without a loaded `compliance-policy.yaml`, so residency and data-class rules cannot be silently absent |
| `EGRESS_ALLOWED_HOSTS` | Restricts guarded outbound calls to the destinations in your record of processing; empty means every public host |
| `AUDIT_ANCHOR_FILE` + `EVIDENCE_SIGNING_KEY` | Keeps audit anchors across restarts and makes the evidence chain verifiable by third parties |
| `requiresApproval` on nodes, `tool-authz.json` | Human oversight for consequential tools |
| `AI_DISCLOSURE` | Marks successful completions as AI-generated (`header` by default, `field` or `off`) |
| `C2PA_MODE` + `C2PA_SIGNING_KEY` | Marks generated images with C2PA Content Credentials (`embed` or `sidecar`; `off` by default, in which case images carry no marking and the endpoint warns at startup). Requires the C2PA sidecar container and an X.509 signing credential |
| `JOB_RETENTION_DAYS` (Extract) | Bounds how long page-level model responses are kept |

## 6. Gaps to plan for

- No Art. 50 notice or watermark in the generated text; only the API response carries a marker (`AI_DISCLOSURE`, section 3).
- Generated images carry content credentials only with `C2PA_MODE` enabled (`off` by default); the
  marking is C2PA provenance metadata, not an invisible watermark — a metadata-stripping re-encode
  removes it, and third-party `url` items can only carry the sidecar field, never an embedded
  manifest (section 3, ADR 0071).
- No built-in conformity assessment, technical-documentation (Annex IV) generator or EU database
  registration. The dossier covers the evidence part of Annex IV and the per-flow AI-BOM (section 4)
  covers the documented inputs, process and component inventory of a flow revision; the descriptive
  part — intended purpose, design narrative, your risk documentation — is yours.
- Bias and representativeness checks (Art. 10) are not automated.
- Log retention periods are set by you; the audit log does not expire entries on its own.

Dates and scope follow Regulation (EU) 2024/1689. The "digital omnibus" moves several deadlines:
high-risk duties to 2 December 2027 (Annex III) and 2 August 2028 (Annex I), and the marking duty of
Art. 50(2), for systems that were on the market before 2 August 2026, to 2 December 2026. The rest
of Art. 50 has applied since 2 August 2026. Check the Official Journal for the text in force before
relying on these dates.
