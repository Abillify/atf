// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { CborTag, type CborValue, decodeCbor, encodeCbor } from "../src/cbor.ts";

const decode = (hex: string, sortedKeys = false) => decodeCbor(Uint8Array.fromHex(hex), { sortedKeys });

/** From RFC 8949, appendix A. */
const BOTH_WAYS: [string, CborValue][] = [
	["00", 0],
	["17", 23],
	["1818", 24],
	["1903e8", 1000],
	["1a000f4240", 1_000_000],
	["1b000000e8d4a51000", 1_000_000_000_000],
	["20", -1],
	["3863", -100],
	["3903e7", -1000],
	["f4", false],
	["f5", true],
	["f6", null],
	["40", new Uint8Array()],
	["4401020304", Uint8Array.of(1, 2, 3, 4)],
	["60", ""],
	["6449455446", "IETF"],
	["62c3bc", "ü"],
	["80", []],
	["8301820203820405", [1, [2, 3], [4, 5]]],
	["a0", new Map()],
	["a201020304", new Map([[1, 2], [3, 4]])],
	["c11a514b67b0", new CborTag(1, 1_363_896_240)],
];

describe("cbor", () => {
	test("reads and writes the examples of RFC 8949", () => {
		for (const [hex, value] of BOTH_WAYS) {
			expect(decode(hex, true)).toEqual(value);
			expect(encodeCbor(value).toHex()).toBe(hex);
		}
	});

	test("reads what it does not write", () => {
		expect(decode("1bffffffffffffffff")).toBe(18446744073709551615n);
		expect(decode("3bffffffffffffffff")).toBe(-18446744073709551616n);
		expect(decode("f93e00")).toBe(1.5);
		expect(decode("fa47c35000")).toBe(100000);
		expect(decode("fb3ff199999999999a")).toBe(1.1);
		expect(decode("63efbbbf")).toBe("\ufeff");
		for (const value of [1.5, 2n ** 60n, 2 ** 60, "\ud800"]) expect(() => encodeCbor(value)).toThrow("cbor:");
	});

	test("sorts keys by their encoding, and checks the order on request", () => {
		const map = new Map<string | number, CborValue>([["a", 1], [-1, 2], [100, 3], [10, 4]]);
		const hex = "a40a0418640320026161" + "01";
		expect(encodeCbor(map).toHex()).toBe(hex);
		expect(decode(hex, true)).toEqual(map);
		expect(decode("a203040102")).toEqual(new Map([[3, 4], [1, 2]]));
		expect(() => decode("a203040102", true)).toThrow("not in order");
	});

	test.each([
		["not shortest", "1817"],
		["not shortest, two bytes", "1900ff"],
		["not shortest, four bytes", "1a0000ffff"],
		["not shortest, eight bytes", "1b00000000ffffffff"],
		["not shortest length", "580100"],
		["not shortest float", "fa3fc00000"],
		["indefinite length", "9fff"],
		["reserved value", "1c"],
		["ends early", "4401"],
		["empty", ""],
		["bytes after the item", "0000"],
		["key twice", "a201020103"],
		["key of another type", "a1f500"],
		["float as key", "a1f93e0000"],
		["invalid UTF-8", "61ff"],
		["NaN", "f97e00"],
		["undefined", "f7"],
		["huge length", "9bffffffffffffffff"],
		["huge array without items", "9affffffff"],
		["nested too deeply", `${"81".repeat(40)}00`],
	])("refuses: %s", (_name, hex) => {
		expect(() => decode(hex)).toThrow();
	});
});
