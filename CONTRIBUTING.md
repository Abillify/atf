# Contributing

Contributions are welcome: bug reports, reproductions, documentation fixes, tests, and code.

ATF is source-available under the [Elastic License 2.0](LICENSE.md). Before contributing, each
individual or legal entity must separately execute the versioned
[ATF Contributor Copyright Assignment Agreement 1.0](CONTRIBUTOR_ASSIGNMENT_AGREEMENT.md).
Each commit carries a trailer documenting coverage by that existing Agreement; the trailer does
not execute the Agreement or replace any required legal form. The assignment enables Abillify
Technology GmbH to license accepted Contributions under Elastic-2.0 and other terms, including
commercial and dual- or multi-license terms. See [LICENSING.md](LICENSING.md).

## Before you start

For anything larger than a bug fix, open an issue or a discussion first. ATF has opinionated
boundaries — contract packages, service separation, fail-closed defaults — and a change that
cuts across them is much easier to agree on before it is written than after.

Security issues do **not** belong in a public issue. See [SECURITY.md](SECURITY.md).

## Toolchain

- Bun 1.4.4 (the only package manager and task runner; do not use npm, pnpm, or yarn)
- Node.js 26.15.1 or a later 26.x release
- TypeScript 7.0.2 through the workspace dependency
- Docker with Compose v2 for the local stack

```bash
bun install --frozen-lockfile
```

See [DEVELOPMENT.md](DEVELOPMENT.md) for the day-to-day workflow and per-workspace commands.

## Before you open a pull request

Run the fast gates. One command, no need to remember the list:

```bash
bun run preflight
```

That is `scripts/release-preflight.ts --quick`: the SPDX headers, the product
version, the three generated references, the Markdown links, the lint baseline,
the typecheck and the test suite — the gates that catch what a pull request
usually breaks. It stops at the first failure and prints a summary of every
step. Add `-- --skip <name>` to omit one, e.g. `bun run preflight -- --skip
knip`.

Before a **release**, run the full list instead — it adds the build, the
contract tests, the budget measurement, the public-tree and secret scans, and
with `--container` the Linux supply-chain inventory:

```bash
bun run release:preflight
```

CI runs the full list on every pull request regardless, so `preflight` is a
speed-up for the inner loop, not a way to skip a gate.

<details>
<summary>The individual gates, for reference</summary>

Run the same gates CI runs (the full list with what each one checks is in
[DEVELOPMENT.md](DEVELOPMENT.md#the-gates)):
```bash
bun run verify:public           # no secrets or forbidden paths in the tree
bun run verify:spdx             # tracked TypeScript source carries the project SPDX header
bun run verify:version          # the product version is the same everywhere
bun run supply-chain:check      # third-party notices and SBOM are current
bun run config-reference:check  # docs/CONFIGURATION.md is regenerated
bun run flow-reference:check    # docs/FLOWS.md is regenerated
bun run route-reference:check   # the route table in ARCHITECTURE.md is regenerated
bun run compat-reference:check  # docs/COMPATIBILITY.md is regenerated from the version constants
bun run openapi:check           # docs/openapi/*.json match the servers
bun run check:links
bun run check:workspace-counts
bun run check:raw-fetch
bun run check:jsonb-casts
bun run check:flow-versions     # changed flows raised metadata.version
bun run check:breaking-changes  # **Breaking** CHANGELOG entries have an UPGRADE.md section
bun run coverage:security
bun run knip
bun run lint:baseline           # Biome findings have not grown past the baseline
bun run typecheck
bun run test
bun run test:contracts
bun run build
bun run check:budgets:ci
```

</details>

CI additionally validates the example flows
(`cd apps/runtime && bun run scripts/cli.ts validate ../../deploy/examples/flows/ --require-version`), the Helm
chart, the Outpost and its Rust crates, the Control end-to-end and accessibility tests, secret
scanning, image scanning and CodeQL, and starts the quickstart Compose stack to check the
documented health endpoints.

The lint gate is a **regression** gate, not a zero-findings gate. The tree carries pre-existing
Biome findings recorded in `.biome-baseline.json`; the gate fails only when they grow. Reduce
them and tighten the baseline with `bun run lint:baseline -- --update`; never raise it.

If you changed dependencies or the lockfile, the committed root artifacts must be regenerated
natively on Linux x64 and committed with `bun.lock`. macOS contributors must not overwrite the
Linux reference with a relabeled host inventory; Linux CI performs the byte-for-byte reference
check and also publishes a separate native macOS artifact. The license gate requires complete
text for every dependency, including MIT/ISC/BSD/Apache packages. It accepts package files,
then exact-repository and exact-license monorepo text, then only package-scoped supplemental
rules documented in `licenses/README.md`. Do not add a broad exception. Strong-copyleft and
source-available-competitor licenses remain denied; raise a required exception for review.

New source files need an SPDX header. `bun run spdx` adds it.

## Commits

Conventional Commits, matching the existing history:

```text
feat(graph): add regex-based value extraction to transform nodes
fix(gate): preserve calendar semantics in the PostgreSQL DATE parser
docs(readme): document the quickstart port overrides
```

Every commit must carry the contributor-assignment acceptance trailer:

```text
ATF-Contributor-Assignment-Accepted: 1.0, Full Name <name@example.com>
```

Add it with:

```bash
git commit --trailer "ATF-Contributor-Assignment-Accepted: 1.0, Full Name <name@example.com>"
```

Use your real name and a reachable address. The trailer documents that you are covered by a
separately executed [ATF Contributor Copyright Assignment Agreement
1.0](CONTRIBUTOR_ASSIGNMENT_AGREEMENT.md); it does not execute the Agreement or replace a
signature or other legally required form. Execute either the Individual Agreement or, for
organizational contributions, a Corporate Agreement identifying the legal entity, authorized
representative, and covered contributor identities before contributing. Pull-request CI uses
`git interpret-trailers` to validate the exact versioned trailer on every commit introduced by
the PR; configure that Hygiene check as a required branch-protection status.

The one exception is a version bump committed by Dependabot in its own pull request, limited to
dependency manifests, lockfiles, Dockerfiles and workflow files
([`scripts/check-contributor-trailers.ts`](scripts/check-contributor-trailers.ts)). A commit
anyone else adds to that branch needs the trailer.

### Dependency updates

Dependabot cannot regenerate `THIRD_PARTY_NOTICES.md` and `sbom.cdx.json`, so its pull requests
skip the comparison with the committed inventory. `main` does not: refresh the inventory
([DEVELOPMENT.md](DEVELOPMENT.md)) in the same go as merging an update, or apply several updates
together on one branch. A release needs a green `main`, so it cannot ship a stale inventory.

## Backports and maintenance branches

Support windows — which versions get fixes at all — are in
[SECURITY.md](SECURITY.md) and [ADR 0062](docs/adr/0062-support-period-and-vulnerability-handling.md).
The default fix target is always `main`; a fix ships to customers by upgrading to the newest
release. A `release/X.Y` maintenance branch gets a change only when all of these hold:

- It is a **security fix** (a fix for a report accepted under `SECURITY.md`, or a dependency
  bump closing an exploited or critical finding), or release metadata for the patch release
  itself. Features, refactors and cleanups are never backported, however small.
- The branch is still inside its support window per `SECURITY.md`.
- The change reaches `main` first (or simultaneously), so a maintenance fix can never be the
  only place a fix exists.

Mechanics: cherry-pick from `main` (`git cherry-pick -x <sha>` keeps the original commit
identifiers in the message), open a pull request against `release/X.Y`, and let the same CI
gates run on that branch. Resolve conflicts by re-applying the intent, not by hand-editing
the result blind; if the cherry-pick is not clean and the conflict is not obvious, close the
backport and re-submit a minimal fix for the branch instead. A patch release is tagged from
the maintenance branch like any release (`vX.Y.Z` with the branch's `package.json` version);
the release workflow checks ancestry and green CI against the tagged branch.

## Release notes

The release notes of a version are its own `CHANGELOG.md` section — the release workflow
extracts exactly that section and fails when it is missing or empty. Every version section
therefore starts with a **Compatible with** block stating the mixed-version window this
release operates in (ADR 0066), so an operator reading only the release page can decide
whether a rolling upgrade is safe:

```markdown
## [0.38.0] - 2026-12-22

### Compatible with

This release runs beside ATF services on `0.36.x`–`0.40.x` (same major, at most two
minor versions apart; before 1.0.0 only the same minor). Contract wire versions and
the per-pair verdicts are in [docs/COMPATIBILITY.md](docs/COMPATIBILITY.md), which is
generated from the same constants the runtime peer check (`PEER_HEALTH_URLS`) applies.
Wire changes to a cross-service contract are listed under **Breaking** below and need
an `docs/UPGRADE.md` section.
```

Fill the version range from the window rule at release time — it is derived from the tag,
not copied from the previous release — and mention any deliberate narrowing (a contract
whose accept list dropped a version) explicitly in the block. `bun run compat-reference`
regenerates the matrix the block points at.

## Code expectations

- Keep changes focused. One concern per pull request.
- Add or update tests for changed behavior. Do not lower an existing assertion to make a test
  pass.
- Match the surrounding style rather than introducing a new one. Biome is configured; run it
  through your editor or `bunx biome check`.
- Preserve fail-closed defaults. If a code path can fail open, it needs an explicit,
  documented reason.
- Cross-service messages belong in a versioned contract package under `packages/` with Zod
  validation, exports, tests, and a compatibility test. A service-local wire envelope is
  acceptable only when the protocol genuinely differs; document that distinction so it is not
  mistaken for contract convergence.
- Do not add a network-exposed endpoint without authentication and authorization, or without
  stating explicitly why it is safe unauthenticated.

## Language

English for code, comments, documentation, commit messages, and issues. Some older inline
comments are still in German; translating one you are already touching is welcome, but a
translation-only pull request across many files is not, because it makes history harder to
read for little benefit.

## Test data

Use synthetic fixtures only, with reserved example domains (`example.com`, `example.test`,
`example.invalid`) and RFC 5737 documentation IP ranges. Never add real customer names,
personal data, credentials, real endpoints, production traces, or internal analyses. This is
enforced by `bun run verify:public`, but the check is a safety net, not a substitute for
judgment.

## Third-party and AI-generated material

Do not copy code, prompts, documentation, fixtures, or media into ATF unless its provenance and
license compatibility are documented in the pull request. Preserve all third-party copyright,
attribution, license, and other notices: the Contributor Agreement transfers only rights held by
the Contributor and does not change third-party terms.

Disclose material produced with generative-AI or other automated tools, including relevant tool
and output provenance. Review the applicable terms and output sufficiently to confirm that the
covered rights holder can submit it under the Contributor Agreement. A bot, service account, or
generated contribution must be tied to an individual or corporate rights holder whose separately
executed Agreement covers that contributor identity; a bot cannot accept the Agreement for
itself.

## Review

Maintainers review for correctness, security posture, contract boundaries, and test coverage.
Before merge, they also verify that every contributor identity is covered by a separately
executed Individual or Corporate Agreement 1.0 and that corporate authority and schedule details
are adequate.
Expect questions about failure modes. A pull request that changes defaults, adds a dependency,
or touches authentication, authorization, tenancy, or the compliance path will get a closer
look and may take longer.
