<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: Running your own TSA

ATF stamps audit-chain anchors and sealed receipt tree heads with RFC 3161
timestamp tokens (ADR 0068). Any RFC 3161 Time-Stamp Authority works —
including one you operate yourself. This runbook covers the self-operated
case; the configuration variables are in
[CONFIGURATION.md](../CONFIGURATION.md) (`TSA_URLS`,
`TSA_TRUST_ANCHORS_FILE`, `TSA_POLICY_OID`, `TSA_TIMEOUT_MS`, `TSA_REQUIRED`).

## What a self-run TSA does and does not prove

A timestamp token proves that *the TSA* vouched for the hashed content at the
token's `genTime`. The evidential value depends entirely on who operates the
TSA relative to the attacker you are defending against:

- **Your own TSA protects nothing against yourself.** If the same operator
  controls the audit database, the anchor signing key *and* the TSA, all
  three can be rebuilt consistently after the fact. A self-run TSA is useful
  for format compatibility, air-gapped operation and testing — not as
  independent evidence.
- **Independent confirmation without a contract** is what the witness path
  provides: `atf-witness` (or a partner running it against your published
  transparency log) signs log consistency independently of this deployment.
- **Independent confirmation with a signed third-party time claim** requires a
  TSA you do not operate — a foreign TSA, or a qualified one under eIDAS when
  your compliance regime needs it. Qualification is a property of the trust
  anchors you configure, not a code path in ATF.

See [CAPABILITIES.md](../CAPABILITIES.md) ("How independent is my evidence?")
for the comparison table.

## Minimal test TSA with OpenSSL

The `ts` command of OpenSSL is a complete RFC 3161 responder. The repository's
fixture generator (`scripts/gen-tsa-fixtures.ts`) uses exactly this tool, so
it doubles as a working example — run it to see the key material and request
shapes:

```bash
bun run scripts/gen-tsa-fixtures.ts --dir /tmp/tsa
```

To operate a persistent responder, the three steps are:

```bash
# 1. One-time: a CA and a signer cert with the critical timeStamping EKU.
openssl req -x509 -newkey rsa:3072 -sha256 -days 3650 -nodes \
  -keyout tsa-ca-key.pem -out tsa-ca.pem -subj "/CN=TSA CA"
openssl req -newkey rsa:3072 -sha256 -nodes -keyout tsa-key.pem \
  -out tsa.csr -subj "/CN=TSA signer"
openssl x509 -req -in tsa.csr -CA tsa-ca.pem -CAkey tsa-ca-key.pem \
  -CAcreateserial -days 730 -sha256 -out tsa.pem \
  -extfile <(printf 'keyUsage=critical,digitalSignature\nextendedKeyUsage=critical,timeStamping\n')
# 2. Responder config (points at the two files above).
cat > tsconfig.cnf <<'EOF'
[ tsa ]
default_tsa = tsa_config1
[ tsa_config1 ]
dir = .
RSA = tsa-key.pem
certs = tsa.pem
default_policy = 1.2.3.4.99999.1
digests = sha256
EOF
# 3. Answer one request (RFC 3161 requests are binary POST bodies).
openssl ts -reply -in req.der -out resp.der -config tsconfig.cnf
```

`openssl ts -reply` answers a single request; production operation needs a
small HTTP wrapper that accepts `Content-Type: application/timestamp-query`
POSTs, invokes the responder, and returns the reply as
`application/timestamp-reply`. Keep the signer key offline between requests
(generate the reply on a machine that holds the key, serve from one that does
not) and publish `tsa-ca.pem` so verifiers can pin it.

## Pointing ATF at it

```bash
# Comma-separated; every reachable TSA stamps, each valid token counts.
export TSA_URLS="http://tsa.internal.example.com:8300/tsa"
# PEM bundle containing tsa-ca.pem (and any other anchors you accept).
export TSA_TRUST_ANCHORS_FILE=/etc/atf/tsa-anchors.pem
export TSA_POLICY_OID=1.2.3.4.99999.1   # must match default_policy above
```

Notes:

- Tokens are only stored after fail-closed verification against
  `TSA_TRUST_ANCHORS_FILE`. Without that file nothing stamps — honestly,
  rather than blindly.
- A plain-HTTP TSA on a private network needs the host in the egress guard:
  either list it in `EGRESS_ALLOW_PRIVATE_HOSTS` (the `TSA_URLS` hosts are
  added to the *host* allowlist automatically, but private-address targets
  still need the private-host exception), or terminate TLS in front of it.
- `TSA_REQUIRED=true` makes anchoring pause while no TSA produces a valid
  stamp. Leave it `false` (the default) unless the compliance regime demands
  it — with `false`, a TSA outage only delays stamps; the restamp job retries
  and the anchor cadence never blocks.
- A restamped anchor proves the *later* stamp time (the token's `genTime`),
  not the original anchor time; verifiers report both separately.

## Rotating TSA trust anchors

See [key-rotation.md](key-rotation.md) — the TSA anchor section covers
swapping `TSA_TRUST_ANCHORS_FILE` without downtime (keep the old CA in the
bundle until every token signed by it ages out of your retention window).
