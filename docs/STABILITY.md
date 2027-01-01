<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Stability contract

What ATF promises not to break, from which version, and which features are
still allowed to change. It is the reference for deciding whether an upgrade
can break an integration: if a surface is listed as stable below, a breaking
change to it needs a new major version.

## Scope

From 1.0.0 the surfaces listed under [Stable surfaces](#stable-surfaces) follow
[semantic versioning](https://semver.org/spec/v2.0.0.html). A breaking change
to one of them ships only in a new major version, and only after at least one
minor release that announced it as a deprecation (see [DEPRECATIONS.md](DEPRECATIONS.md)).
Additions that keep existing callers working are minor changes; fixes are patch
changes.

The contract packages under `packages/` keep their own versions and their own
compatibility rules; the product version does not replace them.

## Stable surfaces

| Surface | Reference | Notes |
| --- | --- | --- |
| Runtime HTTP API: the OpenAI-compatible endpoints, `/v1/*`, `/monitoring/*`, `/admin/*` | [openapi/runtime.json](openapi/runtime.json) | Paths, methods, request and response fields, status codes and error codes. Experimental routes are listed under [Experimental](#experimental). |
| Search HTTP API `/v2/*` and the MCP tool names with their parameters | [openapi/search.json](openapi/search.json), [../apps/search/README.md](../apps/search/README.md) | Experimental routes are listed under [Experimental](#experimental). |
| Extract HTTP API `/v2/*` and `@atf/extract-contract` | [openapi/extract.json](openapi/extract.json) | The contract package is versioned separately. |
| Gate MCP endpoints and the Gate configuration file | [openapi/gate.json](openapi/gate.json), [CONFIGURATION.md](CONFIGURATION.md#gate-configuration-file-yaml) | The generated YAML key reference in the configuration reference is the contract for the file. |
| Flow schema | [../apps/runtime/schemas/flow.schema.json](../apps/runtime/schemas/flow.schema.json), [FLOWS.md](FLOWS.md) | Fields, node types and their settings. A flow that validates today keeps validating. |
| Environment variables | [CONFIGURATION.md](CONFIGURATION.md) | Names, meaning and accepted values. Defaults may change in a minor release when the change is listed in the changelog with a migration note. |
| Helm values | [../deploy/helm/atf/values.schema.json](../deploy/helm/atf/values.schema.json) | Keys and their types. |
| Contract packages | [../ARCHITECTURE.md](../ARCHITECTURE.md#shared-packages) | Each package follows its own semantic version; the table lists the current versions. |
| Signature and receipt formats: Evidence Bundle, decision, erasure and release receipts, citation impact report | `atf-verify` (`scripts/atf-verify.ts`) | What `atf-verify` accepts as valid today stays valid. |
| Prometheus metric names and their labels | [METRICS-AND-RETENTION.md](METRICS-AND-RETENTION.md) | Names and label keys. Help texts and bucket boundaries are not covered. |
| Runtime CLI (`apps/runtime/scripts/cli.ts`: subcommands and options) and `atf-verify` | `apps/runtime/scripts/cli.ts`, `scripts/atf-verify.ts` | Exit codes are part of the contract. The `bench capture` subcommand is [experimental](#experimental). |

## Not covered

These can change in any release without a deprecation period:

- Debug-trace fields. They are additive, and no field is guaranteed to stay.
- The log format and the content of log messages.
- The Control UI: layout, routes, texts and translations.
- Internal TypeScript APIs of the applications, as opposed to the contract and
  shared packages.
- The order of fields in JSON documents.
- The evaluation scripts under `scripts/eval/` and test fixtures.

## Experimental

Experimental features may change in a minor release; each change is listed in the changelog with a migration note.
The last column says what each feature is planned to be in 1.0.0, see [Plan for 1.0](#plan-for-10).

| Feature | Variable or field | Since | Plan for 1.0 |
| --- | --- | --- | --- |
| Model cascade | `config.cascade` on an `llm` node | 0.21 | preview |
| LLM query decomposition in answer-ready retrieval | `retrieve_for_answer` with `decomposition: "llm"` | 0.21 | preview |
| Agent receipts after Internet-Drafts | `@atf/agent-receipts`, `GET /v1/receipts/{id}/agent-receipts`, `/.well-known/acta-keys.json` (ADR 0081) | 0.41 | preview |
| Action proofs | `AGENT_TRANSACTION_ACTION_PROOF`, `requireActionProof` in a Gate policy rule (ADR 0082) | 0.41 | preview |
| Calibrated grounding bound | `GROUNDEDNESS_CALIBRATION_FILE`, `eval:grounding-calibration` (ADR 0083) | 0.41 | preview |
| Agent-chain budget | `AGENT_CHAIN_*`, `agentChain` of an MCP server, `forwardAgentChain` of a Gate tool (ADR 0085) | 0.41 | preview |
| Behaviour monitor | `BEHAVIOUR_*`, `GET /monitoring/behaviour` (ADR 0085) | 0.41 | preview |
| Citation index and impact report | `CITATION_INDEX_ENABLED`, `GET /monitoring/citation-impact`, `POST /v2/citations/check` | 0.21 | stable |
| Flow service objectives | the `slo` field of a flow | 0.21 | stable |
| Bench cases from executions, also from answers users rejected | `bun run scripts/cli.ts bench capture` | 0.21 | preview |
| Automatic failure attribution | `GET /monitoring/failure-attribution`, `bun run scripts/cli.ts bench capture --from-attribution`, `bun run scripts/cli.ts attribution ticket` (ADR 0079) | 0.40 | preview |
| SharePoint source of the Outpost | source type `sharepoint` | 0.21 | preview |
| Outline source of the Outpost | source type `outline`; `webhook` and `webhooks` since 0.50 | 0.49 | preview |
| Output format of `atf-doctor` | the table and the `--json` document | 0.21 | stable |
| Trust-proxy mode | `PROXY_MODELS`, `POST /v1/messages`, the `trust-proxy` preset | 0.26 | preview |
| Governed proxy endpoints | `PROXY_ENDPOINTS`, `PROXY_ENDPOINT_MODELS`, `POST /v1/embeddings`, `POST /v1/images/generations`, `POST /v1/rerank` | 0.33 | preview |
| Batch API | `BATCH_API_ENABLED`, `/v1/files`, `/v1/batches` | 0.33 | preview |
| Visual page retrieval | `VISUAL_EMBED_URL`, `POST /v2/visual/pages`, `POST /v2/visual/search`, `DELETE /v2/visual/documents/{ref}` (ADR 0050) | 0.33 | preview |
| Policy proofs | `bun run scripts/cli.ts policy prove`, the `atf.policy-proof` document, `atf-verify --policy-proof` | 0.33 | preview |
| Static information-flow proof and enforcement at flow load, online publish and execution admission | `informationFlow.enforcement` in `compliance-policy.yaml` (`warn` / `enforce`, default `off`), `bun run scripts/cli.ts flows prove-flow`, `GET /admin/flows/:id/ifc-proof`, the `atf.ifc-proof/1` document, the Control flows page (ADR 0077) | 0.40 | preview |
| OSCAL export and continuous control monitoring | `GET /admin/compliance/oscal/component-definition`, `GET /admin/compliance/oscal/assessment-results`, `bun run scripts/cli.ts compliance oscal --out <dir>`, `oscal.mappings` in `compliance-policy.yaml`, the `<file>.sig.json` detached signature and `atf-verify --oscal`, the 15-minute posture monitor with the `compliance.control_status_changed` audit action, the `atf_compliance_control_status` gauge and the `control_not_satisfied` alert type (ADR 0078) | 0.40 | preview |
| Symbolic policy verification | `bun run scripts/cli.ts policy verify-smt`, the `atf-cedar-smt-verify/1` document, `CEDAR_VERIFY_REPORT`, `ATF_CEDAR_VERIFY_BIN`, `ATF_CEDAR_VERIFY_SOLVER` (ADR 0067) | 0.38 | preview |
| Cedar tool-authorization engine | `TOOL_AUTHZ_ENGINE=cedar` (ADR 0051) | 0.33 | preview |
| Bitemporal memory consolidation | `MEMORY_CONSOLIDATION=on`, `GET /v1/me/memory`, `DELETE /v1/me/memory/{id}` (ADR 0052) | 0.33 | preview |
| A2A endpoint | `A2A_ENABLED`, `POST /a2a`, `/.well-known/agent-card.json` | 0.33 | preview |
| PII vault beyond messages | `PII_VAULT_SCOPE=messages+context`, `PII_VAULT_DETOKENIZE_TOOLS` | 0.26 | stable |
| Claim decomposition for grounding | `GROUNDING_DECOMPOSER_MODEL`, `graph/claims/decompose.ts` | 0.33 | preview |
| Claim-level grounding verification | `GROUNDEDNESS_TYPE=claims`, `GROUNDING_NLI_URL`, `GROUNDING_NLI_MODEL`, `GROUNDING_FAIL_MODE`, `graph/claims/verify.ts` | 0.33 | preview |
| Claims answer stage and abstention | `GROUNDEDNESS_MODE=abstain`, `GROUNDEDNESS_ABSTAIN_THRESHOLD`, `GROUNDEDNESS_ABSTAIN_RESPONSE`, `graph/claims/answer-stage.ts` | 0.33 | preview |
| Receipt grounding attestation | the `grounding` field of a Decision_Receipt, `atf-verify --check-evidence` | 0.33 | preview |
| Receipt information-flow attestation | the `information_flow` field of a Decision_Receipt, `atf-verify --check-sources` | 0.33 | preview |
| Argument-level tool policies | the `argumentRules` of a tool-authz rule | 0.33 | preview |
| Value-level provenance registry | `graph/provenance/` (built only when a tool-authz policy uses `argumentRules`, or a flow uses `config.quarantine` or `config.contextPolicy`) | 0.33 | preview |
| Taint gate for agent-harness delegations | `TAINT_AGENT_HARNESS` | 0.33 | stable |
| Quarantined LLM extraction | `config.quarantine` on a tool-less `llm` node | 0.33 | preview |
| Trusted-only node context | `config.contextPolicy: "trusted-only"` on an `llm` node | 0.33 | preview |
| Code mode (tool programs in the sandbox) | `config.codeMode` on an `llm` node | 0.33 | preview |
| Dataflow engine of code mode | `config.codeMode.engine: dataflow` (ADR 0054) | 0.34 | preview |
| Signed approvals | `APPROVAL_WEBAUTHN_FILE` (ADR 0055) | 0.34 | preview |
| Witness of the receipt log | `atf-witness`, `GET /v1/transparency/*`, `atf-verify --witness` | 0.34 | preview |
| Observe mode and policy suggestion | `mode: "observe"` in `tool-authz.json`, `bun run scripts/cli.ts policy suggest` | 0.34 | preview |
| Durable runs | `DURABLE_RUNS_ENABLED`, `DURABLE_APPROVAL_TTL_MS`, job status `waiting_approval` (ADR 0056) | 0.35 | stable |
| Plan before data | node type `plan` (ADR 0058) | 0.35 | preview |
| Research proof in receipts | the `research` field of a Decision_Receipt (ADR 0057) | 0.35 | preview |
| Post-quantum signature of the receipt log | `RECEIPT_PQ_SIGNING_KEY` (ADR 0059) | 0.35 | preview |
| Post-quantum signature of the evidence artefacts | `EVIDENCE_PQ_SIGNING_KEY`, the `ML-DSA-65` entry of the `signatures[]` envelope, `atf-verify --require-pq` (ADR 0080) | 0.40 | preview |
| Sessions of external agents | `EXTERNAL_AGENTS_FILE`, `/v1/agent-sessions`, `/admin/agent-sessions` (ADR 0049) | 0.35 | preview |
| AG-UI event stream | `POST /v1/ag-ui` (ADR 0072) | 0.38 | preview |
| Flow templates and prompt packages | `extends` in a flow file, `templates/` and `prompts/` under `FLOWS_DIR`, `#[[pkg:…]]` prompt includes (ADR 0075) | 0.40 | preview |
| Multi-objective optimizer selection | `objectives`, `qualityTolerance`, `paretoTable` on an optimizer run (ADR 0012, amendment) | 0.40 | preview |
| Compound and attribution-steered field search | `compound: { maxFields }`, `targetFromAttribution: true` on an optimizer run (with `fieldSearch`) | 0.40 | preview |
| Release-gated canary registration | the release gate before every canary, `EVIDENCE_SIGNING_KEY`, `flows/bench/<flowId>.bench.yaml`, the `receiptId` field of a `canary.yaml` deployment, the `optimizer_recommendation` alert (ADR 0012, amendment) | 0.40 | stable |
| Reference evidence pack | `bun run reference:pack`, the `atf.reference-pack/1` manifest, `atf-verify --reference-pack` (ADR 0074) | 0.40 | preview |
| Verifiable answer seal | `@atf/answer-seal`, `<atf-answer-seal>`, the seal in the Control receipt panel ([ANSWER-SEAL.md](ANSWER-SEAL.md)) | 0.48 | preview |
| Guided installation | `bun run atf-init` and the files it writes | 0.48 | preview |
| Compound splitting at ingest | `FTS_COMPOUND_SPLIT=index` | 0.48 | preview |

### How a feature leaves this list

Every row is a promise to decide, not a place to stay.

It becomes **stable** when all of these hold:

1. At least one deployment runs it in production, for at least eight weeks and over two minor
   releases, without a change to its configuration or output format. Several minor releases can
   appear within days, so their number alone proves nothing.
2. A test covers what it does when the thing it depends on fails.
3. Its effect is measured and the number is in [BENCHMARKS.md](BENCHMARKS.md), or it has no
   effect to measure.
4. It can be erased and limited per tenant like the stable features, where it stores data.

Every feature on this list is reviewed once a year: it becomes stable, stays for a written reason,
or is **removed**. Removal is a decision, not a deadline. It is announced one release ahead in
[DEPRECATIONS.md](DEPRECATIONS.md).

A reference-deployment evidence pack (ADR 0074) is how criteria 1 and 3 get
evidence: the pack records that the feature ran in the reference deployment's
production profile, and the measurements published under "Results: reference
deployment" in [BENCHMARKS.md](BENCHMARKS.md) are the numbers criterion 3 asks
for.

### Plan for 1.0

Decided in December 2026, at 0.46. The 52 features listed when this was decided fall into two groups (rows added since 0.48 are preview). All of them stay
experimental until 1.0.0. "Since" in the table is the minor release in which the feature joined
this list.

| Group | Features | What 1.0.0 promises |
| --- | --- | --- |
| stable | 7 | Covered by semantic versioning like the surfaces under [Stable surfaces](#stable-surfaces), once the open point below is closed |
| preview | 45 | Ships and gets security fixes, but may change or go away in a minor release, with a changelog entry and a migration note |

**An entry in this list wins.** The flow schema, the environment variables, the HTTP routes and the
receipt formats are stable surfaces, and preview features add fields, variables and routes to them.
Those additions are not covered as long as the feature is on this list.

#### Stable

These seven are switched on in a deployment today. None met all four criteria when this was decided. A
feature whose open point is not closed when the release candidate is cut ships as preview.

| Feature | Still open |
| --- | --- |
| Citation index and impact report | Eight weeks of use without a format change |
| Flow service objectives | Eight weeks of use without a format change |
| Output format of `atf-doctor` | Nothing: a test pins the `--json` document |
| PII vault beyond messages | Eight weeks without a change in behaviour. The [numbers](BENCHMARKS.md#tool-results-and-retrieved-text) still show gaps in tool results; every change that closes one starts the eight weeks again |
| Taint gate for agent-harness delegations | Nothing: the [number](BENCHMARKS.md#results-delegations-blocked-by-the-taint-gate) is published |
| Durable runs | Eight weeks of use |
| Release-gated canary registration | Eight weeks of use, with at least one canary released and one rolled back |

#### Preview

All 45 other rows. None of them has evidence from a reference-deployment pack yet
([ADR 0074](adr/0074-a-reference-deployment-and-its-evidence-pack.md)), which is how
criteria 1 and 3 are proven, so none can be made stable now.
These come first, because they carry what ATF promises about security and evidence. They should run
in the reference deployment ([ADR 0074](adr/0074-a-reference-deployment-and-its-evidence-pack.md))
during the release-candidate phase and can become stable in a later minor release:

1. Reference evidence pack: it provides the evidence for the others.
2. Argument-level tool policies, together with the value-level provenance registry they need.
3. Static information-flow proof and enforcement.
4. Witness of the receipt log.
5. Post-quantum signature of the evidence artefacts.
6. OSCAL export and continuous control monitoring.

No feature is removed for 1.0.0. Four were considered, because no evidence pack covers them and
[BENCHMARKS.md](BENCHMARKS.md) has no number for them: the model cascade, the LLM query decomposition,
the SharePoint source of the Outpost and visual page retrieval. They stay as preview and are looked
at again in the first yearly review.

### New settings

A new environment variable needs a reason why a default, a flow field or
an existing variable does not do.

## Pre-1.0 versions

0.x versions are not covered by this contract. Between 0.x releases, anything
can change; the changelog and the [upgrade notes](UPGRADE.md) describe what to
do.

The support window for security fixes is narrower than this contract and is
defined in [SECURITY.md](../SECURITY.md) under
[ADR 0062](adr/0062-support-period-and-vulnerability-handling.md): before 1.0
every minor release for 90 days from its release date; from 1.0 a product support period of
at least five years from the date of purchase, fulfilled by the latest release.
The upgrade promise behind that model —
moving to the newest release is free and gated against unannounced breakage
(every breaking change needs an [UPGRADE.md](UPGRADE.md) section, a
pre-upgrade check and a release-notes note) — is what makes "fixes ship in the
newest release" acceptable, and it holds even where this stability contract
does not.
