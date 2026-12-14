<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 65. Deployment manifest as the declared config source

Date: 2026-12-15

## Status

Accepted.

## Context

A deployment of ATF is described today by scattering environment variables across
`.env` files, `compose.yaml` `environment:` blocks and Helm `values.yaml`. Each of
those is a valid runtime interface — the services read the environment and nothing
else — but none of them is a *declaration*. There is no single artifact that says
"this deployment is production, multi-tenant, behind a TLS-terminating proxy, with
these two Gates and this identity provider", from which the per-service variables
can be derived. The consequences are the ones every operator knows:

- A quickstart `.env` and a hardened `.env` drift apart, and the drift is only
  found at the incident.
- Consistency rules that span services (the Gate's transaction audience must be an
  entry of the Runtime's audience map; multi-tenancy requires row level security
  in *both* Runtime and Search) are folklore, not checks.
- `atf-doctor` can probe one service at a time against one environment file, so
  "is this whole deployment coherent?" has no command.

The plan for WS-09 introduces `atf.yaml`, a deployment manifest. That raises a
design question the repository has answered differently for flows: is the manifest
a second configuration source the services read at runtime?

## Decision

1. **The manifest is the declared source; the environment stays the runtime
   interface.** No service reads `atf.yaml`. The manifest is compiled by
   `scripts/atf-config.ts render` into exactly the artifacts the services already
   consume today: per-service `.env` files, Gate YAML fragments, Helm `values.yaml`
   fragments, and Compose `environment:` blocks. The services keep one input —
   the environment — and the manifest keeps one job: saying what the deployment
   *is*. A second runtime config source would double the attack surface and make
   precedence questions (manifest vs. env vs. preset) unanswerable.

2. **The generator is deterministic.** The same manifest and the same tool version
   render byte-identical output: keys sorted, no timestamps, no randomness. This
   makes the rendered files diffable in review and lets CI assert
   "rendered output matches the manifest" the same way
   `compat-reference:check` asserts the matrix.

3. **Secrets are references, never values.** The manifest may carry
   `file:/run/secrets/...` or `env:VAR_NAME` references — never a key, token or
   password. Rendering emits the corresponding `NAME_FILE` pointer or variable
   reference, matching the `NAME_FILE` materialisation the Runtime already
   implements (ADR 0040). A manifest is therefore safe to commit; a rendered env
   file is not.

4. **The manifest is parsed by a minimal YAML-subset parser inside
   `packages/deployment-manifest`.** The repository pins its dependency graph
   tightly and the manifest needs only nested maps, scalars and lists of maps —
   not the YAML 1.2 spec. Adding a YAML dependency at the workspace root would
   touch `bun.lock` for every package in the graph; the subset parser keeps the
   dependency story unchanged and its limits are enforced by the schema (an
   unsupported construct fails with a clear error rather than parsing wrongly).

5. **`overrides` is an explicit escape hatch, and it is visible.** A manifest may
   set any per-service variable directly under `overrides`. The renderer honours
   it — an operator under incident pressure must never be blocked by the
   generator — but every overridden variable is listed in the posture report and
   in the header of the rendered file. Overrides are how the manifest earns trust
   instead of becoming another thing to work around.

6. **Validation is structural plus cross-service.** The Zod schema validates the
   shape; a validator layer enforces rules the shape cannot express: multi-tenant
   mode requires row level security in Runtime *and* Search, a production profile
   requires TLS that is not "none", and every Gate's transaction audience must be
   an entry of the Runtime's audience map. `atf-doctor --manifest` renders
   internally and probes every service in one run, so the manifest's promises and
   the deployment's reality meet in one report.

## Consequences

- `docs/CONFIGURATION.md` remains the variable reference; the manifest mapping
  table is code (`scripts/atf-config-mapping.ts`) and a test asserts every
  generated variable exists in the owning service's schema section. The mapping
  cannot silently drift from the schemas.
- The quickstart gains `deploy/examples/atf.yaml`; a test keeps it functionally
  equivalent to `.env.example`.
- `packages/deployment-manifest` becomes the thirteenth shared package; it is a
  shared implementation, not a wire contract — it declares no wire constant.
- Fields owned by other workstreams (peer health probing per ADR 0066, posture
  scoring) are adopted as manifest fields where they already have environment
  variables, without inventing new ones.
