<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 66. Service compatibility window

Date: 2026-12-14

## Status

Accepted.

## Context

ATF ships as several services that are deployed independently and upgraded one at
a time: Runtime, Search, Gate, Extract and Control. In a real deployment they are
not the same version. The case that motivated this ADR: a Runtime at 0.37 talking
to a Gate, Search and Extract still at 0.35, because the operator updates the
service that carries the fix first and rolls the rest out over the following days.

Mixed versions are therefore normal, and "deploy everything at once" is not an
answer an operator can execute. What is missing is a statement of *how much* skew
is normal, so that both sides can act on it:

- An operator who sees a Runtime and a Gate two minors apart needs to know whether
  that is a supported state or an accident.
- A service that talks to a peer whose wire format it cannot speak needs to say so
  before the first request fails, not in a 500 on the first real call.

Two version axes exist and they must not be conflated:

1. **The product version** (`0.37.0`) — the version every service in the release
   is cut at, the version `SECURITY.md` supports, and the version an operator
   sees in image tags. Today no service reports it on a health endpoint, so a
   running deployment cannot be inspected for skew at all.
2. **The contract wire version** (`packages/*-contract`) — the version of a
   cross-service message. These packages version independently of releases, which
   is stated at the top of `CHANGELOG.md`: a breaking change to a cross-service
   message is a major bump *there*, and that is what actually breaks a mixed
   deployment. A Runtime at 0.37 and a Search at 0.35 are fine as long as both
   speak `atf-extract/2.x`; they are broken the moment one side requires major 3.

`packages/identity-contract` already carries an explicit accept list
(`SUPPORTED_IDENTITY_PRINCIPAL_CONTRACT_VERSIONS`), and
`packages/extract-contract` already gates on major with `isCompatibleContract`
(same major = compatible, minors are additive). So the contract axis has a
compatibility rule; the product axis has none.

## Decision

1. **The compatibility window is two minor versions.** Two services of the same
   release train are supported while they share a major version and differ by at
   most two minors. Before 1.0.0 the window is narrower: only the *same* minor is
   supported, because pre-1.0 minors are where breaking changes actually land
   (`CHANGELOG.md` marks them `**Breaking**`) and there is no compatibility
   promise to keep them inside. The motivating case above — a Runtime at 0.37
   beside peers at 0.35 — is therefore outside the window today: it produces
   the warning described below, and it keeps working as long as the contracts
   of decision 2 are compatible.

   The window is a *support* statement, not a runtime error: a peer outside the
   window produces a warning and a posture finding, never a refused request.
   Refusing on version numbers alone would turn a working deployment into a broken
   one — the version is a proxy for compatibility, the contract is the fact.

2. **The contract packages are the hard boundary.** A shared contract whose major
   version the peer cannot speak is a real incompatibility. That is the one case
   that flips readiness: a replica that cannot speak the wire format of a peer it
   depends on should not stay in the load balancer.

   The rule per contract is the one the package already implements: same major is
   compatible (minors are additive by the rule stated in
   `packages/extract-contract/src/version.ts`), a different major is compatible
   only when the consumer names it in an explicit accept list. `identity-contract`
   and `extract-contract` have such a list today (`extract-contract` accepts
   `atf-extract/1.x` next to its current major 2, see decision 7); every
   contract that wants to support two majors at once must add one, so the
   exception is a reviewed artifact rather than a guess. The accept list is
   published on the health endpoint (decision 3), so the Runtime's peer check
   (decision 4) applies the same tolerance the consumer applies when parsing.

3. **Every service reports both versions on its health endpoint.** `GET /health`
   (Runtime, Search, Extract) and `GET /healthz` (Gate) carry the following
   (Control is left out for now; see Open):

   - `version` — the product version, read from the service's own
     `package.json`, so it cannot drift from the release it was cut at;
   - `contracts` — the wire versions of the contracts this instance speaks, as
     `{ name, version, accepted? }`. `accepted` is present only where the package
     declares an accept list, and it is the consumer-side statement of what this
     instance tolerates from a peer.

   These endpoints are already unauthenticated, which is why the fields are
   version identifiers only: no configuration, no hostnames, no counts that would
   make an open probe an information leak.

4. **The Runtime checks its peers.** The Runtime is the only service that talks to
   all the others, so it is the one place where the whole picture exists. It
   resolves each configured peer's health endpoint at startup and then on an
   interval, and reports what it finds:

   - **outside the window** → a warning log (once per peer and state change, not
     per poll) and the posture check `peer_versions` at `warn`;
   - **contract incompatible** → the posture check at `fail` *and*
     `GET /health/ready` reports `peer_versions: unavailable`, which makes the
     replica `not_ready`. Every Runtime replica sees the same peer, so all of
     them leave the load balancer together — deliberately, because a Runtime
     that cannot read its peer would answer with errors anyway. The operational
     consequence: a contract major bump is always rolled out expand-and-contract
     (the consumer first learns to accept the new major through its accept
     list, then the producer switches), never as a hard cutover on one peer;
   - **unreachable** → `warn`, never readiness. A peer that is down for a restart
     must not pull the Runtime out of rotation as well — that is the same reasoning
     Extract already applies to Search on its own `/health`.

   Peers are configured by URL (`PEER_HEALTH_URLS`), not discovered. A deployment
   that wires its services through MCP server entries has those URLs already; the
   check reads them from the operator's configuration rather than inventing a
   discovery mechanism that would have to solve authentication all over again.

5. **The matrix is generated, not written.** `docs/COMPATIBILITY.md` is generated
   by `scripts/generate-compat-matrix.ts` from the contract packages' own
   constants — the same source of truth the runtime gate uses — and CI fails when
   it is stale (`compat-reference:check`). A hand-written compatibility table is
   wrong within one release, and a wrong compatibility table is worse than none.

6. **Every release states its window.** The release notes for a version carry a
   `Compatible with` line naming the versions this release is supported against.
   The release notes are the version's own `CHANGELOG.md` section, so the line
   lives there; `CONTRIBUTING.md` carries the template.

7. **Independent release trains are outside the window.** `apps/outpost`,
   `packages/outpost-core` and `apps/outpost-desktop` version on their own train
   (0.1.x) and are never cut at the product version. The minor window does not
   apply to them; for them the contract boundary of decision 2 is the whole rule,
   which is also why `extract-contract` keeps v1 readable alongside v2.

## Consequences

**Positive**

- Skew becomes observable: `curl /health` on any service answers the question an
  operator actually has, and the Runtime's posture report answers it for the whole
  deployment in one call.
- The only failure that is actually fatal is fatal early — a contract the peer
  cannot speak shows up in readiness instead of as a 500 on the first request.
- The matrix cannot drift, because it is generated from the constants that decide
  compatibility at runtime.

**Negative**

- The Runtime now performs outbound probes on an interval. They are bounded by a
  timeout, unref'd so they never hold the process open, and go only to operator-
  configured URLs — but they are new periodic traffic, and in a deployment with
  the egress guard active the peer hosts must be allowed like every other
  destination.
- `version` on an unauthenticated endpoint is a small information disclosure. It
  is the product version and nothing else, which is the same information the
  public release feed and the image tags carry; the trade is made deliberately.
- Two version numbers per service (product version and, for Extract, the API
  version it has advertised on `/v1/whoami` for Outpost) now appear in one response.
  They mean different things and are named differently (`version` vs
  `service.version`) rather than one being quietly overwritten.
- A contract-major incompatibility takes every Runtime replica out of rotation
  at once (decision 4). That is the intended fail-closed behaviour, and it is
  why a major bump must go through the accept list rather than a cutover.
- The window is a promise that has to be kept: a breaking change that lands in
  minor N and is needed by minor N+2 breaks decision 1 for the services that
  cannot skip a minor. That is the same gate ADR 0062 already applies to
  `**Breaking**` entries — an upgrade path must exist — and the matrix is where a
  narrowing window becomes visible.

**Open**

- Whether Control (Next.js, no health endpoint of its own today) should report
  `version` too. It has no peer to check and the dashboard reads the Runtime's
  readiness, so it is left out for now.
