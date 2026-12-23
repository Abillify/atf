// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { has, instant, isObject, type JsonObject } from "./json.ts";
import { importJwk, type VerificationKey } from "./signature.ts";

/** One key a verifier trusts, or the reason why its entry cannot be used. */
export interface KeyEntry {
	readonly kid: string;
	readonly key?: VerificationKey;
	readonly problem?: string;
	/** Start of validity in milliseconds, inclusive. */
	readonly validFrom?: number;
	/** End of validity in milliseconds, exclusive. */
	readonly validUntil?: number;
	/** Why the window the key source provides cannot be applied. */
	readonly windowProblem?: string;
	/** `revoked_at` in milliseconds. No draft defines it; see the README. */
	readonly revokedAt?: number;
}

/** The keys a verifier trusts. A kid need not be unique. */
export type Keyring = ReadonlyMap<string, readonly KeyEntry[]>;

export function keyring(entries: Iterable<KeyEntry>): Keyring {
	const ring = new Map<string, KeyEntry[]>();
	for (const entry of entries) ring.set(entry.kid, [...(ring.get(entry.kid) ?? []), entry]);
	return ring;
}

/** Reads the validity window of a JWK; an unreadable bound never means "no bound". */
function readWindow(jwk: JsonObject): Pick<KeyEntry, "validFrom" | "validUntil" | "windowProblem"> {
	const validFrom = instant(jwk.valid_from);
	const validUntil = instant(jwk.valid_until);
	if (has(jwk, "valid_from") && validFrom === undefined) return { windowProblem: "valid_from is not a date-time" };
	if (has(jwk, "valid_until") && validUntil === undefined) return { windowProblem: "valid_until is not a date-time" };
	if (validFrom !== undefined && validUntil !== undefined && validUntil <= validFrom) {
		return { windowProblem: "the key's window is empty" };
	}
	return {
		...(validFrom === undefined ? {} : { validFrom }),
		...(validUntil === undefined ? {} : { validUntil }),
	};
}

async function readJwk(jwk: JsonObject, kid: string): Promise<KeyEntry> {
	const revokedAt = instant(jwk.revoked_at);
	try {
		return {
			kid,
			key: await importJwk(jwk),
			...readWindow(jwk),
			...(revokedAt === undefined ? {} : { revokedAt }),
		};
	} catch (error) {
		return { kid, problem: error instanceof Error ? error.message : "unreadable key" };
	}
}

/**
 * Reads a JWK Set, with the validity windows of the ACTA draft (section 5.6).
 * Entries that cannot be used stay in the ring with their reason, so that a
 * verifier can tell an unusable key from an unknown one.
 *
 * @throws when the document is no JWK Set
 */
export async function keyringFromJwks(document: unknown): Promise<Keyring> {
	if (!isObject(document) || !Array.isArray(document.keys)) throw new Error("not a JWK Set");
	const entries = document.keys.filter(
		(jwk): jwk is JsonObject & { kid: string } => isObject(jwk) && typeof jwk.kid === "string",
	);
	return keyring(await Promise.all(entries.map((jwk) => readJwk(jwk, jwk.kid))));
}
