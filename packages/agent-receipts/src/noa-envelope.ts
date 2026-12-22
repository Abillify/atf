// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The COSE_Sign1 envelope of draft-noa-scitt-ai-agent-receipt-01, section 4,
 * and with CWT claims the SCITT Signed Statement of RFC 9943.
 */

import {
	type CborValue,
	cborDecode,
	cborEncode,
	cborMap,
	cborTagged,
	encodeSigStructure,
} from "@atf/security-kit/browser";
import type { Keyring } from "./keyring.ts";
import { checkSignature, encodeRecord, type NoaReceipt, type SignatureResult } from "./noa.ts";
import { type ReceiptSigner, sign } from "./signature.ts";

/** Ed25519 as RFC 9864 registers it. The older EdDSA (-8) is refused. */
const ALG_ED25519 = -19;
const COSE_SIGN1_TAG = 18;
const ALG = 1;
const CRIT = 2;
const CONTENT_TYPE = 3;
const KID = 4;
const CWT_CLAIMS = 15;
const X5CHAIN = 33;
const X5T = 34;
/** The header parameters this verifier can process when `crit` names them. */
const UNDERSTOOD: ReadonlySet<string | number> = new Set([ALG, CRIT, CONTENT_TYPE, KID, CWT_CLAIMS]);
const NO_AAD = new Uint8Array();

export interface StatementOptions {
	/** The authority on whose behalf the receipt is emitted (`iss`). */
	readonly issuer: string;
	/** Agreed with the transparency service, the draft registers none. */
	readonly contentType?: string;
}

/**
 * Puts a receipt into an envelope. With `statement` the envelope is a Signed
 * Statement that a transparency service may register; `sub` is the chain.
 */
export async function envelopeReceipt(
	receipt: NoaReceipt,
	signer: ReceiptSigner,
	statement?: StatementOptions,
): Promise<Uint8Array> {
	if ((signer.alg ?? "EdDSA") !== "EdDSA") throw new Error("noa: only Ed25519 is allowed");
	const header: [number, CborValue][] = [
		[ALG, ALG_ED25519],
		[KID, new TextEncoder().encode(signer.kid)],
	];
	if (statement !== undefined) {
		const claims: [number, CborValue][] = [
			[1, statement.issuer],
			[2, receipt.scope.chain],
		];
		header.push([CWT_CLAIMS, cborMap(claims)]);
		if (statement.contentType !== undefined) header.push([CONTENT_TYPE, statement.contentType]);
	}
	const protectedBytes = cborEncode(cborMap(header));
	const payload = encodeRecord(receipt);
	const signature = await sign(signer, encodeSigStructure(protectedBytes, NO_AAD, payload));
	return cborEncode(cborTagged(COSE_SIGN1_TAG, [protectedBytes, {}, payload, signature]));
}

/** What the envelope says and what of it was verified. */
export interface EnvelopeReport {
	readonly signature: SignatureResult["status"];
	readonly ambiguous: boolean;
	/** Where the key identifier was. */
	readonly kidBucket: "protected" | "unprotected";
	/** Who emitted the envelope; only a protected identifier names anybody. */
	readonly emitter?: string;
	/** Whether RFC 9943 and section 4.3 allow it as a Signed Statement. */
	readonly statement:
		| { readonly wellFormed: true; readonly issuer: string; readonly subject: string }
		| { readonly wellFormed: false; readonly problem: string };
	/** Why a key of the ring was left out. */
	readonly unusable?: string;
}

type Header = ReadonlyMap<string | number, CborValue>;

function header(value: CborValue | undefined): Header | undefined {
	if (typeof value !== "object" || value === null || value instanceof Uint8Array) return undefined;
	if (Array.isArray(value) || ("tag" in value && typeof value.tag === "number")) return undefined;
	return new Map(
		"entries" in value && Array.isArray(value.entries)
			? (value.entries as [string | number, CborValue][])
			: Object.entries(value as Record<string, CborValue>),
	);
}

const same = (a: Uint8Array, b: Uint8Array): boolean =>
	a.length === b.length && a.every((byte, index) => byte === b[index]);

/** The identifier as text, only if decoding loses nothing (section 4.1). */
function kidText(value: CborValue | undefined): string | undefined {
	if (!(value instanceof Uint8Array)) return undefined;
	const text = new TextDecoder("utf-8", { ignoreBOM: true }).decode(value);
	return same(new TextEncoder().encode(text), value) ? text : undefined;
}

function critProblem(protectedHeader: Header, unprotectedHeader: Header): string | undefined {
	if (unprotectedHeader.has(CRIT)) return "crit is not protected";
	if (!protectedHeader.has(CRIT)) return undefined;
	const labels = protectedHeader.get(CRIT);
	if (!Array.isArray(labels) || labels.length === 0) return "crit is not a list of labels";
	for (const label of labels as CborValue[]) {
		if (typeof label !== "string" && typeof label !== "number") return "crit is not a list of labels";
		if (!protectedHeader.has(label)) return "crit names a header that is not protected";
		if (!UNDERSTOOD.has(label)) return "crit names a header this verifier cannot process";
	}
	return undefined;
}

function readStatement(protectedHeader: Header, chain: string): EnvelopeReport["statement"] {
	const refuse = (problem: string) => ({ wellFormed: false, problem }) as const;
	const claims = header(protectedHeader.get(CWT_CLAIMS));
	const issuer = claims?.get(1);
	const subject = claims?.get(2);
	if (typeof issuer !== "string" || typeof subject !== "string") {
		return refuse("no protected CWT claims with iss and sub");
	}
	if (subject !== chain) return refuse("sub is not the chain of the receipt");
	if (!protectedHeader.has(KID)) return refuse("the key identifier is not protected");
	const certificate = protectedHeader.has(X5T) || protectedHeader.has(X5CHAIN);
	if (certificate && (issuer.length > 8192 || !/^[a-z][a-z0-9+.-]*:[^\s"<>\\^`{|}]*$/i.test(issuer))) {
		return refuse("iss is not a URI");
	}
	return { wellFormed: true, issuer, subject };
}

/** An envelope whose form is right, before its signature and payload are read. */
export interface OpenedEnvelope {
	readonly payload: Uint8Array;
	/** Checks the outer signature. */
	verify(chain: string, keys: Keyring): Promise<EnvelopeReport>;
}

/** Opens an envelope, or says why it is none of this profile. */
export function openEnvelope(bytes: Uint8Array): OpenedEnvelope | string {
	let message: CborValue;
	try {
		message = cborDecode(bytes);
	} catch {
		return "not deterministic CBOR";
	}
	const tagged = message as { tag?: unknown; value?: unknown } | null;
	if (tagged?.tag !== COSE_SIGN1_TAG || !Array.isArray(tagged.value) || tagged.value.length !== 4) {
		return "not a tagged COSE_Sign1";
	}
	const [protectedBytes, unprotectedMap, payload, signature] = tagged.value as CborValue[];
	if (!(payload instanceof Uint8Array)) return "the payload is not attached";
	if (!(protectedBytes instanceof Uint8Array) || !(signature instanceof Uint8Array)) {
		return "not a COSE_Sign1";
	}
	let protectedHeader: Header | undefined;
	try {
		const value = cborDecode(protectedBytes);
		if (same(cborEncode(value), protectedBytes)) protectedHeader = header(value);
	} catch {
		// Reported below: the header is not deterministic CBOR.
	}
	const unprotectedHeader = header(unprotectedMap);
	if (protectedHeader === undefined) return "the protected header is not a deterministic map";
	if (unprotectedHeader === undefined) return "the unprotected header is not a map";
	if (protectedHeader.get(ALG) !== ALG_ED25519) return "alg is not -19 (Ed25519)";
	const crit = critProblem(protectedHeader, unprotectedHeader);
	if (crit !== undefined) return crit;
	if (protectedHeader.has(CWT_CLAIMS) && unprotectedHeader.has(CWT_CLAIMS)) {
		return "CWT claims occur in both headers";
	}
	const kidBucket = protectedHeader.has(KID) ? "protected" : "unprotected";
	const kid = kidText((protectedHeader.has(KID) ? protectedHeader : unprotectedHeader).get(KID));
	if (kid === undefined) return "no readable key identifier";
	return {
		payload,
		async verify(chain, keys) {
			const signed = encodeSigStructure(protectedBytes, NO_AAD, payload);
			const { status, ...rest } = await checkSignature(keys.get(kid), signature, signed);
			return {
				signature: status,
				...rest,
				kidBucket,
				...(kidBucket === "protected" ? { emitter: kid } : {}),
				statement: readStatement(protectedHeader, chain),
			};
		},
	};
}
