// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * C2PA signing credentials (WS15-T02, ADR 0071).
 *
 * The C2PA claim signature (COSE_Sign1 over the manifest claim) is only as
 * good as the X.509 credential behind it, and the C2PA specification (§14.5.1,
 * Certificate Profiles) is strict about what a claim-signing certificate must
 * look like. The reference implementation (`c2pa-rs`,
 * `sdk/src/crypto/cose/certificate_profile.rs`) rejects — at signing and at
 * verification time — certificates that are CAs in end-entity position, carry
 * the `anyExtendedKeyUsage` EKU, miss the `digitalSignature` key-usage bit,
 * miss an Authority Key Identifier, are expired, use an unsupported signature
 * algorithm, or use an RSA key below 2048 bits. A credential that fails that
 * profile produces manifests no validator will accept, so ATF validates the
 * SAME rules at startup, where the operator sees a precise message, instead of
 * at the first signed image where the sidecar would fail with a generic
 * profile error.
 *
 * Accepted EKUs (mirroring `c2pa-rs` defaults): `emailProtection`
 * (1.3.6.1.5.5.7.3.4 — the pragmatic choice most C2PA tooling ships with) or
 * the C2PA claim-signing EKU `1.3.6.1.4.1.62558.2.1`
 * (`id-kp-CAPI-ClaimSigning`... upstream name `c2pa-kp-claimSigning`). Note
 * this OID lives under Adobe's enterprise arc 62558, NOT under 59423 — the
 * value is taken from the reference implementation, not from blog posts.
 *
 * Self-signed end-entity certificates are ACCEPTED here and flagged
 * (`selfSigned: true`): they produce manifests that are structurally Valid but
 * not Trusted (no trust anchor), which is the documented development path in
 * ADR 0071. Production deployments should use a CA-signed chain — see
 * `docs/runbooks/c2pa-certificates.md`. (`c2pa-rs` itself only hard-rejects
 * self-signed certificates that assert the CA bit; a self-signed EE passes the
 * profile but never chains to a trust anchor.)
 *
 * Platform note: `node:crypto`'s `X509Certificate` property named `keyUsage`
 * actually exposes the EXTENDED key usage OIDs (verified on Node 26 and Bun —
 * a certificate with only a real Key Usage extension yields `undefined`). The
 * real key-usage bits are therefore read from the certificate DER below with a
 * minimal extension walker; the EKU list comes from the property.
 *
 * Like `parseEvidenceSigningKey`, this module fails LOUDLY: a misconfigured
 * C2PA credential must never silently downgrade to unsigned output.
 */

import { createPrivateKey, type KeyObject, X509Certificate } from "node:crypto";

/** Thrown for every credential problem; the message names the variable. */
export class C2paCredentialError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "C2paCredentialError";
  }
}

/** `emailProtection` EKU — accepted by the C2PA reference implementation. */
export const EKU_EMAIL_PROTECTION = "1.3.6.1.5.5.7.3.4";
/** C2PA claim-signing EKU (`c2pa-kp-claimSigning`, Adobe arc 62558). */
export const EKU_C2PA_CLAIM_SIGNING = "1.3.6.1.4.1.62558.2.1";
/** `anyExtendedKeyUsage` — rejected by the C2PA profile. */
const EKU_ANY = "2.5.29.37.0";
/** `timeStamping` — not a claim-signing purpose. */
const EKU_TIME_STAMPING = "1.3.6.1.5.5.7.3.8";
/** `ocspSigning` — not a claim-signing purpose. */
const EKU_OCSP_SIGNING = "1.3.6.1.5.5.7.3.9";

/** X.509 extension OIDs read from the DER. */
const EXT_KEY_USAGE = "2.5.29.15";
const EXT_SUBJECT_KEY_ID = "2.5.29.14";
const EXT_AUTHORITY_KEY_ID = "2.5.29.35";

/**
 * Certificate signature algorithms accepted by the C2PA profile (§14.5.1):
 * RSA/SHA-256/384/512, RSASSA-PSS, ECDSA/SHA-256/384/512 and Ed25519.
 */
const SUPPORTED_CERT_SIGNATURE_ALGORITHMS = new Set([
  "1.2.840.113549.1.1.11", // sha256WithRSAEncryption
  "1.2.840.113549.1.1.12", // sha384WithRSAEncryption
  "1.2.840.113549.1.1.13", // sha512WithRSAEncryption
  "1.2.840.113549.1.1.10", // RSASSA-PSS
  "1.2.840.10045.4.3.2", // ecdsa-with-SHA256
  "1.2.840.10045.4.3.3", // ecdsa-with-SHA384
  "1.2.840.10045.4.3.4", // ecdsa-with-SHA512
  "1.3.101.112", // Ed25519
]);

/** EC curves accepted for signing keys (mirrors the C2PA profile). */
const SUPPORTED_EC_CURVES = new Set(["prime256v1", "secp384r1", "secp521r1"]);

/** Minimum RSA modulus per the C2PA profile. */
const MIN_RSA_BITS = 2048;

/**
 * Parsed and profile-validated C2PA signing material: the private key plus the
 * certificate chain in COSE order (end-entity first). The sidecar contract of
 * ADR 0071 takes exactly this pair.
 */
export interface C2paSigningCredentials {
  /** PKCS#8 private key, ready for the signing sidecar. */
  readonly privateKey: KeyObject;
  /** Certificate chain, end-entity first, as configured. */
  readonly chain: readonly X509Certificate[];
  /** {@link chain}[0] — the claim-signing certificate. */
  readonly endEntity: X509Certificate;
  /**
   * True when the end-entity certificate is self-signed: manifests are Valid
   * but not Trusted (no trust anchor). Development only — see the runbook.
   */
  readonly selfSigned: boolean;
  /**
   * SHA-256 fingerprint of the end-entity certificate (operator-facing id),
   * lowercase hex without separators.
   */
  readonly fingerprintSha256: string;
}

// ---------------------------------------------------------------------------
// Minimal DER extension reader
// ---------------------------------------------------------------------------

interface DerTlv {
  readonly tag: number;
  readonly content: Uint8Array;
  readonly end: number;
}

/** Reads one DER tag/length/value at `offset`; throws on malformed input. */
function readTlv(buf: Uint8Array, offset: number, what: string): DerTlv {
  if (offset >= buf.length) {
    throw new C2paCredentialError(
      `C2PA_SIGNING_CERT: malformed certificate DER (${what} missing)`,
    );
  }
  const tag = buf[offset];
  const lengthByte = buf[offset + 1];
  if (lengthByte === undefined) {
    throw new C2paCredentialError(
      "C2PA_SIGNING_CERT: malformed certificate DER (truncated length)",
    );
  }
  let headerEnd = offset + 2;
  let length: number;
  if (lengthByte < 0x80) {
    length = lengthByte;
  } else if (lengthByte === 0x80) {
    throw new C2paCredentialError(
      "C2PA_SIGNING_CERT: malformed certificate DER (indefinite length is not DER)",
    );
  } else {
    const count = lengthByte & 0x7f;
    if (count > 4) {
      throw new C2paCredentialError(
        "C2PA_SIGNING_CERT: malformed certificate DER (length too large)",
      );
    }
    length = 0;
    for (let i = 0; i < count; i += 1) {
      length = length * 256 + (buf[headerEnd + i] as number);
    }
    headerEnd += count;
  }
  if (headerEnd + length > buf.length) {
    throw new C2paCredentialError(
      "C2PA_SIGNING_CERT: malformed certificate DER (truncated value)",
    );
  }
  return {
    tag,
    content: buf.subarray(headerEnd, headerEnd + length),
    end: headerEnd + length,
  };
}

/** Decodes a DER OBJECT IDENTIFIER content octet into dotted form. */
function decodeOid(content: Uint8Array): string {
  if (content.length === 0) return "";
  const parts: number[] = [Math.floor(content[0] / 40), content[0] % 40];
  let value = 0;
  for (let i = 1; i < content.length; i += 1) {
    const byte = content[i] as number;
    value = value * 128 + (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      parts.push(value);
      value = 0;
    }
  }
  return parts.join(".");
}

/**
 * Walks the certificate DER to the extensions block and returns the extension
 * contents by OID. Needed because `X509Certificate` does not expose the real
 * Key Usage bits (its `keyUsage` property carries the EKU OIDs instead).
 */
function readExtensions(certDer: Uint8Array): Map<string, Uint8Array> {
  const cert = readTlv(certDer, 0, "certificate");
  if (cert.tag !== 0x30) {
    throw new C2paCredentialError(
      "C2PA_SIGNING_CERT: certificate is not a DER SEQUENCE",
    );
  }
  const tbs = readTlv(cert.content, 0, "tbsCertificate");
  if (tbs.tag !== 0x30) {
    throw new C2paCredentialError(
      "C2PA_SIGNING_CERT: tbsCertificate is not a DER SEQUENCE",
    );
  }
  const body = tbs.content;
  let offset = 0;
  // Optional [0] EXPLICIT version.
  if (body[offset] === 0xa0) {
    offset = readTlv(body, offset, "version").end;
  }
  // serialNumber, signature, issuer, validity, subject, subjectPublicKeyInfo.
  for (let i = 0; i < 6; i += 1) {
    offset = readTlv(body, offset, "tbsCertificate field").end;
  }
  // Optional [1] issuerUniqueID, [2] subjectUniqueID, then [3] extensions.
  let extensions: DerTlv | undefined;
  while (offset < body.length) {
    const element = readTlv(body, offset, "tbsCertificate tail");
    if (element.tag === 0xa3) {
      extensions = element;
      break;
    }
    if (element.tag !== 0xa1 && element.tag !== 0xa2) {
      throw new C2paCredentialError(
        "C2PA_SIGNING_CERT: unexpected element in tbsCertificate",
      );
    }
    offset = element.end;
  }
  const out = new Map<string, Uint8Array>();
  if (extensions === undefined) return out;
  const seq = readTlv(extensions.content, 0, "extensions");
  let cursor = 0;
  while (cursor < seq.content.length) {
    const ext = readTlv(seq.content, cursor, "extension");
    cursor = ext.end;
    let inner = 0;
    const oidTlv = readTlv(ext.content, inner, "extension OID");
    inner = oidTlv.end;
    // Optional critical BOOLEAN sits between the OID and the value OCTET
    // STRING; peek it and skip only when it is actually there.
    const maybeCritical = readTlv(
      ext.content,
      inner,
      "extension criticality or value",
    );
    if (maybeCritical.tag === 0x01) {
      inner = maybeCritical.end;
    }
    const value = readTlv(ext.content, inner, "extension value");
    out.set(decodeOid(oidTlv.content), value.content);
  }
  return out;
}

/** Parses a DER BIT STRING and reports whether the named bit (MSB-first) is set. */
function bitSet(bitString: Uint8Array, bitIndex: number): boolean {
  const bitStringTlv = readTlv(bitString, 0, "BIT STRING");
  if (bitStringTlv.tag !== 0x03 || bitStringTlv.content.length < 1)
    return false;
  const unused = bitStringTlv.content[0] as number;
  const byteIndex = 1 + Math.floor(bitIndex / 8);
  if (byteIndex >= bitStringTlv.content.length) return false;
  const bit = 7 - (bitIndex % 8);
  if (unused > bit && byteIndex === bitStringTlv.content.length - 1)
    return false;
  return (((bitStringTlv.content[byteIndex] as number) >> bit) & 1) === 1;
}

// ---------------------------------------------------------------------------
// Credential parsing
// ---------------------------------------------------------------------------

function parsePrivateKey(value: string): KeyObject {
  let key: KeyObject;
  try {
    key = createPrivateKey({ key: value, format: "pem" });
  } catch {
    throw new C2paCredentialError(
      "C2PA_SIGNING_KEY is not a readable PEM private key. Supply the PKCS#8 " +
        "private key (PEM, `-----BEGIN PRIVATE KEY-----`) that matches " +
        "C2PA_SIGNING_CERT — see docs/runbooks/c2pa-certificates.md.",
    );
  }
  if (key.type !== "private") {
    throw new C2paCredentialError("C2PA_SIGNING_KEY must be a private key");
  }
  const kind = key.asymmetricKeyType;
  if (kind === "rsa") {
    const bits = key.asymmetricKeyDetails?.modulusLength ?? 0;
    if (bits < MIN_RSA_BITS) {
      throw new C2paCredentialError(
        `C2PA_SIGNING_KEY: RSA keys below ${MIN_RSA_BITS} bits are rejected by the ` +
          `C2PA certificate profile (got ${bits}).`,
      );
    }
  } else if (kind === "ec") {
    const curve = key.asymmetricKeyDetails?.namedCurve ?? "";
    if (!SUPPORTED_EC_CURVES.has(curve)) {
      throw new C2paCredentialError(
        `C2PA_SIGNING_KEY: unsupported EC curve "${curve}". Use P-256, P-384 or P-521.`,
      );
    }
  } else if (kind !== "ed25519") {
    throw new C2paCredentialError(
      `C2PA_SIGNING_KEY: unsupported key type "${kind ?? "unknown"}". ` +
        `C2PA accepts RSA (>= ${MIN_RSA_BITS} bits), EC (P-256/P-384/P-521) and Ed25519.`,
    );
  }
  return key;
}

function parseChain(value: string): X509Certificate[] {
  const chain: X509Certificate[] = [];
  for (const block of value.split(/-----BEGIN CERTIFICATE-----/)) {
    const pem = block.trim();
    if (pem === "") continue;
    const end = pem.indexOf("-----END CERTIFICATE-----");
    const body = end >= 0 ? pem.slice(0, end) : pem;
    try {
      chain.push(
        new X509Certificate(
          `-----BEGIN CERTIFICATE-----\n${body.trim()}\n-----END CERTIFICATE-----`,
        ),
      );
    } catch {
      throw new C2paCredentialError(
        "C2PA_SIGNING_CERT contains a block that is not a valid PEM certificate.",
      );
    }
  }
  if (chain.length === 0) {
    throw new C2paCredentialError(
      "C2PA_SIGNING_CERT holds no PEM certificate. Supply the claim-signing " +
        "certificate first, then any intermediate CA certificates (root optional).",
    );
  }
  return chain;
}

/**
 * Parses and validates `C2PA_SIGNING_KEY` + `C2PA_SIGNING_CERT` against the
 * C2PA certificate profile (§14.5.1) as far as `node:crypto` can check it —
 * the same rules `c2pa-rs` enforces at signing time, moved to startup so a
 * broken credential fails visibly with a precise message instead of failing
 * opaquely on the first image.
 *
 * @throws C2paCredentialError naming the offending variable and rule.
 */
export function parseC2paSigningCredentials(
  keyPem: string,
  certChainPem: string,
): C2paSigningCredentials {
  const privateKey = parsePrivateKey(keyPem);
  const chain = parseChain(certChainPem);
  const endEntity = chain[0] as X509Certificate;
  const now = new Date();

  const fail = (message: string): never => {
    throw new C2paCredentialError(`C2PA_SIGNING_CERT: ${message}`);
  };

  // --- end-entity profile ---------------------------------------------------
  if (endEntity.ca) {
    fail(
      "the first certificate is a CA (basicConstraints CA:TRUE). The claim " +
        "signer must be an end-entity certificate.",
    );
  }
  if (endEntity.validFromDate > now || endEntity.validToDate < now) {
    fail(
      `the certificate is not valid right now (validity ` +
        `${endEntity.validFromDate.toISOString()} .. ${endEntity.validToDate.toISOString()}).`,
    );
  }
  if (
    !SUPPORTED_CERT_SIGNATURE_ALGORITHMS.has(endEntity.signatureAlgorithmOid)
  ) {
    fail(
      `certificate signature algorithm ${endEntity.signatureAlgorithmOid} is not ` +
        `accepted by the C2PA profile (RSA/ECDSA with SHA-256/384/512, RSASSA-PSS, Ed25519).`,
    );
  }

  // `keyUsage` on X509Certificate exposes the EKU OIDs (see module docs).
  const ekus = endEntity.keyUsage ?? [];
  if (ekus.includes(EKU_ANY)) {
    fail(
      `the 'any' EKU (${EKU_ANY}) is rejected by the C2PA profile. Assert ` +
        `${EKU_EMAIL_PROTECTION} or ${EKU_C2PA_CLAIM_SIGNING}.`,
    );
  }
  if (ekus.includes(EKU_TIME_STAMPING) || ekus.includes(EKU_OCSP_SIGNING)) {
    fail(
      "timeStamping/ocspSigning EKUs are not claim-signing purposes. Remove " +
        `them and assert ${EKU_EMAIL_PROTECTION} or ${EKU_C2PA_CLAIM_SIGNING}.`,
    );
  }
  if (
    !ekus.includes(EKU_EMAIL_PROTECTION) &&
    !ekus.includes(EKU_C2PA_CLAIM_SIGNING)
  ) {
    fail(
      `the certificate has no accepted EKU. Required: ${EKU_EMAIL_PROTECTION} ` +
        `(emailProtection) or ${EKU_C2PA_CLAIM_SIGNING} (c2pa-kp-claimSigning).`,
    );
  }

  const extensions = readExtensions(new Uint8Array(endEntity.raw));
  const keyUsage =
    extensions.get(EXT_KEY_USAGE) ??
    fail(
      "the certificate has no Key Usage extension; digitalSignature must be asserted.",
    );
  if (!bitSet(keyUsage, 0)) {
    fail(
      "the certificate is missing the digitalSignature key usage (C2PA §14.5.1).",
    );
  }
  if (bitSet(keyUsage, 5)) {
    fail(
      "keyCertSign is only allowed for CA certificates, not the claim signer.",
    );
  }
  if (!extensions.has(EXT_AUTHORITY_KEY_ID)) {
    fail(
      "the certificate has no Authority Key Identifier. Issue it from a CA " +
        "(openssl: authorityKeyIdentifier=keyid:always) — see the runbook.",
    );
  }
  if (!extensions.has(EXT_SUBJECT_KEY_ID)) {
    fail(
      "the certificate has no Subject Key Identifier (openssl: " +
        "subjectKeyIdentifier=hash).",
    );
  }

  // --- key/certificate binding ----------------------------------------------
  if (!endEntity.checkPrivateKey(privateKey)) {
    throw new C2paCredentialError(
      "C2PA_SIGNING_KEY does not match the certificate in C2PA_SIGNING_CERT.",
    );
  }

  // --- chain linkage ----------------------------------------------------------
  const selfSigned =
    chain.length === 1 && endEntity.issuer === endEntity.subject;
  if (chain.length > 1 && endEntity.issuer === endEntity.subject) {
    fail("the end-entity certificate is self-signed but a chain follows it.");
  }
  for (let i = 1; i < chain.length; i += 1) {
    const child = chain[i - 1] as X509Certificate;
    const parent = chain[i] as X509Certificate;
    if (parent.validFromDate > now || parent.validToDate < now) {
      fail(
        `chain certificate ${i} (${parent.subject}) is not valid right now.`,
      );
    }
    if (child.issuer !== parent.subject || !child.verify(parent.publicKey)) {
      fail(
        `chain certificate ${i} does not sign certificate ${i - 1}: order the ` +
          "chain end-entity first, each issuer directly after its child.",
      );
    }
  }

  return {
    privateKey,
    chain,
    endEntity,
    selfSigned,
    // `fingerprint256` is colon-separated uppercase; operators compare it
    // against `openssl x509 -fingerprint -sha256` output, so normalise.
    fingerprintSha256: endEntity.fingerprint256
      .replaceAll(":", "")
      .toLowerCase(),
  };
}
