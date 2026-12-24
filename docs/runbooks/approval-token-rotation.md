<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: Approval-token key rotation

Approval tokens are one-shot capabilities the Gate mints when an approval is
resolved and spends when the requester replays the tool call. The Gate is both
issuer and verifier, so rotation touches a single service. Tokens are compact
JWS signed with an Ed25519 key (`alg: EdDSA`), and the public key is published at
`GET /.well-known/atf-approval-jwks.json`
([ADR-0045](../adr/0045-asymmetric-approval-tokens-in-the-gate.md)).

## Variables

| Variable | Role |
| --- | --- |
| `policies.approval.signingKey` (YAML) | Ed25519 signing key, PKCS#8 PEM. YAML wins over the env var |
| `MCPGATE_APPROVAL_SIGNING_KEY` | Same key via the environment; `MCPGATE_APPROVAL_SIGNING_KEY_FILE` points at a file per ADR-0040 |

With the operational profile `production`, a missing key while approval rules
exist stops the start. In every other profile the Gate generates a key at startup
and warns: open approvals then end with a restart, replicas refuse each other's
tokens, and the JWKS stays empty.

## Setting the first key

1. **Generate the key**: `openssl genpkey -algorithm ed25519 -out approval-signing.pem`
   (PKCS#8 by default). Distribute it like any secret (ADR-0040 `*_FILE`), the
   same key to every replica.
2. Set `MCPGATE_APPROVAL_SIGNING_KEY_FILE` (or `policies.approval.signingKey`)
   and restart the Gate.
3. Check the JWKS: `curl -fsS https://<gate>/.well-known/atf-approval-jwks.json`
   must publish exactly one `OKP`/`Ed25519` key with `alg: EdDSA` and a `kid`,
   and no private material (`d`).

HMAC tokens signed with `MCPGATE_APPROVAL_SECRET` are not accepted any more.
Remove the variable if it is still set.

## Rotating the key

The JWKS publishes only the active key, and the Gate verifies against its own
configured key, so a key swap ends the approvals that are open at that moment.

1. Generate the new key and set it.
2. Restart in a quiet window: new tokens carry the new `kid`; tokens minted
   with the old key (TTL ≤ 300 s) fail verification. Callers re-request the
   approval, no data is lost.
3. Verify the JWKS shows the new `kid` and run one end-to-end
   request → resolve → replay.

Dual-key overlap (old and new key verifying simultaneously) is deliberately
not supported while the TTL stays ≤ 300 s: the drain window is short enough
that a quiet-window restart is operationally simpler than a second key slot.
