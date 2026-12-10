// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, it } from "bun:test";
import { createHash, generateKeyPairSync, sign, type KeyObject } from "node:crypto";
import { Hono } from "hono";
import { createApprovalGate, type PendingApproval } from "../../graph/approval-gate.js";
import { createControlRouter } from "../../routes/control.js";
import { createApprovalVerifier, signedApprovalGate } from "../approval-signature.js";

function must<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("expected a value");
  return value;
}

const RP = "control.example.org";
const ORIGIN = `https://${RP}`;
const ec = generateKeyPairSync("ec", { namedCurve: "P-256" });
const ed = generateKeyPairSync("ed25519");
const spki = (key: KeyObject): string =>
  key.export({ format: "der", type: "spki" }).toString("base64url");

const CONFIG = {
  rpId: RP,
  origins: [ORIGIN],
  credentials: [
    { id: "ec", subject: "jane", publicKey: spki(ec.publicKey) },
    { id: "ed", subject: "bob", publicKey: spki(ed.publicKey) },
  ],
};
const verifier = createApprovalVerifier(CONFIG);

const PENDING: PendingApproval = {
  id: "p1",
  executionId: "e1",
  nodeId: "n",
  tool: "bank/transfer",
  args: { amount: 10 },
  requestedAt: "2026-01-01T00:00:00.000Z",
};

function assertion(
  pending: PendingApproval,
  o: {
    id?: "ec" | "ed";
    key?: KeyObject;
    origin?: string;
    type?: string;
    rpId?: string;
    flags?: number;
    crossOrigin?: boolean;
  } = {},
) {
  const id = o.id ?? "ec";
  const client = Buffer.from(
    JSON.stringify({
      type: o.type ?? "webauthn.get",
      challenge: verifier.signing(pending).challenge,
      origin: o.origin ?? ORIGIN,
      crossOrigin: o.crossOrigin ?? false,
    }),
  );
  const auth = Buffer.concat([
    createHash("sha256").update(o.rpId ?? RP).digest(),
    Buffer.from([o.flags ?? 0x05, 0, 0, 0, 1]),
  ]);
  const data = Buffer.concat([auth, createHash("sha256").update(client).digest()]);
  return {
    credentialId: id,
    authenticatorData: auth.toString("base64url"),
    clientDataJSON: client.toString("base64url"),
    signature: sign(
      id === "ec" ? "sha256" : null,
      data,
      o.key ?? (id === "ec" ? ec.privateKey : ed.privateKey),
    ).toString("base64url"),
  };
}

describe("approval signature", () => {
  it("accepts ES256 and Ed25519 keys", () => {
    expect(verifier.verify(PENDING, assertion(PENDING))).toEqual({ ok: true, subject: "jane" });
    expect(verifier.verify(PENDING, assertion(PENDING, { id: "ed" }))).toEqual({
      ok: true,
      subject: "bob",
    });
  });

  it("is bound to the call", () => {
    const s = assertion(PENDING);
    for (const other of [
      { ...PENDING, id: "p2" },
      { ...PENDING, args: { amount: 1_000 } },
      { ...PENDING, tool: "bank/close" },
      { ...PENDING, tenantId: "t" },
    ]) {
      expect(verifier.verify(other, s).ok).toBe(false);
    }
  });

  it("refuses everything else", () => {
    const stranger = generateKeyPairSync("ec", { namedCurve: "P-256" });
    for (const o of [
      { key: stranger.privateKey },
      { origin: "https://evil.example" },
      { rpId: "evil.example" },
      { type: "webauthn.create" },
      { flags: 0x01 },
      { flags: 0x04 },
      { crossOrigin: true },
    ]) {
      expect(verifier.verify(PENDING, assertion(PENDING, o)).ok).toBe(false);
    }
    expect(verifier.verify(PENDING, { ...assertion(PENDING), credentialId: "x" }).ok).toBe(false);
    expect(verifier.verify(PENDING, { ...assertion(PENDING), credentialId: "ed" }).ok).toBe(false);
    for (const clientDataJSON of ["bnVsbA", "eA"]) {
      expect(verifier.verify(PENDING, { ...assertion(PENDING), clientDataJSON }).ok).toBe(false);
    }
  });

  it("refuses an unusable enrolment", () => {
    const rsa = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const [jane] = CONFIG.credentials;
    for (const credentials of [
      [],
      [jane, jane],
      [{ ...jane, publicKey: spki(rsa.publicKey) }],
      [{ ...jane, publicKey: "AAAA" }],
    ]) {
      expect(() => createApprovalVerifier({ ...CONFIG, credentials })).toThrow();
    }
  });
});

const gateOf = () =>
  signedApprovalGate(must(createApprovalGate({ enabled: true, timeoutMs: 60_000 })), verifier);

async function waiting() {
  const gate = gateOf();
  const decision = gate.request({
    executionId: "e1",
    nodeId: "n",
    tool: "bank/transfer",
    args: { amount: 10 },
  });
  const pending = must((await gate.listPending())[0]);
  return { gate, decision, pending };
}

describe("gate with signatures", () => {
  it("lets no unsigned approval through and takes the name from the key", async () => {
    const { gate, decision, pending } = await waiting();
    expect(await gate.resolve(pending.id, { approved: true, by: "mallory" })).toBe(false);
    expect(await gate.listPending()).toHaveLength(1);
    const signature = assertion(pending);
    expect(await gate.resolve(pending.id, { approved: true, by: "mallory", signature })).toBe(true);
    expect(await decision).toMatchObject({ approved: true, by: "jane" });
    expect((await gate.getResolved(pending.id))?.signature).toEqual(signature);
  });

  it("denies without one", async () => {
    const { gate, decision, pending } = await waiting();
    expect(await gate.resolve(pending.id, { approved: false })).toBe(true);
    expect((await decision).approved).toBe(false);
  });
});

describe("control routes with signatures", () => {
  const appOf = (gate: Awaited<ReturnType<typeof waiting>>["gate"]) => {
    const app = new Hono();
    app.route("/", createControlRouter({ approvalGate: gate }));
    return app;
  };
  const post = (app: Hono, id: string, body: unknown) =>
    app.request(`/monitoring/approvals/${id}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

  it("lists what to sign and refuses approvals without it", async () => {
    const { gate, pending } = await waiting();
    const app = appOf(gate);
    const list = (await (await app.request("/monitoring/approvals")).json()) as {
      pending: { signing?: unknown }[];
    };
    expect(list.pending[0]?.signing).toEqual(verifier.signing(pending));

    expect((await post(app, pending.id, { approved: true })).status).toBe(403);
    expect(
      (await post(app, pending.id, {
        approved: true,
        signature: assertion(pending, { origin: "https://evil.example" }),
      })).status,
    ).toBe(403);
    const link = await app.request(
      `/monitoring/approvals/${pending.id}/decide?decision=approved`,
    );
    expect(link.status).toBe(403);
    expect(await gate.listPending()).toHaveLength(1);

    const ok = await post(app, pending.id, { approved: true, signature: assertion(pending) });
    expect(ok.status).toBe(200);
    expect(await gate.listPending()).toHaveLength(0);
  });
});
