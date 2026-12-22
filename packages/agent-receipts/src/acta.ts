// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Signed decision receipts after draft-farley-acta-signed-receipts-04: issuing,
 * verifying, and checking the links between receipts.
 *
 * The verifier combines its checks as section 5.4 says: `invalid` when any
 * check ran and failed, `undecidable` when none failed and one could not run,
 * `valid` only when all of them passed.
 */

import {
	decodeUtf8,
	has,
	instant,
	isObject,
	type Json,
	JsonError,
	type JsonObject,
	jcs,
	parseJson,
	sha256Uri,
	utf8,
	without,
} from "./json.ts";
import type { KeyEntry, Keyring } from "./keyring.ts";
import {
	importEd25519,
	importJwk,
	type ReceiptSigner,
	type SignatureAlgorithm,
	sign,
	type VerificationKey,
	verifySignature,
} from "./signature.ts";

export const ACTA_DECISION_TYPE = "protectmcp:decision";
export const ACTA_DECISIONS = ["allow", "deny", "rate_limit", "require_approval"] as const;

export interface ActaReceipt {
	readonly payload: JsonObject;
	readonly signature: {
		readonly alg: SignatureAlgorithm;
		readonly kid: string;
		readonly sig: string;
	};
}

/** The payload of an access decision receipt, without what the issuer adds. */
export interface ActaDecision {
	readonly tool_name: string;
	readonly decision: (typeof ACTA_DECISIONS)[number];
	readonly issued_at: string;
	readonly [member: string]: Json | undefined;
}

/** The link a successor carries: the digest of the whole receipt, signature included. */
export function actaLink(receipt: Json): Promise<string> {
	return sha256Uri(jcs(receipt));
}

/**
 * Issues an access decision receipt in the envelope shape.
 *
 * @param previous the receipt this one follows; the first one of a chain has none
 * @throws when the payload breaks a rule of the draft
 */
export async function issueDecision(
	decision: ActaDecision,
	signer: ReceiptSigner,
	previous?: ActaReceipt,
): Promise<ActaReceipt> {
	const members = Object.entries(decision).filter(([, value]) => value !== undefined);
	const payload = {
		...Object.fromEntries(members),
		type: ACTA_DECISION_TYPE,
		issuer_id: signer.kid,
		...(previous && { previousReceiptHash: await actaLink(previous as unknown as Json) }),
	} as JsonObject;
	const problem = payloadProblems(payload)[0];
	if (problem !== undefined) throw new Error(`acta: ${problem}`);
	if (has(payload, "signature")) throw new Error("acta: the payload must not carry a signature");
	if (previous === undefined && has(payload, "previousReceiptHash")) {
		throw new Error("acta: a link needs the receipt it points to");
	}
	const sig = (await sign(signer, utf8(jcs(payload)))).toHex();
	return { payload, signature: { alg: signer.alg ?? "EdDSA", kid: signer.kid, sig } };
}

/** Members sections 2.2 and 3.1 require; reported apart from the outcome. */
function payloadProblems(payload: JsonObject): string[] {
	const problems: string[] = [];
	const requireText = (member: string): void => {
		if (typeof payload[member] !== "string") problems.push(`${member} is missing or not a string`);
	};
	requireText("type");
	requireText("issuer_id");
	if (instant(payload.issued_at) === undefined) problems.push("issued_at is not a date-time");
	if (payload.type === ACTA_DECISION_TYPE) {
		requireText("tool_name");
		if (!ACTA_DECISIONS.some((decision) => decision === payload.decision)) {
			problems.push("decision is not one of the four values");
		}
	}
	return problems;
}

export type ActaOutcome = "valid" | "invalid" | "undecidable";

/** A check that did not pass: it failed (`invalid`) or could not run (`undecidable`). */
export interface ActaFinding {
	readonly outcome: "invalid" | "undecidable";
	readonly code: string;
	readonly detail: string;
}

/**
 * What the key source says about the key at `issued_at`. `no_window`: nothing,
 * so whether the key was valid then is not established.
 */
export type ActaKeyStatus = "inside" | "outside" | "no_window" | "not_applied";

export interface ActaReport {
	readonly outcome: ActaOutcome;
	/** The finding that decided the outcome. */
	readonly code?: string;
	readonly findings: readonly ActaFinding[];
	readonly shape?: "envelope" | "flat";
	readonly keyStatus: ActaKeyStatus;
	readonly kid?: string;
	/** The signed object; trust it only when the outcome is `valid`. */
	readonly payload?: JsonObject;
	/** The link the receipt carries, as read. */
	readonly link: "none" | "null" | "sha256" | "unreadable";
	/** Set when a predecessor was supplied. */
	readonly followsPrevious?: boolean;
	/** Members that sections 2.2 and 3.1 require and that are not there. */
	readonly conformance: readonly string[];
	readonly warnings: readonly string[];
}

export interface ActaVerifyOptions {
	readonly keys: Keyring;
	/** The receipt this one is said to follow. */
	readonly previous?: Json;
	/** A key without a validity window makes the outcome undecidable. */
	readonly requireWindow?: boolean;
	/** Honours `revoked_at` of the key source, which no draft defines yet. */
	readonly checkRevocation?: boolean;
}

interface Shape {
	readonly shape: "envelope" | "flat";
	/** The object the signature covers. */
	readonly signed: JsonObject;
	readonly alg: Json | undefined;
	readonly kid: Json | undefined;
	readonly sig: Json | undefined;
}

/** Finds out which of the two shapes a receipt has (section 5.2). */
function shapeOf(value: Json): Shape | undefined {
	if (!isObject(value)) return undefined;
	const { payload, signature } = value;
	if (isObject(signature) && isObject(payload) && Object.keys(value).length === 2) {
		// Only these three: nothing else in the unsigned object may reach the checks.
		const { alg, kid, sig } = signature;
		return { shape: "envelope", signed: payload, alg, kid, sig };
	}
	if (typeof signature !== "string") return undefined;
	const signed = without(value, "signature");
	return { shape: "flat", signed, alg: value.alg ?? value.algorithm, kid: value.kid, sig: signature };
}

/** The algorithm a receipt declares; flat receipts in the field write `ed25519`. */
function algorithmOf({ alg, shape }: Shape): SignatureAlgorithm | undefined {
	if (shape === "flat" && alg === "ed25519") return "EdDSA";
	return (["EdDSA", "ES256", "ML-DSA-65"] as const).find((known) => known === alg);
}

/** A key the receipt carries itself. It is compared, never used. */
async function carriedKeys({ signed }: Shape): Promise<VerificationKey[]> {
	const candidates = [signed.public_key, signed.jwk].filter((value) => value !== undefined);
	const read = async (value: Json | undefined): Promise<VerificationKey[]> => {
		try {
			if (typeof value === "string") return [await importEd25519(Uint8Array.fromHex(value))];
			return isObject(value) ? [await importJwk(value)] : [];
		} catch {
			return [];
		}
	};
	return (await Promise.all(candidates.map(read))).flat();
}

type Report = { -readonly [K in keyof ActaReport]: ActaReport[K] } & {
	findings: ActaFinding[];
	conformance: string[];
	warnings: string[];
};

type AddFinding = (outcome: ActaFinding["outcome"], code: string, detail: string) => void;

async function checkSignature(shape: Shape, keys: Keyring, add: AddFinding): Promise<KeyEntry | undefined> {
	const alg = algorithmOf(shape);
	if (alg === undefined) {
		add("undecidable", "unsupported_algorithm", "the declared algorithm is not supported");
		return undefined;
	}
	const entries = typeof shape.kid === "string" ? (keys.get(shape.kid) ?? []) : [];
	const carried = await carriedKeys(shape);
	if (entries.length === 0) {
		if (has(shape.signed, "public_key") || has(shape.signed, "jwk")) {
			add("undecidable", "embedded_key_rejected", "the only key is the one the receipt carries");
		} else {
			add("undecidable", "no_public_key", "no trusted key for the key identifier");
		}
		return undefined;
	}
	const usable = entries.filter(({ key }) => key?.alg === alg);
	if (usable.length === 0) {
		const detail = entries.find(({ problem }) => problem)?.problem ?? "the trusted key is for another algorithm";
		add("undecidable", "unusable_public_key", detail);
		return undefined;
	}
	const { sig } = shape;
	const bytes = typeof sig === "string" && /^(?:[0-9a-f]{2})+$/.test(sig) ? Uint8Array.fromHex(sig) : undefined;
	const message = utf8(jcs(shape.signed));
	const fits = await Promise.all(
		usable.map(({ key }) => bytes !== undefined && key !== undefined && verifySignature(key, bytes, message)),
	);
	const entry = usable[fits.indexOf(true)];
	if (entry?.key === undefined) {
		add("invalid", "invalid_signature", "the signature does not verify under the trusted key");
		return undefined;
	}
	const trusted = entry.key.raw.toHex();
	if (carried.some(({ raw }) => raw.toHex() !== trusted)) {
		add("invalid", "embedded_key_mismatch", "the receipt carries another key than the trusted one");
	}
	return entry;
}

function checkWindow(
	{ validFrom, validUntil, windowProblem, revokedAt }: KeyEntry,
	issuedAt: number | undefined,
	options: ActaVerifyOptions,
	add: AddFinding,
): ActaKeyStatus {
	if (options.checkRevocation === true && revokedAt !== undefined) {
		if (issuedAt === undefined) add("undecidable", "revocation_not_applied", "issued_at is not a date-time");
		else if (issuedAt >= revokedAt) add("invalid", "key_revoked", "issued after the key was revoked");
	}
	if (windowProblem !== undefined) {
		add("undecidable", "key_window_not_applied", windowProblem);
		return "not_applied";
	}
	if (validFrom === undefined && validUntil === undefined) {
		if (options.requireWindow === true) {
			add("undecidable", "key_window_missing", "the key source provides no validity window");
		}
		return "no_window";
	}
	if (issuedAt === undefined) {
		add("undecidable", "key_window_not_applied", "issued_at is not a date-time");
		return "not_applied";
	}
	if (issuedAt >= (validFrom ?? -Infinity) && issuedAt < (validUntil ?? Infinity)) return "inside";
	add("invalid", "key_outside_validity_window", "issued outside the validity window of the key");
	return "outside";
}

const LINK = /^(?:sha256:)?[0-9a-f]{64}$/;
const OTHER_ALGORITHM = /^(?!sha256:)[a-z0-9][a-z0-9._+-]*:/i;

/** Reads the form of a link (section 5.7), without a predecessor. */
function checkLink(signed: JsonObject, report: Report, add: AddFinding): void {
	const link = signed.previousReceiptHash;
	if (link === undefined) return;
	if (link === null) {
		report.link = "null";
		report.warnings.push("the issuer emitted a null link, which it must not");
		return;
	}
	if (typeof link === "string" && LINK.test(link)) {
		report.link = "sha256";
		if (!link.startsWith("sha256:")) {
			report.warnings.push("the link has no algorithm prefix, which only old revisions allowed");
		}
		return;
	}
	report.link = "unreadable";
	if (typeof link === "string" && OTHER_ALGORITHM.test(link)) {
		add("undecidable", "unsupported_chain_hash_algorithm", "the link names another algorithm than SHA-256");
	} else {
		add("invalid", "malformed_chain_link", "the link is not a SHA-256 digest");
	}
}

async function checkPrevious(signed: JsonObject, previous: Json, report: Report, add: AddFinding): Promise<void> {
	const expected = await actaLink(previous);
	const link = signed.previousReceiptHash;
	report.followsPrevious = link === expected || link === expected.slice("sha256:".length);
	// An unreadable link already has its own finding.
	if (report.followsPrevious || report.link === "unreadable") return;
	add("invalid", "chain_break", "the receipt does not follow the supplied predecessor");
}

/** Verifies one receipt. Never throws for what the receipt contains. */
export async function verifyActaReceipt(
	input: Uint8Array | Json,
	options: ActaVerifyOptions,
): Promise<ActaReport> {
	const report: Report = {
		outcome: "valid",
		findings: [],
		keyStatus: "not_applied",
		link: "none",
		conformance: [],
		warnings: [],
	};
	const add: AddFinding = (outcome, code, detail) => {
		report.findings.push({ outcome, code, detail });
	};
	await check(input, options, report, add);
	const deciding = report.findings.find(({ outcome }) => outcome === "invalid") ?? report.findings[0];
	if (deciding !== undefined) {
		report.outcome = deciding.outcome;
		report.code = deciding.code;
	}
	return report;
}

async function check(
	input: Uint8Array | Json,
	options: ActaVerifyOptions,
	report: Report,
	add: AddFinding,
): Promise<void> {
	let value: Json;
	try {
		value = input instanceof Uint8Array ? parseJson(decodeUtf8(input)) : input;
	} catch (error) {
		if (!(error instanceof JsonError)) throw error;
		add("undecidable", "malformed_json", error.message);
		return;
	}
	const shape = shapeOf(value);
	if (shape === undefined) {
		add("undecidable", "unknown_format", "neither of the two receipt shapes");
		return;
	}
	const { signed, kid } = shape;
	report.shape = shape.shape;
	report.payload = signed;
	report.conformance.push(...payloadProblems(signed));
	if (typeof kid === "string") report.kid = kid;

	if (has(signed, "signature")) {
		add("invalid", "signature_in_signing_input", "the signed object carries a signature member");
	}
	if (shape.shape === "envelope" && has(signed, "issuer_id") && signed.issuer_id !== kid) {
		add("invalid", "issuer_mismatch", "issuer_id is not the key identifier");
	}
	const entry = await checkSignature(shape, options.keys, add);
	if (entry !== undefined) {
		report.keyStatus = checkWindow(entry, instant(signed.issued_at), options, add);
	}
	checkLink(signed, report, add);
	if (options.previous !== undefined) await checkPrevious(signed, options.previous, report, add);
}

export interface ActaSequenceReport {
	readonly outcome: ActaOutcome;
	readonly receipts: readonly ActaReport[];
	/** Where each chain begins (position in the sequence). */
	readonly chains: readonly { readonly start: number; readonly predecessorMissing: boolean }[];
	/** Positions of receipts that do not follow the one before them. */
	readonly breaks: readonly number[];
}

/**
 * Reads a log: a receipt without a link begins a chain, one with a link must
 * follow the receipt before it. Interleaved chains have to be split first.
 */
export async function verifyActaSequence(
	receipts: readonly Json[],
	options: Omit<ActaVerifyOptions, "previous">,
): Promise<ActaSequenceReport> {
	const linkOf = (receipt: Json): Json => shapeOf(receipt)?.signed.previousReceiptHash ?? null;
	const reports = await Promise.all(
		receipts.map((receipt, at) => {
			const previous = at > 0 && linkOf(receipt) !== null ? receipts[at - 1] : undefined;
			return verifyActaReceipt(receipt, previous === undefined ? options : { ...options, previous });
		}),
	);
	const outcomes = new Set(reports.map(({ outcome }) => outcome));
	return {
		outcome: outcomes.has("invalid")
			? "invalid"
			: outcomes.has("undecidable") || reports.length === 0
				? "undecidable"
				: "valid",
		receipts: reports,
		chains: receipts.flatMap((receipt, start) =>
			start === 0 || linkOf(receipt) === null
				? [{ start, predecessorMissing: linkOf(receipt) !== null }]
				: [],
		),
		breaks: reports.flatMap(({ findings }, at) =>
			findings.some(({ code }) => code === "chain_break") ? [at] : [],
		),
	};
}
