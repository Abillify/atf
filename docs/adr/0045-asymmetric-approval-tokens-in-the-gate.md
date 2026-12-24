<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 45. Asymmetric approval tokens in the Gate

Date: 2026-12-05

## Status

Accepted. Extends [ADR-0035](0035-asymmetric-transaction-tokens-audience-per-service.md)
from the transaction envelope to the Gate's own one-shot approval tokens.
Does not change the token payload or the approval protocol.

After 0.42 the shared-secret variant was removed in every profile, before the 1.0.0
planned here; see [UPGRADE.md](../UPGRADE.md#upgrading-to-043-the-deprecated-options-are-removed).

## Context

An approved MCP request is spent as a one-shot approval token: the resolver
gets it from `io.modelcontextprotocol/approvals/resolve`, the requester repeats
the tool call with it in `_meta["io.modelcontextprotocol/approvalToken"]`, and
the Gate verifies it against the same machinery that minted it. The token is an
HMAC over its base64url payload, keyed by `approval.secret` /
`MCPGATE_APPROVAL_SECRET` — the exact flaw ADR-0035 called out for transaction
tokens, one layer down: **every party that can verify an approval token can
mint one.** Whoever holds the secret can produce a token that binds any
subject, tool and argument fingerprint, and the redeemed-JTI store will happily
accept it because it never saw that `jti` before.

The transaction-token migration does not cover this: transaction tokens
authenticate the *caller* of a Gate call; approval tokens are a *capability
issued by the Gate itself*. A deployment can verify transactions with public
keys and still hold the shared approval secret everywhere the Gate config
travels (config management, backups, sidecars reading `MCPGATE_APPROVAL_SECRET`).

## Decision

1. **An optional Ed25519 signing key.** New Gate config
   `policies.approval.signingKey` (PKCS#8 PEM) or
   `MCPGATE_APPROVAL_SIGNING_KEY` (with the `*_FILE` pointer of ADR-0040).
   When set, `approvals/resolve` mints approval tokens as compact JWS with
   `alg: EdDSA` and a `kid` (RFC 7638 thumbprint of the public key). The
   payload claims are **byte-identical** to the HMAC token's — same fields,
   same canonicalisation — only the envelope changes.
2. **The public key is published.** The Gate serves
   `GET /.well-known/atf-approval-jwks.json` — unauthenticated, public
   material only, mirroring the runtime's transaction JWKS: the active key
   with `kid`, `alg`, `use: sig`, `Cache-Control: public, max-age=300`.
   Without a signing key the endpoint answers `{"keys":[]}`.
3. **Verification branches on the envelope, not on negotiation.** A token is
   split on `.`: three segments are verified as EdDSA against the configured
   signing key (the `alg` header must be exactly `EdDSA`, the `kid` must match
   the key); two segments keep the existing HMAC path unchanged. Both formats
   verify while both a secret and a signing key are configured — that is the
   transition. There is no fallback from one to the other: an EdDSA token
   without a configured key fails, an HMAC token without a secret fails.
   All payload checks (owner, tool, argument fingerprint, evidence digest,
   expiry, self-resolve, one-shot `jti` consumption) run identically for both.
4. **HMAC stays the default.** Without a signing key nothing changes: tokens
   are minted and verified exactly as before, existing tokens stay valid, and
   the config default is untouched (the new field is absent-by-default).
5. **One active key, no dual-key overlap.** Same reasoning as ADR-0030 and
   ADR-0035: approval tokens are short-lived (default TTL 300 s), so a rotation
   in a quiet window costs at most one TTL of re-approvals. A second
   verification key would have to be operated, tested and explained for
   minutes of overlap. The rotation sequence is in
   `docs/runbooks/approval-token-rotation.md`.

## Consequences

- Once a deployment has switched to EdDSA and removed the HMAC secret, a
  leaked Gate configuration no longer yields forgeable approvals: verifiers
  (including anyone polling the JWKS) hold only public material. During the
  transition the secret still allows minting — the runbook ends with dropping
  it.
- Tokens minted before the switch (HMAC) verify until they expire; tokens
  minted after (EdDSA) verify only while the signing key is configured.
  Switching is safe at any pending-approval backlog size because the resolve
  path mints with whatever is configured at resolve time.
- The `kid` is checked against the configured key, so a JWKS-hosted key from
  another source is not silently accepted; this endpoint is a publication, not
  a trust input. The Gate only ever verifies against its own configured key.
- The redeemed-JTI store, the pending-approval stores and the approval
  protocol are unchanged; the token format is opaque to them.
- Not covered here: signing approval tokens with an external KMS (ADR-0040
  describes the direction), and a second verification key for zero-downtime
  rotation (decided against above).
