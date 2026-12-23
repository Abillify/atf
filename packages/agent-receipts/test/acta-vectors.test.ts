// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import {
	actaLink,
	evidenceProblem,
	importEd25519,
	type JsonObject,
	judgeEvidence,
	keyring,
	keyringFromJwks,
	type PinnedKey,
	parseJson,
	policyBundle,
	verifyActaReceipt,
	verifyActaSequence,
} from "../src/index.ts";

const ROOT = new URL("../vectors/acta/", import.meta.url);
const read = (path: string): string => readFileSync(new URL(path, ROOT), "utf8");
// biome-ignore lint/suspicious/noExplicitAny: the vector files have their own shapes
const json = (path: string): any => parseJson(read(path));
const ring = async (path: string | null) => (path === null ? keyring([]) : keyringFromJwks(json(path)));

describe("chain links", () => {
	const { cases } = json("chain-link/index.json");
	test("all cases are there", () => expect(cases.length).toBe(27));
	for (const c of cases) {
		test(`${c.file} ${c.check} ${c.previous ?? ""} ${c.jwks}`, async () => {
			const keys = await ring(c.jwks && `chain-link/${c.jwks}`);
			if (c.check !== "sequence") {
				const previous = c.previous && { previous: json(`chain-link/${c.previous}`) };
				const report = await verifyActaReceipt(json(`chain-link/${c.file}`), { keys, ...previous });
				expect([report.outcome, report.code ?? null]).toEqual([c.outcome, c.code]);
				expect(report.warnings.length > 0 || !c.warn).toBe(true);
				return;
			}
			const receipts = read(`chain-link/${c.file}`).trim().split("\n").map(parseJson);
			const report = await verifyActaSequence(receipts, { keys });
			const line = report.receipts[c.line - 1];
			expect([report.outcome, line?.code ?? null]).toEqual([c.outcome, c.code]);
			expect([report.chains.length, report.breaks.length]).toEqual([c.chains, c.chain_breaks]);
			expect((line?.warnings.length ?? 0) > 0 || !c.warn).toBe(true);
		});
	}
});

describe("keys and signing input", () => {
	const accepted = (expected: string) => (expected === "ACCEPT" ? "valid" : "invalid");
	for (const suite of ["key-window", "signing-input", "revocation"]) {
		for (const c of json(`${suite}/index.json`).cases) {
			test(`${suite}: ${c.file} ${c.jwks}`, async () => {
				const keys = await ring(`${suite}/${c.jwks}`);
				const receipt = json(`${suite}/${c.file}`);
				const report = await verifyActaReceipt(receipt, { keys });
				expect([report.outcome, report.code ?? null]).toEqual([accepted(c.expected), c.code]);
				if (c.key_status) expect(report.keyStatus).toBe(c.key_status);
				if (!c.expected_if_revocation_checked) return;
				const strict = await verifyActaReceipt(receipt, { keys, checkRevocation: true });
				expect([strict.outcome, strict.code ?? null]).toEqual([
					accepted(c.expected_if_revocation_checked),
					c.code_if_revocation_checked,
				]);
			});
		}
	}
});

describe("a key inside the receipt is never trusted", () => {
	const key = async (kid: string, hex: string) =>
		keyring([{ kid, key: await importEd25519(Uint8Array.fromHex(hex)) }]);
	const OWN = "5699a9cef870e2ff0c022b67689cc76fe05e90915c5f0143f9356ca72f4aff99";
	const BYSTANDER = "7422b9887598068e32c4448a949adb290d0f4e35b9e01b0ee5f1a1e600fe2674";
	for (const file of ["acta-envelope.json", "decision-receipt.json"]) {
		test(file, async () => {
			const receipt = json(`embedded-key/${file}`);
			const kid = receipt.kid ?? receipt.signature.kid;
			expect(await verifyActaReceipt(receipt, { keys: keyring([]) })).toMatchObject({
				outcome: "undecidable",
				code: "embedded_key_rejected",
			});
			const bystander = await verifyActaReceipt(receipt, { keys: await key(kid, BYSTANDER) });
			expect(bystander.outcome).toBe("invalid");
			// The same key, trusted from outside, shows that the vector itself is sound.
			expect((await verifyActaReceipt(receipt, { keys: await key(kid, OWN) })).outcome).toBe("valid");
		});
	}
});

describe("evidence", async () => {
	const pinned = async (entries: JsonObject) =>
		new Map<string, PinnedKey>(
			await Promise.all(
				Object.entries(entries).map(async ([kid, entry]) => {
					const { public_key_hex, control_domain } = entry as Record<string, string>;
					const key = await importEd25519(Uint8Array.fromHex(public_key_hex ?? ""));
					return [kid, { key, controlDomain: control_domain ?? "" }] as const;
				}),
			),
		);
	const policy = json("evidence-predicate/trust-policy.json");
	const signers = await pinned(policy.receipt_signers);
	const sources = await pinned(policy.source_keys);
	for (const name of readdirSync(new URL("evidence-predicate/vectors/", ROOT))) {
		test(name, async () => {
			const receipt = json(`evidence-predicate/vectors/${name}/receipt.json`);
			const expected = json(`evidence-predicate/vectors/${name}/expected.json`);
			const signer = signers.get(receipt.kid);
			if (signer === undefined) throw new Error("signer is not pinned");
			const report = await verifyActaReceipt(receipt, { keys: keyring([{ kid: receipt.kid, key: signer.key }]) });
			expect(report.outcome === "valid").toBe(expected.receipt_signature_valid);
			expect(await actaLink(receipt)).toBe(expected.receipt_digest);
			const results = await judgeEvidence(receipt.payload.evidence, signer, sources);
			expect(results.map(({ dimension, independent, reason }) => [dimension, independent, reason])).toEqual(
				expected.entries.map((entry: Record<string, unknown>) => [
					entry.dimension,
					entry.independent_corroboration,
					entry.reason,
				]),
			);
		});
	}
	for (const name of readdirSync(new URL("evidence-predicate/invalid/", ROOT))) {
		test(`refuses ${name}`, () => {
			expect(evidenceProblem(json(`evidence-predicate/invalid/${name}`).entry)).toBeDefined();
		});
	}
});

test("policy digest", async () => {
	const name = "autoresearch-safe.cedar";
	const { policy_digest } = await policyBundle("cedar", [{ name, content: read(`policy/${name}`) }], "");
	expect(policy_digest).toBe("sha256:81ba074a4843cb722407feb2a9c43ec1ac4c8e19fd057dc19962af8aef9c05af");
});
