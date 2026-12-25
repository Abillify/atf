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

| Feature | Variable or field |
| --- | --- |
| Model cascade | `config.cascade` on an `llm` node |
| LLM query decomposition in answer-ready retrieval | `retrieve_for_answer` with `decomposition: "llm"` |
| Agent receipts after Internet-Drafts | `@atf/agent-receipts`, `GET /v1/receipts/{id}/agent-receipts`, `/.well-known/acta-keys.json` (ADR 0081) |
| Action proofs | `AGENT_TRANSACTION_ACTION_PROOF`, `requireActionProof` in a Gate policy rule (ADR 0082) |
| Calibrated grounding bound | `GROUNDEDNESS_CALIBRATION_FILE`, `eval:grounding-calibration` (ADR 0083) |
| Agent-chain budget | `AGENT_CHAIN_*`, `agentChain` of an MCP server, `forwardAgentChain` of a Gate tool (ADR 0085) |
| Behaviour monitor | `BEHAVIOUR_*`, `GET /monitoring/behaviour` (ADR 0085) |
| Citation index and impact report | `CITATION_INDEX_ENABLED`, `GET /monitoring/citation-impact`, `POST /v2/citations/check` |
| Flow service objectives | the `slo` field of a flow |
| Bench cases from executions, also from answers users rejected | `bun run scripts/cli.ts bench capture` |
| Automatic failure attribution | `GET /monitoring/failure-attribution`, `bun run scripts/cli.ts bench capture --from-attribution`, `bun run scripts/cli.ts attribution ticket` (ADR 0079) |
| SharePoint source of the Outpost | source type `sharepoint` |
| Output format of `atf-doctor` | the table and the `--json` document |
| Trust-proxy mode | `PROXY_MODELS`, `POST /v1/messages`, the `trust-proxy` preset |
| Governed proxy endpoints | `PROXY_ENDPOINTS`, `PROXY_ENDPOINT_MODELS`, `POST /v1/embeddings`, `POST /v1/images/generations`, `POST /v1/rerank` |
| Batch API | `BATCH_API_ENABLED`, `/v1/files`, `/v1/batches` |
| Visual page retrieval | `VISUAL_EMBED_URL`, `POST /v2/visual/pages`, `POST /v2/visual/search`, `DELETE /v2/visual/documents/{ref}` (ADR 0050) |
| Policy proofs | `bun run scripts/cli.ts policy prove`, the `atf.policy-proof` document, `atf-verify --policy-proof` |
| Static information-flow proof and enforcement at flow load, online publish and execution admission | `informationFlow.enforcement` in `compliance-policy.yaml` (`warn` / `enforce`, default `off`), `bun run scripts/cli.ts flows prove-flow`, `GET /admin/flows/:id/ifc-proof`, the `atf.ifc-proof/1` document, the Control flows page (ADR 0077) |
| OSCAL export and continuous control monitoring | `GET /admin/compliance/oscal/component-definition`, `GET /admin/compliance/oscal/assessment-results`, `bun run scripts/cli.ts compliance oscal --out <dir>`, `oscal.mappings` in `compliance-policy.yaml`, the `<file>.sig.json` detached signature and `atf-verify --oscal`, the 15-minute posture monitor with the `compliance.control_status_changed` audit action, the `atf_compliance_control_status` gauge and the `control_not_satisfied` alert type (ADR 0078) |
| Symbolic policy verification | `bun run scripts/cli.ts policy verify-smt`, the `atf-cedar-smt-verify/1` document, `CEDAR_VERIFY_REPORT`, `ATF_CEDAR_VERIFY_BIN`, `ATF_CEDAR_VERIFY_SOLVER` (ADR 0067) |
| Cedar tool-authorization engine | `TOOL_AUTHZ_ENGINE=cedar` (ADR 0051) |
| Bitemporal memory consolidation | `MEMORY_CONSOLIDATION=on`, `GET /v1/me/memory`, `DELETE /v1/me/memory/{id}` (ADR 0052) |
| A2A endpoint | `A2A_ENABLED`, `POST /a2a`, `/.well-known/agent-card.json` |
| PII vault beyond messages | `PII_VAULT_SCOPE=messages+context`, `PII_VAULT_DETOKENIZE_TOOLS` |
| Claim decomposition for grounding | `GROUNDING_DECOMPOSER_MODEL`, `graph/claims/decompose.ts` |
| Claim-level grounding verification | `GROUNDEDNESS_TYPE=claims`, `GROUNDING_NLI_URL`, `GROUNDING_NLI_MODEL`, `GROUNDING_FAIL_MODE`, `graph/claims/verify.ts` |
| Claims answer stage and abstention | `GROUNDEDNESS_MODE=abstain`, `GROUNDEDNESS_ABSTAIN_THRESHOLD`, `GROUNDEDNESS_ABSTAIN_RESPONSE`, `graph/claims/answer-stage.ts` |
| Receipt grounding attestation | the `grounding` field of a Decision_Receipt, `atf-verify --check-evidence` |
| Receipt information-flow attestation | the `information_flow` field of a Decision_Receipt, `atf-verify --check-sources` |
| Argument-level tool policies | the `argumentRules` of a tool-authz rule |
| Value-level provenance registry | `graph/provenance/` (built only when a tool-authz policy uses `argumentRules`, or a flow uses `config.quarantine` or `config.contextPolicy`) |
| Taint gate for agent-harness delegations | `TAINT_AGENT_HARNESS` |
| Quarantined LLM extraction | `config.quarantine` on a tool-less `llm` node |
| Trusted-only node context | `config.contextPolicy: "trusted-only"` on an `llm` node |
| Code mode (tool programs in the sandbox) | `config.codeMode` on an `llm` node |
| Dataflow engine of code mode | `config.codeMode.engine: dataflow` (ADR 0054) |
| Signed approvals | `APPROVAL_WEBAUTHN_FILE` (ADR 0055) |
| Witness of the receipt log | `atf-witness`, `GET /v1/transparency/*`, `atf-verify --witness` |
| Observe mode and policy suggestion | `mode: "observe"` in `tool-authz.json`, `bun run scripts/cli.ts policy suggest` |
| Durable runs | `DURABLE_RUNS_ENABLED`, `DURABLE_APPROVAL_TTL_MS`, job status `waiting_approval` (ADR 0056) |
| Plan before data | node type `plan` (ADR 0058) |
| Research proof in receipts | the `research` field of a Decision_Receipt (ADR 0057) |
| Post-quantum signature of the receipt log | `RECEIPT_PQ_SIGNING_KEY` (ADR 0059) |
| Post-quantum signature of the evidence artefacts | `EVIDENCE_PQ_SIGNING_KEY`, the `ML-DSA-65` entry of the `signatures[]` envelope, `atf-verify --require-pq` (ADR 0080) |
| Sessions of external agents | `EXTERNAL_AGENTS_FILE`, `/v1/agent-sessions`, `/admin/agent-sessions` (ADR 0049) |
| AG-UI event stream | `POST /v1/ag-ui` (ADR 0072) |
| Flow templates and prompt packages | `extends` in a flow file, `templates/` and `prompts/` under `FLOWS_DIR`, `#[[pkg:…]]` prompt includes (ADR 0075) |
| Multi-objective optimizer selection | `objectives`, `qualityTolerance`, `paretoTable` on an optimizer run (ADR 0012, amendment) |
| Compound and attribution-steered field search | `compound: { maxFields }`, `targetFromAttribution: true` on an optimizer run (with `fieldSearch`) |
| Release-gated canary registration | the release gate before every canary, `EVIDENCE_SIGNING_KEY`, `flows/bench/<flowId>.bench.yaml`, the `receiptId` field of a `canary.yaml` deployment, the `optimizer_recommendation` alert (ADR 0012, amendment) |
| Reference evidence pack | `bun run reference:pack`, the `atf.reference-pack/1` manifest, `atf-verify --reference-pack` (ADR 0074) |

### How a feature leaves this list

Every row is a promise to decide, not a place to stay.

It becomes **stable** when all of these hold:

1. At least one deployment runs it in production, over two minor releases, without a change
   to its configuration or output format.
2. A test covers what it does when the thing it depends on fails.
3. Its effect is measured and the number is in [BENCHMARKS.md](BENCHMARKS.md), or it has no
   effect to measure.
4. It can be erased and limited per tenant like the stable features, where it stores data.

It is **removed** when it has been on this list for four minor releases and nobody runs it. The
removal is announced one release ahead in [DEPRECATIONS.md](DEPRECATIONS.md).

A reference-deployment evidence pack (ADR 0074) is how criteria 1 and 3 get
evidence: the pack records that the feature ran in the reference deployment's
production profile, and the measurements published under "Results: reference
deployment" in [BENCHMARKS.md](BENCHMARKS.md) are the numbers criterion 3 asks
for.

### Review for 1.0 (December 2026, 0.42)

No row meets all four criteria yet. What is missing most often is the first one, a production
deployment over two minor releases. The rows fall into three groups.

**Candidates for stable.** They run in a deployment today. Each still needs the evidence for the
criteria above before it moves.

| Feature | On this list since | Still open |
| --- | --- | --- |
| Citation index and impact report | 0.21 | Two releases of production use without a format change |
| Flow service objectives | 0.21 | The same |
| Output format of `atf-doctor` | 0.21 | A test that pins the `--json` document |
| PII vault beyond messages | 0.26 | A published number for missed and wrongly replaced names; behaviour last changed in 0.42.3 |
| Taint gate for agent-harness delegations | 0.33 | A published number for wrongly blocked delegations |
| Durable runs | 0.35 | Two releases of production use; the state after a restart during an open approval |
| Release-gated canary registration | 0.40 | Two releases of production use |

**Candidates for removal.** On this list since 0.21, no known deployment, no number in
[BENCHMARKS.md](BENCHMARKS.md), and a stable way to reach the same goal exists. If you use one of
them, open an issue; otherwise the next release announces the removal in
[DEPRECATIONS.md](DEPRECATIONS.md).

| Feature | Instead |
| --- | --- |
| Model cascade | Choose the model per node, or let the optimizer compare models |
| LLM query decomposition in answer-ready retrieval | The rule-based decomposition |
| SharePoint source of the Outpost | Another Outpost source type |

**Stay experimental.** Every other row. Those listed since 0.38 or earlier have been here for four
minor releases, so 1.0 decides them: each becomes stable with evidence, or it is announced for
removal. The newer ones (0.40 and 0.41) are reviewed again after four minor releases.

A new environment variable needs a reason why a default, a flow field or
an existing variable does not do.

## Pre-1.0 versions

0.x versions are not covered by this contract. Between 0.x releases, anything
can change; the changelog and the [upgrade notes](UPGRADE.md) describe what to
do.

The support window for security fixes is narrower than this contract and is
defined in [SECURITY.md](../SECURITY.md) under
[ADR 0062](adr/0062-support-period-and-vulnerability-handling.md): before 1.0
the last two minor releases, 90 days each; from 1.0 a product support period of
at least five years from the date of purchase, fulfilled by the latest release.
The upgrade promise behind that model —
moving to the newest release is free and gated against unannounced breakage
(every breaking change needs an [UPGRADE.md](UPGRADE.md) section, a
pre-upgrade check and a release-notes note) — is what makes "fixes ship in the
newest release" acceptable, and it holds even where this stability contract
does not.
