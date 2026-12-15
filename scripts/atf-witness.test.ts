// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { base64UrlEncode } from "../packages/security-kit/src/base64url.ts";
import { signReceiptPayload } from "../apps/runtime/src/receipts/receipt-builder.ts";
import { parseReceiptSigningKey } from "../apps/runtime/src/receipts/signing-key.ts";
import { InMemoryTransparencyLog } from "../apps/runtime/src/receipts/transparency-log.ts";
import type { DecisionReceiptPayload } from "../apps/runtime/src/receipts/types.ts";
import { type LogSource, WitnessError, witnessOnce } from "./atf-witness.ts";

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

const signingKey = await parseReceiptSigningKey(Buffer.alloc(32, 7).toString("base64"));
const otherKey = await parseReceiptSigningKey(Buffer.alloc(32, 8).toString("base64"));
const jwkOf = (k: typeof signingKey) => ({ ...k.jwk, kid: k.kid });
const pair = (await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"])) as CryptoKeyPair;

async function logOf(...receipts: string[]): Promise<InMemoryTransparencyLog> {
  const log = new InMemoryTransparencyLog(signingKey.privateKey, signingKey.kid);
  for (const r of receipts) await log.append(r, new TextEncoder().encode(r));
  await log.sealTreeHead();
  return log;
}

function sourceOf(log: InMemoryTransparencyLog): LogSource {
  return {
    // Mirrors the route: anchor_count appears only once anchors are in the tree.
    head: async () => ({
      cose_base64: base64UrlEncode(must(log.latestTreeHead()).coseBytes),
      ...(log.anchorCount() > 0 ? { anchor_count: log.anchorCount() } : {}),
    }),
    consistency: async (a, b) => ({ node_hashes: (await log.consistency(a, b)) ?? [] }),
  };
}

const visit = (log: InMemoryTransparencyLog, last?: Awaited<ReturnType<typeof witnessOnce>>) =>
  witnessOnce({
    source: sourceOf(log),
    keys: [jwkOf(signingKey)],
    key: pair.privateKey,
    kid: "w",
    ...(last !== undefined ? { last } : {}),
  });

describe("atf-witness", () => {
  it("accepts a log that only grew", async () => {
    const log = await logOf("a", "b", "c");
    const first = await visit(log);
    expect(first.tree_size).toBe(3);
    expect((await visit(log, first)).tree_size).toBe(3);
    for (const r of ["d", "e"]) await log.append(r, new TextEncoder().encode(r));
    await log.sealTreeHead();
    expect((await visit(log, first)).tree_size).toBe(5);
  });

  it("checks consistency across audit-anchor leaves and records their count (WS13-T09)", async () => {
    const log = new InMemoryTransparencyLog(signingKey.privateKey, signingKey.kid);
    await log.append("a", new TextEncoder().encode("a"));
    await log.sealTreeHead();
    const before = await visit(log);
    expect(Object.keys(before)).not.toInclude("anchor_count");
    // The log grows by an audit-chain anchor and re-seals: the witness sees a
    // mixed tree and records what kind of entries it accepted.
    await log.appendAuditAnchor({
      uptoId: 7,
      tipHash: "b".repeat(64),
      anchoredAt: "2026-03-01T10:00:00.000Z",
    });
    await log.sealTreeHead();
    const first = await visit(log, before);
    expect(first.tree_size).toBe(2);
    expect(first.anchor_count).toBe(1);
    // Growth by a plain receipt over the mixed tree is accepted.
    await log.append("b", new TextEncoder().encode("b"));
    await log.sealTreeHead();
    const next = await visit(log, first);
    expect(next.tree_size).toBe(3);
    expect(next.anchor_count).toBe(1);
    // A rewritten history that keeps the size but swaps the anchor leaf for a
    // receipt leaf is caught by the consistency proof over the mixed tree.
    const rewritten = new InMemoryTransparencyLog(signingKey.privateKey, signingKey.kid);
    await rewritten.append("a", new TextEncoder().encode("a"));
    await rewritten.append("X", new TextEncoder().encode("X"));
    await rewritten.append("b", new TextEncoder().encode("b"));
    await rewritten.sealTreeHead();
    await expect(visit(rewritten, first)).rejects.toThrow("does not extend");
    // Old state files (written before anchors existed) stay acceptable.
    const legacy = { ...before };
    delete legacy.anchor_count;
    expect((await visit(log, legacy)).anchor_count).toBe(1);
  });

  it("refuses a rewritten, shortened or re-signed log", async () => {
    const first = await visit(await logOf("a", "b", "c"));
    await expect(visit(await logOf("a", "X", "c", "d"), first)).rejects.toThrow(WitnessError);
    await expect(visit(await logOf("a", "X", "c"), first)).rejects.toThrow("does not extend");
    await expect(visit(await logOf("a", "b"), first)).rejects.toThrow("shrank");
    await expect(
      witnessOnce({
        source: sourceOf(await logOf("a")),
        keys: [jwkOf(otherKey)],
        key: pair.privateKey,
        kid: "w",
      }),
    ).rejects.toThrow("unknown key");
  });

  it("atf-verify --witness checks a receipt against the witnessed head", async () => {
    const payload: DecisionReceiptPayload = {
      receipt_id: "r1",
      typ: "atf.decision-receipt",
      version: 1,
      kind: "chat_completion",
      parent_receipt_id: null,
      execution_id: "e",
      tenant_id: "acme",
      flow_id: "f",
      flow_version: "1",
      status: "completed",
      policy_hashes: { prompt_template: null, tool_authz: "x", compliance: "y" },
      models: [],
      pii: null,
      retrieval_sources: [],
      approvals: [],
      tool_calls: [],
      cost: { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0, usd: 0 },
      started_at: "2026-01-01T00:00:00.000Z",
      finished_at: "2026-01-01T00:00:01.000Z",
      response_hash: "a".repeat(64),
      grounding: null,
      information_flow: null,
    };
    const signed = await signReceiptPayload(payload, signingKey.privateKey, signingKey.kid);
    const log = new InMemoryTransparencyLog(signingKey.privateKey, signingKey.kid);
    await log.append("r1", signed.coseBytes);
    await log.append("r2", new Uint8Array([1]));
    await log.sealTreeHead();
    const head = must(log.latestTreeHead());
    const proof = must(await log.proofForReceipt("r1"));
    const dir = await mkdtemp(join(tmpdir(), "atf-witness-"));
    const file = async (name: string, content: unknown): Promise<string> => {
      const path = join(dir, name);
      await writeFile(path, JSON.stringify(content));
      return path;
    };
    const receipt = await file("r.json", {
      receipt_id: "r1",
      payload,
      cose_base64: base64UrlEncode(signed.coseBytes),
    });
    const proofFile = await file("p.json", {
      receipt_id: "r1",
      proof: {
        leaf_index: proof.leafIndex,
        tree_size: proof.treeSize,
        node_hashes: proof.nodeHashes,
      },
      tree_head: { tree_size: head.treeSize, cose_base64: base64UrlEncode(head.coseBytes) },
    });
    const jwks = await file("jwks.json", { keys: [jwkOf(signingKey)] });
    const witnessJwks = await file("wj.json", {
      keys: [{ ...(await crypto.subtle.exportKey("jwk", pair.publicKey)), kid: "w" }],
    });
    const run = async (state: unknown, keys = witnessJwks) => {
      const proc = Bun.spawn(
        ["bun", join(import.meta.dir, "atf-verify.ts"), "--receipt", receipt, "--proof", proofFile,
          "--jwks", jwks, "--witness", await file("w.json", state), "--witness-jwks", keys, "--json"],
        { stdout: "pipe", stderr: "pipe" },
      );
      const out = await new Response(proc.stdout).text();
      return { code: await proc.exited, out: out + (await new Response(proc.stderr).text()) };
    };
    const state = await visit(log);
    const good = await run(state);
    expect(good.out).toContain("witnessed");
    expect(good.code).toBe(0);
    // A head the Runtime signed is no witness signature.
    expect((await run({ ...state, witness_cose_base64: state.head_cose_base64 }, jwks)).code).toBe(1);
    expect((await run(await visit(await logOf("a", "X")))).code).toBe(1);
  }, 30_000);
});
