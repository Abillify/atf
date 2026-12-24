<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 63. Secure defaults for 1.0

Date: 2026-12-13

## Status

Accepted (2026-12-15). Implemented: the production-profile defaults below are in
force.

After 0.42 the shared-secret variant was removed in every profile, before the 1.0.0
planned here; see [UPGRADE.md](../UPGRADE.md#upgrading-to-043-the-deprecated-options-are-removed).

## Context

Several configuration defaults still carry values that were chosen for historical
reasons and are unsafe as production defaults: transaction tokens fall back to
the symmetric algorithm HS256, Gate approval tokens are HMAC-signed unless an
Ed25519 signing key is configured, memory capture on tainted executions defaults
to `allow`, and the taint controls default to their weakest mode. After 1.0.0
every one of these would be a major-version break to change, so the change has
to happen before 1.0 — in 0.38, the last minor before the freeze.

The inventory below was produced by auditing every security-relevant default in
the four service schemas (`apps/runtime/src/config/schema.ts`,
`apps/gate/src/config/schema.ts`, `apps/search/src/config.ts`,
`apps/extract/src/config.ts`) against the production-readiness gates. It lists
only defaults a security reviewer would question; the remaining defaults are
either already fail-closed (`SECURE_DEFAULTS` in the Runtime, the Gate metrics
and SSRF defaults) or not security-relevant.

Two constraints shape the schedule:

- **No warning-only release.** A release that merely warns about an unsafe
  production default defers the break to 1.0, where it lands together with
  everything else the freeze forces. Operators would get one confusing upgrade
  instead of two planned ones. So the production-profile fatals land directly
  in 0.38; development, staging and test keep warnings.
- **The break must be visible before the upgrade.** `atf-doctor` runs the same
  checks against an env file without starting the service, so an operator sees
  every 0.38 fatal while still running 0.37.

## Decision

### Inventory

| Variable / option | Service | Current default | Risk | New default / gate | Breaking |
| --- | --- | --- | --- | --- | --- |
| `TRANSACTION_SIGNING_ALG` | Runtime | implicit `HS256` whenever `AGENT_TRANSACTION_SECRET` is set; `algOf()` returns `HS256` when `alg` is unset | Symmetric secret is shared with every verifier; any holder can mint tokens; no key rotation without secret distribution | `EdDSA` when `TRANSACTION_SIGNING_KEY` is set and the alg is empty; HS256 is **fatal in production** from 0.38, warning elsewhere | Yes (production) |
| `approval.secret` vs `approval.signingKey` | Gate | HMAC with `approval.secret` unless an Ed25519 `signingKey` is configured | Same symmetric-minting risk as HS256 transaction tokens | Missing `approval.signingKey` while approval rules exist is **fatal in production** from 0.38, warning in staging; HMAC verification stays available while `secret` is set so in-flight approvals survive the switch | Yes (production) |
| `MEMORY_CAPTURE_ON_TAINT` | Runtime | `allow` | A prompt-injected execution can write attacker-controlled content into long-term memory, poisoning later sessions | Global default `skip`; `allow` remains explicitly settable | Yes (behavior) |
| `TAINT_MODE` | Runtime | `on-finding` | Taint is only tracked once an injection finding exists; everything before the first finding flows untracked | Production profile: `on-untrusted-source` | Yes (production) |
| `TAINT_AGENT_HARNESS` | Runtime | `off` | The agent loop runs without the taint-aware harness even in production | Production profile: `on` | Yes (production) |
| `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL` | Runtime | unset; already effectively on in production (`?? appEnv === "production"` at the consumer) | None in production | No change; the implicit production behavior is documented | No |
| `APPROVAL_LINK_CONFIRM` | Runtime | `true` | — | No change (verified) | No |
| `AUDIT_PSEUDONYM_PEPPER` | Runtime | unset; production warning | Without a pepper, audit pseudonyms are predictable for anyone who knows the input space | **Stays a warning** — see rationale below | No |
| `webhook auth.type` | Gate | `none` | Unsigned webhook deliveries are forgeable | No schema change; the production gate already rejects enabled webhook tools without HMAC + secret + replay protection | No |
| `monitoring.tenantScope` / `includeToolContent` | Gate | `session` / `false` | — | No change (verified safe) | No |
| `defaultEffect` (approval ruleset) | Gate | `allow` | Tools not covered by a rule execute without approval | No change in 0.38: flipping this changes the authorization model, not just a default; it needs its own design (tracked outside this ADR) | No |
| `TRANSACTION_ENFORCEMENT` | Search | `off` | Transaction tokens optional | No schema change; production gate already fatals unless `required` | No |
| `documentAclDefault` | Search | `allow` | Documents readable without an ACL entry | No schema change; the production gate warns unless `deny` (deliberate deployment decision, `apps/search/src/prod-gate.ts`) | No |

### Schedule

- 0.38: the two production fatals (HS256 transaction tokens, HMAC approval
  tokens) and the three default flips (`MEMORY_CAPTURE_ON_TAINT`, `TAINT_MODE`,
  `TAINT_AGENT_HARNESS`) land together. No warning-only intermediate release.
- Outside production (development, staging, test) the unsafe values keep
  working with a startup warning; HS256/HMAC outside production are documented
  as deprecated with removal at 1.0.0.
- `docs/UPGRADE.md` gets a "0.37 → 0.38: secure defaults" section at the top,
  and for HS256/HMAC it states explicitly that **no value restores the old
  behavior in production** — the only escape is running the service with the
  staging profile, which is time-boxed by the 1.0 freeze and not a supportable
  production posture.

### Rationale: `AUDIT_PSEUDONYM_PEPPER` stays a warning

Fatal would be consistent with the schedule above, but it does not improve security the way
the two algorithm fatals do. A pepper set after the fact changes every existing
pseudonym — past audit rows were derived without it and stay weak regardless.
The fatal would therefore block the upgrade of every deployment that has not
yet set a pepper, without retiring any weak pseudonym; the operator has to set
the pepper and accept re-pseudonymization either way. The warning plus the
production-readiness report keeps the gap visible; the rotation runbook covers
setting it. This is a deliberate, recorded exception, not an oversight.

## Consequences

- Operators of production deployments must configure `TRANSACTION_SIGNING_KEY`
  (or `TRANSACTION_SIGNING_KEY_FILE`) and `MCPGATE_APPROVAL_SIGNING_KEY` (or
  `..._FILE`) before upgrading to 0.38; `atf-doctor` and the step-by-step
  sections in `docs/UPGRADE.md` describe the migration, and
  `apps/runtime/scripts/cli.ts keys generate --purpose transaction` produces
  the Runtime key.
- Verifiers (Gate, Search) must accept EdDSA transaction tokens via the Runtime
  JWKS before the Runtime switches; both accept HS256 and asymmetric algorithms
  simultaneously, so the migration runs verifier-first without downtime.
- Tainted executions stop writing to memory by default; flows that relied on
  capture-during-taint must set `MEMORY_CAPTURE_ON_TAINT=allow` explicitly and
  own the poisoning risk.
- The env-defaults snapshot fixture changes with the flipped defaults; the
  snapshot test intentionally refuses silent changes, so the fixture edit is
  part of each default-flip commit.
- After 1.0 the same audit becomes a major-version exercise; the inventory
  table is the baseline for the next one.
