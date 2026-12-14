<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: Approval-token key rotation

Approval tokens are one-shot capabilities the Gate mints when an approval is
resolved and spends when the requester replays the tool call. The Gate is both
issuer and verifier, so rotation touches a single service. The default format
is HMAC (`MCPGATE_APPROVAL_SECRET`); configuring an Ed25519 signing key
switches minting to compact JWS (`alg: EdDSA`) and publishes the public key at
`GET /.well-known/atf-approval-jwks.json`
([ADR-0045](../adr/0045-asymmetric-approval-tokens-in-the-gate.md)).

## Variables

| Variable | Role |
| --- | --- |
| `MCPGATE_APPROVAL_SECRET` | HMAC key — mint and verify while no signing key is set, and verify-only during the transition |
| `policies.approval.signingKey` (YAML) | Ed25519 signing key, PKCS#8 PEM. YAML wins over the env var |
| `MCPGATE_APPROVAL_SIGNING_KEY` | Same key via the environment; `MCPGATE_APPROVAL_SIGNING_KEY_FILE` points at a file per ADR-0040 |

Verification branches on the token shape — three segments are JWS, two are
HMAC — and there is **no fallback between the two key sources**: an EdDSA
token is refused without a signing key, an HMAC token is refused without the
secret. Both formats verify while both are configured.

**Mandatory since 0.38:** with the operational profile `production`, a missing
`policies.approval.signingKey` while approval rules exist is a fatal
production-gate finding — the Gate refuses to start, because HMAC tokens let
every holder of `MCPGATE_APPROVAL_SECRET` forge an approval
([ADR 0063](../adr/0063-secure-defaults-for-1-0.md), decision D-02). Outside
production the same finding is a startup warning; HMAC tokens are removed at
1.0.0. Run `bun run atf-doctor --service gate --config-dir <dir> --env-file
<file>` before the upgrade to see the finding without starting the service.

## Going asymmetric (HMAC → EdDSA)

1. **Generate the key**: `openssl genpkey -algorithm ed25519 -out approval-signing.pem`
   (PKCS#8 by default). Distribute it like any secret (ADR-0040 `*_FILE`).
2. **Set the signing key and keep the secret**: configure
   `MCPGATE_APPROVAL_SIGNING_KEY_FILE` (or `policies.approval.signingKey`)
   next to `MCPGATE_APPROVAL_SECRET` and restart the Gate. New approvals mint
   EdDSA tokens; tokens minted before the restart (HMAC, TTL ≤ 300 s) still
   verify — the switch never invalidates in-flight approvals while the secret
   stays configured. Check the JWKS:
   `curl -fsS https://<gate>/.well-known/atf-approval-jwks.json` — it must
   publish exactly one `OKP`/`Ed25519` key with `alg: EdDSA` and a `kid`, and
   no private material (`d`).
3. **Drain**: wait at least the approval TTL (`policies.approval.ttlMs`,
   default 300 s) so no in-flight HMAC token remains.
4. **Remove the HMAC secret**: drop `MCPGATE_APPROVAL_SECRET` and restart.
   Minting and verification are EdDSA-only now; HMAC tokens are refused.

## Rotating the EdDSA key

The JWKS publishes only the active key, so a key swap invalidates EdDSA
tokens signed with the previous key once verifiers move on. Because the Gate
verifies against its own configured key, the safe sequence is:

1. Generate the new key and set it, keeping the old `MCPGATE_APPROVAL_SECRET`
   unset if you are already asymmetric-only.
2. Restart in a quiet window: new tokens carry the new `kid`; tokens minted
   with the old key (TTL ≤ 300 s) fail verification. Callers simply re-request
   the approval — no data is lost, but pending approvals issued seconds before
   the restart must be resolved again.
3. Verify the JWKS shows the new `kid` and run one end-to-end
   request → resolve → replay.

Dual-key overlap (old and new key verifying simultaneously) is deliberately
not supported while the TTL stays ≤ 300 s — the drain window is short enough
that a quiet-window restart is operationally simpler than a second key slot.

## Rolling back

Remove `MCPGATE_APPROVAL_SIGNING_KEY` (keep or restore
`MCPGATE_APPROVAL_SECRET`) and restart. Minting returns to HMAC immediately;
EdDSA tokens minted in between are refused after their TTL.
