<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Deprecations

Every option, field and header that still works but is scheduled for removal.
Everything on this list is removed in **1.0.0**, so a deployment that stops
using these names before then needs no change at 1.0.0. The
[stability contract](STABILITY.md) describes how deprecations work from 1.0.0
on.

| Item | Kind | Replacement | Deprecated since | Removed in |
| --- | --- | --- | --- | --- |
| `PROFILE` (Runtime) | env | `ATF_PRESET` (same values) | 0.19.0 | 1.0.0 |
| `API_SERVICE_TENANT_ID` (Search) | env | `DEFAULT_TENANT_ID` | before 0.20.0 | 1.0.0 |
| `API_OIDC_DEFAULT_TENANT_ID` (Search) | env | `DEFAULT_TENANT_ID` | before 0.20.0 | 1.0.0 |
| `AUTHORIZATION_ENABLED` (Gate) | env | `AUTHZ_ENABLED` | before 0.20.0 | 1.0.0 |
| `TENANT_ISOLATION_DEFAULT_TENANT_ID` (Gate) | env | `DEFAULT_TENANT_ID` | before 0.20.0 | 1.0.0 |
| `auth.oauth.allowAnyIssuer`, `auth.oauth.additionalIssuers[].allowAnyIssuer` | gate config | None; the option has no effect, the issuer is always required and pinned. Remove it. | before 0.20.0 | 1.0.0 |
| `auth.oauth.allowAnyAudience`, `auth.oauth.additionalIssuers[].allowAnyAudience` | gate config | None; the option has no effect, the audience is always required. Remove it. | before 0.20.0 | 1.0.0 |
| `server.forwardBearerToken` on `tools[]` and `mcpServers[]` | gate config | `server.tokenExchange` (RFC 8693 token exchange) | 0.15.0 | 1.0.0 |
| The pre-1.0 German spelling of the `X-Tenant-Id` request header (assistant routes, see `apps/runtime/src/routes/assistant-caller.ts`) | API | `X-Tenant-Id` | 0.1.0 | 1.0.0 |
| Implicit default `clientClientdocs` of `ragProfiles.authoritativeTagField` | flow field | Set `authoritativeTagField` explicitly in the flow | 0.1.0 | 1.0.0 |
| `TRANSACTION_SIGNING_ALG=HS256` (Runtime) | env value | `EdDSA` with `TRANSACTION_SIGNING_KEY[_FILE]`; verifiers use `/.well-known/atf-transaction-jwks.json` | 0.38.0 | **1.0.0; in the production profile already removed in 0.38.0** (startup is fatal, no value restores it — [UPGRADE.md](UPGRADE.md#037-038-secure-defaults-action-required-before-upgrading)) |
| HMAC approval tokens without `approval.signingKey` (Gate) | gate config | `MCPGATE_APPROVAL_SIGNING_KEY[_FILE]` (Ed25519); verifiers use `/.well-known/atf-approval-jwks.json` | 0.38.0 | **1.0.0; in the production profile already removed in 0.38.0** (startup is fatal with approval rules present, no value restores it — [UPGRADE.md](UPGRADE.md#gate-approval-tokens-hmac-without-a-signing-key-is-fatal-in-production)) |

"Before 0.20.0" means the release that deprecated the item was not recorded;
the item is documented as deprecated in 0.20.0.

## How you are told

Each deprecated environment variable and Gate option logs a warning at startup
when it is set, in the form `<NAME> is deprecated and will be removed in 1.0.0;
use <REPLACEMENT>` (some older messages word this differently):

- Runtime: `PROFILE` logs a deprecation warning.
- Search: `API_SERVICE_TENANT_ID` and `API_OIDC_DEFAULT_TENANT_ID`.
- Gate: `AUTHORIZATION_ENABLED` and `TENANT_ISOLATION_DEFAULT_TENANT_ID` at
  startup; `allowAnyIssuer`, `allowAnyAudience` and `forwardBearerToken`
  through the production-readiness gate at startup, and `forwardBearerToken`
  once more per tool on its first forwarded call.

Two items are only seen per request, so they warn where they are used:
- The old tenant header spelling logs one warning per Runtime process on its
  first use.
- The implicit `clientClientdocs` default adds the diagnostic
  `deprecated_authoritative_tag_field_default` to the node in the debug trace
  whenever a `parallel` node actually relies on it.

The two symmetric-token rows above are the exception to "removed in 1.0.0":
the production profile stopped accepting them in 0.38.0 itself (ADR 0063, D-02),
so their deprecation window only covers development, staging and test, where
HS256 transaction tokens and HMAC approval tokens still work with a startup
warning until 1.0.0.

## Not on this list

Source-level `@deprecated` markers on internal TypeScript names are not
operator-facing and carry no promise; they are removed when unused.
