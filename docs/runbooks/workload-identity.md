<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: Workload identity (SPIFFE/mTLS) and sender-bound tokens

Every service can terminate TLS natively and, on Kubernetes, get its
certificate from SPIRE through a helper sidecar instead of a proxy or mesh
([ADR-0070](../adr/0070-workload-identity-and-sender-constrained-tokens.md)).
On top of that transport, transaction tokens can be bound to their sender
(`cnf.x5t#S256` under mTLS, `cnf.jkt` + DPoP without), so a captured token is
useless without the workload's key. This runbook covers the trust domain,
rotation, and the failure modes you will actually see. The Helm wiring is
described in [DEPLOYMENT.md](../../DEPLOYMENT.md); the Compose example is
`deploy/examples/compose.mtls.yaml`.

## Variables per service

| Layer | Variables | Notes |
| --- | --- | --- |
| Server listener (all services) | `TLS_CERT_FILE` + `TLS_KEY_FILE` (pair), `TLS_CLIENT_CA_FILE` (mTLS), `TLS_ALLOWED_SPIFFE_IDS` (URI-SAN allowlist, requires client CA) | Paths, never secret pointers (ADR-0040). A lone cert or key fails the load: `[Config] TLS_CERT_FILE and TLS_KEY_FILE must be set together` |
| Runtime egress | `TLS_CLIENT_CERT_FILE` + `TLS_CLIENT_KEY_FILE` (pair), `TLS_CA_FILE` (private CA on top of platform roots) | Applies to the MCP hops to Gate/Search/Extract and the other guarded egress targets |
| Runtime binding | `TRANSACTION_TOKEN_BINDING` = `none` \| `mtls` \| `dpop` | `mtls` requires `TLS_CLIENT_CERT_FILE`; `dpop` needs no TLS at all; unset keeps the implicit rule (mtls while a client cert is configured) |
| Gate enforcement | `MCPGATE_TRANSACTION_REQUIRE_BINDING` | 401 on an unbound or mismatched token |
| Search enforcement | `TRANSACTION_REQUIRE_BINDING` | same semantics on the Search side |
| DPoP replay store | Gate Redis (`MCPGATE_TRANSACTION_REDIS_URL`) when configured, in-process cache otherwise | A failing store is fail-closed: proofs are rejected, not waved through |

The Runtime refuses `TLS_ALLOWED_SPIFFE_IDS` at startup (exit 1) — its
`Bun.serve` listener cannot expose peer-certificate identities to request
handlers, so the allowlist could never be enforced there. Gate, Search and
Extract enforce it natively.

## Trust domain

An SVID is an ordinary X.509 certificate whose identity is a URI SAN
(`spiffe://<trust-domain>/<path>`). ATF never talks to the Workload API: the
SPIFFE helper writes `svid.pem`, `svid_key.pem` and `bundle.pem` into a shared
volume (`/etc/atf/spiffe`) and the services hot-reload those files. That means
everything below is plain X.509 chain trust plus a URI-SAN allowlist, and the
same code path works with static test certificates.

Checklist before enabling mTLS between services:

1. **One trust domain per environment.** Register the trust domain in SPIRE
   (server + node agent per node). The helper's `agent_address` is the plain
   socket path (`/run/spire/sockets/agent.sock` — no `unix://` prefix).
2. **One SPIFFE ID per workload**, e.g.
   `spiffe://trust.example/ns/prod/sa/atf-runtime` and
   `.../sa/atf-gate`. The Runtime's ID must appear in the Gate's
   `TLS_ALLOWED_SPIFFE_IDS` for the bound hop; add the Gate's own ID as well
   when the Kubernetes probes (exec probes present the workload's client
   certificate) or the Compose healthcheck hit a guarded port — the allowlist
   guards **every** route including `/health`.
3. **Helm**: `config.tls.spiffe.image` is digest-pinned (`repository` +
   `digest`, no tag fallback by design); `config.tls.mtls` additionally sets
   `TLS_CLIENT_CA_FILE` and switches liveness/readiness to exec probes because
   kubelet cannot speak mTLS; `config.tls.allowedSpiffeIds` renders only with
   `mtls` and is refused for the Runtime at render time.
4. **Compose / static**: generate throwaway material with
   `bun run scripts/gen-tls-fixtures.ts --dir deploy/examples/tls-fixtures --server-dns gate`
   and start with `-f deploy/examples/compose.yaml -f deploy/examples/compose.mtls.yaml`.
   The fixtures carry the trust domain `trust.example`; production material
   comes from your CA or SPIRE, never from this script.

## Rotation

**SVID rotation is automatic.** SPIRE renews the SVID well before expiry and
the helper replaces the files atomically; the watcher (parent-directory watch,
so atomic renames are seen) re-validates and swaps the TLS context without a
restart, and connections keep running on the old context meanwhile. Nothing to
do per rotation — alert on the helper instead (see Fehlerbilder).

**Trust-bundle (CA) rotation** is the sequenced one, because both sides must
trust old and new chains at the same time:

1. Publish the new CA into the bundle the *verifiers* read
   (`TLS_CLIENT_CA_FILE` / `TLS_CA_FILE` — a bundle file may hold several
   certificates; the helper's `bundle.pem` already rotates itself).
2. Roll the verifiers (Gate, Search, Extract) so they accept both chains.
3. Rotate the issuing CA in SPIRE (or your CA); workloads pick up new SVIDs
   through the helper.
4. Once no workload presents an old-chain certificate, remove the old CA from
   the bundles and roll the verifiers again.

**Static secrets** (`config.tls.secretName` without `spiffe`): write the new
cert/key into the Secret, then restart the pods — the file watcher reloads
without an image change, but a Secret update does not rewrite a mounted file
in place on every runtime, so plan a rollout. Keep the old server certificate
valid until every client's `TLS_CA_FILE` bundle covers the new one.

**DPoP keys are never persisted.** The Runtime generates one process-local
Ed25519 pair at startup; a restart rebinds and tokens issued before the
restart stop validating — which is the point (a stolen token does not survive
the restart either). Keep transaction-token TTLs short enough to cover a
rolling restart.

## Fehlerbilder (common failures)

| Symptom | Cause | Fix |
| --- | --- | --- |
| Runtime exits at startup: `[Config] TLS_ALLOWED_SPIFFE_IDS is not supported on the Runtime` | The allowlist belongs on the enforcing side | Remove it from the Runtime; set it on Gate/Search/Extract |
| Startup fails: `TLS_CERT_FILE and TLS_KEY_FILE must be set together` (same for `TLS_CLIENT_*`) | Half a pair, often a typo or a missing Secret key | Set both, or neither |
| Gate load fails: `TLS_ALLOWED_SPIFFE_IDS requires TLS_CLIENT_CA_FILE` | Allowlist without a trust anchor — chain trust would be undefined | Set `TLS_CLIENT_CA_FILE` (the bundle), or drop the allowlist |
| Every call answers 401 `client certificate SPIFFE identity is not in TLS_ALLOWED_SPIFFE_IDS` | The caller's SVID URI SAN is not listed (or it presents no cert) | Add the exact SPIFFE ID to the allowlist; verify the caller presents `TLS_CLIENT_CERT_FILE` |
| Transaction calls 401 `Transaction token carries no sender constraint` while `MCPGATE_TRANSACTION_REQUIRE_BINDING` (or Search's `TRANSACTION_REQUIRE_BINDING`) is on | Runtime still issues unbound tokens | Set `TRANSACTION_TOKEN_BINDING=mtls` (with `TLS_CLIENT_CERT_FILE`) or `dpop` on the Runtime |
| DPoP proofs rejected with `replay_store_unavailable` | The Redis replay store is down — fail-closed by design | Restore Redis; DPoP is unavailable while the store is (an in-process cache is not an option behind >1 replica) |
| Pod never Ready under `config.tls.mtls`, probes fail although the service answers locally | Exec probes read `/etc/atf/spiffe/*` — before the helper's first write the files are missing and the probe exits 1 | Expected until the helper writes once; if it persists, the helper cannot reach the node agent socket (hostPath, `agentSocketHostPath`) |
| Container `spiffe-helper` crash-loops | Wrong `agent_address` (must be the plain path), missing socket on the node, or the SPIRE agent is not registered | Check the node agent, then `kubectl logs <pod> -c spiffe-helper`; the config lives in the `<fullname>-spiffe-helper` ConfigMap |
| Service crash-loops after enabling `spiffe` | It refuses to start until the SVID files exist (fail closed, no plaintext fallback) | Fix the helper first; the crash loop stops with the first write. A brief loop is acceptable by design |
| `certificate has expired` / handshake failures after CA rotation | A verifier still trusts only the old chain | Step 1 of the bundle rotation was skipped — publish the new CA into the bundle first |
| Helm render fails: `config.tls.mtls requires config.tls.spiffe` / `allowedSpiffeIds requires config.tls.mtls` / `allowedSpiffeIds is refused` (runtime) | Render-time guard mirroring the runtime refusals | Fix the values combination; the render refuses so a broken combination never reaches the cluster |

## Verifying a running setup

```bash
# From a workload pod: the probe's own request shape (exit 0 = bound and allowed).
# <port> is the service's own listener port (server.port / PORT), <path> a health
# route such as /readyz — the same shape the Helm exec probes render.
kubectl exec <pod> -- /usr/local/bin/bun -e \
  'const t=require("node:fs");const p=await fetch("https://127.0.0.1:<port>/readyz",{tls:{cert:t.readFileSync("/etc/atf/spiffe/svid.pem"),key:t.readFileSync("/etc/atf/spiffe/svid_key.pem"),ca:t.readFileSync("/etc/atf/spiffe/bundle.pem")}});process.exit(p.ok?0:1)'

# The identity actually presented (SPIFFE URI SAN of the current SVID)
openssl x509 -in /etc/atf/spiffe/svid.pem -noout -text | grep -A1 'Subject Alternative Name'
```

A rogue client certificate from the same CA (the fixtures generate
`client-atf-evil.pem`) must get 401 on every route — if it answers 200, the
allowlist is not active (check `TLS_CLIENT_CA_FILE` and the rendered env).

The Runtime posture report (`GET /monitoring/posture`, or `atf-doctor`) carries
a `transport` check that summarizes this section: `ok` when the listener has
server TLS and transaction tokens are sender-bound, `warn` when only one of the
two is active (ADR 0070 keeps TLS opt-in, so it never fails the preflight).
