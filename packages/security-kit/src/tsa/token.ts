// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * TSTInfo (RFC 3161 §2.4.2) and the extraction helpers that pull it out of a
 * timestamp token (`ContentInfo` → `SignedData` → `eContent`). Part of the
 * RFC 3161 client of ADR 0068 (a); cryptographic verification lives in
 * `verify.ts`.
 *
 * Schema classes use imperative `AsnType`/`AsnProp` calls (no decorators) so
 * the security-kit stays loadable under Node's native type-stripping — see
 * `schema.ts` for the rationale.
 */

import {
  Attribute,
  ContentInfo,
  type EncapsulatedContentInfo,
  id_signedData,
  SignedData,
  type SignerInfo,
} from "@peculiar/asn1-cms";
import {
  AsnArray,
  AsnIntegerArrayBufferConverter,
  AsnParser,
  AsnProp,
  AsnPropTypes,
  AsnSerializer,
  AsnType,
  AsnTypeTypes,
  type OctetString,
} from "@peculiar/asn1-schema";
import { MessageImprint, OID_CT_TSTINFO } from "./schema.ts";

/**
 * ```asn1
 * Accuracy ::= SEQUENCE {
 *   seconds        INTEGER           OPTIONAL,
 *   millis     [0] INTEGER  (1..999) OPTIONAL,
 *   micros     [1] INTEGER  (1..999) OPTIONAL }
 * ```
 */
export class Accuracy {
  seconds?: number;
  millis?: number;
  micros?: number;

  constructor(params?: Partial<Accuracy>) {
    Object.assign(this, params);
  }
}
AsnType({ type: AsnTypeTypes.Sequence })(Accuracy);
AsnProp({ type: AsnPropTypes.Integer, optional: true })(Accuracy.prototype, "seconds");
AsnProp({ type: AsnPropTypes.Integer, context: 0, implicit: true, optional: true })(
  Accuracy.prototype,
  "millis",
);
AsnProp({ type: AsnPropTypes.Integer, context: 1, implicit: true, optional: true })(
  Accuracy.prototype,
  "micros",
);

/**
 * ```asn1
 * TSTInfo ::= SEQUENCE {
 *   version         INTEGER { v1(1) },
 *   policy          TSAPolicyId,
 *   messageImprint  MessageImprint,
 *   serialNumber    INTEGER,
 *   genTime         GeneralizedTime,
 *   accuracy        Accuracy OPTIONAL,
 *   ordering        BOOLEAN DEFAULT FALSE,
 *   nonce           INTEGER OPTIONAL,
 *   tsa             [0] GeneralNames OPTIONAL,
 *   extensions      [1] IMPLICIT Extensions OPTIONAL }
 * ```
 *
 * `serialNumber` and `nonce` are kept as raw big-endian two's-complement bytes
 * (`AsnIntegerArrayBufferConverter`) so values wider than
 * `Number.MAX_SAFE_INTEGER` — common for TSAs — survive round-tripping.
 */
export class TSTInfo {
  version!: number;
  policy!: string;
  messageImprint!: MessageImprint;
  serialNumber!: ArrayBuffer;
  genTime!: Date;
  accuracy?: Accuracy;
  ordering: boolean = false;
  nonce?: ArrayBuffer;
  /**
   * Raw DER inside the `[0]` tag. Kept unparsed on purpose: RFC 3161 defines
   * `tsa [0] GeneralNames` but real-world TSAs (OpenSSL included) emit
   * `[0] GeneralName` without the SEQUENCE OF wrapper. Verification does not
   * use this field; `tsaGeneralNamesDer()` decodes it best-effort.
   */
  tsa?: ArrayBuffer;
  extensions?: ArrayBuffer;

  constructor(params?: Partial<TSTInfo>) {
    Object.assign(this, params);
  }
}
AsnType({ type: AsnTypeTypes.Sequence })(TSTInfo);
AsnProp({ type: AsnPropTypes.Integer })(TSTInfo.prototype, "version");
AsnProp({ type: AsnPropTypes.ObjectIdentifier })(TSTInfo.prototype, "policy");
AsnProp({ type: MessageImprint })(TSTInfo.prototype, "messageImprint");
AsnProp({ type: AsnPropTypes.Integer, converter: AsnIntegerArrayBufferConverter })(
  TSTInfo.prototype,
  "serialNumber",
);
AsnProp({ type: AsnPropTypes.GeneralizedTime })(TSTInfo.prototype, "genTime");
AsnProp({ type: Accuracy, optional: true })(TSTInfo.prototype, "accuracy");
AsnProp({ type: AsnPropTypes.Boolean, defaultValue: false, optional: true })(
  TSTInfo.prototype,
  "ordering",
);
AsnProp({
  type: AsnPropTypes.Integer,
  converter: AsnIntegerArrayBufferConverter,
  optional: true,
})(TSTInfo.prototype, "nonce");
AsnProp({ type: AsnPropTypes.Any, context: 0, optional: true })(TSTInfo.prototype, "tsa");
AsnProp({ type: AsnPropTypes.Any, context: 1, implicit: true, optional: true })(
  TSTInfo.prototype,
  "extensions",
);

/**
 * A parsed timestamp token: the `ContentInfo` envelope plus the byte-exact DER
 * of the pieces whose bytes matter for verification.
 */
export interface TimestampToken {
  /** Byte-exact DER of the whole `ContentInfo` (what `verifyTsaToken` stores). */
  readonly der: Uint8Array;
  readonly contentInfo: ContentInfo;
  readonly signedData: SignedData;
  readonly encapContentInfo: EncapsulatedContentInfo;
  /** Byte-exact DER of the `eContent` contents = the TSTInfo SEQUENCE. */
  readonly tstInfoDer: Uint8Array;
  readonly tstInfo: TSTInfo;
  /** RFC 3161 requires exactly one signer; empty when the token has none. */
  readonly signerInfos: readonly SignerInfo[];
}

/**
 * Unwraps a timestamp token (`ContentInfo(signedData)`) and its `TSTInfo`.
 * Throws `TsaTokenError` on anything that is not a well-formed TSTInfo token;
 * cryptographic verification is `verifyTsaToken`'s job, not this function's.
 */
export function parseTimestampToken(tokenDer: Uint8Array): TimestampToken {
  let contentInfo: ContentInfo;
  try {
    contentInfo = AsnParser.parse(tokenDer, ContentInfo);
  } catch (error) {
    throw new TsaTokenError(`token is not a ContentInfo: ${errorMessage(error)}`);
  }
  if (contentInfo.contentType !== id_signedData) {
    throw new TsaTokenError(
      `token contentType is ${contentInfo.contentType}, expected id-signedData (${id_signedData})`,
    );
  }
  // `ContentInfo.content` is `[0] EXPLICIT SignedData`; the parser hands back
  // the inner SignedData bytes byte-exactly, so parsing them preserves the
  // exact DER the signer covered.
  let signedData: SignedData;
  try {
    signedData = AsnParser.parse(contentInfo.content, SignedData);
  } catch (error) {
    throw new TsaTokenError(`token content is not SignedData: ${errorMessage(error)}`);
  }
  const eci = signedData.encapContentInfo;
  if (eci.eContentType !== OID_CT_TSTINFO) {
    throw new TsaTokenError(
      `eContentType is ${eci.eContentType}, expected id-ct-TSTInfo (${OID_CT_TSTINFO})`,
    );
  }
  const eContent = eci.eContent?.single ?? eci.eContent?.any;
  if (eContent === undefined) throw new TsaTokenError("token has no eContent");
  const tstInfoDer = toArrayBufferView(eContent);
  let tstInfo: TSTInfo;
  try {
    tstInfo = AsnParser.parse(tstInfoDer, TSTInfo);
  } catch (error) {
    throw new TsaTokenError(`eContent is not TSTInfo: ${errorMessage(error)}`);
  }
  return {
    der: tokenDer,
    contentInfo,
    signedData,
    encapContentInfo: eci,
    tstInfoDer,
    tstInfo,
    signerInfos: signedData.signerInfos,
  };
}

/**
 * The bytes the CMS signature covers when the signer used authenticated
 * attributes (RFC 5652 §5.4): the DER `SET OF Attribute` with the implicit
 * `[0]` context tag replaced by the universal SET tag (0x31). Uses the
 * byte-exact `signedAttrsRaw` the parser kept when available, otherwise a
 * re-encoding of the parsed attributes. Returns `undefined` when the signer
 * used no authenticated attributes (the signature then covers `eContent`).
 */
export function signedAttrsHashBytes(
  signerInfo: SignerInfo,
): Uint8Array<ArrayBuffer> | undefined {
  if (signerInfo.signedAttrsRaw) {
    const raw = new Uint8Array(signerInfo.signedAttrsRaw);
    // The parser keeps the full implicit `[0]` TLV; RFC 5652 hashes it with
    // the tag swapped to universal SET (length and content unchanged).
    if (raw[0] === 0xa0) {
      const swapped = new Uint8Array(raw);
      swapped[0] = 0x31;
      return swapped;
    }
    return raw;
  }
  if (!signerInfo.signedAttrs || signerInfo.signedAttrs.length === 0) return undefined;
  return new Uint8Array(AsnSerializer.serialize(new SignedAttrsSet(signerInfo.signedAttrs)));
}

/** `SignedAttrs ::= SET OF Attribute` — used only by the re-encode fallback. */
export class SignedAttrsSet extends AsnArray<Attribute> {
  constructor(items?: Attribute[]) {
    super(items);
  }
}
AsnType({ type: AsnTypeTypes.Set, itemType: Attribute })(SignedAttrsSet);

/** Normalises `OctetString | ArrayBuffer` (the eContent CHOICE shapes). */
function toArrayBufferView(value: OctetString | ArrayBuffer): Uint8Array {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
}

/** Find a signed attribute by OID. */
export function findSignedAttr(
  signerInfo: SignerInfo,
  oid: string,
): Attribute | undefined {
  return signerInfo.signedAttrs?.find((attr) => attr.attrType === oid);
}

/**
 * Decodes raw big-endian two's-complement bytes (as produced by
 * `AsnIntegerArrayBufferConverter`) into a `bigint`, so nonces and serial
 * numbers can be compared without depending on a specific DER width.
 */
export function integerBytesToBigInt(bytes: ArrayBuffer | Uint8Array): bigint {
  const view = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (view.length === 0) return 0n;
  let value = 0n;
  for (const byte of view) value = (value << 8n) | BigInt(byte);
  if ((view[0] ?? 0) & 0x80) value -= 1n << BigInt(view.length * 8);
  return value;
}

export class TsaTokenError extends Error {
  override readonly name = "TsaTokenError";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
