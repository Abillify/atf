// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * What an ACTA receipt may refer to: the policy in force, the action, evidence
 * by other parties, and fields it only commits to
 * (draft-farley-acta-signed-receipts-04, sections 2.2, 4, 5.8 and 6).
 */

import {
	has,
	instant,
	isObject,
	type Json,
	type JsonObject,
	jcs,
	sha256,
	sha256Uri,
	toHex,
	utf8,
} from "./json.ts";
import { type VerificationKey, verifySignature } from "./signature.ts";

const DIGEST_CONSTRUCTION = "acta-policy-digest-v1";
const BUNDLE_SCHEMA = "acta.policy-bundle.v1";

export interface PolicyFile {
	readonly name: string;
	readonly content: string;
}

const compareBytes = (a: string, b: string): number =>
	Buffer.compare(utf8(a), utf8(b)); // UTF-8 byte order is code point order

async function manifestDigest(engine: string, files: readonly JsonObject[]): Promise<string> {
	const sorted = files
		.map(({ name, sha256: digest }) => ({ name: name as string, sha256: digest as string }))
		.sort((a, b) => compareBytes(a.name, b.name));
	return sha256Uri(jcs({ construction: DIGEST_CONSTRUCTION, engine, files: sorted }));
}

/** What an issuer publishes at `/.well-known/acta-policies/<hex>.json`. */
export async function policyBundle(
	engine: string,
	files: readonly PolicyFile[],
	generatedAt: string,
): Promise<JsonObject & { readonly policy_digest: string }> {
	if (new Set(files.map(({ name }) => name)).size !== files.length) {
		throw new Error("acta: two policy files have the same name");
	}
	const hashed = await Promise.all(
		files.map(async ({ name, content }) => ({
			name,
			sha256: toHex(await sha256(utf8(content))),
			content,
		})),
	);
	return {
		schema: BUNDLE_SCHEMA,
		construction: DIGEST_CONSTRUCTION,
		engine,
		policy_digest: await manifestDigest(engine, hashed),
		files: hashed.sort((a, b) => compareBytes(a.name, b.name)),
		generated_at: generatedAt,
	};
}

/** The bundle of a policy that is configuration, not source files. */
export function structuredPolicyBundle(policy: Json, generatedAt: string) {
	return policyBundle("builtin", [{ name: "policy.json", content: jcs(policy) }], generatedAt);
}

/** Recomputes a published bundle from its own bytes. Returns its digest or undefined. */
export async function verifyPolicyBundle(bundle: Json): Promise<string | undefined> {
	if (!isObject(bundle) || !Array.isArray(bundle.files) || typeof bundle.engine !== "string") {
		return undefined;
	}
	if (bundle.schema !== BUNDLE_SCHEMA || bundle.construction !== DIGEST_CONSTRUCTION) return undefined;
	const files: JsonObject[] = [];
	for (const file of bundle.files as Json[]) {
		if (!isObject(file) || typeof file.name !== "string" || typeof file.content !== "string") {
			return undefined;
		}
		if (toHex(await sha256(utf8(file.content))) !== file.sha256) return undefined;
		files.push(file);
	}
	const digest = await manifestDigest(bundle.engine, files);
	return digest === bundle.policy_digest ? digest : undefined;
}

/** The anchor two governance engines share for one action (section 2.2). */
export async function actionRef(action: {
	readonly agentId: string;
	readonly actionType: string;
	readonly scopeRequired: readonly string[];
	readonly timestamp: string;
}): Promise<string> {
	return toHex(await sha256(utf8(jcs({ ...action, scopeRequired: action.scopeRequired.toSorted() }))));
}

const DIMENSIONS = [
	"data_rights",
	"provenance",
	"compliance",
	"freshness",
	"consent",
	"identity",
	"authorization",
	"integrity",
];
const EXTENSION = /^x-[a-z0-9]+:[a-z0-9_.-]+$/;
const STATES = ["satisfied", "unverified", "stale", "failed", "not_applicable"];

/** Why an evidence entry breaks section 4.1, or undefined. */
export function evidenceProblem(entry: Json): string | undefined {
	if (!isObject(entry) || !isObject(entry.source)) return "no entry with a source";
	const only = (object: JsonObject, names: string[]) => Object.keys(object).every((name) => names.includes(name));
	const { source, dimension, state } = entry;
	if (!only(entry, ["dimension", "state", "source", "as_of"])) return "unknown member";
	if (!only(source, ["authority", "ref", "kid", "alg", "sig"])) return "unknown member of source";
	if (typeof dimension !== "string" || !(DIMENSIONS.includes(dimension) || EXTENSION.test(dimension))) {
		return "unknown dimension";
	}
	if (!STATES.includes(state as string)) return "unknown state";
	if (has(entry, "as_of") && instant(entry.as_of) === undefined) return "as_of is not a date-time";
	for (const name of ["authority", "ref"]) {
		if (typeof source[name] !== "string" || source[name] === "") return `source.${name} is missing`;
	}
	for (const name of ["kid", "alg"]) {
		if (has(source, name) && (typeof source[name] !== "string" || source[name] === "")) {
			return `source.${name} is not a string`;
		}
	}
	if (!has(source, "sig")) return undefined;
	if (typeof source.sig !== "string" || !/^(?:[0-9a-f]{2})+$/.test(source.sig)) return "source.sig is not hex";
	return has(source, "kid") ? undefined : "source.sig without source.kid";
}

/** A key a relying party pinned itself, and who controls it. */
export interface PinnedKey {
	readonly key: VerificationKey;
	readonly controlDomain: string;
}

export interface EvidenceResult {
	readonly dimension: string;
	/** Another party really attested it. Everything else is the signer's own word. */
	readonly independent: boolean;
	readonly reason:
		| "independent_source_signature_verified"
		| "source_signature_absent"
		| "source_key_not_pinned"
		| "source_signature_invalid"
		| "source_key_not_independent"
		| "malformed_entry";
}

/** Judges the evidence of a receipt whose signature was verified (section 4.3). */
export async function judgeEvidence(
	evidence: Json,
	signer: PinnedKey,
	sources: ReadonlyMap<string, PinnedKey>,
): Promise<EvidenceResult[]> {
	if (!Array.isArray(evidence)) return [];
	return Promise.all((evidence as Json[]).map((entry) => judgeEntry(entry, signer, sources)));
}

async function judgeEntry(
	entry: Json,
	signer: PinnedKey,
	sources: ReadonlyMap<string, PinnedKey>,
): Promise<EvidenceResult> {
	if (evidenceProblem(entry) !== undefined) {
		return { dimension: "", independent: false, reason: "malformed_entry" };
	}
	const { dimension, state, source, as_of } = entry as JsonObject & {
		dimension: string;
		source: JsonObject;
	};
	const no = (reason: EvidenceResult["reason"]) => ({ dimension, independent: false, reason });
	if (typeof source.sig !== "string") return no("source_signature_absent");
	const pinned = sources.get(source.kid as string);
	if (pinned === undefined) return no("source_key_not_pinned");
	const claim = { dimension, ref: source.ref, state, ...(as_of === undefined ? {} : { as_of }) };
	const declared = source.alg ?? "EdDSA";
	const fits =
		pinned.key.alg === declared &&
		(await verifySignature(pinned.key, Uint8Array.fromHex(source.sig), utf8(jcs(claim as JsonObject))));
	if (!fits) return no("source_signature_invalid");
	if (toHex(pinned.key.raw) === toHex(signer.key.raw) || pinned.controlDomain === signer.controlDomain) {
		return no("source_key_not_independent");
	}
	return { dimension, independent: true, reason: "independent_source_signature_verified" };
}

/** One field, revealed with what is needed to find it in the signed root. */
export interface Disclosure {
	readonly name: string;
	readonly value: Json;
	/** Unpadded base64url. */
	readonly salt: string;
	readonly proof: {
		readonly index: number;
		readonly tree_size: number;
		readonly siblings: readonly string[];
	};
}

const MIN_SALT_BYTES = 16;
const hashLeaf = async (name: string, salt: string, value: Json): Promise<Uint8Array> =>
	sha256(Uint8Array.from([0, ...utf8(jcs({ name, salt, value }))]));
const hashNode = (left: Uint8Array, right: Uint8Array): Promise<Uint8Array> =>
	sha256(Uint8Array.from([1, ...left, ...right]));
/** The largest power of two strictly less than `size`. */
const split = (size: number): number => 2 ** Math.floor(Math.log2(size - 1));

/** The root of a non-empty list and the path of every leaf, siblings from the leaf upwards. */
async function tree(leaves: readonly Uint8Array[]): Promise<{ root: Uint8Array; paths: string[][] }> {
	if (leaves.length === 1) return { root: leaves[0] as Uint8Array, paths: [[]] };
	const at = split(leaves.length);
	const [left, right] = await Promise.all([tree(leaves.slice(0, at)), tree(leaves.slice(at))]);
	return {
		root: await hashNode(left.root, right.root),
		paths: [
			...left.paths.map((path) => [...path, toHex(right.root)]),
			...right.paths.map((path) => [...path, toHex(left.root)]),
		],
	};
}

/**
 * Commits to fields (RFC 6962 tree): the root goes into the signed payload as
 * `committed_fields_root`, a disclosure goes to whoever may read its field.
 *
 * @param salts only for test vectors; by default every field gets 32 random bytes
 */
export async function commitFields(
	fields: JsonObject,
	salts?: Readonly<Record<string, Uint8Array>>,
): Promise<{ readonly root: string; readonly disclosures: readonly Disclosure[] }> {
	const names = Object.keys(fields).sort(compareBytes);
	if (names.length === 0) throw new Error("acta: no field to commit to");
	const salted = names.map((name) => {
		const salt = salts === undefined ? crypto.getRandomValues(new Uint8Array(32)) : salts[name];
		if (salt === undefined || salt.length < MIN_SALT_BYTES) throw new Error("acta: a salt is too short");
		const text = salt.toBase64({ alphabet: "base64url", omitPadding: true });
		return { name, salt: text, value: fields[name] as Json };
	});
	const { root, paths } = await tree(
		await Promise.all(salted.map(({ name, salt, value }) => hashLeaf(name, salt, value))),
	);
	return {
		root: toHex(root),
		disclosures: salted.map((field, index) => ({
			...field,
			proof: { index, tree_size: names.length, siblings: paths[index] ?? [] },
		})),
	};
}

/** Whether a disclosed field is the one that the signed root commits to. */
export async function verifyDisclosure(disclosure: Disclosure, root: string): Promise<boolean> {
	const { name, value, salt, proof } = disclosure;
	const { index, tree_size: size } = proof;
	if (!Number.isSafeInteger(size) || !Number.isSafeInteger(index) || index < 0 || index >= size) return false;
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.fromBase64(salt, { alphabet: "base64url" });
	} catch {
		return false;
	}
	if (bytes.length < MIN_SALT_BYTES) return false;
	// Which side each sibling is on follows from the index and the size alone.
	const onRight: boolean[] = [];
	for (let at = index, rest = size; rest > 1; ) {
		const left = split(rest);
		onRight.push(at < left);
		[at, rest] = at < left ? [at, left] : [at - left, rest - left];
	}
	if (onRight.length !== proof.siblings.length) return false;
	let hash = await hashLeaf(name, salt, value);
	for (const [step, siblingIsRight] of onRight.reverse().entries()) {
		const text = proof.siblings[step] ?? "";
		if (!/^[0-9a-f]{64}$/.test(text)) return false;
		const sibling = Uint8Array.fromHex(text);
		hash = siblingIsRight ? await hashNode(hash, sibling) : await hashNode(sibling, hash);
	}
	return toHex(hash) === root;
}
