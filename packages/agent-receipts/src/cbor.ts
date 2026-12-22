// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The part of CBOR (RFC 8949) that a COSE_Sign1 envelope needs.
 *
 * Every item must have its shortest form and a definite length, so that two
 * verifiers cannot read the same bytes differently. The order of map keys
 * (section 4.2.1) is checked only on request: COSE demands it of nobody, the
 * noa draft demands it of the protected header.
 */

export class CborTag {
	constructor(
		readonly tag: number,
		readonly value: CborValue,
	) {}
}

export type CborKey = string | number | bigint;
export type CborMap = ReadonlyMap<CborKey, CborValue>;
export type CborValue =
	| null
	| boolean
	| number
	| bigint
	| string
	| Uint8Array
	| readonly CborValue[]
	| CborMap
	| CborTag;

const MAX_DEPTH = 32;

function head(major: number, argument: number): Uint8Array {
	if (!Number.isSafeInteger(argument) || argument < 0) throw new Error("cbor: number out of range");
	const type = major << 5;
	if (argument < 24) return Uint8Array.of(type | argument);
	const size = argument < 0x100 ? 0 : argument < 0x10000 ? 1 : argument < 0x100000000 ? 2 : 3;
	const width = 2 ** size;
	const eight = new DataView(new ArrayBuffer(8));
	eight.setBigUint64(0, BigInt(argument));
	return Uint8Array.of(type | (24 + size), ...new Uint8Array(eight.buffer, 8 - width));
}

function join(parts: readonly Uint8Array[]): Uint8Array {
	const all = new Uint8Array(parts.reduce((sum, part) => sum + part.length, 0));
	let at = 0;
	for (const part of parts) {
		all.set(part, at);
		at += part.length;
	}
	return all;
}

/** Deterministic encoding. @throws for floats and integers that are not safe */
export function encodeCbor(value: CborValue): Uint8Array {
	if (value === null) return Uint8Array.of(0xf6);
	if (typeof value === "boolean") return Uint8Array.of(value ? 0xf5 : 0xf4);
	if (typeof value === "number") return value < 0 ? head(1, -1 - value) : head(0, value);
	if (typeof value === "bigint") throw new Error("cbor: number out of range");
	if (typeof value === "string") {
		if (!value.isWellFormed()) throw new Error("cbor: text is not Unicode");
		const bytes = new TextEncoder().encode(value);
		return join([head(3, bytes.length), bytes]);
	}
	if (value instanceof Uint8Array) return join([head(2, value.length), value]);
	if (value instanceof CborTag) return join([head(6, value.tag), encodeCbor(value.value)]);
	if (value instanceof Map) {
		const entries = [...(value as CborMap)]
			.map(([key, item]) => ({ key: encodeCbor(key), item: encodeCbor(item) }))
			.sort((a, b) => (a.key.toHex() < b.key.toHex() ? -1 : 1));
		return join([head(5, entries.length), ...entries.flatMap(({ key, item }) => [key, item])]);
	}
	const items = value as readonly CborValue[];
	return join([head(4, items.length), ...items.map(encodeCbor)]);
}

/**
 * Reads exactly one item.
 * @throws when the bytes are malformed, not in shortest form, name a map key
 *         twice, or with `sortedKeys` have map keys out of order
 */
export function decodeCbor(bytes: Uint8Array, options: { sortedKeys?: boolean } = {}): CborValue {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let at = 0;
	const fail = (problem: string): never => {
		throw new Error(`cbor: ${problem} at byte ${at}`);
	};
	const take = (length: number): number => {
		if (length > bytes.length - at) fail("input ends early");
		at += length;
		return at - length;
	};

	/** The argument that follows a head, in its shortest form. */
	const argument = (info: number): number | bigint => {
		if (info < 24) return info;
		if (info > 27) return fail("indefinite length or reserved value");
		const width = 2 ** (info - 24);
		const start = take(width);
		if (width === 8) {
			const value = view.getBigUint64(start);
			if (value < 0x100000000n) fail("not the shortest form");
			return value <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(value) : value;
		}
		const value =
			width === 1 ? view.getUint8(start) : width === 2 ? view.getUint16(start) : view.getUint32(start);
		if (value < (width === 1 ? 24 : width === 2 ? 0x100 : 0x10000)) fail("not the shortest form");
		return value;
	};

	const simple = (info: number): CborValue => {
		if (info === 20 || info === 21) return info === 21;
		if (info === 22) return null;
		if (info < 25 || info > 27) return fail("unsupported simple value");
		const start = take(2 ** (info - 24));
		const value =
			info === 25 ? view.getFloat16(start) : info === 26 ? view.getFloat32(start) : view.getFloat64(start);
		if (!Number.isFinite(value)) fail("not a finite number");
		if ((info > 25 && Math.f16round(value) === value) || (info > 26 && Math.fround(value) === value)) {
			fail("not the shortest form");
		}
		return value;
	};

	const read = (depth: number): CborValue => {
		if (depth > MAX_DEPTH) fail("nested too deeply");
		const initial = view.getUint8(take(1));
		const major = initial >> 5;
		if (major === 7) return simple(initial & 31);
		const value = argument(initial & 31);
		if (major === 0) return value;
		if (major === 1) {
			const negative = -1n - BigInt(value);
			return negative >= BigInt(Number.MIN_SAFE_INTEGER) ? Number(negative) : negative;
		}
		if (typeof value === "bigint") return fail("length out of range");
		if (major === 2 || major === 3) {
			const start = take(value);
			const content = bytes.slice(start, at);
			if (major === 2) return content;
			return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(content);
		}
		if (major === 6) return new CborTag(value, read(depth + 1));
		if (major === 4) {
			const items: CborValue[] = [];
			while (items.length < value) items.push(read(depth + 1));
			return items;
		}
		const map = new Map<CborKey, CborValue>();
		let previous = "";
		for (let index = 0; index < value; index++) {
			const integer = bytes[at] !== undefined && (bytes[at] as number) >> 5 < 2;
			const start = at;
			const key = read(depth + 1);
			if (typeof key !== "string" && !integer) fail("map key is neither text nor integer");
			if (map.has(key as CborKey)) fail("map key occurs twice");
			const order = bytes.subarray(start, at).toHex();
			if (options.sortedKeys && order < previous) fail("map keys are not in order");
			previous = order;
			map.set(key as CborKey, read(depth + 1));
		}
		return map;
	};

	const value = read(0);
	if (at !== bytes.length) fail("bytes after the item");
	return value;
}

/** What a COSE_Sign1 signature covers (RFC 9052, section 4.4). */
export function sigStructure(
	protectedHeader: Uint8Array,
	externalData: Uint8Array,
	payload: Uint8Array,
): Uint8Array {
	return encodeCbor(["Signature1", protectedHeader, externalData, payload]);
}
