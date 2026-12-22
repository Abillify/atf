// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");
const NOA = join(ROOT, "vectors/noa");
const ACTA = join(ROOT, "vectors/acta/chain-link");

async function cli(...args: string[]): Promise<[number, string]> {
	const child = Bun.spawn(["bun", join(ROOT, "src/cli.ts"), ...args], { stdout: "pipe", stderr: "ignore" });
	const [exit, output] = await Promise.all([child.exited, new Response(child.stdout).text()]);
	return [exit, output && JSON.parse(output).outcome];
}

test("the exit status tells the outcomes apart", async () => {
	const dir = await mkdtemp(join(tmpdir(), "agent-receipts-"));
	try {
		const { cases } = await Bun.file(join(NOA, "receipts.json")).json();
		const { cases: chains } = await Bun.file(join(NOA, "chains.json")).json();
		const write = async (name: string, content: string | Uint8Array): Promise<string> => {
			await Bun.write(join(dir, name), content);
			return join(dir, name);
		};
		const named = (list: { name: string }[], name: string) => list.find((c) => c.name === name) as never as Record<string, never>;
		const noa = ["--keys", join(NOA, "keys.json")];
		const acta = ["--keys", join(ACTA, "jwks.json")];
		const guest = named(chains, "checkpoint-on-a-shared-chain");
		const runs: [string[], [number, string]][] = [
			[[...noa, await write("bare", `${named(cases, "valid").text}\n`)], [0, "valid"]],
			[[...noa, await write("cose", Uint8Array.fromHex(named(cases, "statement").hex as string))], [0, "valid"]],
			[[...noa, await write("altered", named(cases, "field-altered").text as string)], [1, "tampered"]],
			[[...noa, await write("unknown", named(cases, "unknown-key").text as string)], [2, "indeterminate"]],
			[
				[
					...noa,
					...["--chain", await write("chain", (guest.receipts as unknown[]).map((r) => JSON.stringify(r)).join("\n"))],
					...["--manifest", await write("manifest", JSON.stringify(guest.manifest))],
					...["--checkpoint", await write("checkpoint", JSON.stringify(guest.checkpoint))],
				],
				[0, "valid"],
			],
			[[...noa, "--chain", await write("export", JSON.stringify(guest))], [0, "valid"]],
			[[...acta, join(ACTA, "linked.json"), "--previous", join(ACTA, "genesis.json")], [0, "valid"]],
			[[...acta, join(ACTA, "sha512-link.json")], [2, "undecidable"]],
			[[...acta, "--chain", join(ACTA, "sequence-payload-only.jsonl")], [1, "invalid"]],
			[[join(ACTA, "linked.json")], [64, ""]],
		];
		const results = await Promise.all(runs.map(([args]) => cli(...args)));
		expect(results).toEqual(runs.map(([, expected]) => expected));
	} finally {
		await rm(dir, { recursive: true });
	}
});
