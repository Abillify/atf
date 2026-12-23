// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Signature checks that two verifiers cannot disagree about.
 *
 * Ed25519 libraries differ on odd keys and signatures. The noa draft (section
 * 4.2) therefore pins what counts: canonical keys and signatures, no key of
 * small order, and the equation without the cofactor. WebCrypto's backends
 * compare R byte by byte, which is that equation; the rest is checked here.
 */

const P = 2n ** 255n - 19n;
const L = 2n ** 252n + 27742317777372353535851937790883648493n;

/** The y-coordinates of the eight points of small order. */
const SMALL_ORDER_Y = new Set([
	0n,
	1n,
	P - 1n,
	2707385501144840649318225287225658788936804267575313519463743609750303402022n,
	55188659117513257062467267217118295137698188065244968500265048394206261417927n,
]);

function littleEndian(bytes: Uint8Array): bigint {
	return BigInt(`0x${bytes.toReversed().toHex() || "0"}`);
}

/** Why a raw Ed25519 public key must not be used, or undefined. */
export function ed25519KeyProblem(raw: Uint8Array): string | undefined {
	if (raw.length !== 32) return "not an Ed25519 key";
	const y = littleEndian(raw) & (2n ** 255n - 1n);
	if (y >= P) return "key encoding is not canonical";
	return SMALL_ORDER_Y.has(y) ? "key of small order" : undefined;
}

export type SignatureAlgorithm = "EdDSA" | "ES256" | "ML-DSA-65";

/** A public key ready for use, with the raw bytes it was made from. */
export interface VerificationKey {
	readonly alg: SignatureAlgorithm;
	readonly raw: Uint8Array;
	readonly key: CryptoKey;
}

const PARAMETERS: Record<SignatureAlgorithm, unknown> = {
	EdDSA: "Ed25519",
	ES256: { name: "ECDSA", namedCurve: "P-256", hash: "SHA-256" },
	"ML-DSA-65": "ML-DSA-65",
};
// TypeScript's WebCrypto types do not know ML-DSA yet.
const parameters = (alg: SignatureAlgorithm) => PARAMETERS[alg] as EcdsaParams & EcKeyImportParams;

/** Imports a raw Ed25519 public key. @throws when the key must not be used */
export async function importEd25519(raw: Uint8Array): Promise<VerificationKey> {
	const problem = ed25519KeyProblem(raw);
	if (problem !== undefined) throw new Error(problem);
	const key = await crypto.subtle.importKey("raw", raw.slice(), "Ed25519", false, ["verify"]);
	return { alg: "EdDSA", raw, key };
}

/** The bytes of unpadded base64url in its only canonical spelling. */
function base64Url(value: unknown): Uint8Array {
	if (typeof value !== "string") throw new Error("key member is not a string");
	const bytes = Uint8Array.fromBase64(value, { alphabet: "base64url" });
	if (bytes.toBase64({ alphabet: "base64url", omitPadding: true }) !== value) {
		throw new Error("key encoding is not canonical");
	}
	return bytes;
}

/** Imports a public JWK. @throws when its type is unknown or it must not be used */
export async function importJwk(jwk: Record<string, unknown>): Promise<VerificationKey> {
	if (jwk.kty === "OKP" && jwk.crv === "Ed25519") return importEd25519(base64Url(jwk.x));
	if (jwk.kty === "EC" && jwk.crv === "P-256") {
		const raw = Uint8Array.from([4, ...base64Url(jwk.x), ...base64Url(jwk.y)]);
		const key = await crypto.subtle.importKey("raw", raw, parameters("ES256"), false, ["verify"]);
		return { alg: "ES256", raw, key };
	}
	if (jwk.kty === "AKP" && jwk.alg === "ML-DSA-65") {
		const { kty, alg, pub } = jwk;
		const key = await crypto.subtle.importKey(
			"jwk",
			{ kty, alg, pub } as JsonWebKey,
			parameters("ML-DSA-65"),
			false,
			["verify"],
		);
		return { alg: "ML-DSA-65", raw: base64Url(pub), key };
	}
	throw new Error("unsupported key type");
}

/** Checks a signature with exactly the algorithm of the key. Never throws. */
export async function verifySignature(
	{ alg, key }: VerificationKey,
	signature: Uint8Array,
	message: Uint8Array,
): Promise<boolean> {
	if (alg === "EdDSA" && (signature.length !== 64 || littleEndian(signature.subarray(32)) >= L)) {
		return false;
	}
	try {
		return await crypto.subtle.verify(parameters(alg), key, signature.slice(), message.slice());
	} catch {
		return false;
	}
}

/** A private key and the identifier under which its public key is known. */
export interface ReceiptSigner {
	readonly kid: string;
	readonly privateKey: CryptoKey;
	/** Default: EdDSA. The noa profile allows nothing else. */
	readonly alg?: SignatureAlgorithm;
}

export async function sign(signer: ReceiptSigner, message: Uint8Array): Promise<Uint8Array> {
	const algorithm = parameters(signer.alg ?? "EdDSA");
	return new Uint8Array(await crypto.subtle.sign(algorithm, signer.privateKey, message.slice()));
}
