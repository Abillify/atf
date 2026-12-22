// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Receipts for the actions of AI agents after
 * draft-noa-scitt-ai-agent-receipt-01: the closed JSON record with its native
 * signature, the hash chain, and the signed checkpoint of a chain's head.
 *
 * The COSE envelope is in `noa-envelope.ts`, the verifier in `noa-verify.ts`.
 */

import {
	type Json,
	type JsonObject,
	has,
	instant,
	isObject,
	jcs,
	sha256,
	toHex,
	utf8,
	without,
} from "./json.ts";
import type { KeyEntry, Keyring } from "./keyring.ts";
import { type ReceiptSigner, sign, verifySignature } from "./signature.ts";

export const NOA_RECEIPT_SPEC = "noa.receipt/0.1";
export const NOA_CHECKPOINT_SPEC = "noa.checkpoint/0.1";

const RECEIPT_TAG = "NOA-Receipt-v0.1-sig:";
const CHECKPOINT_TAG = "NOA-Checkpoint-v0.1-sig:";

export const PRINCIPALS = ["HUMAN", "SERVICE", "POLICY", "SANDBOX_SIM"] as const;
export const RISK_CLASSES = ["LOW", "MEDIUM", "HIGH", "CRITICAL", "IRREVERSIBLE"] as const;
export const GOVERNANCE_MODES = ["off", "shadow", "approvals_on", "on"] as const;
export const VERDICTS = [
	"ALLOWED",
	"BLOCKED",
	"DEFERRED",
	"EXECUTED",
	"FAILED",
	"ROLLED_BACK",
	"SIMULATED",
] as const;

export interface NoaSignature {
	readonly alg: "ed25519";
	readonly kid: string;
	readonly value: string;
}

export interface NoaReceipt {
	readonly spec: typeof NOA_RECEIPT_SPEC;
	readonly id: string;
	readonly ts: string;
	readonly scope: { readonly tenant?: string; readonly chain: string };
	readonly agent: {
		readonly id: string;
		readonly model?: string | null;
		readonly principal: (typeof PRINCIPALS)[number];
	};
	readonly action: {
		readonly id: string;
		readonly canonical: string;
		readonly riskClass: (typeof RISK_CLASSES)[number];
		readonly paramsHash: string;
		readonly reversible: boolean;
		readonly rollbackRef?: string | null;
	};
	readonly governance: {
		readonly mode: (typeof GOVERNANCE_MODES)[number];
		readonly verdict: (typeof VERDICTS)[number];
		readonly sandboxed: boolean;
		readonly ruleId?: string | null;
		readonly approval?: { readonly by: string; readonly at: string } | null;
		readonly compliance?: {
			readonly policyHash: string;
			readonly readSetHash: string;
			readonly inputsHash: string;
			readonly verdict?: "ALLOW" | "DENY";
		} | null;
	};
	readonly chain: { readonly seq: number; readonly prevHash: string | null; readonly hash: string };
	readonly sig: NoaSignature;
}

export interface NoaCheckpoint {
	readonly spec: typeof NOA_CHECKPOINT_SPEC;
	readonly chain: string;
	readonly highestSeq: number;
	readonly headHash: string;
	readonly ts: string;
	readonly sig: NoaSignature;
}

/** Why a value is not what its place requires, or undefined. */
type Check = (value: Json, path: string) => string | undefined;

const test =
	(expected: string, accepts: (value: Json) => boolean): Check =>
	(value, path) =>
		accepts(value) ? undefined : `${path} is not ${expected}`;
const string = test("a string", (value) => typeof value === "string");
const text = test("a non-empty string", (value) => typeof value === "string" && value !== "");
const bool = test("a boolean", (value) => typeof value === "boolean");
const seq = test("a sequence number", (value) => Number.isSafeInteger(value) && Number(value) >= 0);
const time = test("an RFC 3339 date-time", (value) => instant(value) !== undefined);
const digest = test("a SHA-256 digest", (value) => matches(value, /^sha256:[0-9a-f]{64}$/));
const oneOf = (values: readonly string[]): Check =>
	test(`one of ${values.join(", ")}`, (value) => values.includes(value as string));
const orNull =
	(check: Check): Check =>
	(value, path) =>
		value === null ? undefined : check(value, path);

function matches(value: Json, pattern: RegExp): boolean {
	return typeof value === "string" && pattern.test(value);
}

/** A closed object: a member ending in `?` may be absent, others may not exist. */
function closed(members: Record<string, Check>): Check {
	const known = Object.entries(members).map(([name, check]) => ({
		name: name.replace("?", ""),
		optional: name.endsWith("?"),
		check,
	}));
	const names = new Set(known.map(({ name }) => name));
	return (value, path) => {
		const at = path || "the record";
		if (!isObject(value)) return `${at} is not an object`;
		if (Object.keys(value).some((name) => !names.has(name))) return `${at} has an unknown member`;
		for (const { name, optional, check } of known) {
			const inner = path ? `${path}.${name}` : name;
			if (!has(value, name)) {
				if (optional) continue;
				return `${inner} is missing`;
			}
			const problem = check(value[name] as Json, inner);
			if (problem !== undefined) return problem;
		}
		return undefined;
	};
}

const signature = closed({
	alg: oneOf(["ed25519"]),
	kid: text,
	value: test("a canonical Ed25519 signature in base64", (value) => signatureBytes(value) !== undefined),
});

const receiptShape = closed({
	spec: oneOf([NOA_RECEIPT_SPEC]),
	id: test(
		"a string of 1 to 128 code points",
		(value) => typeof value === "string" && value !== "" && [...value].length <= 128,
	),
	ts: time,
	scope: closed({ "tenant?": string, chain: text }),
	agent: closed({ id: text, "model?": orNull(string), principal: oneOf(PRINCIPALS) }),
	action: closed({
		id: text,
		canonical: text,
		riskClass: oneOf(RISK_CLASSES),
		paramsHash: test("a digest", (value) => matches(value, /^(?:hmac-)?sha256:[0-9a-f]{64}$/)),
		reversible: bool,
		"rollbackRef?": orNull(string),
	}),
	governance: closed({
		mode: oneOf(GOVERNANCE_MODES),
		verdict: oneOf(VERDICTS),
		sandboxed: bool,
		"ruleId?": orNull(string),
		"approval?": orNull(closed({ by: string, at: time })),
		"compliance?": orNull(
			closed({
				policyHash: digest,
				readSetHash: digest,
				inputsHash: digest,
				"verdict?": oneOf(["ALLOW", "DENY"]),
			}),
		),
	}),
	chain: closed({ seq, prevHash: orNull(digest), hash: digest }),
	sig: signature,
});

const checkpointShape = closed({
	spec: oneOf([NOA_CHECKPOINT_SPEC]),
	chain: text,
	highestSeq: seq,
	headHash: digest,
	ts: time,
	sig: signature,
});

/** The combinations that would let one record say two things (section 3.1). */
function contradiction({ agent, action, governance }: NoaReceipt): string | undefined {
	const simulated = agent.principal === "SANDBOX_SIM" || governance.verdict === "SIMULATED";
	if (simulated && !governance.sandboxed) return "a simulated action is not marked as sandboxed";
	if (action.reversible) return undefined;
	if ((action.rollbackRef ?? null) !== null) return "rollbackRef on an irreversible action";
	return governance.verdict === "ROLLED_BACK" ? "an irreversible action was rolled back" : undefined;
}

/** Why a parsed value is no receipt of this profile, or undefined. */
export function receiptProblem(value: Json): string | undefined {
	return receiptShape(value, "") ?? contradiction(value as unknown as NoaReceipt);
}

/** Why a parsed value is no checkpoint of this profile, or undefined. */
export function checkpointProblem(value: Json): string | undefined {
	return checkpointShape(value, "");
}

/** Whether every string of a value is in Normalization Form C. */
export function isNfc(value: Json): boolean {
	const canonical = jcs(value);
	return canonical.normalize("NFC") === canonical;
}

/** The 64 bytes of a signature in its only accepted base64 spelling. */
function signatureBytes(value: Json): Uint8Array | undefined {
	if (typeof value !== "string") return undefined;
	try {
		const bytes = Uint8Array.fromBase64(value);
		return bytes.length === 64 && bytes.toBase64() === value ? bytes : undefined;
	} catch {
		return undefined;
	}
}

/** The digest that a record's signature covers and that `chain.hash` spells out. */
async function recordDigest(record: JsonObject): Promise<Uint8Array> {
	const { chain, sig, ...rest } = record;
	const input = {
		...rest,
		// A checkpoint's `chain` is a string and stays.
		chain: isObject(chain) ? without(chain, "hash") : (chain as Json),
		sig: without(sig as JsonObject, "value"),
	};
	return sha256(utf8(jcs(input)));
}

/** The `chain.hash` a receipt must carry. */
export async function receiptHash(receipt: NoaReceipt): Promise<string> {
	return `sha256:${toHex(await recordDigest(receipt as unknown as JsonObject))}`;
}

const message = (tag: string, digestBytes: Uint8Array): Uint8Array =>
	Uint8Array.from([...utf8(tag), ...digestBytes]);

/** What a check of one signature against the keyring found. */
export interface SignatureResult {
	readonly status: "valid" | "invalid" | "no_key";
	/** More than one key is known under the identifier. */
	readonly ambiguous: boolean;
	/** Why keys of the ring were left out. */
	readonly unusable?: string;
}

/** Checks a signature with every Ed25519 key of an identifier: exactly one must fit. */
export async function checkSignature(
	entries: readonly KeyEntry[] | undefined,
	value: Uint8Array,
	signed: Uint8Array,
): Promise<SignatureResult> {
	const all = entries ?? [];
	// The same key listed twice is one candidate, not a collision.
	const keys = [
		...new Map(
			all.flatMap(({ key }) => (key?.alg === "EdDSA" ? [[toHex(key.raw), key] as const] : [])),
		).values(),
	];
	const problem = all.find(({ key }) => key?.alg !== "EdDSA");
	const unusable = problem && { unusable: problem.problem ?? "not an Ed25519 key" };
	const ambiguous = keys.length > 1;
	if (keys.length === 0) return { status: "no_key", ambiguous, ...unusable };
	const results = await Promise.all(keys.map((key) => verifySignature(key, value, signed)));
	const fitting = results.filter(Boolean).length;
	return { status: fitting === 1 ? "valid" : "invalid", ambiguous, ...unusable };
}

/** Checks the native signature of a well-formed receipt or checkpoint. */
export async function checkNativeSignature(
	record: NoaReceipt | NoaCheckpoint,
	keys: Keyring,
): Promise<SignatureResult> {
	const tag = record.spec === NOA_RECEIPT_SPEC ? RECEIPT_TAG : CHECKPOINT_TAG;
	return checkSignature(
		keys.get(record.sig.kid),
		signatureBytes(record.sig.value) ?? new Uint8Array(),
		message(tag, await recordDigest(record as unknown as JsonObject)),
	);
}

/** What a producer supplies: everything but the hash and the signature. */
export type NoaReceiptContent = Omit<NoaReceipt, "spec" | "chain" | "sig"> & {
	readonly chain: Omit<NoaReceipt["chain"], "hash">;
};

async function signRecord(
	record: JsonObject,
	tag: string,
	signer: ReceiptSigner,
	problem: (value: Json) => string | undefined,
): Promise<JsonObject> {
	if ((signer.alg ?? "EdDSA") !== "EdDSA") throw new Error("noa: only Ed25519 is allowed");
	const sig = { alg: "ed25519", kid: signer.kid };
	const digestBytes = await recordDigest({ ...record, sig });
	const value = (await sign(signer, message(tag, digestBytes))).toBase64();
	const chain = record.chain as Json;
	const signed: JsonObject = {
		...record,
		chain: isObject(chain) ? { ...chain, hash: `sha256:${toHex(digestBytes)}` } : chain,
		sig: { ...sig, value },
	};
	const reason = problem(signed) ?? (isNfc(signed) ? undefined : "a string is not in NFC");
	if (reason !== undefined) throw new Error(`noa: ${reason}`);
	return signed;
}

/** Signs a receipt. @throws when the content breaks a rule of the profile */
export async function createReceipt(
	content: NoaReceiptContent,
	signer: ReceiptSigner,
): Promise<NoaReceipt> {
	const record = { spec: NOA_RECEIPT_SPEC, ...content } as unknown as JsonObject;
	return (await signRecord(record, RECEIPT_TAG, signer, receiptProblem)) as unknown as NoaReceipt;
}

/** Signs a checkpoint of the chain whose head is `head`. */
export async function createCheckpoint(
	head: NoaReceipt,
	ts: string,
	signer: ReceiptSigner,
): Promise<NoaCheckpoint> {
	const record: JsonObject = {
		spec: NOA_CHECKPOINT_SPEC,
		chain: head.scope.chain,
		highestSeq: head.chain.seq,
		headHash: head.chain.hash,
		ts,
	};
	const signed = await signRecord(record, CHECKPOINT_TAG, signer, checkpointProblem);
	return signed as unknown as NoaCheckpoint;
}

/** The bytes of a bare receipt or checkpoint: its JCS form. */
export function encodeRecord(record: NoaReceipt | NoaCheckpoint): Uint8Array {
	return utf8(jcs(record as unknown as Json));
}
