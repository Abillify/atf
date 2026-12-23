// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** The Gate half of ADR 0082: a rule demands a proof, the token must bring it. */

import { describe, expect, test } from "bun:test";
import {
  actionArgumentDigest,
  type ActionProof,
  type ArgumentOrigin,
} from "@atf/transaction-contract";
import { SignJWT } from "jose";
import { GovernanceConfigSchema } from "../../src/config/schema.ts";
import { McpToolDispatcher } from "../../src/mcp/server.ts";
import { MonitorBus } from "../../src/monitor/events.ts";
import { MemoryInvocationLedger, TransactionFabric } from "../../src/transaction/fabric.ts";

const secret = "action-proof-test-secret-with-enough-entropy";
const ARGS = { to: "ann@example.test", amount: 40 };

function gate(options: {
  demand?: Record<string, unknown>;
  enforcement?: "off" | "optional" | "required";
  fabric?: boolean;
} = {}) {
  const executed: unknown[] = [];
  const executor = {
    definition: { name: "pay", description: "", inputSchema: { type: "object" } },
    execute: async (args: unknown) => {
      executed.push(args);
      return { content: [{ type: "text" as const, text: "paid" }] };
    },
  };
  const registry = {
    list: () => [executor.definition],
    get: () => executor,
    getReal: () => executor,
    requiredScopesOf: () => [],
    accessOf: () => "write" as const,
    typeOf: () => "database",
  };
  const dispatcher = new McpToolDispatcher(
    {
      method: "static",
      subject: "ann",
      username: "ann",
      scopes: [],
      claims: {},
      headers: {},
      rawToken: "x",
    },
    "request",
    {
      serverConfig: {} as never,
      registry: registry as never,
      bus: new MonitorBus(10),
      policies: GovernanceConfigSchema.parse({
        rules: [
          {
            effect: "allow",
            match: { tool: "pay" },
            requireActionProof: options.demand ?? {
              trustedArguments: ["to"],
              informationFlow: "holds",
            },
          },
        ],
      }),
      ...(options.fabric === false
        ? {}
        : {
            transactionFabric: new TransactionFabric(
              {
                enforcement: options.enforcement ?? "required",
                secret,
                issuer: "runtime",
                audience: "gate",
                clockToleranceSec: 0,
                maxTtlSec: 300,
              },
              new MemoryInvocationLedger(),
            ),
          }),
    },
  );
  return { dispatcher, executed };
}

function proofOf(
  invocationId: string,
  origins: Record<keyof typeof ARGS, ArgumentOrigin>,
  verdict: "holds" | "violated" = "holds",
): ActionProof {
  return {
    schema: "atf.action-proof/1",
    arguments: Object.entries(ARGS).map(([name, value]) => ({
      name,
      digest: actionArgumentDigest(invocationId, name, value),
      origin: origins[name as keyof typeof ARGS],
    })),
    informationFlow: {
      flowId: "f",
      flowDigest: "sha256:1",
      proofDigest: `sha256:${"a".repeat(64)}`,
      policyDigest: "sha256:3",
      toolInventoryDigest: "sha256:4",
      verdict,
    },
  };
}

async function token(invocationId: string, actionProof?: ActionProof): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  return new SignJWT({
    version: "v1",
    executionId: "e",
    invocationId,
    scopes: [],
    groups: [],
    budget: {},
    delegationChain: [],
    trace: {},
    ...(actionProof !== undefined ? { actionProof } : {}),
  })
    .setProtectedHeader({ alg: "HS256" })
    .setIssuer("runtime")
    .setAudience("gate")
    .setIssuedAt(now)
    .setExpirationTime(now + 60)
    .setJti(crypto.randomUUID())
    .sign(new TextEncoder().encode(secret));
}

const TRUSTED = { to: "trusted", amount: "unknown" } as const;

function codeOf(result: { structuredContent?: unknown }): unknown {
  const content = result.structuredContent as
    | { code?: string; error?: { code?: string } }
    | undefined;
  return content?.error?.code ?? content?.code;
}

describe("requireActionProof", () => {
  test("a proven call runs", async () => {
    const { dispatcher, executed } = gate();
    const result = await dispatcher.callTool({
      name: "pay",
      arguments: ARGS,
      _meta: { "transaction/token": await token("i1", proofOf("i1", TRUSTED)) },
    });
    expect(result.isError).toBeFalsy();
    expect(executed).toEqual([ARGS]);
  });

  test("no proof, changed arguments, untrusted origin and a violated flow never run", async () => {
    const cases: Array<[string, ActionProof | undefined, Record<string, unknown>]> = [
      ["ACTION_PROOF_REQUIRED", undefined, ARGS],
      ["ACTION_PROOF_MISMATCH", proofOf("i2", TRUSTED), { ...ARGS, to: "eve@example.test" }],
      ["ACTION_PROOF_MISMATCH", proofOf("i2", TRUSTED), { ...ARGS, bcc: "eve@example.test" }],
      ["ACTION_PROOF_MISMATCH", proofOf("other", TRUSTED), ARGS],
      ["ARGUMENT_ORIGIN_DENIED", proofOf("i2", { to: "untrusted", amount: "trusted" }), ARGS],
      ["INFORMATION_FLOW_DENIED", proofOf("i2", TRUSTED, "violated"), ARGS],
    ];
    for (const [code, proof, args] of cases) {
      const { dispatcher, executed } = gate();
      const result = await dispatcher.callTool({
        name: "pay",
        arguments: args,
        _meta: { "transaction/token": await token("i2", proof) },
      });
      expect(codeOf(result)).toBe(code);
      expect(executed).toEqual([]);
    }
  });

  test("a preflighted call is checked all the same", async () => {
    const { dispatcher, executed } = gate();
    const result = await dispatcher.callTool(
      {
        name: "pay",
        arguments: ARGS,
        _meta: { "transaction/token": await token("i3") },
      },
      undefined,
      true,
    );
    expect(codeOf(result)).toBe("ACTION_PROOF_REQUIRED");
    expect(executed).toEqual([]);
  });

  test("a Gate that cannot check refuses instead of skipping", async () => {
    for (const options of [
      { enforcement: "off" as const },
      { enforcement: "optional" as const },
      { fabric: false },
    ]) {
      const { dispatcher, executed } = gate(options);
      const result = await dispatcher.callTool({ name: "pay", arguments: ARGS });
      expect(codeOf(result)).toBe("ACTION_PROOF_REQUIRED");
      expect(executed).toEqual([]);
    }
  });

  test("accepted digests pin the reviewed proof", async () => {
    for (const [digest, code] of [
      ["a", undefined],
      ["b", "INFORMATION_FLOW_DENIED"],
    ] as const) {
      const { dispatcher } = gate({
        demand: { acceptedProofDigests: [`sha256:${digest.repeat(64)}`] },
      });
      const result = await dispatcher.callTool({
        name: "pay",
        arguments: ARGS,
        _meta: { "transaction/token": await token("i4", proofOf("i4", TRUSTED)) },
      });
      expect(codeOf(result)).toBe(code);
    }
  });

  test("a misspelt demand is a configuration error, not a weaker rule", () => {
    expect(
      GovernanceConfigSchema.safeParse({
        rules: [{ effect: "allow", match: {}, requireActionProof: { trustedArgs: ["to"] } }],
      }).success,
    ).toBe(false);
  });
});
