<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Architecture Decision Records (ADR) — Index

This directory records the architecture decisions of the ATF platform
(see [ADR 0001](0001-record-architecture-decisions.md) for the process).
New ADRs get the next free number; never reuse a number. Status values:
`Proposed`, `Accepted`, `Deprecated`, `Superseded by NNNN`.

| #    | Title                                                                                                     | Status    |
| ---- | --------------------------------------------------------------------------------------------------------- | --------- |
| 0001 | [Record architecture decisions](0001-record-architecture-decisions.md)                                    | Accepted  |
| 0002 | [Optional dependencies with graceful degradation](0002-optional-dependencies-graceful-degradation.md)     | Accepted  |
| 0003 | [Safe condition evaluator instead of eval / new Function](0003-safe-condition-evaluator.md)               | Accepted  |
| 0004 | [Keep the graph engine lean by extracting cohesive helpers](0004-modular-graph-engine.md)                 | Accepted  |
| 0005 | [Tenant data isolation model](0005-tenant-data-isolation.md)                                              | Accepted — application scoping is implemented; database-enforced RLS is an explicit deployment option, not enabled by default |
| 0006 | [Plugin trust boundary and isolation strategy](0006-plugin-trust-boundary-and-isolation.md)               | Accepted  |
| 0007 | [Reversible PII tokenization vault as a GraphEngineService decorator](0007-reversible-pii-vault-decorator.md) | Accepted |
| 0008 | [Autopilot governance: human-approval gate and drift-guard circuit breaker](0008-autopilot-governance-human-approval-and-drift-guard.md) | Accepted |
| 0009 | [Declarative compliance policy engine and a separate auto-generated evidentiary dossier](0009-compliance-policy-as-code-and-evidentiary-dossier.md) | Accepted |
| 0010 | [Continuous automated red-teaming as a scheduled security-posture engine](0010-continuous-automated-red-teaming.md) | Accepted |
| 0011 | [Declarative, hot-reloadable tool-authorization policy](0011-declarative-tool-authorization-policy.md)    | Accepted  |
| 0012 | [Self-optimizing flow loop with canary-gated, guarded auto-promotion](0012-self-optimizing-flow-loop-canary-gated-promotion.md) | Accepted |
| 0013 | [Backend-driven (BFF) OIDC session authentication for the operator plane](0013-oidc-backend-driven-session-authentication.md) | Accepted |
| 0014 | [Split `index.ts`'s wiring into focused `src/bootstrap/*.ts` builders](0014-bootstrap-composition-root-decomposition.md) | Accepted |
| 0015 | [Extensible PII Detector Pipeline](0015-extensible-pii-detector-pipeline.md)                              | Accepted  |
| 0016 | [Multimodal (image/file) PII handling in the reversible vault](0016-multimodal-pii-vault.md)              | Accepted  |
| 0017 | [Decision-Provenance Explainability Card](0017-decision-provenance-explainability-card.md)                | Accepted  |
| 0018 | [FinOps budget forecasting + CO2/ESG accounting](0018-finops-forecasting-and-co2-accounting.md)           | Accepted  |
| 0019 | [Agent Identity Broker and cross-scope Revocation Console](0019-agent-identity-broker-and-revocation-console.md) | Accepted |
| 0020 | [Verifiable Evidence Bundle](0020-verifiable-evidence-bundle.md)                                          | Accepted  |
| 0021 | [Objective-Driven Routing / Solver-Loop](0021-objective-driven-routing-solver-loop.md)                    | Accepted  |
| 0022 | [Org Skill Registry](0022-org-skill-registry.md)                                                          | Accepted  |
| 0023 | [Durable Agent Runtime](0023-durable-agent-runtime.md)                                                    | Accepted  |
| 0024 | [Shared security primitives in @atf/security-kit](0024-shared-security-kit.md)                            | Accepted  |
| 0025 | [Cross-service erasure orchestrated by the Runtime](0025-cross-service-erasure.md)                        | Accepted  |
| 0026 | [Audit integrity: hash chain plus signed external anchors](0026-audit-hash-chain-and-signed-anchors.md)  | Accepted  |
| 0027 | [Per-request CSP nonces for the operator plane](0027-csp-nonce-operator-plane.md)                         | Accepted  |
| 0028 | [Converter isolation behind a Unix-socket sidecar](0028-converter-isolation-sidecar.md)                   | Accepted  |
| 0029 | [Verifiable execution receipts (COSE_Sign1 + Merkle log)](0029-verifiable-execution-receipts.md)         | Accepted  |
| 0030 | [Asymmetric evidence chain: one Ed25519 key for independent verification](0030-asymmetric-evidence-chain-ed25519.md) | Accepted  |
| 0031 | [Shared rate-limit backends and an explicit REPLICAS knob](0031-shared-rate-limit-backends-replicas.md) | Accepted  |
| 0032 | [Propagating Search content-trust labels into execution taint](0032-search-content-trust-labels-execution-taint.md) | Accepted  |
| 0033 | [Extract throughput: continuous page refill, parallel job lanes, derived-PDF cache](0033-extract-throughput-continuous-refill-job-lanes-derived-pdf-cache.md) | Accepted  |
| 0034 | [Online (DB) flows shadow same-id file flows — visibly, precedence unchanged](0034-online-db-flows-shadow-file-flows-visibly.md) | Accepted  |
| 0035 | [Asymmetric transaction tokens and one audience per service](0035-asymmetric-transaction-tokens-audience-per-service.md) | Accepted  |
| 0036 | [Extend the PII vault past the model boundary: tool results, retrieved context, and stable tokens](0036-pii-vault-typed-tokens-and-tool-boundary.md) | Accepted  |
| 0037 | [Show the knowledge base in Control without breaking "Control talks only to the Runtime"](0037-knowledge-management-in-control.md) | Accepted — backend implemented, opt-in |
| 0038 | [Trust-proxy mode: ATF as a drop-in gateway in front of existing AI clients](0038-trust-proxy-mode.md) | Accepted  |
| 0039 | [Share the receipt transparency log between replicas](0039-shared-receipt-transparency-log.md) | Accepted  |
| 0040 | [Secrets from files, and a design for external key management](0040-external-key-management.md) | Accepted  |
| 0041 | [A channel interface derived from the Rocket.Chat implementation](0041-channel-interface-derived-from-rocketchat.md) | Accepted  |
| 0042 | [Identity provisioning: OIDC group claims first, SCIM only where claims cannot reach](0042-provisioning-oidc-claims-before-scim.md) | Accepted  |
| 0043 | [Exposing flows as A2A agents: agent-card mapping and controls](0043-a2a-agent-endpoint-mapping-flows.md) | Accepted  |
| 0044 | [MCP elicitation as an additional approval surface](0044-mcp-elicitation-for-approvals.md) | Accepted  |
| 0045 | [Asymmetric approval tokens in the Gate](0045-asymmetric-approval-tokens-in-the-gate.md) | Accepted  |
| 0046 | [Verifiable claim-level grounding](0046-verifiable-claim-level-grounding.md) | Accepted  |
| 0047 | [Value-level provenance and argument policies](0047-value-level-provenance-and-argument-policies.md) | Accepted  |
| 0048 | [Tool programs in the sandbox](0048-tool-programs-in-the-sandbox.md) | Accepted  |
| 0049 | [External agent runtimes under governance](0049-external-agent-runtimes-under-governance.md) | Accepted  |
| 0050 | [Visual multi-vector retrieval as an opt-in, experimental search surface](0050-visual-multi-vector-retrieval.md) | Accepted  |
| 0051 | [Cedar as an opt-in decision engine for tool authorization](0051-cedar-as-tool-authorization-engine.md) | Accepted  |
| 0052 | [Bitemporal assistant memory as an opt-in consolidation mode](0052-bitemporal-assistant-memory.md) | Accepted  |
| 0053 | [Attested confidential inference as an optional receipt claim](0053-attested-confidential-inference.md) | Proposed |
| 0054 | [Tool programs with a label on every value](0054-dataflow-tool-programs.md) | Accepted  |
| 0055 | [Approvals signed with a security key](0055-signed-approvals.md) | Accepted  |
| 0056 | [Durable runs: a journal instead of a second run](0056-durable-runs.md) | Accepted  |
| 0057 | [Proof of what a research looked at](0057-research-completeness.md) | Accepted  |
| 0058 | [Plan before data: the `plan` node](0058-plan-before-data.md) | Accepted  |
| 0059 | [Receipts in the IETF's formats](0059-standard-receipts.md) | Accepted  |
| 0060 | [Who approves: an approver rule per tool](0060-approver-rule-per-tool.md) | Accepted |
| 0061 | [Row level security in Search](0061-row-level-security-in-search.md) | Accepted — implemented in migration 12, on by default; recall unchanged and latency measured in BENCHMARKS.md |
| 0062 | [Support period and vulnerability handling](0062-support-period-and-vulnerability-handling.md) | Accepted |
| 0063 | [Secure defaults for 1.0](0063-secure-defaults-for-1-0.md) | Accepted — implemented, production-profile defaults in force |
| 0064 | [Sandbox isolation tiers and a runner sidecar](0064-sandbox-isolation-tiers-and-runner-sidecar.md) | Accepted — implemented, production defaults gvisor / runner / wasm |
| 0065 | [Deployment manifest as the declared config source](0065-deployment-manifest-as-config-source.md) | Accepted  |
| 0066 | [Service compatibility window](0066-service-compatibility-window.md) | Accepted  |
| 0067 | [Symbolic verification of tool policies](0067-symbolic-verification-of-tool-policies.md) | Accepted  |
| 0068 | [Trusted timestamps (RFC 3161) and one log for all evidence](0068-trusted-timestamps-and-one-log.md) | Accepted |
| 0069 | [An AI bill of materials per flow revision](0069-an-ai-bill-of-materials-per-flow-revision.md) | Accepted — implemented |
| 0070 | [Workload identity and sender-constrained transaction tokens](0070-workload-identity-and-sender-constrained-tokens.md) | Accepted — implemented, all opt-in |
| 0071 | [Content credentials for generated images](0071-content-credentials-for-generated-images.md) | Accepted |
| 0072 | [AG-UI: an open event stream for governed agent frontends](0072-ag-ui-event-stream.md) | Accepted — implemented |
| 0073 | [Ingest-time injection classification](0073-ingest-time-injection-classification.md) | Accepted |
| 0074 | [A reference deployment and its evidence pack](0074-a-reference-deployment-and-its-evidence-pack.md) | Proposed |
| 0075 | [Flow templates with typed parameters](0075-flow-templates-with-typed-parameters.md) | Accepted |
| 0076 | [Agent and tool spans after the OpenTelemetry GenAI conventions](0076-agent-and-tool-spans-after-the-opentelemetry-genai-conventions.md) | Accepted |
| 0077 | [Static information-flow verification of flows](0077-static-information-flow-verification-of-flows.md) | Accepted |
| 0078 | [OSCAL export and continuous control monitoring](0078-oscal-export-and-continuous-control-monitoring.md) | Proposed |
| 0079 | [Automatic failure attribution](0079-automatic-failure-attribution.md) | Accepted |
| 0080 | [Hybrid post-quantum signatures for long-lived evidence](0080-hybrid-post-quantum-signatures-for-long-lived-evidence.md) | Accepted |
| 0081 | [Agent receipts after two IETF drafts](0081-agent-receipts-ietf-drafts.md) | Accepted |
| 0082 | [Actions carry their proof](0082-actions-carry-their-proof.md) | Accepted |
| 0083 | [A calibrated error bound for grounded answers](0083-calibrated-grounding-bound.md) | Accepted |
| 0084 | [Adaptive attacks on the structural controls](0084-adaptive-attacks-on-structural-controls.md) | Accepted |
| 0085 | [A budget for agent chains, and a behaviour monitor](0085-agent-chain-budget-and-behaviour-monitor.md) | Accepted |

## Conventions

- Language: English (matches the existing corpus).
- Structure: `# N. Title`, `Date:`, `## Status`, `## Context`, `## Decision`,
  `## Consequences` (see [ADR 0007](0007-reversible-pii-vault-decorator.md)
  as the reference shape).
- An ADR is written when a decision is hard to reverse, surprising without
  context, and the result of a real trade-off. Implementation details that
  any competent contributor would choose do not need an ADR.
