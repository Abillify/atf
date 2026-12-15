<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Runbook: C2PA signing certificates

Generated images are signed with C2PA Content Credentials once `C2PA_MODE` is
enabled ([ADR-0071](../adr/0071-content-credentials-for-generated-images.md)).
Signing needs a key pair plus an X.509 certificate that satisfies the C2PA
certificate profile (spec 2.3 §14.5.1) — a certificate outside that profile
produces manifests no conformant validator accepts. The Runtime therefore
validates the credential at startup (`compliance/c2pa-credentials.ts`) and
refuses to start with a precise message, instead of failing opaquely on the
first image.

## Variables

| Variable | Role |
| --- | --- |
| `C2PA_SIGNING_KEY` | Claim-signing private key, PKCS#8 PEM. Secret — `C2PA_SIGNING_KEY_FILE` points at a file per ADR-0040 |
| `C2PA_SIGNING_CERT` | Certificate chain, PEM, end-entity first, intermediates after, root optional. Public material — no `_FILE` pointer needed |

Both must be set together; setting only one fails startup. Accepted key types:
RSA ≥ 2048 bits, EC P-256/P-384/P-521, Ed25519.

## Where signing happens: the sidecar

The runtime never parses image bytes itself. It builds the manifest, then asks
the **C2PA sidecar** (`dist/compliance/c2pa-sidecar-server.js`) over a Unix
socket; the sidecar runs the pinned `c2patool` binary in a scratch directory
and returns the signed asset (embed mode) or the external manifest store
(sidecar mode). Run it as its own container — no network, read-only rootfs,
non-root — sharing only the socket volume with the runtime:

```bash
# sidecar container (image must contain the pinned c2patool binary)
C2PA_SIDECAR_SOCKET=/run/atf-c2pa/c2pa.sock node dist/compliance/c2pa-sidecar-server.js
# runtime: C2PA_MODE=embed|sidecar, C2PA_SIDECAR_SOCKET=/run/atf-c2pa/c2pa.sock
```

The socket is the trust boundary (same model as the ADR-0028 converter): the
request carries the key material because the runtime holds it and the sidecar
must not read configuration. A missing sidecar is a visible 503
`C2PA_UNAVAILABLE`, never an unsigned answer.

## What `url` items can and cannot promise

`embed` mode rewrites bytes, and ATF only owns bytes it produced itself. An
image answer whose item is a third-party `url` is therefore **never** embedded
and the URL is **never** rewritten: the manifest travels as the
`c2pa_manifest` sidecar field, bound to the bytes ATF fetched through its
guarded egress path at generation time. If the provider later serves different
bytes at that URL, the manifest's hard binding no longer matches — the
limitation is inherent to URL answers and stated in
[ADR-0071](../adr/0071-content-credentials-for-generated-images.md). Deployments
that need byte-bound credentials for every asset should request `b64_json`
from the upstream (or run the generator behind ATF) and use `C2PA_MODE=embed`.

## What the profile requires (and startup checks)

The end-entity (first) certificate must:

- be an **end-entity** certificate — `basicConstraints CA:FALSE` (a CA in this
  position is rejected);
- be **currently valid** (both validity dates);
- assert the **digitalSignature** key usage and NOT `keyCertSign`;
- assert one of the accepted EKUs: `emailProtection` (`1.3.6.1.5.5.7.3.4`) or
  the C2PA claim-signing EKU `1.3.6.1.4.1.62558.2.1` (Adobe enterprise arc
  62558 — not 59423);
- NOT use the `any` EKU (`2.5.29.37.0`) or `timeStamping`/`ocspSigning`;
- carry a **Subject Key Identifier** and an **Authority Key Identifier**;
- use an accepted signature algorithm (RSA/ECDSA with SHA-256/384/512,
  RSASSA-PSS, Ed25519);
- match `C2PA_SIGNING_KEY` (`checkPrivateKey`), and each chain certificate
  must actually have signed the one before it.

These mirror the reference implementation (`c2pa-rs`,
`sdk/src/crypto/cose/certificate_profile.rs`).

## Option A — private CA (recommended for a controlled deployment)

A private CA gives you a real chain (AKI links, verifiable with the root) but
manifests are only **Trusted** by validators whose trust list contains your
root; third-party validators see them as Valid, not Trusted. That is fine for
regulated internal use where the auditor gets your root certificate.

```bash
umask 077

# 1. CA: CA:TRUE, keyCertSign — never used to sign images directly.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -days 3650 -subj "/CN=ATF C2PA CA" \
  -addext "basicConstraints=critical,CA:TRUE,pathlen:0" \
  -addext "keyUsage=critical,keyCertSign,cRLSign" \
  -addext "subjectKeyIdentifier=hash" \
  -out c2pa-ca.pem -keyout c2pa-ca-key.pem

# 2. CSR for the claim signer (no extensions here — see the pitfall below).
openssl req -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -subj "/CN=atf-claim-signer" -out signer.csr -keyout c2pa-signing-key.pem

# 3. Extension config applied AT SIGNING time.
cat > signer.ext <<'EOF'
[c2pa_ee]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=1.3.6.1.4.1.62558.2.1
subjectKeyIdentifier=hash
authorityKeyIdentifier=keyid:always
EOF

# 4. Sign with the CA.
openssl x509 -req -in signer.csr -CA c2pa-ca.pem -CAkey c2pa-ca-key.pem \
  -CAcreateserial -days 365 -extfile signer.ext -extensions c2pa_ee \
  -out c2pa-signing-cert.pem

# 5. Chain: end-entity first, then the CA.
cat c2pa-signing-cert.pem c2pa-ca.pem > c2pa-chain.pem
```

Then configure `C2PA_SIGNING_KEY` (or `C2PA_SIGNING_KEY_FILE`) with
`c2pa-signing-key.pem` and `C2PA_SIGNING_CERT` with `c2pa-chain.pem`.
`emailProtection` instead of the claim-signing OID is equally accepted and has
better tooling support; the reference implementation allows both.

**openssl pitfall:** `authorityKeyIdentifier=keyid:always` cannot go into a CSR
via `-addext` — resolving the issuer's key id needs the issuer certificate,
which a request does not have (`no issuer certificate` error). Put the
extensions in an `-extfile` section and apply them when signing with
`-extfile`/`-extensions`, as above. (Also: openssl has no friendly name `any`
for the EKU; the raw OID `2.5.29.37.0` works — and is rejected by C2PA.)

## Option B — self-signed end-entity (development only)

```bash
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:P-256 -nodes \
  -days 365 -subj "/CN=atf-claim-signer-dev" \
  -addext "basicConstraints=critical,CA:FALSE" \
  -addext "keyUsage=critical,digitalSignature" \
  -addext "extendedKeyUsage=1.3.6.1.4.1.62558.2.1" \
  -addext "subjectKeyIdentifier=hash" \
  -addext "authorityKeyIdentifier=keyid:always" \
  -out c2pa-signing-cert.pem -keyout c2pa-signing-key.pem
```

The Runtime accepts this and logs a warning on every start: manifests are
structurally **Valid** (the signature verifies against the certificate) but not
**Trusted** (no trust anchor). Do not run production on it — rotate to Option A
or C.

## Option C — public CA / C2PA Trust List

For credentials third parties must trust out of the box, get a claim-signing
certificate from a CA whose root is in the C2PA Trust List (see the C2PA
Alliance trust-list documentation; several listed CAs issue
`1.3.6.1.4.1.62558.2.1` certificates). Order with the EKU above and the
digitalSignature key usage, then configure the issued chain end-entity first.
Startup validation is identical; if the CA rejects an extension combination,
the startup message names the failing rule.

## Rotation

1. Issue a new key/certificate pair (Option A or C) without touching the old one.
2. Roll the Runtime with the new `C2PA_SIGNING_KEY`/`C2PA_SIGNING_CERT`; startup
   validates the new pair.
3. Already-signed assets keep the certificate embedded at signing time — they
   verify against the old certificate and remain valid as long as their
   timestamps hold. Keep the old CA/chain available for validators.
4. Retire the old key only after its certificate expires or is revoked.

## Troubleshooting

| Startup message | Fix |
| --- | --- |
| `must be set together` | Set both variables, or neither (`C2PA_MODE=off`) |
| `first certificate is a CA` | Chain order: end-entity first, CA after it |
| `no accepted EKU` | Re-issue with `emailProtection` or `1.3.6.1.4.1.62558.2.1` |
| `'any' EKU` rejected | Remove `extendedKeyUsage=2.5.29.37.0`; assert a concrete purpose |
| `missing the digitalSignature key usage` | Re-issue with `keyUsage=critical,digitalSignature` |
| `no Authority Key Identifier` | Sign via `-extfile` with `authorityKeyIdentifier=keyid:always` |
| `does not match the certificate` | Key and certificate are a mismatched pair |
| `not valid right now` | Certificate expired or not yet valid — renew |

Inspect any certificate with
`openssl x509 -in cert.pem -noout -text` and compare against the profile list
above.
