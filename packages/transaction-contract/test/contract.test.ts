// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import { expect, test } from "bun:test";
import {
  TransactionConfirmationSchema,
  TransactionEnvelopeConsumerV1Schema,
  TransactionEnvelopeV1Schema,
  TransactionV1Schema,
} from "../src/index.ts";
test("accepts a versioned transaction", () => expect(TransactionV1Schema.parse({ version: "1.0.0", id: "00000000-0000-4000-8000-000000000001", principalId: "principal-1", action: "search.query", occurredAt: "2025-01-01T00:00:00.000Z", correlationId: "correlation-1" }).action).toBe("search.query"));

// Sender constraint (ADR 0070 (c), WS16-T07): `cnf` rides on every envelope.
const envelopeBase = { version: "v1", iss: "aiperator", aud: "peer", iat: 1, exp: 2, jti: "j", executionId: "e", invocationId: "i", scopes: [], groups: [], budget: {}, delegationChain: [], trace: {} };
test("envelopes carry an optional RFC 7800 cnf confirmation (WS16-T07)", () => {
  expect(TransactionEnvelopeV1Schema.parse(envelopeBase).cnf).toBeUndefined();
  expect(TransactionEnvelopeV1Schema.parse({ ...envelopeBase, cnf: { "x5t#S256": "thumb" } }).cnf).toEqual({ "x5t#S256": "thumb" });
  expect(TransactionEnvelopeConsumerV1Schema.parse({ ...envelopeBase, cnf: { jkt: "dpop" } }).cnf).toEqual({ jkt: "dpop" });
});
test("cnf rejects empty members but allows both together", () => {
  expect(() => TransactionConfirmationSchema.parse({ "x5t#S256": "" })).toThrow();
  expect(TransactionConfirmationSchema.parse({ "x5t#S256": "a", jkt: "b" })).toEqual({ "x5t#S256": "a", jkt: "b" });
});
