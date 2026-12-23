// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * JSON as signed evidence needs it: a parser that refuses what `JSON.parse`
 * quietly repairs (duplicate members, unpaired surrogates), and the JSON
 * Canonicalization Scheme (JCS, RFC 8785).
 */

export type Json = null | boolean | number | string | readonly Json[] | JsonObject;
export type JsonObject = { readonly [member: string]: Json };

/** The text is not JSON that can be signed. The message contains no content. */
export class JsonError extends Error {
	constructor(reason: string) {
		super(`json: ${reason}`);
		this.name = "JsonError";
	}
}

/** Names that change the object being built in some languages (noa draft, Table 2). */
const FORBIDDEN_NAMES = new Set(["__proto__", "prototype", "constructor"]);
const MAX_DEPTH = 64;

export const isObject = (value: unknown): value is JsonObject =>
	typeof value === "object" && value !== null && !Array.isArray(value);

/** Whether `object` has the member itself, inherited ones do not count. */
export const has = (object: JsonObject, member: string): boolean => Object.hasOwn(object, member);

/** Decodes UTF-8 without repairing invalid bytes and without dropping a BOM. */
export function decodeUtf8(bytes: Uint8Array): string {
	try {
		return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
	} catch {
		throw new JsonError("invalid UTF-8");
	}
}

/** Parses one JSON text. @throws JsonError */
export function parseJson(text: string): Json {
	let at = 0;
	const fail = (reason: string): never => {
		throw new JsonError(`${reason} at offset ${at}`);
	};
	const space = (): void => {
		while (" \t\n\r".includes(text.charAt(at)) && at < text.length) at += 1;
	};
	/** Reads a token by a sticky pattern and leaves its value to JSON.parse. */
	const token = (pattern: RegExp): Json | undefined => {
		pattern.lastIndex = at;
		const match = pattern.exec(text);
		if (match === null) return undefined;
		at += match[0].length;
		return JSON.parse(match[0]) as Json;
	};
	const string = (): string => {
		if (text.charAt(at) !== '"') return fail("invalid string");
		let end = at + 1;
		while (end < text.length && text.charAt(end) !== '"') end += text.charAt(end) === "\\" ? 2 : 1;
		let value: string;
		try {
			// Refuses control characters, unknown escapes and a missing quote.
			value = JSON.parse(text.slice(at, end + 1)) as string;
		} catch {
			return fail("invalid string");
		}
		at = end + 1;
		if (!value.isWellFormed()) return fail("unpaired surrogate");
		return value;
	};
	const value = (depth: number): Json => {
		if (depth > MAX_DEPTH) return fail("nested too deeply");
		space();
		const first = text.charAt(at);
		if (first === '"') return string();
		if (first === "[" || first === "{") {
			const close = first === "[" ? "]" : "}";
			const items: Json[] = [];
			const object: Record<string, Json> = {};
			at += 1;
			space();
			if (text.charAt(at) === close) {
				at += 1;
				return first === "[" ? items : object;
			}
			for (;;) {
				if (first === "[") {
					items.push(value(depth + 1));
				} else {
					space();
					const name = string();
					if (FORBIDDEN_NAMES.has(name)) return fail("forbidden member name");
					if (Object.hasOwn(object, name)) return fail("duplicate member name");
					space();
					if (text.charAt(at) !== ":") return fail("expected a colon");
					at += 1;
					object[name] = value(depth + 1);
				}
				space();
				const next = text.charAt(at);
				at += 1;
				if (next === close) return first === "[" ? items : object;
				if (next !== ",") return fail("expected a comma or a closing bracket");
			}
		}
		const scalar = token(/true|false|null|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y);
		if (scalar === undefined) return fail("unexpected character");
		if (typeof scalar === "number" && !Number.isFinite(scalar)) return fail("number out of range");
		return scalar;
	};
	const result = value(0);
	space();
	return at === text.length ? result : fail("text after the value");
}

/** The JCS form of a value (RFC 8785): members in UTF-16 order, no whitespace. */
export function jcs(value: Json): string {
	if (typeof value === "string") {
		if (!value.isWellFormed()) throw new JsonError("unpaired surrogate");
		return JSON.stringify(value);
	}
	if (typeof value === "number") {
		if (!Number.isFinite(value)) throw new JsonError("number out of range");
		return JSON.stringify(value);
	}
	if (value === null || typeof value === "boolean") return String(value);
	if (Array.isArray(value)) return `[${value.map(jcs).join(",")}]`;
	const members = Object.entries(value as JsonObject);
	members.sort(([a], [b]) => (a < b ? -1 : 1));
	return `{${members.map(([name, item]) => `${jcs(name)}:${jcs(item)}`).join(",")}}`;
}

/** A copy without one member. */
export function without(object: JsonObject, member: string): JsonObject {
	const { [member]: _, ...rest } = object;
	return rest;
}

export const utf8 = (text: string): Uint8Array => new TextEncoder().encode(text);

export const toHex = (bytes: Uint8Array): string => bytes.toHex();

export async function sha256(bytes: Uint8Array): Promise<Uint8Array> {
	return new Uint8Array(await crypto.subtle.digest("SHA-256", bytes.slice()));
}

/** `sha256:` and the lowercase hex of the digest. */
export async function sha256Uri(text: string | Uint8Array): Promise<string> {
	return `sha256:${toHex(await sha256(typeof text === "string" ? utf8(text) : text))}`;
}

const RFC3339 =
	/^(\d{4})-(\d{2})-(\d{2})[Tt](\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,9}))?(?:[Zz]|([+-])(\d{2}):(\d{2}))$/;

/**
 * The instant of an RFC 3339 date-time in milliseconds, undefined when it is
 * none. A seconds field of 60 is refused: without a table of leap seconds
 * nobody can say offline whether it is valid (noa draft, section 3.3).
 */
export function instant(value: Json | undefined): number | undefined {
	const match = typeof value === "string" ? RFC3339.exec(value) : null;
	if (match === null) return undefined;
	const part = (index: number): number => Number(match[index] ?? 0);
	const [year, month, day, hour, minute, second] = [1, 2, 3, 4, 5, 6].map(part) as [
		number,
		number,
		number,
		number,
		number,
		number,
	];
	const date = new Date(0);
	date.setUTCFullYear(year, month - 1, day);
	if (date.getUTCMonth() !== month - 1 || date.getUTCDate() !== day) return undefined;
	if (hour > 23 || minute > 59 || second > 59 || part(9) > 23 || part(10) > 59) return undefined;
	const offset = (match[8] === "-" ? -1 : 1) * (part(9) * 60 + part(10));
	const fraction = Number(`0.${match[7] ?? 0}`) * 1000;
	return date.getTime() + ((hour * 60 + minute - offset) * 60 + second) * 1000 + fraction;
}
