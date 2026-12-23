// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { ed25519KeyProblem, importEd25519, importJwk, verifySignature } from "../src/signature.ts";

const P = 2n ** 255n - 19n;
const D = 37095705934669439343138083508754565189542113879843219016388785533085940283555n;
const mod = (v: bigint) => ((v % P) + P) % P;
function pow(base: bigint, exponent: bigint): bigint {
	let result = 1n;
	for (let b = mod(base), e = exponent; e > 0n; e >>= 1n, b = mod(b * b)) if (e & 1n) result = mod(result * b);
	return result;
}
const inverse = (v: bigint) => pow(v, P - 2n);
const bytes = (y: bigint, sign = 0) => {
	const out = Uint8Array.fromHex(y.toString(16).padStart(64, "0")).reverse();
	out[31] = (out[31] ?? 0) | (sign << 7);
	return out;
};

/** x of the point with this y, or undefined when y is not on the curve. */
function xOf(y: bigint): bigint | undefined {
	const square = mod((y * y - 1n) * inverse(D * y * y + 1n));
	const root = pow(square, (P + 3n) / 8n);
	for (const x of [root, mod(root * pow(2n, (P - 1n) / 4n))]) if (mod(x * x) === square) return x;
	return undefined;
}

describe("Ed25519 keys", () => {
	test("the refused points really have small order, and there are eight", () => {
		const ys = [0n, 1n, P - 1n, 2707385501144840649318225287225658788936804267575313519463743609750303402022n, 55188659117513257062467267217118295137698188065244968500265048394206261417927n];
		const points = new Set<string>();
		for (const y of ys) {
			const x = xOf(y);
			if (x === undefined) throw new Error("not on the curve");
			for (const start of [x, mod(-x)]) {
				points.add(`${start},${y}`);
				let point: [bigint, bigint] = [start, y];
				for (let i = 0; i < 3; i += 1) {
					const [a, b] = point;
					const t = mod(D * a * a * b * b);
					point = [mod(2n * a * b * inverse(1n + t)), mod((b * b + a * a) * inverse(1n - t))];
				}
				expect(point).toEqual([0n, 1n]);
			}
			expect(ed25519KeyProblem(bytes(y))).toBe("key of small order");
			expect(ed25519KeyProblem(bytes(y, 1))).toBe("key of small order");
		}
		expect(points.size).toBe(8);
	});

	test("refuses other encodings of a key", () => {
		expect(ed25519KeyProblem(bytes(P))).toBe("key encoding is not canonical");
		expect(ed25519KeyProblem(bytes(P + 5n))).toBe("key encoding is not canonical");
		expect(ed25519KeyProblem(new Uint8Array(31))).toBe("not an Ed25519 key");
		const x = "Q6ro673tuWlBXQILASERgCJyKld3WMX6iNzZ2KIRZTM";
		expect(importJwk({ kty: "OKP", crv: "Ed25519", x })).resolves.toMatchObject({ alg: "EdDSA" });
		// The last character carries two unused bits.
		expect(importJwk({ kty: "OKP", crv: "Ed25519", x: `${x.slice(0, -1)}N` })).rejects.toThrow("canonical");
		expect(importJwk({ kty: "RSA" })).rejects.toThrow("unsupported");
	});
});

test("Ed25519 signatures: S has exactly one spelling", async () => {
	const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;
	const key = await importEd25519(new Uint8Array(await crypto.subtle.exportKey("raw", pair.publicKey)));
	const message = new TextEncoder().encode("m");
	const good = new Uint8Array(await crypto.subtle.sign("Ed25519", pair.privateKey, message));
	expect(await verifySignature(key, good, message)).toBe(true);
	const s = BigInt(`0x${good.slice(32).reverse().toHex()}`) + 2n ** 252n + 27742317777372353535851937790883648493n;
	const other = Uint8Array.from([...good.slice(0, 32), ...bytes(s)]);
	expect(await verifySignature(key, other, message)).toBe(false);
	expect(await verifySignature(key, good.slice(1), message)).toBe(false);
});

test("ES256 and ML-DSA-65 keys work as JWK", async () => {
	for (const [alg, params] of [["ES256", { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" }], ["ML-DSA-65", "ML-DSA-65"]] as const) {
		const pair = (await crypto.subtle.generateKey(params as unknown as EcKeyGenParams, true, ["sign", "verify"])) as CryptoKeyPair;
		const jwk = (await crypto.subtle.exportKey("jwk", pair.publicKey)) as Record<string, unknown>;
		const key = await importJwk(jwk);
		expect(key.alg).toBe(alg);
		const message = new Uint8Array([1]);
		const signature = new Uint8Array(await crypto.subtle.sign(params as unknown as EcdsaParams, pair.privateKey, message));
		expect(await verifySignature(key, signature, message)).toBe(true);
		expect(await verifySignature(key, signature, new Uint8Array([2]))).toBe(false);
	}
});

test("the cofactorless equation is used", async () => {
	type Point = readonly [bigint, bigint];
	const add = ([x1, y1]: Point, [x2, y2]: Point): Point => {
		const t = mod(D * x1 * x2 * y1 * y2);
		return [mod((x1 * y2 + x2 * y1) * inverse(1n + t)), mod((y1 * y2 + x1 * x2) * inverse(1n - t))];
	};
	const times = (n: bigint, point: Point): Point => {
		let result: Point = [0n, 1n];
		for (let p = point, e = n; e > 0n; e >>= 1n, p = add(p, p)) if (e & 1n) result = add(result, p);
		return result;
	};
	const encode = ([x, y]: Point) => bytes(y, Number(x & 1n));
	const L = 2n ** 252n + 27742317777372353535851937790883648493n;
	const baseY = mod(4n * inverse(5n));
	const root = xOf(baseY) as bigint;
	const B: Point = [root & 1n ? mod(-root) : root, baseY];
	const T: Point = [xOf(2707385501144840649318225287225658788936804267575313519463743609750303402022n) as bigint, 2707385501144840649318225287225658788936804267575313519463743609750303402022n];
	const r = 12345n;
	const R = encode(times(r, B));
	const attempt = async (key: Uint8Array, message: Uint8Array): Promise<{ ok: boolean; k: bigint }> => {
		const hash = new Uint8Array(await crypto.subtle.digest("SHA-512", Uint8Array.from([...R, ...key, ...message])));
		const k = BigInt(`0x${hash.toReversed().toHex()}`) % L;
		const signature = Uint8Array.from([...R, ...bytes((r + k * 777n) % L)]);
		return { ok: await verifySignature(await importEd25519(key), signature, message), k };
	};
	// The honest key shows that the arithmetic above is right.
	expect((await attempt(encode(times(777n, B)), new Uint8Array())).ok).toBe(true);
	// The key plus a point of order 8: the cofactored equation accepts every one of these.
	const mixed = encode(add(times(777n, B), T));
	for (let i = 0; i < 16; i += 1) {
		const { ok, k } = await attempt(mixed, new Uint8Array([i]));
		expect(ok).toBe(k % 8n === 0n);
	}
});
