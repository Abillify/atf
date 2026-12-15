#!/usr/bin/env bun
// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * atf-witness — watches a Runtime's receipt log from outside.
 *
 * The Runtime signs its own tree heads, so its operator could rewrite the log
 * and sign a new one. A witness run by somebody else notices: it keeps the
 * last head it saw, demands a proof that the new head extends it, and signs
 * what it accepted. A holder then checks a receipt against that signature
 * with `atf-verify --witness`.
 *
 * Run it on a schedule, on a machine the Runtime's operator does not control:
 *
 *   atf-witness --url <runtime> --jwks <file> --key <pem> --state <file>
 *               [--token-file <file>] [--allow-http]
 *   atf-witness --key <pem> --print-jwks
 *
 * --jwks   the Runtime's receipt keys, saved once from
 *          /.well-known/atf-receipt-jwks.json and checked out of band. A file,
 *          not a URL: keys fetched from the watched party prove nothing.
 * --key    the witness's own Ed25519 key (PKCS#8 PEM), e.g. from
 *          `openssl genpkey -algorithm ed25519`.
 * --state  last accepted head with the witness signature. The first run
 *          accepts what it finds. Hand this file to receipt holders.
 *
 * Exit codes: 0 = head accepted, 1 = the log is NOT consistent with what the
 * witness saw before (or a signature is wrong), 2 = usage or input error.
 * On 1 the state file is left as evidence.
 */

import { createHash, createPrivateKey, createPublicKey } from "node:crypto";
import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import {
  cborDecodeSign1,
  decodeProtectedHeader,
  jwkToEd25519RawKey,
} from "../packages/security-kit/src/cose/index.ts";
import { base64UrlDecode, base64UrlEncode } from "../packages/security-kit/src/base64url.ts";
import {
  bytesToHex,
  hexToBytes,
  merkleNodeHash,
  type MerkleTreeHeadData,
  verifyConsistencyProof,
  verifySignedTreeHead,
  witnessTreeHead,
} from "../apps/runtime/src/receipts/transparency-log.ts";

export class WitnessError extends Error {}
export class WitnessUsageError extends Error {}

type Jwk = Parameters<typeof jwkToEd25519RawKey>[0] & { kid?: string };

export interface WitnessState {
  tree_size: number;
  root_hash: string;
  timestamp: string;
  /** The head as the Runtime signed it. */
  head_cose_base64: string;
  /** The witness's signature over the same head. */
  witness_cose_base64: string;
  witness_kid: string;
  /**
   * How many of the `tree_size` entries are audit-chain anchors (ADR 0068 (b),
   * WS13-T09). Consistency covers the mixed tree either way; this records what
   * kind of growth the witness accepted. Absent for logs without anchors and
   * for state files written before anchors existed.
   */
  anchor_count?: number;
}

export interface LogSource {
  head(): Promise<unknown>;
  consistency(first: number, second: number): Promise<unknown>;
}

function keysFrom(doc: unknown): Jwk[] {
  const keys = (doc as { keys?: unknown } | null)?.keys;
  if (!Array.isArray(keys)) throw new WitnessUsageError("the JWKS file has no keys");
  return keys as Jwk[];
}

async function checkHead(cose: Uint8Array, keys: readonly Jwk[]): Promise<MerkleTreeHeadData> {
  let kid: string | undefined;
  try {
    kid = decodeProtectedHeader(cborDecodeSign1(cose).protectedBytes).kid;
  } catch {
    throw new WitnessError("the tree head is not a COSE_Sign1 message");
  }
  const key = keys.find((k) => k.kid === kid);
  if (key === undefined) throw new WitnessError("the tree head is signed with an unknown key");
  const head = await verifySignedTreeHead(cose, jwkToEd25519RawKey(key));
  if (head === undefined) throw new WitnessError("the signature of the tree head is wrong");
  return head;
}

/** One visit: checks the current head against `last` and signs it. */
export async function witnessOnce(params: {
  source: LogSource;
  keys: readonly Jwk[];
  last?: WitnessState;
  key: CryptoKey;
  kid: string;
}): Promise<WitnessState> {
  const doc = (await params.source.head()) as {
    cose_base64?: unknown;
    anchor_count?: unknown;
  } | null;
  if (typeof doc?.cose_base64 !== "string") throw new WitnessError("the log returned no tree head");
  const cose = base64UrlDecode(doc.cose_base64);
  const head = await checkHead(cose, params.keys);
  const { last } = params;
  if (last !== undefined) {
    if (head.treeSize < last.tree_size) {
      throw new WitnessError(`the log shrank from ${last.tree_size} to ${head.treeSize} receipts`);
    }
    let nodes: string[] = [];
    if (head.treeSize > last.tree_size) {
      const answer = (await params.source.consistency(last.tree_size, head.treeSize)) as {
        node_hashes?: unknown;
      } | null;
      if (
        !Array.isArray(answer?.node_hashes) ||
        answer.node_hashes.length > 128 ||
        !answer.node_hashes.every((n) => typeof n === "string" && /^[0-9a-f]{64}$/.test(n))
      ) {
        throw new WitnessError("the log returned no consistency proof");
      }
      nodes = answer.node_hashes as string[];
    }
    const consistent = await verifyConsistencyProof(
      { treeSize: last.tree_size, rootHash: hexToBytes(last.root_hash) },
      head,
      nodes.map(hexToBytes),
      merkleNodeHash,
    );
    if (!consistent) {
      throw new WitnessError(
        `the log of ${head.treeSize} receipts does not extend the one of ${last.tree_size} seen before`,
      );
    }
  }
  return {
    tree_size: head.treeSize,
    root_hash: bytesToHex(head.rootHash),
    timestamp: head.timestamp,
    head_cose_base64: base64UrlEncode(cose),
    witness_cose_base64: base64UrlEncode(await witnessTreeHead(head, params.key, params.kid)),
    witness_kid: params.kid,
    ...(typeof doc.anchor_count === "number" &&
    Number.isInteger(doc.anchor_count) &&
    doc.anchor_count >= 0
      ? { anchor_count: doc.anchor_count }
      : {}),
  };
}

function loadKey(pem: string): { pkcs8: Uint8Array; jwk: Jwk; kid: string } {
  const key = createPrivateKey(pem);
  if (key.asymmetricKeyType !== "ed25519") throw new WitnessUsageError("--key is not an Ed25519 key");
  const pub = createPublicKey(key).export({ format: "jwk" }) as Jwk & { x?: string };
  const kid = `witness-${createHash("sha256").update(pub.x ?? "").digest("hex").slice(0, 16)}`;
  return {
    pkcs8: new Uint8Array(key.export({ format: "der", type: "pkcs8" })),
    jwk: { ...pub, kid },
    kid,
  };
}

function httpSource(base: string, token: string | undefined): LogSource {
  const get = async (path: string): Promise<unknown> => {
    const response = await fetch(new URL(path, base), {
      redirect: "error",
      signal: AbortSignal.timeout(30_000),
      headers: {
        accept: "application/json",
        ...(token !== undefined ? { authorization: `Bearer ${token}` } : {}),
      },
    });
    if (!response.ok) throw new WitnessUsageError(`${path} answered ${response.status}`);
    return response.json();
  };
  return {
    head: () => get("/v1/transparency/head"),
    consistency: (first, second) =>
      get(`/v1/transparency/consistency?first=${first}&second=${second}`),
  };
}

async function main(): Promise<number> {
  const { values } = parseArgs({
    options: {
      url: { type: "string" },
      jwks: { type: "string" },
      key: { type: "string" },
      state: { type: "string" },
      "token-file": { type: "string" },
      "allow-http": { type: "boolean" },
      "print-jwks": { type: "boolean" },
    },
  });
  if (values.key === undefined) throw new WitnessUsageError("--key is required");
  const { pkcs8, jwk, kid } = loadKey(readFileSync(values.key, "utf8"));
  if (values["print-jwks"] === true) {
    console.log(JSON.stringify({ keys: [jwk] }, null, 2));
    return 0;
  }
  const { url, jwks, state } = values;
  if (url === undefined || jwks === undefined || state === undefined)
    throw new WitnessUsageError("--url, --jwks and --state are required");
  if (new URL(url).protocol !== "https:" && values["allow-http"] !== true)
    throw new WitnessUsageError("--url must be https (or pass --allow-http)");
  const tokenFile = values["token-file"];
  const next = await witnessOnce({
    source: httpSource(
      url,
      tokenFile !== undefined ? readFileSync(tokenFile, "utf8").trim() : process.env.ATF_TOKEN,
    ),
    keys: keysFrom(JSON.parse(readFileSync(jwks, "utf8"))),
    ...(existsSync(state)
      ? { last: JSON.parse(readFileSync(state, "utf8")) as WitnessState }
      : {}),
    key: await crypto.subtle.importKey("pkcs8", pkcs8.slice(), "Ed25519", false, ["sign"]),
    kid,
  });
  writeFileSync(`${state}.tmp`, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o644 });
  renameSync(`${state}.tmp`, state);
  console.log(`accepted: ${next.tree_size} receipts, root ${next.root_hash}`);
  return 0;
}

if (import.meta.main) {
  try {
    process.exit(await main());
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof WitnessError) {
      console.error(`NOT CONSISTENT: ${message}`);
      process.exit(1);
    }
    console.error(message);
    process.exit(2);
  }
}
