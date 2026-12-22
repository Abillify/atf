// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
	actionRef,
	actaLink,
	commitFields,
	issueDecision,
	type Json,
	keyring,
	keyringFromJwks,
	type ReceiptSigner,
	structuredPolicyBundle,
	verifyActaReceipt,
	verifyActaSequence,
	verifyDisclosure,
	verifyPolicyBundle,
} from "../src/index.ts";

async function newSigner(kid: string, alg: "EdDSA" | "ES256" | "ML-DSA-65" = "EdDSA") {
	const params = { EdDSA: "Ed25519", ES256: { name: "ECDSA", namedCurve: "P-256" }, "ML-DSA-65": "ML-DSA-65" }[alg];
	const pair = (await crypto.subtle.generateKey(params as "Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid };
	const signer: ReceiptSigner = { kid, privateKey: pair.privateKey, alg };
	return { signer, jwk };
}
const decision = { tool_name: "mail.send", decision: "allow", issued_at: "2026-08-14T10:00:00Z" } as const;
const a = await newSigner("a");
const keys = await keyringFromJwks({ keys: [a.jwk] });

test("a chain may change its algorithm", async () => {
	const signers = [a, await newSigner("b", "ES256"), await newSigner("c", "ML-DSA-65")];
	const receipts = [await issueDecision(decision, a.signer)];
	for (const { signer } of signers.slice(1)) receipts.push(await issueDecision(decision, signer, receipts.at(-1)));
	const ring = await keyringFromJwks({ keys: signers.map(({ jwk }) => jwk) });
	const report = await verifyActaSequence(receipts as unknown as Json[], { keys: ring });
	expect(report).toMatchObject({ outcome: "valid", breaks: [], chains: [{ start: 0, predecessorMissing: false }] });
	expect(receipts[0]?.payload).not.toHaveProperty("previousReceiptHash");
	expect(receipts[1]?.payload.previousReceiptHash).toBe(await actaLink(receipts[0] as unknown as Json));
});

test("refuses to issue what the draft forbids", async () => {
	const issue = (change: object) => issueDecision({ ...decision, ...change }, a.signer);
	expect(issue({ decision: "maybe" })).rejects.toThrow("four values");
	expect(issue({ issued_at: "yesterday" })).rejects.toThrow("date-time");
	expect(issue({ signature: null })).rejects.toThrow("signature");
	expect(issue({ previousReceiptHash: `sha256:${"0".repeat(64)}` })).rejects.toThrow("link");
});

describe("attacks", () => {
	test("unsigned members of the signature object change nothing", async () => {
		const receipt = await issueDecision(decision, a.signer);
		const forged = {
			payload: { ...receipt.payload, tool_name: "bank.transfer" },
			signature: { ...receipt.signature, signed: receipt.payload, shape: "envelope" },
		};
		expect(await verifyActaReceipt(forged as unknown as Json, { keys })).toMatchObject({
			outcome: "invalid",
			code: "invalid_signature",
		});
	});
	test("another algorithm, issuer or shape", async () => {
		const receipt = await issueDecision(decision, a.signer);
		const check = async (value: object) => (await verifyActaReceipt(value as Json, { keys })).code;
		const { payload, signature } = receipt;
		expect(await check({ payload, signature: { ...signature, alg: "none" } })).toBe("unsupported_algorithm");
		expect(await check({ payload, signature: { ...signature, alg: "ES256" } })).toBe("unusable_public_key");
		expect(await check({ payload, signature: { ...signature, sig: signature.sig.toUpperCase() } })).toBe("invalid_signature");
		expect(await check({ payload, signature, extra: 1 })).toBe("unknown_format");
		expect(await check({ payload })).toBe("unknown_format");
		expect(await check({ payload: { ...payload, issuer_id: "b" }, signature })).toBe("issuer_mismatch");
		expect(await verifyActaReceipt(new TextEncoder().encode('{"a":1,"a":2}'), { keys })).toMatchObject({
			outcome: "undecidable",
			code: "malformed_json",
		});
	});
	test("a window that cannot be applied or is required and missing", async () => {
		const receipt = (await issueDecision(decision, a.signer)) as unknown as Json;
		const withJwk = async (extra: object) => ({ keys: await keyringFromJwks({ keys: [{ ...a.jwk, ...extra }] }) });
		for (const extra of [{ valid_from: null }, { valid_until: "soon" }, { valid_from: "2026-01-01T00:00:00Z", valid_until: "2026-01-01T00:00:00Z" }]) {
			expect(await verifyActaReceipt(receipt, await withJwk(extra))).toMatchObject({
				outcome: "undecidable",
				code: "key_window_not_applied",
			});
		}
		expect(await verifyActaReceipt(receipt, { keys, requireWindow: true })).toMatchObject({ code: "key_window_missing" });
		expect(await verifyActaReceipt(receipt, { keys: keyring([]) })).toMatchObject({ code: "no_public_key" });
	});
});

describe("commitments", () => {
	const FIELDS = { principal: "alice", action: { b: 1, a: [true] }, amount: 5, é: "x", z: false };
	test("every field of trees of all sizes can be disclosed", async () => {
		for (let size = 1; size <= 9; size += 1) {
			const fields = Object.fromEntries(Array.from({ length: size }, (_, i) => [`f${i}`, i]));
			const { root, disclosures } = await commitFields(fields);
			expect(disclosures.length).toBe(size);
			for (const item of disclosures) expect(await verifyDisclosure(item, root)).toBe(true);
		}
		// The example of section 6.5.
		const { disclosures } = await commitFields(FIELDS);
		expect(disclosures[4]?.proof.siblings.length).toBe(1);
		expect(disclosures.map(({ name }) => name)).toEqual(["action", "amount", "principal", "z", "é"]);
	});
	test("a changed disclosure fails", async () => {
		const { root, disclosures } = await commitFields(FIELDS);
		const [first] = disclosures;
		if (first === undefined) throw new Error("no disclosure");
		const { proof } = first;
		const siblings = proof.siblings.with(0, "0".repeat(64));
		for (const change of [
			{ value: 1 },
			{ name: "amount" },
			{ salt: "AAAA" },
			{ salt: "*" },
			{ proof: { ...proof, siblings } },
			{ proof: { ...proof, siblings: [] } },
			{ proof: { ...proof, index: 1 } },
			{ proof: { ...proof, tree_size: 0 } },
			{ proof: { ...proof, tree_size: Number.NaN } },
		]) {
			expect(await verifyDisclosure({ ...first, ...change }, root)).toBe(false);
		}
		expect(commitFields(FIELDS, { principal: new Uint8Array(8) })).rejects.toThrow("salt");
	});
});

test("a published policy proves its own digest", async () => {
	const bundle = await structuredPolicyBundle({ rules: [1] }, "2026-08-14T10:00:00Z");
	expect(await verifyPolicyBundle(bundle)).toBe(bundle.policy_digest);
	const [file] = bundle.files as Json[];
	for (const change of [{ engine: "cedar" }, { files: [{ ...(file as object), content: "{}" }] }, { files: [] }, { files: [1] }, { schema: "x" }]) {
		expect(await verifyPolicyBundle({ ...bundle, ...change } as unknown as Json)).toBeUndefined();
	}
});

test("two engines get the same action reference", async () => {
	const action = { agentId: "a", actionType: "x", timestamp: "2026-08-14T10:00:00Z" };
	const one = await actionRef({ ...action, scopeRequired: ["b", "a"] });
	expect(one).toBe(await actionRef({ ...action, scopeRequired: ["a", "b"] }));
	expect(one).toMatch(/^[0-9a-f]{64}$/);
});
