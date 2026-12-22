// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { describe, expect, test } from "bun:test";
import {
  actionArgumentDigest,
  ActionProofSchema,
  TransactionEnvelopeConsumerV1Schema,
  TransactionEnvelopeV1Schema,
  verifyActionProof,
  type ActionProof,
  type ActionProofRequirement,
  type ArgumentOrigin,
} from "../src/index.ts";

const INVOCATION = "inv-1";

function proof(
  args: Record<string, [unknown, ArgumentOrigin]>,
  extra: Partial<ActionProof> = {},
): ActionProof {
  return {
    schema: "atf.action-proof/1",
    arguments: Object.entries(args).map(([name, [value, origin]]) => ({
      name,
      digest: actionArgumentDigest(INVOCATION, name, value),
      origin,
    })),
    ...extra,
  };
}

const FLOW = {
  flowId: "f",
  flowDigest: "sha256:a",
  proofDigest: "sha256:b",
  policyDigest: "sha256:c",
  toolInventoryDigest: "sha256:d",
  verdict: "holds" as const,
};

function demand(extra: Partial<ActionProofRequirement> = {}): ActionProofRequirement {
  return {
    trustedArguments: [],
    unprovenArguments: [],
    requireInformationFlow: false,
    ...extra,
  };
}

function check(
  p: ActionProof | undefined,
  args: Record<string, unknown>,
  requirement = demand(),
): string {
  const verdict = verifyActionProof(p, { invocationId: INVOCATION, args }, requirement);
  return verdict.ok ? "ok" : verdict.code;
}

describe("argument digests", () => {
  test("depend on the invocation, the name and the value, not on key order", () => {
    const d = actionArgumentDigest(INVOCATION, "to", { a: 1, b: 2 });
    expect(actionArgumentDigest(INVOCATION, "to", { b: 2, a: 1 })).toBe(d);
    expect(actionArgumentDigest("inv-2", "to", { a: 1, b: 2 })).not.toBe(d);
    expect(actionArgumentDigest(INVOCATION, "cc", { a: 1, b: 2 })).not.toBe(d);
    expect(actionArgumentDigest(INVOCATION, "to", { a: 1, b: "2" })).not.toBe(d);
  });

  test("are taken over the wire form", () => {
    expect(actionArgumentDigest(INVOCATION, "o", { a: 1, b: undefined })).toBe(
      actionArgumentDigest(INVOCATION, "o", { a: 1 }),
    );
    const at = new Date(0);
    expect(actionArgumentDigest(INVOCATION, "o", at)).toBe(
      actionArgumentDigest(INVOCATION, "o", at.toISOString()),
    );
  });
});

describe("verifyActionProof", () => {
  test("a missing proof is refused", () => {
    expect(check(undefined, {})).toBe("ACTION_PROOF_REQUIRED");
  });

  test("an exact proof passes, a changed, added, removed or repeated argument does not", () => {
    const p = proof({ to: ["a@x.example", "trusted"], n: [1, "unknown"] });
    expect(check(p, { to: "a@x.example", n: 1 })).toBe("ok");
    expect(check(p, { to: "evil@x.example", n: 1 })).toBe("ACTION_PROOF_MISMATCH");
    expect(check(p, { to: "a@x.example", n: 1, bcc: "e" })).toBe("ACTION_PROOF_MISMATCH");
    expect(check(p, { to: "a@x.example" })).toBe("ACTION_PROOF_MISMATCH");
    const twice = { ...p, arguments: [...p.arguments, ...p.arguments] };
    expect(check(twice, { to: "a@x.example", n: 1 })).toBe("ACTION_PROOF_MISMATCH");
  });

  test("a proof does not carry over to another invocation", () => {
    const p = proof({ to: ["a", "trusted"] });
    expect(
      verifyActionProof(p, { invocationId: "inv-2", args: { to: "a" } }, demand()).ok,
    ).toBe(false);
  });

  test("only a listed injected argument may be uncovered", () => {
    const p = proof({ to: ["a", "trusted"] });
    const args = { to: "a", tenant: "t" };
    expect(check(p, args, demand({ unprovenArguments: ["tenant"] }))).toBe("ok");
    expect(check(p, args, demand({ unprovenArguments: ["other"] }))).toBe("ACTION_PROOF_MISMATCH");
  });

  test("an injected argument that the proof does cover must still match", () => {
    const p = proof({ tenant: ["t", "untrusted"] });
    expect(check(p, { tenant: "u" }, demand({ unprovenArguments: ["tenant"] }))).toBe(
      "ACTION_PROOF_MISMATCH",
    );
  });

  test("trusted and platform satisfy a demanded origin, unknown and untrusted do not", () => {
    const requirement = demand({ trustedArguments: ["to"] });
    for (const [origin, outcome] of [
      ["trusted", "ok"],
      ["platform", "ok"],
      ["unknown", "ARGUMENT_ORIGIN_DENIED"],
      ["untrusted", "ARGUMENT_ORIGIN_DENIED"],
    ] as const) {
      expect(check(proof({ to: ["a", origin] }), { to: "a" }, requirement)).toBe(outcome);
    }
    // Not demanded, hence not judged; `*` demands every argument.
    const body = proof({ to: ["a", "trusted"], body: ["b", "untrusted"] });
    expect(check(body, { to: "a", body: "b" }, requirement)).toBe("ok");
    expect(check(body, { to: "a", body: "b" }, demand({ trustedArguments: ["*"] }))).toBe(
      "ARGUMENT_ORIGIN_DENIED",
    );
  });

  test("the information-flow part must be there, hold, and be accepted", () => {
    const requirement = demand({ requireInformationFlow: true });
    expect(check(proof({}), {}, requirement)).toBe("INFORMATION_FLOW_DENIED");
    expect(check(proof({}, { informationFlow: FLOW }), {}, requirement)).toBe("ok");
    expect(
      check(proof({}, { informationFlow: { ...FLOW, verdict: "violated" } }), {}, requirement),
    ).toBe("INFORMATION_FLOW_DENIED");
    const pinned = demand({ acceptedProofDigests: ["sha256:b"] });
    expect(check(proof({}, { informationFlow: FLOW }), {}, pinned)).toBe("ok");
    expect(
      check(proof({}, { informationFlow: { ...FLOW, proofDigest: "sha256:x" } }), {}, pinned),
    ).toBe("INFORMATION_FLOW_DENIED");
  });

  test("a __proto__ argument is an argument like any other", () => {
    const args = JSON.parse('{"__proto__":"x"}') as Record<string, unknown>;
    expect(check(proof({}), args)).toBe("ACTION_PROOF_MISMATCH");
  });
});

describe("the envelope claim", () => {
  const envelope = {
    version: "v1",
    iss: "i",
    aud: "a",
    iat: 1,
    exp: 2,
    jti: "j",
    executionId: "e",
    invocationId: INVOCATION,
    scopes: [],
    groups: [],
    budget: {},
    delegationChain: [],
    trace: {},
  };

  test("is optional and survives both envelope schemas", () => {
    expect(TransactionEnvelopeV1Schema.parse(envelope).actionProof).toBeUndefined();
    const actionProof = proof({ to: ["a", "trusted"] }, { informationFlow: FLOW });
    for (const schema of [TransactionEnvelopeV1Schema, TransactionEnvelopeConsumerV1Schema])
      expect(schema.parse({ ...envelope, actionProof }).actionProof).toEqual(actionProof);
  });

  test("rejects an unknown origin, a bad digest and another schema", () => {
    const good = proof({ to: ["a", "trusted"] });
    const [entry] = good.arguments;
    for (const bad of [
      { ...good, schema: "atf.action-proof/2" },
      { ...good, arguments: [{ ...entry, origin: "verified" }] },
      { ...good, arguments: [{ ...entry, digest: "abc" }] },
    ])
      expect(ActionProofSchema.safeParse(bad).success).toBe(false);
  });
});
