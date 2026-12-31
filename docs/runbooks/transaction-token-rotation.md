<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: Transaction-token rotation

Transaction tokens are minted by the Runtime and verified by each service that
enforces them. Rotation is a sequenced migration — verifiers must accept the
old and the new algorithm at the same time before the issuer switches over, so
nothing is rejected at any step. The background and the optional HS256→EdDSA
migration are described in the transaction-token item of `docs/UPGRADE.md` and
[ADR-0035](../adr/0035-asymmetric-transaction-tokens-audience-per-service.md).

The Runtime signs with EdDSA or ES256 only. The Gate and Search still verify
HS256 when a shared secret is configured, so that a migration from an older
Runtime, or another issuer, keeps working. Run the sequence below on the old
version, before upgrading a Runtime that still signs with HS256.

## Variables per service

| Service | Role | Variables |
| --- | --- | --- |
| Runtime | issuer | `TRANSACTION_SIGNING_KEY` (PKCS#8 PEM), `TRANSACTION_SIGNING_ALG` (`ES256` \| `EdDSA`; versions up to 0.42 also `HS256`), `AGENT_TRANSACTION_AUDIENCES` (JSON object server name → audience) |
| Gate | verifier | `MCPGATE_TRANSACTION_HS256_SECRET`, `MCPGATE_TRANSACTION_JWKS_URI`, `MCPGATE_TRANSACTION_ALGORITHMS`, `MCPGATE_TRANSACTION_AUDIENCE`, `MCPGATE_TRANSACTION_ISSUER`, `MCPGATE_TRANSACTION_ENFORCEMENT` (default `off`), `MCPGATE_TRANSACTION_REDIS_URL` |
| Search | verifier | `TRANSACTION_HS256_SECRET`, `TRANSACTION_JWKS_URI`, `TRANSACTION_ALGORITHMS`, `TRANSACTION_AUDIENCE` |

Extract does not verify transaction tokens and needs no changes.

The Runtime publishes its public key at
`GET /.well-known/atf-transaction-jwks.json`. Without a
signing key, or while an older Runtime signs with HS256, the endpoint answers
`{"keys":[]}`.

## Rotation order (verifiers first)

1. **Prepare the new issuer key** on the Runtime: generate the new key with
   `bun run scripts/cli.ts keys generate --purpose transaction --out transaction-signing-key.pem`
   (Ed25519, PKCS#8 PEM, file mode 0600; `openssl genpkey -algorithm ed25519`
   works too) and set `TRANSACTION_SIGNING_KEY` (or
   `TRANSACTION_SIGNING_KEY_FILE`). Leave `TRANSACTION_SIGNING_ALG` unchanged
   for now — tokens are still signed the old way.
2. **Every verifier accepts both**: keep the HS256 secret and add the JWKS
   URI. Gate: keep `MCPGATE_TRANSACTION_HS256_SECRET`, add
   `MCPGATE_TRANSACTION_JWKS_URI` (default algorithms then include HS256 plus
   RS256/ES256/EdDSA). Search: keep `TRANSACTION_HS256_SECRET`, add
   `TRANSACTION_JWKS_URI` (defaults then include HS256, ES256, EdDSA). In
   Search production the JWKS URL must be https. Check reachability before
   restarting each verifier — `curl -fsS <JWKS URI>` must return JSON whose
   `keys` array already contains the new key once step 4 runs, and must at
   least answer `{"keys":[]}` (not a connection error or 404) before that.
   An unreachable key source fails closed: the Gate rejects asymmetric tokens
   and Search answers 503 `TRANSACTION_KEYS_UNAVAILABLE`.
3. **Per-service audiences** (recommended alongside a rotation): set
   `MCPGATE_TRANSACTION_AUDIENCE` on the Gate, `TRANSACTION_AUDIENCE` on
   Search, and `AGENT_TRANSACTION_AUDIENCES` on the Runtime, e.g.
   `{"tickets":"mcpgate-tickets","search":"vectorsearch"}`. Roll the verifiers
   first, then the Runtime.
4. **Switch the issuer**: set `TRANSACTION_SIGNING_ALG=EdDSA` (or the chosen
   algorithm) on the Runtime and restart it. Since 0.38 a configured
   `TRANSACTION_SIGNING_KEY` already selects EdDSA when
   `TRANSACTION_SIGNING_ALG` is unset, so removing an explicit
   `TRANSACTION_SIGNING_ALG=HS256` is enough. New tokens carry the new
   signature; the JWKS now publishes the active key.
5. **Verifiers drop the old algorithm**: remove the HS256 secrets and set
   `MCPGATE_TRANSACTION_ALGORITHMS=EdDSA` / `TRANSACTION_ALGORITHMS=EdDSA`.
   The production-gate warnings stop. `AGENT_TRANSACTION_SECRET` on the
   Runtime now only attests the context of replays and recovered jobs; remove it
   if you use neither.

## Timing window

The JWKS publishes only the active key. Rotate in a quiet window: tokens
signed with the old key that are still in flight (TTL ≤ 300 s) are refused
once the verifiers drop the old algorithm. Between steps 4 and 5 both
signatures verify, so the safe order is always verifiers-accept-both →
issuer-switches → verifiers-drop-old.

## Verifying a rotation

- `GET /.well-known/atf-transaction-jwks.json` on the Runtime lists the new
  key after step 4.
- One end-to-end call through the Gate and one through Search succeed after
  each step.
- The Gate and Search logs show no transaction verification failures and no
  shared-secret warnings once step 5 is complete.
