// SPDX-License-Identifier: Apache-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Writes the conformance vectors for draft-noa-scitt-ai-agent-receipt-01.
 *
 *   bun run vectors          writes vectors/noa/
 *   bun run vectors:check    fails when the files are not what this produces
 *
 * Everything is deterministic: fixed test seeds, fixed times. The expected
 * results are written down here by hand after the draft, they are never taken
 * from the verifier. The keys are public; never trust them.
 */

import { CborTag, type CborValue, encodeCbor, sigStructure } from "../src/cbor.ts";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { type Json, type JsonObject, jcs, sha256, utf8 } from "../src/json.ts";
import { createCheckpoint, createReceipt, type NoaReceipt, type NoaReceiptContent } from "../src/noa.ts";
import { envelopeReceipt } from "../src/noa-envelope.ts";
import type { ReceiptSigner } from "../src/signature.ts";

const OUT = new URL("../vectors/noa/", import.meta.url);

async function signer(kid: string, seedByte: number): Promise<ReceiptSigner & { jwk: JsonObject }> {
	const seed = new Uint8Array(32);
	seed[31] = seedByte;
	// PKCS#8 around the bare seed (RFC 8410).
	const pkcs8 = Uint8Array.fromHex(`302e020100300506032b657004220420${seed.toHex()}`);
	const privateKey = await crypto.subtle.importKey("pkcs8", pkcs8, "Ed25519", true, ["sign"]);
	const { x } = (await crypto.subtle.exportKey("jwk", privateKey)) as { x: string };
	return { kid, privateKey, jwk: { kty: "OKP", crv: "Ed25519", kid, x } };
}

const agent = await signer("test:agent:1", 0x21);
const other = await signer("test:agent:2", 0x22);
const relay = await signer("test:relay", 0x23);
const unknown = await signer("test:unknown", 0x24);

const DIGEST = `sha256:${"ab".repeat(32)}`;
const base: NoaReceiptContent = {
	id: "r-0",
	ts: "2026-08-14T10:00:00Z",
	scope: { tenant: "t1", chain: "chain-a" },
	agent: { id: "agent-1", model: null, principal: "SERVICE" },
	action: {
		id: "mail.send",
		canonical: "mail",
		riskClass: "HIGH",
		paramsHash: DIGEST,
		reversible: false,
	},
	governance: { mode: "on", verdict: "ALLOWED", sandboxed: false, ruleId: "rule-1" },
	chain: { seq: 0, prevHash: null },
};
const good = await createReceipt(base, agent);

/** Signs whatever it is given, also what `createReceipt` refuses. */
async function forge(change: (receipt: Mutable) => void, by: ReceiptSigner = agent): Promise<Json> {
	const receipt = structuredClone(good) as unknown as Mutable;
	receipt.sig.kid = by.kid;
	change(receipt);
	const { hash: _h, ...chain } = receipt.chain;
	const { value: _v, ...sig } = receipt.sig;
	const digest = await sha256(utf8(jcs({ ...receipt, chain, sig } as Json)));
	receipt.chain.hash = `sha256:${digest.toHex()}`;
	const message = Uint8Array.from([...utf8("NOA-Receipt-v0.1-sig:"), ...digest]);
	receipt.sig.value = new Uint8Array(
		await crypto.subtle.sign("Ed25519", by.privateKey, message),
	).toBase64();
	return receipt as Json;
}
// biome-ignore lint/suspicious/noExplicitAny: vectors break the types on purpose
type Mutable = Record<string, any>;

interface ReceiptCase {
	readonly name: string;
	readonly section: string;
	/** The receipt as text, or an envelope as hex. */
	readonly text?: string;
	readonly hex?: string;
	readonly manifest?: Record<string, string[]>;
	readonly allowNonNfc?: boolean;
	readonly expected: JsonObject;
}

const MALFORMED = { outcome: "malformed" };
const TAMPERED = { outcome: "tampered" };
const VALID = { outcome: "valid" };

const text = (value: Json): string => jcs(value);
const edited = (change: (receipt: Mutable) => void): string => {
	const receipt = structuredClone(good) as unknown as Mutable;
	change(receipt);
	return jcs(receipt as Json);
};
const goodText = text(good as unknown as Json);

async function bareCases(): Promise<ReceiptCase[]> {
	const cases: ReceiptCase[] = [
		{ name: "valid", section: "3", text: goodText, expected: { ...VALID, agent: "not_checked" } },
		{
			name: "manifest-allows-key",
			section: "6",
			text: goodText,
			manifest: { "agent-1": [agent.kid] },
			expected: { ...VALID, agent: "authorized" },
		},
		{
			name: "manifest-forbids-key",
			section: "6",
			text: goodText,
			manifest: { "agent-1": [other.kid] },
			expected: { outcome: "untrusted", agent: "unauthorized" },
		},
		{
			name: "unknown-key",
			section: "8.3",
			text: text(await forge(() => {}, unknown)),
			expected: { outcome: "indeterminate" },
		},
		{ name: "hash-altered", section: "4.2", text: edited((r) => { r.chain.hash = DIGEST; }), expected: TAMPERED },
		{ name: "field-altered", section: "4.2", text: edited((r) => { r.action.id = "mail.read"; }), expected: TAMPERED },
		{ name: "signature-not-canonical-base64", section: "4.2", text: edited((r) => { r.sig.value = r.sig.value.replace(/.==$/, (end: string) => `${String.fromCharCode(end.charCodeAt(0) + 1)}==`); }), expected: MALFORMED },
		{ name: "signature-s-not-reduced", section: "4.2", text: edited((r) => { r.sig.value = addGroupOrder(r.sig.value); }), expected: TAMPERED },
		{ name: "duplicate-member", section: "3.2", text: goodText.replace('{"action"', '{"id":"x","action"').replace('"id":"r-0"', '"id":"r-0"'), expected: MALFORMED },
		{ name: "forbidden-member-name", section: "3.2", text: goodText.replace('"chain":{', '"__proto__":{},"chain":{'), expected: MALFORMED },
		{ name: "whitespace", section: "4.2", text: goodText.replace(",", ", "), expected: MALFORMED },
		{ name: "unpaired-surrogate", section: "3.2", text: goodText.replace('"r-0"', '"\\ud800"'), expected: MALFORMED },
	];
	const forged: [string, string, (r: Mutable) => void, JsonObject][] = [
		["unknown-member", "3", (r) => { r.note = "x"; }, MALFORMED],
		["unknown-inner-member", "3", (r) => { r.scope.region = "eu"; }, MALFORMED],
		["missing-member", "3", (r) => { delete r.agent.principal; }, MALFORMED],
		["wrong-spec", "3.1", (r) => { r.spec = "noa.receipt/0.2"; }, MALFORMED],
		["boolean-as-string", "3.1", (r) => { r.governance.sandboxed = "false"; }, MALFORMED],
		["sequence-fraction", "3.2", (r) => { r.chain.seq = 0.5; }, MALFORMED],
		["sequence-negative", "3.1", (r) => { r.chain.seq = -1; }, MALFORMED],
		["sequence-too-large", "3.2", (r) => { r.chain.seq = 2 ** 53; }, MALFORMED],
		["uppercase-digest", "3.1", (r) => { r.action.paramsHash = DIGEST.toUpperCase().replace("SHA", "sha"); }, MALFORMED],
		["hmac-params", "3.1", (r) => { r.action.paramsHash = `hmac-${DIGEST}`; }, VALID],
		["empty-agent-id", "3.1", (r) => { r.agent.id = ""; }, MALFORMED],
		["id-of-128-astral-characters", "3.1", (r) => { r.id = "😀".repeat(128); }, VALID],
		["id-of-129-characters", "3.1", (r) => { r.id = "x".repeat(129); }, MALFORMED],
		["time-out-of-range", "3.3", (r) => { r.ts = "2026-13-45T99:99:99Z"; }, MALFORMED],
		["leap-second", "3.3", (r) => { r.ts = "2030-06-30T23:59:60Z"; }, MALFORMED],
		["time-lower-case-with-offset", "3.3", (r) => { r.ts = "2026-08-14t10:00:00.120-00:00"; }, VALID],
		["simulated-not-sandboxed", "3.1", (r) => { r.governance.verdict = "SIMULATED"; }, MALFORMED],
		["sandbox-principal-not-sandboxed", "3.1", (r) => { r.agent.principal = "SANDBOX_SIM"; }, MALFORMED],
		["simulated-sandboxed", "3.1", (r) => { r.governance.verdict = "SIMULATED"; r.governance.sandboxed = true; }, VALID],
		["rollback-of-irreversible", "3.1", (r) => { r.governance.verdict = "ROLLED_BACK"; }, MALFORMED],
		["rollback-ref-on-irreversible", "3.1", (r) => { r.action.rollbackRef = "x"; }, MALFORMED],
		["rollback-ref-null", "3.3", (r) => { r.action.rollbackRef = null; }, VALID],
		["compliance-verdict-unknown", "3.1", (r) => { r.governance.compliance = { policyHash: DIGEST, readSetHash: DIGEST, inputsHash: DIGEST, verdict: "MAYBE" }; }, MALFORMED],
		["compliance-disagrees-with-verdict", "3.1", (r) => { r.governance.compliance = { policyHash: DIGEST, readSetHash: DIGEST, inputsHash: DIGEST, verdict: "DENY" }; }, VALID],
		["approval-with-empty-name", "3.1", (r) => { r.governance.approval = { by: "", at: "2027-01-01T00:00:00Z" }; }, VALID],
		["algorithm-label-upper-case", "4.2", (r) => { r.sig.alg = "Ed25519"; }, MALFORMED],
		["not-nfc", "3.3", (r) => { r.agent.id = "Mu\u0308ller"; }, MALFORMED],
	];
	for (const [name, section, change, expected] of forged) {
		cases.push({ name, section, text: text(await forge(change)), expected });
	}
	const nonNfc = cases.at(-1) as ReceiptCase;
	cases.push({ ...nonNfc, name: "not-nfc-but-allowed", allowNonNfc: true, expected: VALID });
	return cases;
}

function addGroupOrder(value: string): string {
	const bytes = Uint8Array.fromBase64(value);
	const s = BigInt(`0x${bytes.slice(32).reverse().toHex()}`);
	const other = s + 2n ** 252n + 27742317777372353535851937790883648493n;
	bytes.set(Uint8Array.fromHex(other.toString(16).padStart(64, "0")).reverse(), 32);
	return bytes.toBase64();
}

type Label = [number | string, CborValue];

/** Builds an envelope from its parts, right or wrong. */
async function wrap(parts: {
	header?: Label[];
	unprotected?: Label[];
	payload?: Uint8Array | null;
	by?: ReceiptSigner;
	tag?: number;
	aad?: Uint8Array;
	protectedBytes?: Uint8Array;
}): Promise<string> {
	const by = parts.by ?? agent;
	const protectedBytes =
		parts.protectedBytes ?? encodeCbor(new Map<number | string, CborValue>(parts.header ?? [[1, -19], [4, utf8(by.kid)]]));
	const payload = parts.payload === undefined ? utf8(goodText) : parts.payload;
	const signed = sigStructure(protectedBytes, parts.aad ?? new Uint8Array(), payload ?? new Uint8Array());
	const signature = new Uint8Array(await crypto.subtle.sign("Ed25519", by.privateKey, signed.slice()));
	const message = [protectedBytes, new Map<number | string, CborValue>(parts.unprotected ?? []), payload, signature];
	return encodeCbor(parts.tag === 0 ? message : new CborTag(parts.tag ?? 18, message)).toHex();
}

async function envelopeCases(): Promise<ReceiptCase[]> {
	const kid: Label = [4, utf8(agent.kid)];
	const claims = (sub: string): Label => [15, new Map<number | string, CborValue>([[1, "https://issuer.example"], [2, sub]])];
	const statement = { issuer: "https://issuer.example", contentType: "application/json" };
	const ok = (extra: JsonObject = {}): JsonObject => ({ ...VALID, form: "enveloped", ...extra });
	const envelope = (signature: string, kidBucket: string, wellFormed: boolean) => ({
		envelope: { signature, kidBucket, statement: { wellFormed } },
	});
	const cases: [string, string, string, JsonObject][] = [
		["statement", "4.3", (await envelopeReceipt(good, agent, statement)).toHex(), ok(envelope("valid", "protected", true))],
		["envelope-without-claims", "4.3", await wrap({}), ok(envelope("valid", "protected", false))],
		["relayed-by-another-key", "4.2", await wrap({ by: relay }), ok(envelope("valid", "protected", false))],
		["unprotected-kid", "4.1", await wrap({ header: [[1, -19]], unprotected: [kid] }), ok(envelope("valid", "unprotected", false))],
		["kid-in-both-headers", "4.1", await wrap({ unprotected: [[4, utf8(other.kid)]] }), ok(envelope("valid", "protected", false))],
		["unknown-emitter", "8.3", await wrap({ by: unknown }), { outcome: "indeterminate", native: { status: "valid" }, envelope: { signature: "no_key" } }],
		["claims-name-another-chain", "7", await wrap({ header: [[1, -19], kid, claims("chain-b")] }), ok(envelope("valid", "protected", false))],
		["claims-in-both-headers", "4.3", await wrap({ header: [[1, -19], kid, claims("chain-a")], unprotected: [claims("chain-a")] }), MALFORMED],
		["untagged", "4.1", await wrap({ tag: 0 }), MALFORMED],
		["other-tag", "4.1", await wrap({ tag: 98 }), MALFORMED],
		["eddsa-algorithm", "4.1", await wrap({ header: [[1, -8], kid] }), MALFORMED],
		["no-kid", "4.1", await wrap({ header: [[1, -19]] }), MALFORMED],
		["kid-not-utf8", "4.1", await wrap({ header: [[1, -19], [4, new Uint8Array([0xff, 0xfe])]] }), MALFORMED],
		["unknown-header", "4.1", await wrap({ header: [[1, -19], kid, [99, "x"]] }), ok()],
		["critical-and-understood", "4.1", await wrap({ header: [[1, -19], [2, [4]], kid] }), ok()],
		["critical-and-unknown", "4.1", await wrap({ header: [[1, -19], [2, [99]], kid, [99, "x"]] }), MALFORMED],
		["critical-but-absent", "4.1", await wrap({ header: [[1, -19], [2, [15]], kid] }), MALFORMED],
		["detached-payload", "4.2", await wrap({ payload: null }), MALFORMED],
		["external-aad", "4.2", await wrap({ aad: utf8("app") }), { ...TAMPERED, native: { status: "valid" }, envelope: { signature: "invalid" } }],
		["header-keys-not-sorted", "4.1", await wrap({ protectedBytes: Uint8Array.from([0xa2, 4, 0x40 + agent.kid.length, ...utf8(agent.kid), 1, 0x32]) }), MALFORMED],
		["payload-not-canonical", "4.2", await wrap({ payload: utf8(goodText.replace(",", ", ")) }), MALFORMED],
		["forged-payload-in-honest-envelope", "7", await wrap({ by: relay, payload: utf8(edited((r) => { r.action.id = "mail.read"; })) }), { ...TAMPERED, envelope: { signature: "valid" } }],
	];
	return cases.map(([name, section, hex, expected]) => ({ name, section, hex, expected }));
}

interface ChainCase {
	readonly name: string;
	readonly section: string;
	readonly receipts: readonly Json[];
	readonly checkpoint?: Json;
	readonly manifest?: Record<string, string[]>;
	readonly expected: { outcome: string; conditions: string[]; tail: JsonObject };
}

async function chainCases(): Promise<ChainCase[]> {
	const chain: NoaReceipt[] = [];
	const extend = async (change: Partial<NoaReceiptContent> = {}, by = agent, onto = chain.at(-1)) =>
		createReceipt(
			{
				...base,
				id: `r-${(onto?.chain.seq ?? -1) + 1}`,
				...change,
				chain: { seq: (onto?.chain.seq ?? -1) + 1, prevHash: onto?.chain.hash ?? null },
			},
			by,
		);
	for (let i = 0; i < 4; i += 1) chain.push(await extend());
	const [r0, r1, r2, r3] = chain as [NoaReceipt, NoaReceipt, NoaReceipt, NoaReceipt];
	const at = "2026-08-14T11:00:00Z";
	const head = (await createCheckpoint(r3, at, agent)) as unknown as Mutable;
	const older = await createCheckpoint(r1, at, agent);
	const foreign = await createReceipt({ ...base, scope: { chain: "chain-b" }, chain: { seq: 4, prevHash: r3.chain.hash } }, agent);
	const fork = await extend({ id: "fork" }, agent, r1);
	const noTenant = await extend({ scope: { chain: "chain-a" } });
	const t2 = await extend({ scope: { chain: "chain-a", tenant: "t2" } }, agent, noTenant);
	const back = await extend({}, agent, noTenant);
	const swapped = await extend({}, other);
	const guest = await extend({ agent: { ...base.agent, id: "agent-2" } }, other);
	const broken = (await forge((r) => { r.chain.seq = 4; r.chain.prevHash = DIGEST; })) as unknown as NoaReceipt;

	const none = { state: "unanswered" };
	const answered = (result: string, extra: JsonObject = {}) => ({ state: "answered", result, ...extra });
	const unusable = (reason: string) => ({ state: "unusable", reason });
	const manifest = { "agent-1": [agent.kid], "agent-2": [other.kid] };
	const make = (
		name: string,
		section: string,
		receipts: NoaReceipt[],
		conditions: string[],
		tail: JsonObject = none,
		extra: Partial<ChainCase> = {},
	): ChainCase => ({
		name,
		section,
		receipts: receipts as unknown as Json[],
		...extra,
		expected: { outcome: conditions.length > 0 ? "broken" : "valid", conditions, tail },
	});
	const signedByOther = (await createCheckpoint(r3, at, other)) as unknown as Json;
	return [
		make("valid", "5", chain, []),
		make("order-of-presentation", "5.1", [r3, r1, r0, r2], []),
		make("empty", "5.1", [], ["chain-sequence-gap"]),
		make("no-genesis", "5.1", [r1, r2], ["chain-sequence-gap"]),
		make("receipt-removed", "5.1", [r0, r1, r3], ["chain-sequence-gap"]),
		make("identical-copy", "5.1", [r0, r1, r1], ["chain-sequence-duplicate"]),
		make("fork", "5.1", [r0, r1, r2, fork], ["chain-sequence-duplicate"]),
		make("link-broken", "5.1", [...chain, broken], ["chain-link-broken"]),
		make("two-chains", "5.1", [...chain, foreign], ["chain-scope-mismatch", "chain-sequence-gap"]),
		make("tenant-changes-across-an-absence", "3.3", [...chain, noTenant, t2], ["chain-tenant-split"]),
		make("tenant-resumes-after-an-absence", "3.3", [...chain, noTenant, back], []),
		make("key-changes", "5.1", [...chain, swapped], ["chain-key-discontinuity"]),
		make("second-agent", "5.1", [...chain, guest], []),
		make("checkpoint-at-head", "5.2", chain, [], answered("consistent", { coversAllAgents: true }), { checkpoint: head as Json }),
		make("checkpoint-is-older", "5.1", chain, [], answered("extends"), { checkpoint: older as unknown as Json }),
		make("tail-cut", "5.1", [r0, r1, r2], [], answered("checkpoint-head-conflict"), { checkpoint: head as Json }),
		make("checkpoint-for-another-chain", "5.2", chain, [], unusable("other-chain"), { checkpoint: (await createCheckpoint(foreign, at, agent)) as unknown as Json }),
		make("checkpoint-with-extra-member", "5.2", chain, [], unusable("malformed"), { checkpoint: { ...head, note: "x" } as Json }),
		make("checkpoint-altered", "5.1", [r0, r1], [], unusable("checkpoint-unverified"), { checkpoint: { ...head, highestSeq: 9 } as Json }),
		make("checkpoint-by-unknown-key", "5.1", chain, [], unusable("checkpoint-unverified"), { checkpoint: (await createCheckpoint(r3, at, unknown)) as unknown as Json }),
		make("checkpoint-by-another-trusted-key", "5.2", chain, [], unusable("untrusted"), { checkpoint: signedByOther, manifest }),
		make("checkpoint-on-a-shared-chain", "5.2", [...chain, guest], [], answered("extends", { view: "agent-1", coversAllAgents: false }), { checkpoint: head as Json, manifest }),
	];
}

const files = {
	"keys.json": { keys: [agent.jwk, other.jwk, relay.jwk] },
	"receipts.json": { draft: "draft-noa-scitt-ai-agent-receipt-01", cases: [...(await bareCases()), ...(await envelopeCases())] },
	"chains.json": { draft: "draft-noa-scitt-ai-agent-receipt-01", cases: await chainCases() },
};

await mkdir(OUT, { recursive: true });
const check = process.argv.includes("--check");
for (const [name, content] of Object.entries(files)) {
	const path = new URL(name, OUT);
	const wanted = `${JSON.stringify(content, null, "\t")}\n`;
	if (!check) await writeFile(path, wanted);
	else if ((await readFile(path, "utf8")) !== wanted) {
		console.error(`${name} is not up to date: run "bun run vectors"`);
		process.exitCode = 1;
	}
}
