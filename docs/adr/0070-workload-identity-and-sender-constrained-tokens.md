<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 70. Workload identity and sender-constrained transaction tokens

Date: 2026-12-13

## Status

Accepted (2026-12-15). Implemented: the native TLS listener, SPIFFE allowlist and
sender-constrained tokens below are in force (all opt-in).

## Context

The hop from the Runtime to the Gate, Search and Extract is authenticated with a
transaction token (ADR 0035 lineage: `apps/runtime/src/transaction/token.ts`,
verified by the Gate's fabric and by Search's transaction context). That token is
a bearer token: whoever captures it can replay it until it expires. Two
properties of today's transport make capture easier than it should be:

- **Runtime and Gate have no native TLS listener.** Search and Extract already
  terminate TLS themselves through `createServerWithOptionalTls` from
  `@atf/security-kit` (`TLS_CERT_FILE`, `TLS_KEY_FILE`, and `TLS_CLIENT_CA_FILE`
  for mTLS). The Runtime serves through `Bun.serve` with no TLS options, and the
  Gate through `app.listen` — both plain HTTP. A deployment that wants encrypted
  hops must put a proxy or mesh in front, and the Gate's production gate even
  *forces* that: `server.publicUrl` must be `https://`, so real deployments run
  `MCPGATE_ENV=staging` to start at all. "The network of the deployment is
  trusted" is exactly the assumption this project exists to remove.
- **The token is not bound to its sender.** Verification checks signature,
  issuer, audience, TTL and envelope shape — nothing ties the token to the
  workload that presented it. A token stolen from a log, a debug proxy or a
  compromised sidecar is fully usable from anywhere.

Workload identity itself is a solved problem outside ATF: the SPIFFE project
issues short-lived X.509 SVIDs, and its standard helper (the Workload API
agent) can be configured to write the current certificate, key and trust bundle
into a volume that the workload reads as plain files. An SVID is an ordinary
X.509 certificate whose identity is a URI SAN (`spiffe://<trust-domain>/<path>`),
so chain trust and URI-SAN allowlisting are ordinary X.509 checks — no SPIFFE
protocol handling inside ATF is needed.

Sender-constrained tokens are standardised in two RFCs:

- **RFC 8705 (mTLS):** the token carries `cnf.x5t#S256` — the base64url SHA-256
  thumbprint of the client certificate's DER encoding — and the resource server
  compares it against the client certificate the TLS layer actually saw on this
  connection. A stolen token presented over a different TLS identity fails.
- **RFC 9449 (DPoP):** without mTLS, the sender proves possession of a private
  key instead. The token carries `cnf.jkt` (RFC 7638 JWK thumbprint of the
  sender's public key), and every request carries a `DPoP` header: a JWT signed
  by that key with `typ: dpop+jwt`, `jti`, `htm`, `htu`, `iat` and `ath`
  (SHA-256 of the access token). The verifier checks the proof against the
  bound key thumbprint, which makes a stolen token useless without the key.

## Decision

### (a) Native TLS for Runtime and Gate

The Runtime and the Gate get the same opt-in listener Search and Extract
already use: `TLS_CERT_FILE` + `TLS_KEY_FILE` switch the listener to HTTPS,
`TLS_CLIENT_CA_FILE` additionally requires client certificates (mTLS). The
Runtime passes the material to `Bun.serve` (`tls` option); the Gate builds its
server through `createServerWithOptionalTls` like the other services. There is
no "skip verification" switch, matching Search/Extract.

Implementation note (WS16-T06): the Gate's production gate reads the listener
setting, not the network. With `server.tls` set, every connection the process
accepts is already encrypted, so a plaintext `server.publicUrl` is a warning
(wrong scheme in OAuth metadata and discovery) rather than the fatal cleartext
finding it is without native TLS. The `https` requirement is therefore satisfied
by either terminator — a proxy in front or the Gate's own listener — and
`MCPGATE_ENV=production` no longer needs a proxy or the `staging` fallback.

### (b) SPIFFE SVIDs as files, with hot reload

ATF consumes SVIDs as files from a volume written by the SPIFFE Workload API
helper (sidecar or node agent). Because rotation rewrites those files, the TLS
context is rebuilt when the certificate file changes (mtime/content watch)
without restarting the service; servers keep accepting connections through the
old context until the new one is loaded. ATF does not talk to the Workload API
itself — that keeps the trust-domain socket out of every service and makes the
same code work with any deployment that can produce PEM files, including static
test certificates.

### (c) Token binding: `cnf.x5t#S256` under mTLS, `cnf.jkt` + DPoP without

`TRANSACTION_TOKEN_BINDING` (Runtime) selects the binding mode:

- `mtls`: the Runtime computes `x5t#S256` over its own client certificate (the
  one it presents on the TLS connection) and adds `cnf: { "x5t#S256": ... }` to
  every transaction token. Gate and Search derive the same thumbprint from the
  peer certificate the TLS layer saw and reject a mismatch with 401. This is
  RFC 8705 §4/§5; like RFC 8705 §6.5, forwarding a client certificate through a
  proxy is explicitly *not* supported — the check only trusts the TLS layer it
  terminates itself.
- `dpop`: without mTLS, the Runtime holds one process-local Ed25519 key pair
  (generated at startup, never persisted — a restart simply rebinds) and puts
  `cnf: { jkt: <RFC 7638 thumbprint> }` into the token. Every request carries a
  `DPoP` proof JWT. The verifier (shared code in `@atf/security-kit`)
  implements the RFC 9449 §4.3 checks: exactly one header, well-formed JWT,
  `typ: dpop+jwt`, asymmetric algorithm from the allowlist (never `none`, never
  symmetric), signature against the embedded `jwk` (which must contain no
  private material), `htm`/`htu` match the request (htu without query or
  fragment), `iat` inside a configurable window, `jti` unseen (replay cache,
  Redis when configured, in-process LRU+TTL otherwise), and `ath` equal to the
  SHA-256 of the transaction token — plus the token's `cnf.jkt` equals the
  proof key's thumbprint.
- `none`: today's behaviour, kept as the default only outside production.

`MCPGATE_TRANSACTION_REQUIRE_BINDING` (Gate) and `TRANSACTION_REQUIRE_BINDING`
(Search) turn a missing or mismatched binding into a 401. In production with
tenant isolation, `none` binding is a production-gate warning.

Implementation note (WS16-T07): the `mtls` half is in place ahead of the
`TRANSACTION_TOKEN_BINDING` switch (WS16-T10) and applies implicitly while the
Runtime has `TLS_CLIENT_CERT_FILE` configured — the issuer computes
`x5t#S256` once at construction (a broken file fails startup, not each issue)
and stamps `cnf: { "x5t#S256": ... }` into every token unless the envelope
already carries an explicit `cnf`. Gate and Search verify a token that *has*
`cnf["x5t#S256"]` against the certificate presented on the current connection
and reject any mismatch (Gate: `TRANSACTION_TOKEN_INVALID`; Search:
`TRANSACTION_BINDING_MISMATCH`, 401). A token *without* `cnf` keeps working
until `MCPGATE_TRANSACTION_REQUIRE_BINDING` makes binding mandatory. The
verifiers read the peer certificate from an `AsyncLocalStorage` installed by a
transport-boundary middleware in each app (`runWithPeerCertificate` in
`@atf/security-kit`), never from forwarded headers (RFC 8705 §6.5). This also
widened the composite listener rule from (d): *every* mTLS listener — with or
without `TLS_ALLOWED_SPIFFE_IDS` — is now a `SpiffeMtlsServer`, because Bun's
plain `node:https` server would hide the peer certificate from the check.

Implementation note (WS16-T08): the producing half of `dpop` is in place, also
ahead of the `TRANSACTION_TOKEN_BINDING` switch (WS16-T10). The Runtime holds
one process-local Ed25519 key pair (`DpopHolder` in
`apps/runtime/src/transaction/dpop.ts`), generated lazily and never persisted,
and stamps `cnf: { jkt: <RFC 7638 thumbprint> }` into every token — mTLS wins
when `TLS_CLIENT_CERT_FILE` is set, and an explicit envelope `cnf` wins over
both. Outbound, a fetch interceptor (`withDpopProof`, applied to the MCP
wrapper's guarded fetch and the stateless 2026 client) signs one fresh proof
per request that presents a transaction token in its JSON-RPC `_meta`:
`typ: dpop+jwt`, `alg: EdDSA`, public-only `jwk`, single-use `jti`, the
request's `htm`/`htu` (query and fragment stripped) and `iat`, and `ath` over
the token (RFC 9449 §4.2). Retries never resend a proof (§7.3). Verification —
the §4.3 checks and the `jti` replay cache — is WS16-T09.

Implementation note (WS16-T09): the verifying half is in place, also ahead of
the `TRANSACTION_TOKEN_BINDING` switch (WS16-T10). `verifyDpopProof` in
`@atf/security-kit` (`src/server/dpop-verifier.ts`) performs the RFC 9449 §4.3
checks on the `DPoP` request header: single header, decodable JWS, `typ`
exactly `dpop+jwt` (§11.5), asymmetric `alg` from an allow-list (EdDSA, ES256),
public-only `jwk`, signature over the derived key, `htm`/`htu` match against
the request being served (case-insensitive method, URI compared without query
or fragment), `iat` inside a freshness window (60 s past, 5 s skew), `ath`
equal to the SHA-256 of the presented access token, and a non-empty `jti`
recorded in a replay cache that lives for the proof window (§11.1). The cache
is Redis (`SET NX PX`, first use wins atomically) when a Redis URL is
configured — the Gate reuses the transaction Redis, Search the rate-limit
Redis — and an in-process map otherwise; a missing or failing store rejects
rather than admits (fail closed). The request facts (header, method, absolute
URI) reach verification through an AsyncLocalStorage context
(`runWithDpopRequest`), installed as middleware right after the peer-certificate
context in both services. The §4.3 no. 12 comparison — proof-key thumbprint
against the token's `cnf.jkt` — stays with each verifier, mirroring the
`x5t#S256` split from WS16-T07: the Gate rejects with
`TRANSACTION_TOKEN_INVALID`, Search with `TRANSACTION_BINDING_MISMATCH` (401).
A bound token without any proof is rejected the same way.

Implementation note (WS16-T10): the `TRANSACTION_TOKEN_BINDING` switch is in
place. `none`, `mtls` or `dpop` (case-insensitive) decide the sender constraint
explicitly; unset keeps the implicit rule from WS16-T07/T08 — mTLS when
`TLS_CLIENT_CERT_FILE` is configured, DPoP when transaction signing is
configured, plain bearer tokens otherwise. `mtls` requires
`TLS_CLIENT_CERT_FILE` (a missing certificate fails startup, not the first
issue); `dpop` stamps `cnf.jkt` even when a client certificate is configured —
the certificate still secures the connection, it just no longer names the
holder in the token; `none` mints unbound tokens and suppresses DPoP proofs.
An invalid value fails startup. On the verifying side,
`MCPGATE_TRANSACTION_REQUIRE_BINDING` (Gate) and `TRANSACTION_REQUIRE_BINDING`
(Search) refuse a token that carries neither `cnf.x5t#S256` nor `cnf.jkt`
(both need enforcement plus a verification secret or JWKS, checked at startup);
with the flag off, an unbound token keeps working — the flag is what closes
that gap per deployment. In production with tenant isolation enabled and
transaction tokens configured, `TRANSACTION_TOKEN_BINDING=none` is a
production-gate warning.

### (d) Allowed SPIFFE IDs per peer

`TLS_ALLOWED_SPIFFE_IDS` (comma-separated URI prefixes, e.g.
`spiffe://trust.example/ns/prod/sa/atf-gate`) is checked after chain trust: the
peer certificate must carry a URI SAN matching one entry, or the handshake
result is rejected with 401 at the HTTP layer (chain failures stay TLS-level).
The list applies to *client* certificates on the server side; a client checks
the server's identity through ordinary hostname verification plus `TLS_CA_FILE`
chain trust. This is deliberately a prefix allowlist, not a SPIFFE parser —
operators who do not use SPIFFE can put any URI SAN they control in the list,
and operators who do not set it keep chain-trust-only behaviour.

Implementation note (WS16-T05): the enforcing listener is
`SpiffeMtlsServer` in `@atf/security-kit`. It exists because Bun's `node:https`
server does not surface the peer certificate to request handlers (only
`socket.authorized`), while raw `node:tls` servers do — under Bun and Node
alike. The composite therefore terminates TLS with `tls.createServer`
(`requestCert`/`rejectUnauthorized` from the mTLS material) and feeds the
decrypted socket to a plain `http` facade, where the handler reads
`getPeerCertificate()`/`getPeerX509Certificate()` and applies the allowlist
before the application runs; a miss answers 401. The Runtime is deliberately
excluded: its `Bun.serve` listener exposes no peer-certificate API at all, so
setting `TLS_ALLOWED_SPIFFE_IDS` there aborts startup instead of implying a
control that could never fire. The prefix match is a plain string prefix, so
`…/sa/atf-gate` also admits `…/sa/atf-gate-evil`; exact SPIFFE paths per entry
avoid that, and an empty list never locks the listener shut (chain trust alone,
as before).

## Consequences

- The Gate can run `MCPGATE_ENV=production` without a proxy: native TLS
  satisfies the `https` requirement on `server.publicUrl`.
- A captured transaction token is worthless without the sender's TLS identity
  or DPoP key, closing the replay-from-log class of findings in the threat
  model.
- Three modes mean three test paths; the contract package gains an optional
  `cnf` member (minor bump — additive, old verifiers strip unknown claims) and
  the system-integration suite pins all three modes.
- DPoP adds one signature per request; with Ed25519 this is microseconds and
  negligible next to the token's own JWS.
- The replay cache bounds DPoP replay within the `iat` window even when Redis is
  absent; a restart of a single verifier briefly forgets seen `jti`s, which the
  short token TTL (≤ 300 s) bounds.
- Static deployments without any workload identity keep working unchanged:
  binding defaults to `none` outside production, TLS stays opt-in.
