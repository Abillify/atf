// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { expect, test } from "bun:test";
import {
	createCheckpoint,
	createReceipt,
	encodeRecord,
	envelopeReceipt,
	keyringFromJwks,
	type NoaReceiptContent,
	receiptHash,
	verifyReceipt,
} from "../src/index.ts";

const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
const signer = { kid: "k", privateKey: pair.privateKey };
const jwk = { ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "k" };
const content: NoaReceiptContent = {
	id: "1",
	ts: "2026-08-14T10:00:00Z",
	scope: { chain: "c" },
	agent: { id: "a", principal: "SERVICE" },
	action: { id: "t", canonical: "t", riskClass: "LOW", paramsHash: `sha256:${"0".repeat(64)}`, reversible: false },
	governance: { mode: "on", verdict: "EXECUTED", sandboxed: false },
	chain: { seq: 0, prevHash: null },
};

test("what is created verifies, bare and in an envelope", async () => {
	const receipt = await createReceipt(content, signer);
	expect(receipt.chain.hash).toBe(await receiptHash(receipt));
	const keys = await keyringFromJwks({ keys: [jwk] });
	expect((await verifyReceipt(encodeRecord(receipt), { keys })).outcome).toBe("valid");
	const report = await verifyReceipt(await envelopeReceipt(receipt, signer, { issuer: "i" }), { keys });
	expect(report.envelope).toMatchObject({ emitter: "k", statement: { issuer: "i", subject: "c" } });
	// The report says what a valid receipt does not mean.
	expect(report.limits.length).toBe(4);
});

test("a producer cannot sign what a verifier must refuse", async () => {
	const { action, agent } = content;
	const refused = (change: object, reason: string) =>
		expect(createReceipt({ ...content, ...change }, signer)).rejects.toThrow(reason);
	refused({ ts: "2026-06-30T23:59:60Z" }, "ts is not");
	refused({ action: { ...action, rollbackRef: "x" } }, "irreversible");
	refused({ agent: { ...agent, id: "Mu\u0308ller" } }, "NFC");
	refused({ extra: 1 }, "unknown member");
	const es256 = { ...signer, alg: "ES256" } as const;
	expect(createReceipt(content, es256)).rejects.toThrow("Ed25519");
	const receipt = await createReceipt(content, signer);
	expect(envelopeReceipt(receipt, es256)).rejects.toThrow("Ed25519");
	expect(createCheckpoint(receipt, "soon", signer)).rejects.toThrow("ts is not");
});

test("one identifier with several keys", async () => {
	const receipt = encodeRecord(await createReceipt(content, signer));
	const second = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	const colliding = { ...(await crypto.subtle.exportKey("jwk", second.publicKey)), kid: "k" };
	const verify = async (...jwks: object[]) =>
		verifyReceipt(receipt, { keys: await keyringFromJwks({ keys: jwks }) });
	expect(await verify(colliding, jwk)).toMatchObject({ outcome: "valid", native: { ambiguous: true } });
	expect(await verify(jwk, jwk)).toMatchObject({ outcome: "valid", native: { ambiguous: false } });
	expect(await verify(colliding)).toMatchObject({ outcome: "tampered" });
	const rsa = { kid: "k", kty: "RSA" };
	expect(await verify(rsa)).toMatchObject({ outcome: "indeterminate", reason: "unsupported key type" });
	const smallOrder = { kid: "k", kty: "OKP", crv: "Ed25519", x: `AQ${"A".repeat(41)}` };
	expect(await verify(smallOrder)).toMatchObject({ outcome: "indeterminate", reason: "key of small order" });
	expect(keyringFromJwks({})).rejects.toThrow("JWK Set");
});
