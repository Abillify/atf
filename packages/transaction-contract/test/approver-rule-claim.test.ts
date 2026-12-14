// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { expect, test } from "bun:test";
import {
  RequiredApproverRuleSchema,
  TransactionEnvelopeV1Schema,
  type TransactionEnvelopeV1,
} from "../src/index.ts";

// ADR 0060 (WS05-T21): the Runtime may transmit the approver rule it requires
// for a gated action. The claim is optional and additive, so a 1.1.0 envelope
// (every older issuer) must keep verifying and a 1.2.0 verifier must ignore
// nothing it needs while still accepting the new field.

function baseEnvelope(): Record<string, unknown> {
  return {
    version: "v1",
    iss: "atf-runtime",
    aud: "atf-gate",
    iat: 1_770_000_000,
    exp: 1_770_003_600,
    jti: "jti-1",
    executionId: "exec-1",
    invocationId: "inv-1",
    scopes: ["tools:call"],
    groups: [],
    budget: {},
    delegationChain: [],
    trace: {},
  };
}

test("an envelope without the approver-rule claim still verifies (1.1.0 wire)", () => {
  const parsed = TransactionEnvelopeV1Schema.parse(baseEnvelope());
  expect(parsed.requiredApproverRule).toBeUndefined();
});

test("the approver-rule claim round-trips through the envelope", () => {
  const envelope = { ...baseEnvelope(), requiredApproverRule: { approvers: { min: 2 }, scopes: ["approvals:resolve"] } };
  const parsed = TransactionEnvelopeV1Schema.parse(envelope);
  expect(parsed.requiredApproverRule).toEqual({ approvers: { min: 2 }, scopes: ["approvals:resolve"] });
});

test("self and other are valid approver values on the claim", () => {
  expect(TransactionEnvelopeV1Schema.parse({ ...baseEnvelope(), requiredApproverRule: { approvers: "self" } }).requiredApproverRule).toEqual({ approvers: "self", scopes: [] });
  expect(TransactionEnvelopeV1Schema.parse({ ...baseEnvelope(), requiredApproverRule: { approvers: "other", scopes: [] } }).requiredApproverRule?.approvers).toBe("other");
});

test("the claim rejects an out-of-range or malformed quorum", () => {
  expect(RequiredApproverRuleSchema.safeParse({ approvers: { min: 1 } }).success).toBe(false);
  expect(RequiredApproverRuleSchema.safeParse({ approvers: { min: 6 } }).success).toBe(false);
  expect(RequiredApproverRuleSchema.safeParse({ approvers: { min: 2.5 } }).success).toBe(false);
  expect(RequiredApproverRuleSchema.safeParse({ approvers: "everyone" }).success).toBe(false);
});

test("unknown keys inside the claim are stripped, not rejected", () => {
  // Like the envelope itself, the claim is non-strict: a field a verifier does
  // not know is dropped rather than failing the whole token. The Gate re-checks
  // the shape with its own strict schema when it reads the transmitted rule.
  const parsed = RequiredApproverRuleSchema.parse({ approvers: { min: 2 }, futureField: true } as never);
  expect(parsed).toEqual({ approvers: { min: 2 }, scopes: [] });
});

test("unknown keys on the envelope are stripped, so a newer issuer does not break an older verifier", () => {
  // The base schema is non-strict: an envelope carrying a field this version
  // does not know about still parses, with the unknown key dropped. This is
  // what makes the additive claim wire-compatible in both directions.
  const envelope = { ...baseEnvelope(), someFutureClaim: { nested: true } } as Record<string, unknown>;
  const parsed = TransactionEnvelopeV1Schema.parse(envelope) as TransactionEnvelopeV1 & Record<string, unknown>;
  expect(parsed.someFutureClaim).toBeUndefined();
  expect(parsed.invocationId).toBe("inv-1");
});
