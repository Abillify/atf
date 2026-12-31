# Roadmap

What the project is working toward, without dates. Committed work ships in a release
announced in [CHANGELOG.md](CHANGELOG.md); everything below is intent, not a schedule.
Every item that names an ADR has an accepted decision in [docs/adr/](docs/adr/); what is
open is the implementation.

## Now

- **Road to 1.0.** The release candidate freezes the stability contract
  ([docs/STABILITY.md](docs/STABILITY.md#plan-for-10)); until then minors add no new
  experimental surface without a decision recorded in an ADR. 0.48 adds three preview rows
  (verifiable answer seal, `atf init`, compound splitting at ingest) and closes review
  findings rather than opening new areas.
- **Verifiable answers in every frontend** ([docs/ANSWER-SEAL.md](docs/ANSWER-SEAL.md)): the
  seal ships in Control and as `<atf-answer-seal>`; next is serving the bundle from the
  Runtime so a frontend needs no build step.

- **Experimental features to stable.** The features listed as
  [experimental](docs/STABILITY.md#experimental) — among them trust-proxy mode, the PII
  vault beyond messages, model cascade, LLM query decomposition, the citation index, flow
  service objectives, bench capture and the SharePoint Outpost source — leave that list
  once they have proven themselves in use.
- **Measured numbers.** [docs/BENCHMARKS.md](docs/BENCHMARKS.md) still lacks extraction
  quality on real documents, groundedness of live model answers and a chosen abstention
  gate; these need measurements, not code. Same for the multi-objective optimizer: its
  Pareto selection needs a run on a real flow with a real judge
  ([ADR 0012, amendment](docs/adr/0012-self-optimizing-flow-loop-canary-gated-promotion.md)).
- **Reference deployment**
  ([ADR 0074](docs/adr/0074-a-reference-deployment-and-its-evidence-pack.md)): bring a
  real deployment to the production profile (`atf-doctor` at zero fatal, OIDC, RLS
  operator roles, evidence key, gVisor), turn on RFC-3161 timestamps where they fit, and
  run `bun run reference:pack` with `atf-verify --reference-pack --min-score 90` against
  it. The tooling is in place; the deployment is the open half.
- **Knowledge base in Control**
  ([ADR 0037](docs/adr/0037-knowledge-management-in-control.md)): a read-only view of
  collections, documents and extraction jobs through a Runtime proxy, scoped to one
  tenant and audited.
- **Sandbox containment verified on real gVisor**
  ([ADR 0064](docs/adr/0064-sandbox-isolation-tiers-and-runner-sidecar.md)): the CI job
  `sandbox-gvisor` now installs a pinned `runsc` and runs the gVisor integration test, so
  the tier is exercised in CI; what is left is its first green run on GitHub and
  containment on a production node that registers gVisor. Kata stays out — it needs
  nested virtualisation the runners do not have (ADR 0074 decision 7).

## Next

- **Shared state between replicas.** The Runtime media store behind `show_figure` and the
  scheduled red-team runs are shared through PostgreSQL since 0.48, like the receipts
  transparency log (ADR 0039). What remains per process is listed in
  [docs/UPGRADE.md](docs/UPGRADE.md#not-yet-shared-between-replicas-roadmap).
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
