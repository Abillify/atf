// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { keyringFromJwks, parseJson, verifyChain, verifyReceipt } from "../src/index.ts";

// biome-ignore lint/suspicious/noExplicitAny: the vector files have their own shapes
const read = (name: string): any =>
	JSON.parse(readFileSync(new URL(`../vectors/noa/${name}`, import.meta.url), "utf8"));
const keys = await keyringFromJwks(read("keys.json"));
const optionsOf = (c: { manifest?: Record<string, string[]>; allowNonNfc?: boolean }) => ({
	keys,
	...(c.manifest && { manifest: new Map(Object.entries(c.manifest)) }),
	...(c.allowNonNfc && { allowNonNfc: true }),
});

describe("receipts", () => {
	for (const c of read("receipts.json").cases) {
		test(`${c.name} (${c.section})`, async () => {
			const bytes = c.hex ? Uint8Array.fromHex(c.hex) : new TextEncoder().encode(c.text);
			const report = await verifyReceipt(bytes, optionsOf(c));
			expect(report).toMatchObject(c.expected);
			expect(report.reason === undefined).toBe(report.outcome === "valid");
		});
	}
});

describe("chains", () => {
	for (const c of read("chains.json").cases) {
		test(`${c.name} (${c.section})`, async () => {
			const receipts = c.receipts.map((receipt: unknown) => parseJson(JSON.stringify(receipt)));
			const report = await verifyChain(receipts, { ...optionsOf(c), checkpoint: c.checkpoint });
			expect(report.outcome).toBe(c.expected.outcome);
			expect(report.conditions.map(({ code }) => code).toSorted()).toEqual(c.expected.conditions);
			expect(report.tail).toMatchObject(c.expected.tail);
		});
	}
});
