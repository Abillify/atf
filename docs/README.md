# Documentation

## Start here

| Document | Read it when |
| --- | --- |
| [../README.md](../README.md) | You want to know what ATF is and get it running |
| [../ARCHITECTURE.md](../ARCHITECTURE.md) | You need the applications, contracts, and request path |
| [CAPABILITIES.md](CAPABILITIES.md) | You want to know whether ATF does a specific thing |
| [CONFIGURATION.md](CONFIGURATION.md) | You are configuring a deployment. Generated from the schemas |
| [CONFIGURATION-ESSENTIALS.md](CONFIGURATION-ESSENTIALS.md) | The variables a first production deployment needs per service |
| [DEPLOYMENT-MANIFEST.md](DEPLOYMENT-MANIFEST.md) | You describe a deployment as one `atf.yaml` and generate the service environments |
| [FLOWS.md](FLOWS.md) | You are writing or changing a flow. Generated from the flow schema and node type catalog |
| [tutorials/first-assistant.md](tutorials/first-assistant.md) | You are building your first assistant end to end: your own document retrieved, a tool call held for approval, a signed receipt for the run |
| [FLOW-COOKBOOK.md](FLOW-COOKBOOK.md) | You know the fields and want the patterns: which settings belong together and what each one prevents |
| [../DEVELOPMENT.md](../DEVELOPMENT.md) | You are about to change code |
| [../DEPLOYMENT.md](../DEPLOYMENT.md) | You are deploying to production |
| [../CONTRIBUTING.md](../CONTRIBUTING.md) | You are opening a pull request |
| [../SUPPORT.md](../SUPPORT.md) | You need help or want to know where a question belongs |
| [../ROADMAP.md](../ROADMAP.md) | You want to know where the project is going |
| [../GOVERNANCE.md](../GOVERNANCE.md) | You want to know who decides and how |
| [../SECURITY.md](../SECURITY.md) | You found a vulnerability |
| [../LICENSING.md](../LICENSING.md) | You need to know what you may do with ATF |

## Per application

| Application | README |
| --- | --- |
| Runtime | [../apps/runtime/README.md](../apps/runtime/README.md) |
| Control | [../apps/control/README.md](../apps/control/README.md) |
| Search | [../apps/search/README.md](../apps/search/README.md) |
| Gate | [../apps/gate/README.md](../apps/gate/README.md) |
| Extract | [../apps/extract/README.md](../apps/extract/README.md) |
| Outpost (Docker) | [../apps/outpost/README.md](../apps/outpost/README.md) |
| Outpost Desktop | [../apps/outpost-desktop/README.md](../apps/outpost-desktop/README.md) |
| Outpost core | [../packages/outpost-core/README.md](../packages/outpost-core/README.md) |

Contract packages: [identity](../packages/identity-contract/README.md),
[transaction](../packages/transaction-contract/README.md),
[evidence](../packages/evidence-contract/README.md),
[erasure](../packages/erasure-contract/README.md),
[extract](../packages/extract-contract/README.md),
[schema compatibility](../packages/schema-compatibility/README.md),
[agent receipts](../packages/agent-receipts/README.md), and
[contract adapter](../packages/contract-adapter/README.md).

Shared implementation packages: [canonical JSON](../packages/canonical-json/README.md),
[MCP 2026](../packages/mcp-2026/README.md), [security kit](../packages/security-kit/README.md), and
[observability](../packages/observability/README.md).

## Reference

| Document | Contents |
| --- | --- |
| [CAPABILITIES.md](CAPABILITIES.md) | Every capability and the settings that govern it |
| [CONFIGURATION.md](CONFIGURATION.md) | All environment variables per service. **Generated** — run `bun run config-reference` |
| [CONFIGURATION-ESSENTIALS.md](CONFIGURATION-ESSENTIALS.md) | The short list per service for a first production deployment |
| [FLOWS.md](FLOWS.md) | Every flow field, node type and setting, placeholder, condition operator, variable reference and calculation function. **Generated** — run `bun run flow-reference` |
| [FLOW-COOKBOOK.md](FLOW-COOKBOOK.md) | Thirteen flow patterns, each a complete validated file under `deploy/examples/flows/cookbook/`, with the failure mode it prevents |
| [UI-STYLE-GUIDE.md](UI-STYLE-GUIDE.md) | Control UI conventions and accessibility expectations |
| [DEPRECATIONS.md](DEPRECATIONS.md) | Every deprecated option, field and header, with its replacement and removal version |
| [COMPATIBILITY.md](COMPATIBILITY.md) | Generated matrix of which service versions and contract versions work together |
| [ANSWER-SEAL.md](ANSWER-SEAL.md) | Verifiable answers: the browser-checked receipt seal for Control and any chat frontend |
| [STABILITY.md](STABILITY.md) | What is covered by semantic versioning from 1.0.0 and which features stay experimental |
| [METRICS-AND-RETENTION.md](METRICS-AND-RETENTION.md) | Every exported metric with suggested alerts, and every retention location with its setting |
| [BENCHMARKS.md](BENCHMARKS.md) | Measured retrieval, extraction and groundedness numbers, each with the raw report file committed under `benchmarks/` next to it |
| [operations-and-retrieval.md](operations-and-retrieval.md) | Search operational behavior and retrieval tuning |
| [TRUST-PROXY.md](TRUST-PROXY.md) | Putting ATF in front of existing AI clients: `PROXY_MODELS`, `/v1/messages`, the preset, the Gate as MCP front door |
| [AG-UI.md](AG-UI.md) | The AG-UI 1.0 event stream (`POST /v1/ag-ui`): event mapping, approval interrupts, observation-only resume, replay |
| [OPERATIONS-TCO.md](OPERATIONS-TCO.md) | Sizing and budgeting: minimum/HA topology, resource needs, cost drivers (VLM per page, embeddings, reranker) |
| [document-intelligence-v2-migration.md](document-intelligence-v2-migration.md) | Moving a deployment onto the Document Intelligence v2 ingestion path |
| [router-result-interpretation.md](router-result-interpretation.md) | Configuring Gate's optional second-pass result interpretation |
| [MCP-2026-CONTEXT-LAYER.md](MCP-2026-CONTEXT-LAYER.md) | MCP context-layer design |
| [../deploy/examples/flows/README.md](../deploy/examples/flows/README.md) | Example flows, ordered by what they add |
| [tutorials/first-assistant.md](tutorials/first-assistant.md) | Step-by-step walkthrough of one flow end to end, with the commands and the output they produced |
| [../licenses/README.md](../licenses/README.md) | Why some third-party license texts are vendored here |
| [IMAGE-LICENSES.md](IMAGE-LICENSES.md) | Base images and OS-package licenses (poppler, LibreOffice) in the shipped container images, and the per-image license SBOMs |
| [UPGRADE.md](UPGRADE.md) | Upgrading a deployment from 0.3 to the current version, milestone by milestone |
| [THREAT-MODEL.md](THREAT-MODEL.md) | STRIDE threat model per service, including Outpost Desktop and the updater |
| [EU-AI-ACT.md](EU-AI-ACT.md) | EU AI Act: roles, high-risk check, Art. 9–15/26/50 mapped to ATF controls, gaps |
| [compliance/README.md](compliance/README.md) | Draft mappings of ATF controls onto ISO/IEC 42001, NIS2, DORA and BSI C5. Not legal advice; every clause reference is `TODO(human)` |
| [DSFA-VORLAGE.md](DSFA-VORLAGE.md) | DPIA (German "DSFA") template, Art. 35 GDPR, with ATF-specific pre-fills |
| [VVT-VORLAGE.md](VVT-VORLAGE.md) | Record of processing activities (RoPA, German "VVT") template, Art. 30 GDPR |
| [runbooks/backup-restore.md](runbooks/backup-restore.md) | Backing up and restoring every store, in dependency order |
| [runbooks/key-rotation.md](runbooks/key-rotation.md) | Rotating PII-vault, OIDC, BYOK and audit-anchor keys |
| [runbooks/incident.md](runbooks/incident.md) | Security incident handling: first 15 minutes, evidence, close-out |
| [runbooks/scaling.md](runbooks/scaling.md) | Per-service sizing, queue-depth scaling, anti-patterns |
| [runbooks/redis-outage.md](runbooks/redis-outage.md) | Per-service behaviour, alerting and recovery during a Redis outage |
| [runbooks/transaction-token-rotation.md](runbooks/transaction-token-rotation.md) | Sequenced transaction-token rotation across Runtime, Gate and Search |
| [runbooks/evidence-pq-key.md](runbooks/evidence-pq-key.md) | Generating, verifying and rotating the post-quantum evidence key `EVIDENCE_PQ_SIGNING_KEY` (ADR 0080) |
| [runbooks/approval-token-rotation.md](runbooks/approval-token-rotation.md) | Gate approval-token HMAC→EdDSA migration and signing-key rotation (ADR-0045) |
| [runbooks/workload-identity.md](runbooks/workload-identity.md) | SPIFFE/mTLS trust domain, SVID and CA rotation, sender-bound tokens, failure modes (ADR-0070) |
| [runbooks/running-your-own-tsa.md](runbooks/running-your-own-tsa.md) | Operating a self-run RFC 3161 TSA (OpenSSL `ts`) and what it does — and does not — prove (ADR 0068) |
| [runbooks/c2pa-certificates.md](runbooks/c2pa-certificates.md) | Key pair and X.509 certificate for C2PA Content Credentials on generated images (ADR 0071) |
| [runbooks/citation-impact.md](runbooks/citation-impact.md) | Finding answers whose cited chunks moved or disappeared after a re-ingest |
| [runbooks/vulnerability-reporting.md](runbooks/vulnerability-reporting.md) | Statutory vulnerability and incident reporting deadlines under CRA Article 14 |
| [runbooks/reference-measurements.md](runbooks/reference-measurements.md) | Measuring each "Not measured" row of `BENCHMARKS.md`: command, duration, output path, anonymisation (ADR 0074) |

## Architecture decisions

[`adr/`](adr/) holds 48 records. They document the reasoning and the trade-offs, which is
usually more useful than the current code when you are deciding whether to change something.
The full index with statuses is [`adr/README.md`](adr/README.md).

- [`adr/`](adr/) — Runtime, Control, and platform decisions (0001–0044)
- [`adr/search/`](adr/search/) — Search decisions
- [`adr/gate/`](adr/gate/) — Gate decisions

Numbering is per directory, carried over from the predecessor repositories, so an identifier can
repeat across subdirectories. Cite them as `adr/0009`, `adr/search/0001`, `adr/gate/0002`.

Frequently referenced:

| ADR | Subject |
| --- | --- |
| [0002](adr/0002-optional-dependencies-graceful-degradation.md) | Why every optional dependency has a defined fallback, and what each costs |
| [0005](adr/0005-tenant-data-isolation.md) | Tenant isolation and row-level security |
| [0007](adr/0007-reversible-pii-vault-decorator.md) | The reversible PII vault |
| [0008](adr/0008-autopilot-governance-human-approval-and-drift-guard.md) | Approval gating and the drift guard |
| [0009](adr/0009-compliance-policy-as-code-and-evidentiary-dossier.md) | Policy as code and the compliance dossier |
| [0011](adr/0011-declarative-tool-authorization-policy.md) | Declarative, fail-closed tool authorization |
| [0020](adr/0020-verifiable-evidence-bundle.md) | Verifiable evidence bundles |
| [search/0001](adr/search/0001-verified-identity-is-authoritative.md) | Why the verified identity is never taken from a request field |
| [gate/0001](adr/gate/0001-production-readiness-gate-and-hardened-defaults.md) | Hardened defaults and the readiness gate |

## Historical documents

ADRs and the Gate changelogs were migrated from predecessor repositories. Their decisions and
reasoning still hold, but a version statement inside one describes that document's point in
time unless it is marked current.

Repository paths inside migrated documents predate the monorepo layout:

| Historical path | Current path |
| --- | --- |
| `aiperator/src/` | `apps/runtime/src/` |
| `aiperator/frontend/` or `frontend/` | `apps/control/` |
| `vectorsearch/src/` | `apps/search/src/` |
| `mcpgate/src/` | `apps/gate/src/` |

Historical Gate change record: [CHANGELOG-gate.md](CHANGELOG-gate.md). Current router
result-interpretation configuration is in
[router-result-interpretation.md](router-result-interpretation.md).

Changelog entries older than `0.19.0` — every release from `0.1.0` to `0.18.1` —
are in [changelog/0.x-archive.md](changelog/0.x-archive.md). Current entries are
in [CHANGELOG.md](../CHANGELOG.md).

## Generated documents

These documents are generated and must not be edited by hand. CI fails when they are stale.

| Document | Generator | Source |
| --- | --- | --- |
| [CONFIGURATION.md](CONFIGURATION.md) | `bun run config-reference` | Runtime's Zod env schema, Search's `Config` interface, and a scan of every service's source for raw environment reads |
| [FLOWS.md](FLOWS.md) and [`apps/runtime/schemas/flow.schema.json`](../apps/runtime/schemas/flow.schema.json) | `bun run flow-reference` | The flow schema and the node-type catalog |
| The route table in [ARCHITECTURE.md](../ARCHITECTURE.md) | `bun run route-reference` | The Runtime route registrations |
| [`openapi/*.json`](openapi/) | `bun run openapi:update` | The OpenAPI documents of the services (the baselines the compatibility check compares against) |
| [../THIRD_PARTY_NOTICES.md](../THIRD_PARTY_NOTICES.md) and [../sbom.cdx.json](../sbom.cdx.json) | `bun run supply-chain` | The installed dependency tree; the authoritative run is the linux/amd64 container run described in [DEVELOPMENT.md](../DEVELOPMENT.md) |

## A note on missing paths

Environment-specific and customer-related operations documents are deliberately not in this
repository. A relative link here that does not resolve is documentation drift — please report it
as a bug rather than assuming there is an unpublished artifact behind it.
