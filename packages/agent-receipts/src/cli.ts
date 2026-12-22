#!/usr/bin/env bun
// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Verifies agent receipts offline and prints the report as JSON.
 *
 *   bun run verify --keys jwks.json receipt.json
 *   bun run verify --keys jwks.json --chain receipts.jsonl
 *
 * --chain also takes the answer of ATF's `/v1/receipts/{id}/agent-receipts`.
 *
 * The profile is recognized from the content. --manifest and --checkpoint are
 * for noa, --previous and --require-window for ACTA.
 *
 * Exit: 0 valid, 1 a check failed, 2 undecidable, 64 wrong usage.
 */

import { readFile } from "node:fs/promises";
import { parseArgs } from "node:util";
import { verifyActaReceipt, verifyActaSequence } from "./acta.ts";
import { decodeUtf8, isObject, type Json, JsonError, parseJson } from "./json.ts";
import { keyringFromJwks } from "./keyring.ts";
import { type IdentityManifest, verifyChain, verifyReceipt } from "./noa-verify.ts";

const EXIT: Record<string, number> = { valid: 0, undecidable: 2, indeterminate: 2 };
const FAILED = 1;
const USAGE = 64;

const readJson = async (path: string): Promise<Json> => parseJson(decodeUtf8(await readFile(path)));

const isNoa = (value: Json | undefined): boolean =>
	isObject(value) && typeof value.spec === "string" && value.spec.startsWith("noa.");

/** Reads JSON Lines, or an object with `receipts` and maybe a `checkpoint`. */
function parseChain(text: string): { receipts: readonly Json[]; checkpoint?: Json } {
	const lines = text.split("\n").filter((line) => line.trim() !== "");
	try {
		const whole = parseJson(text);
		if (isObject(whole) && Array.isArray(whole.receipts)) {
			const { receipts, checkpoint } = whole;
			return { receipts, ...(checkpoint === undefined ? {} : { checkpoint }) };
		}
	} catch (error) {
		// Several lines are not one JSON text.
		if (!(error instanceof JsonError)) throw error;
	}
	return { receipts: lines.map(parseJson) };
}

/** Reads `{"<agent.id>": ["<kid>", …]}`. */
function parseManifest(document: Json): IdentityManifest {
	const entries = isObject(document) ? Object.entries(document) : [];
	const isList = (kids: Json) => Array.isArray(kids) && kids.every((kid) => typeof kid === "string");
	if (!isObject(document) || !entries.every(([, kids]) => isList(kids))) {
		throw new Error("the manifest must map every agent.id to a list of key identifiers");
	}
	return new Map(entries as [string, string[]][]);
}

const { values, positionals } = parseArgs({
	allowPositionals: true,
	options: {
		keys: { type: "string" },
		chain: { type: "string" },
		manifest: { type: "string" },
		checkpoint: { type: "string" },
		previous: { type: "string" },
		"require-window": { type: "boolean", default: false },
	},
});

async function verify(): Promise<{ readonly outcome: string }> {
	if (values.keys === undefined) throw new Error("--keys names the JWK Set you trust");
	const keys = await keyringFromJwks(await readJson(values.keys));
	const noa = { keys, ...(values.manifest && { manifest: parseManifest(await readJson(values.manifest)) }) };
	const acta = { keys, requireWindow: values["require-window"] };
	if (values.chain !== undefined) {
		const chain = parseChain(decodeUtf8(await readFile(values.chain)));
		if (!isNoa(chain.receipts[0])) return verifyActaSequence(chain.receipts, acta);
		const checkpoint = values.checkpoint && { checkpoint: await readFile(values.checkpoint) };
		return verifyChain(chain.receipts, { ...noa, ...chain, ...checkpoint });
	}
	const [file] = positionals;
	if (file === undefined || positionals.length > 1) throw new Error("name one receipt or use --chain");
	const bytes = new Uint8Array(await readFile(file));
	let value: Json | undefined;
	try {
		value = parseJson(decodeUtf8(bytes));
	} catch (error) {
		// An envelope, or something the verifier of the profile reports.
		if (!(error instanceof JsonError)) throw error;
	}
	if (value === undefined ? (bytes[0] ?? 0) >= 0x80 : isNoa(value)) {
		// The line break at the end of a text file is not part of the receipt.
		const text = value !== undefined && bytes.at(-1) === 0x0a;
		return verifyReceipt(text ? bytes.subarray(0, -1) : bytes, noa);
	}
	const previous = values.previous && { previous: await readJson(values.previous) };
	return verifyActaReceipt(value ?? bytes, { ...acta, ...previous });
}

try {
	const report = await verify();
	console.log(JSON.stringify(report, null, 2));
	process.exitCode = EXIT[report.outcome] ?? FAILED;
} catch (error) {
	console.error(error instanceof Error ? error.message : String(error));
	process.exitCode = USAGE;
}
