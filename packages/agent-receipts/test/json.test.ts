// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { decodeUtf8, instant, type Json, jcs, parseJson } from "../src/json.ts";

describe("parser", () => {
	test("agrees with JSON.parse on valid text", () => {
		for (const text of ['{"a":[1,-0.5e3,true,null,"\\u00e9\\n"],"b":{}}', " [ ] ", '"x"', "0", '{"":{"a":[[]]}}']) {
			expect(parseJson(text)).toEqual(JSON.parse(text));
		}
	});
	test("refuses what JSON.parse repairs, and what it refuses too", () => {
		const bad = {
			duplicate: ['{"a":1,"a":1}', '{"a":1,"\\u0061":2}'],
			forbidden: ['{"__proto__":1}', '{"x":{"constructor":1}}', '{"prototype":1}'],
			surrogate: ['"\\ud800"', '{"\\udc00":1}'],
			"": ["", "{", "[1,]", "01", "1.", "+1", "nul", "'a'", '"\n"', "[1] x", '{"a" 1}', "{a:1}", "1e999", "\ufeff1", "[".repeat(80)],
		};
		for (const [reason, texts] of Object.entries(bad)) for (const text of texts) expect(() => parseJson(text)).toThrow(reason);
		expect(() => decodeUtf8(new Uint8Array([0xff]))).toThrow("UTF-8");
	});
});

describe("JCS", () => {
	test("the example of RFC 8785, section 3.2.2 and the sorting of 3.2.3", () => {
		const input = parseJson('{"numbers":[333333333.33333329,1E30,4.50,2e-3,0.000000000000000000000000001],"string":"\\u20ac$\\u000F\\u000aA\'\\u0042\\u0022\\u005c\\\\\\"\\/","literals":[null,true,false]}');
		expect(jcs(input)).toBe('{"literals":[null,true,false],"numbers":[333333333.3333333,1e+30,4.5,0.002,1e-27],"string":"€$\\u000f\\nA\'B\\"\\\\\\\\\\"/"}');
		expect(jcs({ "\ufb33": 1, "\ud83d\ude00": 2, "10": 3, "9": 4 } as Json)).toBe('{"10":3,"9":4,"😀":2,"\ufb33":1}');
	});
	test("refuses values without a JSON form", () => {
		expect(() => jcs("\ud800")).toThrow("surrogate");
		expect(() => jcs(Number.NaN)).toThrow("range");
		expect(jcs(-0)).toBe("0");
	});
});

test("RFC 3339 instants", () => {
	expect(instant("2026-08-14T10:00:00Z")).toBe(Date.UTC(2026, 7, 14, 10));
	expect(instant("2026-08-14t10:00:00.5+02:00")).toBe(Date.UTC(2026, 7, 14, 8, 0, 0, 500));
	expect(instant("2028-02-29T00:00:00-00:00")).toBe(Date.UTC(2028, 1, 29));
	for (const bad of ["2026-13-45T99:99:99Z", "2026-02-29T00:00:00Z", "2030-06-30T23:59:60Z", "2026-08-14T10:00:00", "2026-08-14 10:00:00Z", "2026-08-14T24:00:00Z", "2026-08-14T10:00:00+24:00", "2026-08-14T10:00:00.1234567890Z", "", null, 5]) {
		expect(instant(bad)).toBeUndefined();
	}
});
