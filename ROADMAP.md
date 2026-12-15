# Roadmap

What the project is working toward, without dates. Committed work ships in a release
announced in [CHANGELOG.md](CHANGELOG.md); everything below is intent, not a schedule.
Every item that names an ADR has an accepted decision in [docs/adr/](docs/adr/); what is
open is the implementation.

## Now

- **Experimental features to stable.** The features listed as
  [experimental](docs/STABILITY.md#experimental) — among them trust-proxy mode, the PII
  vault beyond messages, model cascade, LLM query decomposition, the citation index, flow
  service objectives, bench capture and the SharePoint Outpost source — leave that list
  once they have proven themselves in use.
- **Measured numbers.** [docs/BENCHMARKS.md](docs/BENCHMARKS.md) still lacks extraction
  quality on real documents, groundedness of live model answers and a chosen abstention
  gate; these need measurements, not code.
- **Knowledge base in Control**
  ([ADR 0037](docs/adr/0037-knowledge-management-in-control.md)): a read-only view of
  collections, documents and extraction jobs through a Runtime proxy, scoped to one
  tenant and audited.

## Next

- **Shared state between replicas.** The remaining single-process behaviours documented
  in [docs/UPGRADE.md](docs/UPGRADE.md#not-yet-shared-between-replicas-roadmap) — above
  all the Runtime media store behind `show_figure` — need shared implementations so
  `REPLICAS > 1` deployments stop routing around them. The receipts transparency log is
  shared already when a database is configured (ADR 0039).
- **Deprovisioning endpoint**
  ([ADR 0042](docs/adr/0042-provisioning-oidc-claims-before-scim.md)): cut off a subject
  at once, end its sessions and bindings, and erase its data only on request. Rights keep
  coming from OIDC claims; there is no SCIM server.
- **Keys as an operation** ([ADR 0040](docs/adr/0040-external-key-management.md), layer 2):
  route the evidence signers through a `KeyProvider` so a KMS or HSM adapter touches one
  module. Secrets from files (`NAME_FILE`, layer 1) are in place.
- **More chat channels** ([ADR 0041](docs/adr/0041-channel-interface-derived-from-rocketchat.md)):
  lift the channel interface out of the Rocket.Chat integration, then Slack, then
  Microsoft Teams.
- **Sandbox isolation verified on real gVisor or Kata infrastructure**
  ([ADR 0064](docs/adr/0064-sandbox-isolation-tiers-and-runner-sidecar.md)): the
  production default is `SANDBOX_ISOLATION=gvisor` and the startup probe refuses a
  missing tier, but containment on a node that actually provides gVisor or Kata has
  not been exercised yet — it needs a CI node or deployment that registers one.

## Later

- **Attested confidential inference**
  ([ADR 0053](docs/adr/0053-attested-confidential-inference.md), Proposed): an optional
  receipt claim carrying a provider's hardware attestation. Design only; needs a named
  provider that offers attestation.
- **Remote key adapters** (AWS KMS, GCP KMS, Azure Key Vault, PKCS#11), one at a time,
  each for a named deployment that needs it.
- **Audio endpoints under ATF governance**: `POST /v1/audio/transcriptions` and
  `POST /v1/audio/speech` as governed companions to the embeddings, image and rerank
  endpoints. Deferred because the payload is binary rather than text: the PII vault
  tokenizes text, so audio needs a decided boundary for what ATF inspects and what it
  only relays, attests and bills. No `/v1/audio/*` route is registered today.
- **Document content in Control** behind a stricter permission than the metadata view.
