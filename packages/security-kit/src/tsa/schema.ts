// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * RFC 3161 ASN.1 structures (ADR 0068 (a)) on top of `@peculiar/asn1-schema`.
 *
 * The schema classes are declared with imperative `AsnType`/`AsnProp` calls
 * instead of decorator syntax: the security-kit must stay loadable by Node's
 * native type-stripping (`node --test`), which cannot parse decorators. The
 * calls are exactly what the decorators would execute, so the stored schema is
 * identical to the decorator form — see `test/tsa.node.test.ts`.
 *
 * `TSTInfo` and the CMS envelope reuse `@peculiar/asn1-cms` /
 * `@peculiar/asn1-x509`; nothing here parses DER by hand.
 */

import { ContentInfo } from "@peculiar/asn1-cms";
import { AlgorithmIdentifier } from "@peculiar/asn1-x509";
import {
  AsnBitStringConverter,
  AsnIntegerArrayBufferConverter,
  AsnOctetStringConverter,
  AsnProp,
  AsnPropTypes,
  AsnType,
  AsnTypeTypes,
  AsnUtf8StringConverter,
} from "@peculiar/asn1-schema";

/** `id-sha256` — the only imprint hash ATF requests (ADR 0068 (a)). */
export const OID_SHA256 = "2.16.840.1.101.3.4.2.1";

/** `id-ct-TSTInfo` — the CMS `eContentType` of a timestamp token. */
export const OID_CT_TSTINFO = "1.2.840.113549.1.9.16.1.4";

/** `id-kp-timeStamping` — EKU the TSA signer certificate must carry. */
export const OID_EKU_TIME_STAMPING = "1.3.6.1.5.5.7.3.8";

/** PKIStatus values from RFC 3161 §2.4.2. */
export const PKI_STATUS = {
  granted: 0,
  grantedWithMods: 1,
  rejection: 2,
  waiting: 3,
  revocationWarning: 4,
  revocationNotification: 5,
} as const;

export type PkiStatusValue = (typeof PKI_STATUS)[keyof typeof PKI_STATUS];

/**
 * PKIFailureInfo bit positions (RFC 3161 §2.4.2, RFC 3161 §2.3). Bit 0 is the
 * most significant bit of the first BIT STRING content byte.
 */
export const PKI_FAILURE_INFO_BITS: Readonly<Record<number, string>> = {
  0: "badAlg",
  2: "badRequest",
  5: "badDataFormat",
  14: "timeNotAvailable",
  15: "unacceptedPolicy",
  16: "unacceptedExtension",
  17: "addInfoNotAvailable",
  25: "systemFailure",
};

/** Decodes a PKIFailureInfo BIT STRING (raw content bytes) into bit names. */
export function decodePkiFailureInfo(bits: ArrayBuffer | Uint8Array | undefined): string[] {
  if (bits === undefined) return [];
  const bytes = bits instanceof Uint8Array ? bits : new Uint8Array(bits);
  const names: string[] = [];
  for (const [position, name] of Object.entries(PKI_FAILURE_INFO_BITS)) {
    const bit = Number(position);
    const byte = bytes[bit >> 3];
    if (byte !== undefined && (byte & (0x80 >> (bit & 7))) !== 0) names.push(name);
  }
  return names;
}

/**
 * ```asn1
 * MessageImprint ::= SEQUENCE {
 *   hashAlgorithm  AlgorithmIdentifier,
 *   hashedMessage  OCTET STRING }
 * ```
 */
export class MessageImprint {
  hashAlgorithm!: AlgorithmIdentifier;
  hashedMessage!: ArrayBuffer;

  constructor(params?: Partial<MessageImprint>) {
    Object.assign(this, params);
  }
}
AsnType({ type: AsnTypeTypes.Sequence })(MessageImprint);
AsnProp({ type: AlgorithmIdentifier })(MessageImprint.prototype, "hashAlgorithm");
AsnProp({ type: AsnPropTypes.OctetString, converter: AsnOctetStringConverter })(
  MessageImprint.prototype,
  "hashedMessage",
);

/**
 * ```asn1
 * PKIStatusInfo ::= SEQUENCE {
 *   status        PKIStatus,               -- INTEGER, see PKI_STATUS
 *   statusString  PKIStatusStrings OPTIONAL,
 *   failInfo      PKIFailureInfo OPTIONAL } -- BIT STRING, see decodePkiFailureInfo
 * ```
 */
export class PKIStatusInfo {
  status!: number;
  statusString?: string[];
  failInfo?: ArrayBuffer;

  constructor(params?: Partial<PKIStatusInfo>) {
    Object.assign(this, params);
  }
}
AsnType({ type: AsnTypeTypes.Sequence })(PKIStatusInfo);
AsnProp({ type: AsnPropTypes.Integer })(PKIStatusInfo.prototype, "status");
AsnProp({
  type: AsnPropTypes.Utf8String,
  converter: AsnUtf8StringConverter,
  repeated: "sequence",
  optional: true,
})(PKIStatusInfo.prototype, "statusString");
AsnProp({ type: AsnPropTypes.BitString, converter: AsnBitStringConverter, optional: true })(
  PKIStatusInfo.prototype,
  "failInfo",
);

/**
 * ```asn1
 * TimeStampReq ::= SEQUENCE {
 *   version         INTEGER { v1(1) },
 *   messageImprint  MessageImprint,
 *   reqPolicy       TSAPolicyId OPTIONAL,
 *   nonce           INTEGER OPTIONAL,
 *   certReq         BOOLEAN DEFAULT FALSE,
 *   extensions      [0] IMPLICIT Extensions OPTIONAL }
 * ```
 *
 * `version` is declared without a DEFAULT so the serializer always emits it —
 * RFC 3161 clients are expected to send `v1` explicitly.
 */
export class TimeStampReq {
  version: number = 1;
  messageImprint!: MessageImprint;
  reqPolicy?: string;
  /** Raw big-endian two's-complement bytes; see `generateTsaNonce`. */
  nonce?: ArrayBuffer;
  certReq: boolean = false;
  extensions?: ArrayBuffer;

  constructor(params?: Partial<TimeStampReq>) {
    Object.assign(this, params);
  }
}
AsnType({ type: AsnTypeTypes.Sequence })(TimeStampReq);
AsnProp({ type: AsnPropTypes.Integer })(TimeStampReq.prototype, "version");
AsnProp({ type: MessageImprint })(TimeStampReq.prototype, "messageImprint");
AsnProp({ type: AsnPropTypes.ObjectIdentifier, optional: true })(TimeStampReq.prototype, "reqPolicy");
AsnProp({
  type: AsnPropTypes.Integer,
  converter: AsnIntegerArrayBufferConverter,
  optional: true,
})(TimeStampReq.prototype, "nonce");
AsnProp({ type: AsnPropTypes.Boolean, defaultValue: false, optional: true })(
  TimeStampReq.prototype,
  "certReq",
);
AsnProp({ type: AsnPropTypes.Any, context: 0, implicit: true, optional: true })(
  TimeStampReq.prototype,
  "extensions",
);

/**
 * ```asn1
 * TimeStampResp ::= SEQUENCE {
 *   status          PKIStatusInfo,
 *   timeStampToken  TimeStampToken OPTIONAL } -- ContentInfo(signedData)
 * ```
 *
 * Parsing with `raw: true` additionally fills `timeStampTokenRaw` with the
 * exact DER bytes of the token, which is what ATF stores on an anchor —
 * re-serialising could not prove byte fidelity.
 */
export class TimeStampResp {
  status!: PKIStatusInfo;
  timeStampToken?: ContentInfo;
  /** Filled by the parser (`raw: true`); not part of the ASN.1 schema. */
  timeStampTokenRaw?: ArrayBuffer;

  constructor(params?: Partial<TimeStampResp>) {
    Object.assign(this, params);
  }
}
AsnType({ type: AsnTypeTypes.Sequence })(TimeStampResp);
AsnProp({ type: PKIStatusInfo })(TimeStampResp.prototype, "status");
AsnProp({ type: ContentInfo, optional: true, raw: true })(TimeStampResp.prototype, "timeStampToken");
