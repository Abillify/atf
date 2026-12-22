// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The verifier of draft-noa-scitt-ai-agent-receipt-01.
 *
 * Every report says what was checked and what was not. A finding names the
 * object that failed and no other (section 8.3): a defective checkpoint never
 * fails the chain it came with, a missing key never becomes a broken signature.
 */

import { decodeUtf8, type Json, JsonError, jcs, parseJson } from "./json.ts";
import type { Keyring } from "./keyring.ts";
import {
	checkNativeSignature,
	checkpointProblem,
	isNfc,
	type NoaCheckpoint,
	type NoaReceipt,
	receiptHash,
	receiptProblem,
	type SignatureResult,
} from "./noa.ts";
import { type EnvelopeReport, openEnvelope } from "./noa-envelope.ts";

/** Which key identifiers may sign for which agent. */
export type IdentityManifest = ReadonlyMap<string, readonly string[]>;

export interface NoaVerifyOptions {
	readonly keys: Keyring;
	/** Without it, a report says only that some trusted key signed. */
	readonly manifest?: IdentityManifest;
	/**
	 * Accepts strings outside Normalization Form C. Default: such a receipt is
	 * malformed. The text is never normalized in either mode.
	 */
	readonly allowNonNfc?: boolean;
}

/**
 * - `malformed`: no receipt of this profile
 * - `tampered`: a signature or the hash does not fit
 * - `untrusted`: intact, but signed by a key the agent may not use
 * - `indeterminate`: a key needed for the answer is missing
 */
export type NoaOutcome = "valid" | "malformed" | "tampered" | "untrusted" | "indeterminate";

export interface ReceiptReport {
	readonly outcome: NoaOutcome;
	/** Why the outcome is not `valid`. Contains no value of the receipt. */
	readonly reason?: string;
	readonly form: "bare" | "enveloped";
	/** Present for every well-formed receipt. */
	readonly receipt?: NoaReceipt;
	/** The recomputed `chain.hash`. */
	readonly hash?: string;
	/** The signature that puts the receipt into its chain. */
	readonly native?: SignatureResult & { readonly kid: string };
	/** The signature of whoever emitted the envelope: another claim, maybe another party. */
	readonly envelope?: EnvelopeReport;
	/** Whether the manifest allows the native key for `agent.id`. */
	readonly agent?: "authorized" | "unauthorized" | "not_checked";
	/** What a reader must not conclude from this report. */
	readonly limits: readonly string[];
}

const LIMITS = {
	outcome: "A receipt is the issuer's account: it proves no outcome and no completion.",
	time: "Timestamps are chosen by the signer and prove no time.",
	keyLevel: "No identity manifest: some trusted key signed, not necessarily this agent.",
	approval: "The approval rests on an opaque name alone, not on a signature by that party.",
	unprotectedKid: "The envelope's key identifier is not signed and names nobody.",
	issuer: "The envelope's issuer is a string the signer asserts.",
};

function limitsOf(receipt: NoaReceipt, options: NoaVerifyOptions, envelope?: EnvelopeReport): string[] {
	const limits = [LIMITS.outcome, LIMITS.time];
	if (options.manifest === undefined) limits.push(LIMITS.keyLevel);
	if ((receipt.governance.approval ?? null) !== null) limits.push(LIMITS.approval);
	if (envelope?.kidBucket === "unprotected") limits.push(LIMITS.unprotectedKid);
	if (envelope?.statement.wellFormed) limits.push(LIMITS.issuer);
	return limits;
}

/** Parses the bytes of a record and requires them to be its JCS form. */
function parseCanonical(bytes: Uint8Array): Json {
	const text = decodeUtf8(bytes);
	const value = parseJson(text);
	if (jcs(value) !== text) throw new JsonError("not in canonical form (JCS)");
	return value;
}

const reasonOf = (error: unknown): string => {
	if (error instanceof JsonError) return error.message;
	throw error;
};

/**
 * Verifies one receipt. Bytes may be an envelope or a bare receipt in its
 * canonical form; for an already parsed value there are no bytes to compare,
 * and the caller must have used {@link parseJson}.
 */
export async function verifyReceipt(
	input: Uint8Array | Json,
	options: NoaVerifyOptions,
): Promise<ReceiptReport> {
	const bare = !(input instanceof Uint8Array) || input[0] === 0x7b;
	const form = bare ? "bare" : "enveloped";
	const malformed = (reason: string): ReceiptReport => ({
		outcome: "malformed",
		reason,
		form,
		limits: [],
	});

	const envelope = bare ? undefined : openEnvelope(input as Uint8Array);
	if (typeof envelope === "string") return malformed(envelope);
	let value: Json;
	try {
		const bytes = envelope?.payload ?? input;
		value = bytes instanceof Uint8Array ? parseCanonical(bytes) : bytes;
	} catch (error) {
		return malformed(reasonOf(error));
	}
	const problem = receiptProblem(value);
	if (problem !== undefined) return malformed(problem);
	if (options.allowNonNfc !== true && !isNfc(value)) return malformed("a string is not in NFC");

	const receipt = value as unknown as NoaReceipt;
	const { manifest, keys } = options;
	const [hash, native, outer] = await Promise.all([
		receiptHash(receipt),
		checkNativeSignature(receipt, keys),
		envelope?.verify(receipt.scope.chain, keys),
	]);
	const authorized = manifest?.get(receipt.agent.id)?.includes(receipt.sig.kid);
	const agent = manifest === undefined ? "not_checked" : authorized ? "authorized" : "unauthorized";
	return {
		...judge(receipt, hash, native, outer, agent),
		form,
		receipt,
		hash,
		native: { ...native, kid: receipt.sig.kid },
		...(outer === undefined ? {} : { envelope: outer }),
		agent,
		limits: limitsOf(receipt, options, outer),
	};
}

function judge(
	receipt: NoaReceipt,
	hash: string,
	native: SignatureResult,
	outer: EnvelopeReport | undefined,
	agent: ReceiptReport["agent"],
): Pick<ReceiptReport, "outcome" | "reason"> {
	const tampered = (reason: string) => ({ outcome: "tampered", reason }) as const;
	if (hash !== receipt.chain.hash) return tampered("chain.hash does not match the receipt");
	if (native.status === "invalid") return tampered("the native signature does not verify");
	if (outer?.signature === "invalid") return tampered("the envelope signature does not verify");
	if (native.status === "no_key") {
		return { outcome: "indeterminate", reason: native.unusable ?? "no key for the native signature" };
	}
	if (agent === "unauthorized") {
		return { outcome: "untrusted", reason: "the manifest does not allow this key for the agent" };
	}
	if (outer?.signature === "no_key") {
		return { outcome: "indeterminate", reason: outer.unusable ?? "no key for the envelope signature" };
	}
	return { outcome: "valid" };
}

export type ChainConditionCode =
	| "chain-link-broken"
	| "chain-sequence-duplicate"
	| "chain-sequence-gap"
	| "chain-scope-mismatch"
	| "chain-tenant-split"
	| "chain-key-discontinuity";

/** A property of the presented set that failed (section 5.1). */
export interface ChainCondition {
	readonly code: ChainConditionCode;
	readonly detail: string;
	/** Positions in the presented set. */
	readonly at: readonly number[];
}

/** The answer to one question: has the tail of the chain been cut? */
export type TailReport =
	| { readonly state: "unanswered" }
	| {
			readonly state: "unusable";
			readonly reason: "malformed" | "other-chain" | "checkpoint-unverified" | "untrusted";
			readonly detail: string;
	  }
	| {
			readonly state: "answered";
			readonly result: "consistent" | "extends" | "checkpoint-head-conflict";
			readonly checkpoint: NoaCheckpoint;
			/** Whose view of the head this is; undefined without a manifest. */
			readonly view?: string;
			/** False when other agents wrote to the chain: their tail is not covered. */
			readonly coversAllAgents: boolean;
	  };

export interface ChainReport {
	/** The worst outcome of the receipts, `broken` when a condition holds. */
	readonly outcome: NoaOutcome | "broken";
	readonly receipts: readonly ReceiptReport[];
	/** All conditions that hold, not only the first. */
	readonly conditions: readonly ChainCondition[];
	/** Never part of the outcome. */
	readonly tail: TailReport;
	readonly limits: readonly string[];
}

interface Placed {
	readonly at: number;
	readonly receipt: NoaReceipt;
	readonly report: ReceiptReport;
}

function groupBy<K>(placed: readonly Placed[], key: (receipt: NoaReceipt) => K): Map<K, Placed[]> {
	return Map.groupBy(placed, ({ receipt }) => key(receipt));
}

function sequenceConditions(bySeq: Map<number, Placed[]>, highest: number): ChainCondition[] {
	const found: ChainCondition[] = [];
	for (const [seq, copies] of bySeq) {
		if (copies.length === 1) continue;
		const texts = new Set(copies.map(({ receipt }) => jcs(receipt as unknown as Json)));
		const kind = texts.size === 1 ? "identical copies" : "different receipts";
		found.push({
			code: "chain-sequence-duplicate",
			detail: `${kind} at sequence ${seq}`,
			at: copies.map(({ at }) => at),
		});
	}
	const missing = highest + 1 - bySeq.size;
	if (missing > 0) {
		const first = bySeq.has(0) ? "" : ", the first receipt among them";
		found.push({ code: "chain-sequence-gap", detail: `${missing} missing${first}`, at: [] });
	}
	return found;
}

/**
 * A link is broken when the predecessor is there and has another hash. When it
 * is not there, that is a gap: nobody saw what the link points to.
 */
function linkConditions(chain: readonly Placed[], bySeq: Map<number, Placed[]>): ChainCondition[] {
	const broken = chain.filter(({ receipt: { chain: link } }) => {
		if (link.seq === 0) return link.prevHash !== null;
		if (link.prevHash === null) return true;
		const before = bySeq.get(link.seq - 1);
		return before !== undefined && !before.some(({ receipt }) => receipt.chain.hash === link.prevHash);
	});
	return broken.map(({ at, receipt }) => ({
		code: "chain-link-broken",
		detail: `the link of sequence ${receipt.chain.seq} does not fit`,
		at: [at],
	}));
}

function tenantConditions(chain: readonly Placed[]): ChainCondition[] {
	const found: ChainCondition[] = [];
	let last: Placed | undefined;
	for (const placed of chain) {
		// An absent tenant carries the last one forward, it does not reset it.
		if (placed.receipt.scope.tenant === undefined) continue;
		if (last !== undefined && last.receipt.scope.tenant !== placed.receipt.scope.tenant) {
			found.push({
				code: "chain-tenant-split",
				detail: `the tenant changes at sequence ${placed.receipt.chain.seq}`,
				at: [last.at, placed.at],
			});
		}
		last = placed;
	}
	return found;
}

function keyConditions(chain: readonly Placed[]): ChainCondition[] {
	const found: ChainCondition[] = [];
	for (const receipts of groupBy(chain, ({ agent }) => agent.id).values()) {
		if (new Set(receipts.map(({ receipt }) => receipt.sig.kid)).size === 1) continue;
		found.push({
			code: "chain-key-discontinuity",
			detail: "one agent signs under several key identifiers",
			at: receipts.map(({ at }) => at),
		});
	}
	return found;
}

function conditionsOf(placed: readonly Placed[], presented: number): ChainCondition[] {
	const chains = groupBy(placed, ({ scope }) => scope.chain);
	const found: ChainCondition[] = [];
	if (presented === 0) {
		found.push({ code: "chain-sequence-gap", detail: "no receipts were presented", at: [] });
	}
	if (chains.size > 1) {
		found.push({
			code: "chain-scope-mismatch",
			detail: `the set contains ${chains.size} chains`,
			at: placed.map(({ at }) => at),
		});
	}
	for (const receipts of chains.values()) {
		const chain = receipts.toSorted((a, b) => a.receipt.chain.seq - b.receipt.chain.seq);
		const bySeq = groupBy(chain, ({ chain: { seq } }) => seq);
		found.push(
			...linkConditions(chain, bySeq),
			...sequenceConditions(bySeq, chain.at(-1)?.receipt.chain.seq ?? 0),
			...tenantConditions(chain),
			...keyConditions(chain),
		);
	}
	return found;
}

/** Parses a checkpoint or says why it is none. */
function readCheckpoint(input: Uint8Array | Json): NoaCheckpoint | string {
	try {
		const value = input instanceof Uint8Array ? parseJson(decodeUtf8(input)) : input;
		return checkpointProblem(value) ?? (value as unknown as NoaCheckpoint);
	} catch (error) {
		return reasonOf(error);
	}
}

async function tailOf(
	placed: readonly Placed[],
	input: Uint8Array | Json | undefined,
	{ keys, manifest }: NoaVerifyOptions,
): Promise<TailReport> {
	if (input === undefined) return { state: "unanswered" };
	const unusable = (reason: (TailReport & { state: "unusable" })["reason"], detail: string) =>
		({ state: "unusable", reason, detail }) as const;
	const checkpoint = readCheckpoint(input);
	if (typeof checkpoint === "string") return unusable("malformed", checkpoint);
	if (placed.length === 0 || placed.some(({ receipt }) => receipt.scope.chain !== checkpoint.chain)) {
		return unusable("other-chain", "it does not describe the presented chain");
	}
	const { status, unusable: problem } = await checkNativeSignature(checkpoint, keys);
	if (status !== "valid") {
		const detail = status === "no_key" ? (problem ?? "no key for it") : "its signature does not verify";
		return unusable("checkpoint-unverified", detail);
	}
	const opener = placed.find(({ receipt }) => receipt.chain.seq === 0)?.receipt.agent.id;
	if (manifest !== undefined) {
		if (opener === undefined) return unusable("untrusted", "the chain has no opener to check it against");
		if (!manifest.get(opener)?.includes(checkpoint.sig.kid)) {
			return unusable("untrusted", "its key may not sign for the agent that opened the chain");
		}
	}
	const head = Math.max(...placed.map(({ receipt }) => receipt.chain.seq));
	// The recomputed hash: a tampered head must not confirm the checkpoint.
	const known = placed.some(
		({ receipt, report }) =>
			receipt.chain.seq === checkpoint.highestSeq && report.hash === checkpoint.headHash,
	);
	const result = head === checkpoint.highestSeq ? "consistent" : "extends";
	return {
		state: "answered",
		result: known ? result : "checkpoint-head-conflict",
		checkpoint,
		...(manifest === undefined || opener === undefined ? {} : { view: opener }),
		coversAllAgents: new Set(placed.map(({ receipt }) => receipt.agent.id)).size === 1,
	};
}

const WORST_FIRST = ["tampered", "malformed", "untrusted", "indeterminate"] as const;

/**
 * Verifies a presented chain, which must reach back to its first receipt. The
 * order of presentation does not matter, `chain.seq` orders the chain.
 */
export async function verifyChain(
	receipts: readonly (Uint8Array | Json)[],
	options: NoaVerifyOptions & { readonly checkpoint?: Uint8Array | Json },
): Promise<ChainReport> {
	const reports = await Promise.all(receipts.map((receipt) => verifyReceipt(receipt, options)));
	const placed = reports.flatMap((report, at) =>
		report.receipt === undefined ? [] : [{ at, receipt: report.receipt, report }],
	);
	const conditions = conditionsOf(placed, receipts.length);
	const worst = WORST_FIRST.find((outcome) => reports.some((report) => report.outcome === outcome));
	const tail = await tailOf(placed, options.checkpoint, options);
	const limits = new Set(reports.flatMap((report) => report.limits));
	limits.add("Whether receipts were withheld cannot be seen from the presented set.");
	if (tail.state !== "answered") limits.add("Whether the tail was cut is unanswered.");
	else {
		limits.add("The checkpoint is authentic; how fresh it is remains open.");
		if (!tail.coversAllAgents) limits.add("The checkpoint does not cover the tails of other agents.");
	}
	return {
		outcome: conditions.length > 0 && worst !== "tampered" ? "broken" : (worst ?? "valid"),
		receipts: reports,
		conditions,
		tail,
		limits: [...limits],
	};
}
