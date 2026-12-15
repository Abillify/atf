// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Fail-closed cryptographic verification of RFC 3161 timestamp tokens
 * (ADR 0068 (a)). Every failed check yields an invalid result — there is no
 * "verify anyway" path. Digest and signature work uses WebCrypto only.
 *
 * The verification list mirrors ADR 0068: TSTInfo version, message imprint
 * equality, nonce equality, plausible genTime, signer certificate with a
 * critical `id-kp-timeStamping` EKU, chain to a configured trust anchor
 * (each link's signature verified), `eContentType = id-ct-TSTInfo` (checked
 * by `parseTimestampToken`), CMS signature over the authenticated attributes
 * (or the TSTInfo when absent), `messageDigest` over the TSTInfo bytes, and
 * the configured policy OID.
 */

import {
  type Attribute,
  id_contentType,
  id_messageDigest,
  type SignerInfo,
} from "@peculiar/asn1-cms";
import {
  AlgorithmIdentifier as AsnAlgorithmIdentifier,
  BasicConstraints,
  Certificate,
  ExtendedKeyUsage,
  type Extension,
  id_ce_basicConstraints,
  id_ce_extKeyUsage,
  id_ce_keyUsage,
  id_ce_subjectKeyIdentifier,
  id_kp_timeStamping,
  KeyUsage,
  type Name,
} from "@peculiar/asn1-x509";
import {
  AsnConvert,
  AsnParser,
  AsnProp,
  AsnPropTypes,
  AsnType,
  AsnTypeTypes,
} from "@peculiar/asn1-schema";
import { OID_CT_TSTINFO, OID_SHA256 } from "./schema.ts";
import {
  findSignedAttr,
  integerBytesToBigInt,
  parseTimestampToken,
  signedAttrsHashBytes,
  type TimestampToken,
} from "./token.ts";

/** WebCrypto hash names accepted for digests inside timestamp tokens. */
const DIGEST_ALGORITHMS: Record<string, "SHA-256" | "SHA-384" | "SHA-512"> = {
  "2.16.840.1.101.3.4.2.1": "SHA-256",
  "2.16.840.1.101.3.4.2.2": "SHA-384",
  "2.16.840.1.101.3.4.2.3": "SHA-512",
};

/** SPKI algorithm OIDs we can import through WebCrypto. */
const OID_RSA_ENCRYPTION = "1.2.840.113549.1.1.1";
const OID_EC_PUBLIC_KEY = "1.2.840.10045.2.1";
const OID_ED25519 = "1.3.101.112";

/**
 * ```asn1
 * RSASSA-PSS-params ::= SEQUENCE {
 *   hashAlgorithm      [0] HashAlgorithm DEFAULT sha1,
 *   maskGenAlgorithm   [1] MaskGenAlgorithm DEFAULT mgf1SHA1,
 *   saltLength         [2] INTEGER DEFAULT 20,
 *   trailerField       [3] INTEGER DEFAULT 1 }
 * ```
 * Only used to read hash and salt length out of RSA-PSS algorithms.
 */
class AsnRsaPssParams {
  hashAlgorithm?: AsnAlgorithmIdentifier;
  maskGenAlgorithm?: AsnAlgorithmIdentifier;
  saltLength?: number;

  constructor(params?: Partial<AsnRsaPssParams>) {
    Object.assign(this, params);
  }
}
AsnType({ type: AsnTypeTypes.Sequence })(AsnRsaPssParams);
AsnProp({ type: AsnAlgorithmIdentifier, context: 0, optional: true })(
  AsnRsaPssParams.prototype,
  "hashAlgorithm",
);
AsnProp({ type: AsnAlgorithmIdentifier, context: 1, optional: true })(
  AsnRsaPssParams.prototype,
  "maskGenAlgorithm",
);
AsnProp({ type: AsnPropTypes.Integer, context: 2, optional: true })(
  AsnRsaPssParams.prototype,
  "saltLength",
);

type WebHash = "SHA-256" | "SHA-384" | "SHA-512";

interface SignatureSpec {
  /** Argument for `crypto.subtle.importKey("spki", ...)`. */
  readonly importAlgorithm: unknown;
  /** Argument for `crypto.subtle.verify(...)`. */
  readonly verifyAlgorithm: unknown;
}

function digestByteLength(hash: WebHash): number {
  return hash === "SHA-256" ? 32 : hash === "SHA-384" ? 48 : 64;
}

/**
 * Resolve a certificate public-key algorithm plus a signature algorithm into
 * a WebCrypto verification spec. Returns `undefined` for anything outside the
 * supported set (fail-closed).
 *
 * `fallbackHash` handles the CMS `DigestEncryptionAlgorithmIdentifier` case:
 * some TSAs (OpenSSL included) sign with bare `rsaEncryption`, where the hash
 * is not part of the signature algorithm but given by the signer's
 * `digestAlgorithm`. Wire-wise that is identical to the combined OID.
 */
function resolveSignatureSpec(
  spkiAlgOid: string,
  sigAlg: AsnAlgorithmIdentifier,
  fallbackHash?: WebHash,
): SignatureSpec | undefined {
  switch (sigAlg.algorithm) {
    case "1.2.840.113549.1.1.11": // sha256WithRSAEncryption
    case "1.2.840.113549.1.1.12":
    case "1.2.840.113549.1.1.13": {
      if (spkiAlgOid !== OID_RSA_ENCRYPTION) return undefined;
      const hash = pkcs1Hash(sigAlg.algorithm);
      return {
        importAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash },
        verifyAlgorithm: "RSASSA-PKCS1-v1_5",
      };
    }
    case "1.2.840.113549.1.1.10": {
      // rsassa-pss — hash and salt length come from the parameters.
      if (spkiAlgOid !== OID_RSA_ENCRYPTION || !sigAlg.parameters) return undefined;
      let params: AsnRsaPssParams;
      try {
        params = AsnParser.parse(sigAlg.parameters, AsnRsaPssParams);
      } catch {
        return undefined;
      }
      const hash = params.hashAlgorithm
        ? DIGEST_ALGORITHMS[params.hashAlgorithm.algorithm]
        : undefined;
      if (!hash) return undefined;
      // RFC 4055: the default salt length equals the hash length.
      const saltLength = params.saltLength ?? digestByteLength(hash);
      return {
        importAlgorithm: { name: "RSA-PSS", hash },
        verifyAlgorithm: { name: "RSA-PSS", saltLength },
      };
    }
    case "1.2.840.10045.4.3.2": // ecdsa-with-SHA256
    case "1.2.840.10045.4.3.3":
    case "1.2.840.10045.4.3.4": {
      if (spkiAlgOid !== OID_EC_PUBLIC_KEY) return undefined;
      const hash = ecdsaHash(sigAlg.algorithm);
      return {
        importAlgorithm: { name: "ECDSA", hash },
        verifyAlgorithm: { name: "ECDSA", hash },
      };
    }
    case OID_ED25519: {
      if (spkiAlgOid !== OID_ED25519) return undefined;
      return { importAlgorithm: { name: "Ed25519" }, verifyAlgorithm: "Ed25519" };
    }
    case OID_RSA_ENCRYPTION: {
      // DigestEncryptionAlgorithmIdentifier: hash from the signer's digestAlgorithm.
      if (spkiAlgOid !== OID_RSA_ENCRYPTION || !fallbackHash) return undefined;
      return pkcs1(fallbackHash);
    }
    default:
      return undefined;
  }
}

function pkcs1(hash: WebHash): SignatureSpec {
  return {
    importAlgorithm: { name: "RSASSA-PKCS1-v1_5", hash },
    verifyAlgorithm: "RSASSA-PKCS1-v1_5",
  };
}

function pkcs1Hash(oid: string): WebHash {
  return oid === "1.2.840.113549.1.1.12" ? "SHA-384" : oid === "1.2.840.113549.1.1.13" ? "SHA-512" : "SHA-256";
}

function ecdsaHash(oid: string): WebHash {
  return oid === "1.2.840.10045.4.3.3" ? "SHA-384" : oid === "1.2.840.10045.4.3.4" ? "SHA-512" : "SHA-256";
}

/**
 * Verify `signature` over `data` with the public key of `issuerCert`. The
 * algorithm comes from the signed certificate's own `signature` field (X.509:
 * the TBS records the algorithm its issuer used), the key from the issuer.
 */
async function verifyWithCert(
  issuerCert: Certificate,
  signatureAlg: AsnAlgorithmIdentifier,
  signature: ArrayBuffer,
  data: Uint8Array<ArrayBuffer>,
): Promise<boolean> {
  const spki = issuerCert.tbsCertificate.subjectPublicKeyInfo;
  const spec = resolveSignatureSpec(spki.algorithm.algorithm, signatureAlg);
  if (!spec) return false;
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "spki",
      AsnConvert.serialize(spki),
      spec.importAlgorithm as RsaHashedImportParams,
      false,
      ["verify"],
    );
  } catch {
    return false;
  }
  try {
    return await crypto.subtle.verify(
      spec.verifyAlgorithm as AlgorithmIdentifier,
      key,
      signature,
      data,
    );
  } catch {
    return false;
  }
}

/** Machine-readable reasons for a failed verification (fail-closed). */
export type TsaVerifyReason =
  | "token_malformed"
  | "version_unsupported"
  | "hash_algorithm"
  | "imprint_mismatch"
  | "nonce_mismatch"
  | "policy_mismatch"
  | "gentime_implausible"
  | "no_signer"
  | "signer_cert_missing"
  | "signer_eku"
  | "chain_not_trusted"
  | "cert_not_valid"
  | "digest_unsupported"
  | "signature_alg_unsupported"
  | "signature_invalid"
  | "signed_attrs_incomplete"
  | "message_digest_mismatch";

export interface TsaVerifyResult {
  readonly valid: boolean;
  readonly reason?: TsaVerifyReason;
  readonly detail?: string;
}

export interface TsaVerifyOptions {
  /** The SHA-256 imprint that was sent to the TSA (32 bytes). */
  readonly expectedHash: Uint8Array;
  /** The nonce of the request, when one was sent. */
  readonly expectedNonce?: ArrayBuffer | Uint8Array;
  /** Trust anchors as DER bytes or PEM strings. At least one is required. */
  readonly trustAnchors: readonly (Uint8Array | string)[];
  /** When set, the token policy must match exactly. */
  readonly policyOid?: string;
  /** Reference time for genTime plausibility (injectable for tests). */
  readonly now?: Date;
  /** How far genTime may lie in the future. Default 300 000 ms. */
  readonly maxFutureSkewMs?: number;
  /** When set, tokens with an older genTime are rejected. Default: no limit. */
  readonly maxAgeMs?: number;
}

const DEFAULT_FUTURE_SKEW_MS = 300_000;
const MAX_CHAIN_DEPTH = 5;

function invalid(reason: TsaVerifyReason, detail?: string): TsaVerifyResult {
  return { valid: false, reason, detail };
}

/**
 * Verify a timestamp token against the request it answers and a set of trust
 * anchors. Never throws for malformed input; failures are reported through
 * the returned result (fail-closed: anything unparseable is invalid).
 */
export async function verifyTsaToken(
  token: Uint8Array | TimestampToken,
  options: TsaVerifyOptions,
): Promise<TsaVerifyResult> {
  let parsed: TimestampToken;
  if (token instanceof Uint8Array) {
    try {
      parsed = parseTimestampToken(token);
    } catch (error) {
      return invalid("token_malformed", error instanceof Error ? error.message : String(error));
    }
  } else {
    parsed = token;
  }

  const tst = parsed.tstInfo;
  if (tst.version !== 1) {
    return invalid("version_unsupported", `TSTInfo version ${tst.version}`);
  }

  // Message imprint: the client only ever sends SHA-256 (ADR 0068).
  if (tst.messageImprint.hashAlgorithm.algorithm !== OID_SHA256) {
    return invalid("hash_algorithm", tst.messageImprint.hashAlgorithm.algorithm);
  }
  if (!bytesEqual(toBytes(tst.messageImprint.hashedMessage), options.expectedHash)) {
    return invalid("imprint_mismatch");
  }

  // Nonce equality, compared as integers so the DER width does not matter.
  if (options.expectedNonce !== undefined) {
    if (tst.nonce === undefined) return invalid("nonce_mismatch", "token has no nonce");
    if (integerBytesToBigInt(options.expectedNonce) !== integerBytesToBigInt(tst.nonce)) {
      return invalid("nonce_mismatch");
    }
  }

  if (options.policyOid !== undefined && tst.policy !== options.policyOid) {
    return invalid("policy_mismatch", `token policy ${tst.policy}`);
  }

  // genTime plausibility against the (injectable) reference time.
  const now = options.now ?? new Date();
  const skew = options.maxFutureSkewMs ?? DEFAULT_FUTURE_SKEW_MS;
  if (tst.genTime.getTime() > now.getTime() + skew) {
    return invalid("gentime_implausible", `genTime ${tst.genTime.toISOString()} in the future`);
  }
  if (options.maxAgeMs !== undefined && tst.genTime.getTime() < now.getTime() - options.maxAgeMs) {
    return invalid("gentime_implausible", `genTime ${tst.genTime.toISOString()} too old`);
  }

  const signerInfo = parsed.signerInfos[0];
  if (!signerInfo) return invalid("no_signer");

  const digestName = DIGEST_ALGORITHMS[signerInfo.digestAlgorithm.algorithm];
  if (!digestName) {
    return invalid("digest_unsupported", signerInfo.digestAlgorithm.algorithm);
  }

  // Authenticated attributes: when present they must carry contentType and
  // messageDigest (RFC 5652 §5.4) and messageDigest must cover the TSTInfo.
  const signedAttrs = signerInfo.signedAttrs;
  if (signedAttrs !== undefined && signedAttrs.length > 0) {
    const contentType = findSignedAttr(signerInfo, id_contentType);
    if (!contentType || !attrValueHasOid(contentType, OID_CT_TSTINFO)) {
      return invalid("signed_attrs_incomplete", "contentType attribute");
    }
    const messageDigest = findSignedAttr(signerInfo, id_messageDigest);
    if (!messageDigest) return invalid("signed_attrs_incomplete", "messageDigest attribute");
    const digest = await crypto.subtle.digest(digestName, toBytes(parsed.tstInfoDer));
    if (!attrValueHasDigest(messageDigest, digest)) return invalid("message_digest_mismatch");
  }

  // Signer certificate, matched through the SignerIdentifier.
  const tokenCerts = (parsed.signedData.certificates ?? [])
    .map((choice) => choice.certificate)
    .filter((cert): cert is Certificate => cert !== undefined);
  const anchors = parseTrustAnchors(options.trustAnchors);
  if (anchors.length === 0) return invalid("chain_not_trusted", "no trust anchors configured");

  const signerCert = findSignerCert(signerInfo, tokenCerts);
  if (!signerCert) return invalid("signer_cert_missing");

  const ekuError = checkTimeStampingEku(signerCert);
  if (ekuError) return ekuError;

  // RFC 3161 §2.4/2.5: the signer certificate must be valid at genTime.
  if (!isValidAt(signerCert, tst.genTime)) {
    return invalid("cert_not_valid", `signer certificate not valid at ${tst.genTime.toISOString()}`);
  }

  const chainError = await verifyChain(signerCert, tokenCerts, anchors, tst.genTime);
  if (chainError) return chainError;

  // CMS signature: over the authenticated attributes when present (with the
  // implicit [0] tag normalised to universal SET, RFC 5652 §5.4), otherwise
  // over the encapsulated content — here the TSTInfo bytes.
  const signerSpki = signerCert.tbsCertificate.subjectPublicKeyInfo;
  const spec = resolveSignatureSpec(
    signerSpki.algorithm.algorithm,
    signerInfo.signatureAlgorithm,
    digestName,
  );
  if (!spec) {
    return invalid("signature_alg_unsupported", signerInfo.signatureAlgorithm.algorithm);
  }
  const covered: Uint8Array<ArrayBuffer> =
    signedAttrsHashBytes(signerInfo) ?? toBytes(parsed.tstInfoDer);
  let key: CryptoKey;
  try {
    key = await crypto.subtle.importKey(
      "spki",
      AsnConvert.serialize(signerSpki),
      spec.importAlgorithm as RsaHashedImportParams,
      false,
      ["verify"],
    );
  } catch (error) {
    return invalid(
      "signature_alg_unsupported",
      `importKey failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
  let signatureValid: boolean;
  try {
    signatureValid = await crypto.subtle.verify(
      spec.verifyAlgorithm as AlgorithmIdentifier,
      key,
      // `signature` is an `OctetString` (structural view, not a real
      // TypedArray); WebCrypto needs concrete bytes.
      toBytes(signerInfo.signature),
      covered,
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) return invalid("signature_invalid");

  return { valid: true };
}

/**
 * Walk from the signer certificate up to a trust anchor, verifying every
 * link's signature. Intermediate certificates must be CA certificates
 * (`basicConstraints cA`, `keyCertSign` when a KeyUsage extension is
 * present) and valid at genTime. Anchor self-signatures are not checked —
 * anchors are trusted by configuration, not by proof.
 */
async function verifyChain(
  signerCert: Certificate,
  intermediates: readonly Certificate[],
  anchors: readonly Certificate[],
  genTime: Date,
): Promise<TsaVerifyResult | undefined> {
  let current = signerCert;
  const visited = new Set<Certificate>();
  for (let depth = 0; depth <= MAX_CHAIN_DEPTH; depth += 1) {
    if (visited.has(current)) return invalid("chain_not_trusted", "certificate loop");
    visited.add(current);

    const issuerDer = serializeName(current.tbsCertificate.issuer);
    const subjectDer = serializeName(current.tbsCertificate.subject);

    // The current certificate itself being an anchor terminates the chain.
    if (anchors.some((anchor) => bytesEqual(serializeName(anchor.tbsCertificate.subject), subjectDer) && bytesEqual(toBytes(anchor.tbsCertificate.serialNumber), toBytes(current.tbsCertificate.serialNumber)))) {
      return undefined;
    }

    const parent =
      anchors.find((anchor) => bytesEqual(serializeName(anchor.tbsCertificate.subject), issuerDer)) ??
      intermediates.find(
        (cert) =>
          !visited.has(cert) &&
          bytesEqual(serializeName(cert.tbsCertificate.subject), issuerDer),
      );
    if (!parent) return invalid("chain_not_trusted");

    const parentIsAnchor = anchors.includes(parent);
    if (!parentIsAnchor) {
      const caError = checkCaCert(parent, genTime);
      if (caError) return caError;
    }

    // Every non-anchor link must carry a valid signature from its parent.
    const signatureOk = await verifyWithCert(
      parent,
      current.tbsCertificate.signature,
      current.signatureValue,
      current.tbsCertificateRaw
        ? toBytes(current.tbsCertificateRaw)
        : toBytes(AsnConvert.serialize(current.tbsCertificate)),
    );
    if (!signatureOk) {
      return invalid("signature_invalid", `chain link at ${issuerLabel(parent)}`);
    }
    current = parent;
  }
  return invalid("chain_not_trusted", "chain too deep");
}

/** A chain issuer must be a valid CA at genTime. */
function checkCaCert(cert: Certificate, genTime: Date): TsaVerifyResult | undefined {
  if (!isValidAt(cert, genTime)) {
    return invalid("cert_not_valid", `${issuerLabel(cert)} not valid at ${genTime.toISOString()}`);
  }
  const bcExt = findExtension(cert, id_ce_basicConstraints);
  if (!bcExt) return invalid("chain_not_trusted", `${issuerLabel(cert)} lacks basicConstraints`);
  let bc: BasicConstraints;
  try {
    bc = AsnParser.parse(bcExt.extnValue, BasicConstraints);
  } catch {
    return invalid("chain_not_trusted", `${issuerLabel(cert)} basicConstraints unparseable`);
  }
  if (!bc.cA) return invalid("chain_not_trusted", `${issuerLabel(cert)} is not a CA`);
  const kuExt = findExtension(cert, id_ce_keyUsage);
  if (kuExt) {
    // keyCertSign must be set whenever a KeyUsage extension is present.
    let ku: KeyUsage;
    try {
      ku = AsnParser.parse(kuExt.extnValue, KeyUsage);
    } catch {
      return invalid("chain_not_trusted", `${issuerLabel(cert)} keyUsage unparseable`);
    }
    if (!ku.toJSON().includes("keyCertSign")) {
      return invalid("chain_not_trusted", `${issuerLabel(cert)} lacks keyCertSign`);
    }
  }
  return undefined;
}

function isValidAt(cert: Certificate, when: Date): boolean {
  const { notBefore, notAfter } = cert.tbsCertificate.validity;
  // `Time.getTime()` returns a `Date`, not an epoch number.
  return (
    notBefore.getTime().getTime() <= when.getTime() &&
    when.getTime() <= notAfter.getTime().getTime()
  );
}

function issuerLabel(cert: Certificate): string {
  try {
    return `certificate ${hex(toBytes(cert.tbsCertificate.serialNumber)).slice(0, 16)}`;
  } catch {
    return "certificate";
  }
}

function findExtension(cert: Certificate, oid: string): Extension | undefined {
  return cert.tbsCertificate.extensions?.find((ext) => ext.extnID === oid);
}

/** The RFC 3161 EKU rule: critical EKU extension containing id-kp-timeStamping. */
function checkTimeStampingEku(cert: Certificate): TsaVerifyResult | undefined {
  const ext = findExtension(cert, id_ce_extKeyUsage);
  if (!ext?.critical) {
    return invalid("signer_eku", "EKU extension missing or not critical");
  }
  let eku: ExtendedKeyUsage;
  try {
    eku = AsnParser.parse(ext.extnValue, ExtendedKeyUsage);
  } catch (error) {
    return invalid("signer_eku", error instanceof Error ? error.message : String(error));
  }
  if (!eku.includes(id_kp_timeStamping)) {
    return invalid("signer_eku", "id-kp-timeStamping not present");
  }
  return undefined;
}

/** Locate the signer certificate via `SignerIdentifier` (SKI or issuer+serial). */
function findSignerCert(signerInfo: SignerInfo, certs: readonly Certificate[]): Certificate | undefined {
  const sid = signerInfo.sid;
  if (sid.issuerAndSerialNumber) {
    const issuerDer = serializeName(sid.issuerAndSerialNumber.issuer);
    const serial = toBytes(sid.issuerAndSerialNumber.serialNumber);
    return certs.find(
      (cert) =>
        bytesEqual(serializeName(cert.tbsCertificate.issuer), issuerDer) &&
        bytesEqual(toBytes(cert.tbsCertificate.serialNumber), serial),
    );
  }
  if (sid.subjectKeyIdentifier) {
    const ski = toBytes(sid.subjectKeyIdentifier);
    return certs.find((cert) => {
      const value = subjectKeyIdentifierOf(cert);
      return value !== undefined && bytesEqual(value, ski);
    });
  }
  return undefined;
}

/** The raw subjectKeyIdentifier bytes of a certificate, when present. */
function subjectKeyIdentifierOf(cert: Certificate): Uint8Array | undefined {
  const ext = findExtension(cert, id_ce_subjectKeyIdentifier);
  if (!ext) return undefined;
  // The extension value is the DER of the OCTET STRING itself; unwrap it.
  return derUnwrapOctetString(ext.extnValue);
}

/** Unwrap the content of a DER OCTET STRING TLV (falls back to raw bytes). */
function derUnwrapOctetString(value: ArrayBuffer | ArrayBufferView): Uint8Array {
  const bytes = toBytes(value);
  if (bytes[0] !== 0x04) return bytes;
  const firstLen = bytes[1] ?? 0;
  if (firstLen < 0x80) return bytes.subarray(2, 2 + firstLen);
  const lenBytes = firstLen & 0x7f;
  let length = 0;
  for (let i = 0; i < lenBytes; i += 1) length = (length << 8) | (bytes[2 + i] ?? 0);
  return bytes.subarray(2 + lenBytes, 2 + lenBytes + length);
}

function serializeName(name: Name): Uint8Array {
  return toBytes(AsnConvert.serialize(name));
}

/** True when one of the attribute's DER values decodes to the given OID. */
function attrValueHasOid(attr: Attribute, oid: string): boolean {
  return attr.attrValues.some((value) => derOidToString(toBytes(value)) === oid);
}

/** True when one of the attribute's DER OCTET STRING values equals `digest`. */
function attrValueHasDigest(attr: Attribute, digest: ArrayBuffer): boolean {
  const want = new Uint8Array(digest);
  return attr.attrValues.some((value) => bytesEqual(derUnwrapOctetString(value), want));
}

/** Decode a DER OID TLV into dotted-decimal; `undefined` when malformed. */
function derOidToString(der: Uint8Array): string | undefined {
  if (der.length < 2 || der[0] !== 0x06) return undefined;
  const len = der[1] ?? 0;
  const body = der.subarray(2, 2 + len);
  if (body.length !== len || len === 0) return undefined;
  const parts: number[] = [];
  const first = body[0] ?? 0;
  parts.push(Math.floor(first / 40), first % 40);
  let value = 0;
  let complete = true;
  for (const byte of body.subarray(1)) {
    value = (value << 7) | (byte & 0x7f);
    if ((byte & 0x80) === 0) {
      parts.push(value);
      value = 0;
      complete = true;
    } else {
      complete = false;
    }
  }
  if (!complete) return undefined;
  return parts.join(".");
}

/**
 * Normalise `ArrayBuffer` / `ArrayBufferView` (including `OctetString`) into a
 * `Uint8Array` backed by a plain `ArrayBuffer`, as WebCrypto requires.
 */
function toBytes(value: ArrayBuffer | ArrayBufferView): Uint8Array<ArrayBuffer> {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (
    value.buffer instanceof ArrayBuffer &&
    value.byteOffset === 0 &&
    value.byteLength === value.buffer.byteLength
  ) {
    return new Uint8Array(value.buffer);
  }
  const out = new Uint8Array(value.byteLength);
  out.set(new Uint8Array(value.buffer, value.byteOffset, value.byteLength));
  return out;
}

function bytesEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) if (a[i] !== b[i]) return false;
  return true;
}

function hex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) out += byte.toString(16).padStart(2, "0");
  return out;
}

/** Parse trust anchors from DER bytes or PEM strings; unparseable anchors are dropped. */
function parseTrustAnchors(anchors: readonly (Uint8Array | string)[]): Certificate[] {
  const out: Certificate[] = [];
  for (const anchor of anchors) {
    try {
      const der = typeof anchor === "string" ? pemToDer(anchor) : anchor;
      out.push(AsnParser.parse(der, Certificate));
    } catch {
      // A broken anchor is not trusted; dropping it keeps verification fail-closed.
    }
  }
  return out;
}

/** Extract the first CERTIFICATE block from a PEM string. */
export function pemToDer(pem: string): Uint8Array {
  // indexOf-based extraction instead of a lazy [\s\S]*? regex: PEM input can
  // be attacker-supplied (TSA responses embed certificates), and the lazy
  // quantifier between fixed markers is a ReDoS sink. indexOf + slice is
  // linear and takes the first block, same as the regex did.
  const BEGIN = "-----BEGIN CERTIFICATE-----";
  const END = "-----END CERTIFICATE-----";
  const start = pem.indexOf(BEGIN);
  if (start === -1) throw new Error("no PEM certificate block found");
  const rest = pem.slice(start + BEGIN.length);
  const stop = rest.indexOf(END);
  if (stop === -1) throw new Error("no PEM certificate block found");
  const base64 = rest.slice(0, stop).replace(/[^A-Za-z0-9+/=]/g, "");
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}
