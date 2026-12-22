// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/** One budget over a chain of agents (ADR 0085), up to the real MCP endpoint. */

import { generateKeyPairSync } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import type { FlowRegistry } from "../../graph/flow-parser.js";
import type { GraphEngineService } from "../../graph/graph-engine.js";
import { createFlowMcpServer } from "../../mcp/flow-mcp-server.js";
import { createMcpWrapper } from "../../mcp/wrapper/client.js";
import type { FlowDefinition } from "../../types/flow.js";
import type { RequestContext } from "../../types/monitoring.js";
import {
  AGENT_CHAIN_META_KEY,
  AgentChainService,
  agentChainServiceFromEnv,
  type AgentChain,
  type AgentChainConfig,
} from "../agent-chain.js";
import { InMemoryInvocationLedger } from "../ledger.js";
import { transactionPublicJwk, type TransactionTokenConfig } from "../token.js";

const pem = () =>
  generateKeyPairSync("ed25519").privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const keyOf: Record<string, string> = { a: pem(), b: pem(), stranger: pem() };
const signing = (issuer: string): TransactionTokenConfig => ({
  issuer,
  audience: "x",
  alg: "EdDSA",
  signingKeyPem: keyOf[issuer] as string,
});
const jwks = (async (url: unknown) => {
  const issuer = new URL(String(url)).hostname.split(".")[0] as string;
  const { jwk, kid } = await transactionPublicJwk(keyOf[issuer] as string, "EdDSA");
  return Response.json({ keys: [{ ...jwk, kid }] });
}) as unknown as typeof fetch;

function service(
  issuer: string,
  overrides: Partial<AgentChainConfig> = {},
  now: () => number = Date.now,
): AgentChainService {
  return new AgentChainService(
    {
      agentId: issuer,
      maxDepth: 3,
      share: 0.5,
      root: { maxTokens: 1000, maxToolCalls: 10 },
      trustedIssuers: { a: "https://a.example/jwks", b: "https://b.example/jwks" },
      ...overrides,
    },
    signing(issuer),
    new InMemoryInvocationLedger(),
    now,
    jwks,
  );
}

const spent = (chain: AgentChain) => chain.usage();

describe("agent chain", () => {
  test("a callee gets a slice, and the caller only pays what was used", async () => {
    const root = service("a").start();
    root.budget.addTokens(200);
    const delegation = await root.delegate();
    expect(spent(root)).toEqual({ tokens: 600, tool_calls: 5 });

    const callee = await service("b").admit(delegation.token);
    expect(callee.position).toMatchObject({ depth: 1, path: ["a"], chain: root.position.chain });
    callee.budget.addTokens(150);
    callee.budget.addToolCall();
    delegation.settle(callee.usage());
    expect(spent(root)).toEqual({ tokens: 350, tool_calls: 1 });

    callee.budget.addTokens(250);
    expect(() => callee.budget.check("tokens")).toThrow("400/400");
  });

  test("without a valid report the whole slice is spent", async () => {
    for (const report of [undefined, {}, { tokens: -5, tool_calls: 0 }, { tokens: "0", tool_calls: 0 }]) {
      const root = service("a").start();
      (await root.delegate()).settle(report);
      expect(spent(root)).toEqual({ tokens: 500, tool_calls: 5 });
    }
  });

  test("a whole tree of agents stays within the budget of its root", async () => {
    const services = [service("a"), service("b")];
    let total = 0;
    // Every agent delegates as often as it may and then uses up the rest.
    const spendAll = async (chain: AgentChain): Promise<void> => {
      if (chain.position.depth < chain.position.maxDepth) {
        for (let i = 0; i < 4; i++) {
          const delegation = await chain.delegate().catch(() => undefined);
          if (delegation === undefined) break;
          const callee = await (services[1] as AgentChainService).admit(delegation.token);
          await spendAll(callee);
          delegation.settle(callee.usage());
        }
      }
      for (;;) {
        try {
          chain.budget.check("tokens");
        } catch {
          return;
        }
        chain.budget.addTokens(1);
        total += 1;
      }
    };
    const root = (services[0] as AgentChainService).start();
    await spendAll(root);
    expect(total).toBe(1000);
    expect(spent(root).tokens).toBe(1000);
  });

  test("a flow passes on no more than its own budget leaves", async () => {
    const root = service("a").start();
    const run = root.within({ maxTokens: 100 });
    run.budget.addTokens(20);
    const callee = await service("b").admit((await run.delegate()).token);
    callee.budget.addTokens(40);
    expect(() => callee.budget.check("tokens")).toThrow("40/40");
    expect(spent(root).tokens).toBe(60);
  });

  test("the depth ends the chain, and a callee cannot raise it", async () => {
    const root = service("a", { maxDepth: 1 }).start();
    const callee = await service("b", { maxDepth: 9 }).admit((await root.delegate()).token);
    await expect(callee.delegate()).rejects.toThrow("may not go further");
    await expect(service("a", { maxDepth: 0 }).start().delegate()).rejects.toThrow("0 deep");
  });

  test("an empty budget delegates nothing", async () => {
    const root = service("a").start();
    root.budget.addTokens(1000);
    await expect(root.delegate()).rejects.toThrow("no budget left");
  });

  test("a token counts once, and only from a trusted issuer", async () => {
    const callee = service("b");
    const { token } = await service("a").start().delegate();
    await callee.admit(token);
    await expect(callee.admit(token)).rejects.toThrow("already used");

    const foreign = await service("stranger").start().delegate();
    await expect(callee.admit(foreign.token)).rejects.toThrow("not trusted");

    const [head, body, signature] = (await service("a").start().delegate()).token.split(".");
    const claims = JSON.parse(Buffer.from(body as string, "base64url").toString());
    claims.max_tokens = 1e9;
    const forged = [head, Buffer.from(JSON.stringify(claims)).toString("base64url"), signature].join(".");
    await expect(callee.admit(forged)).rejects.toThrow("not valid");
    for (const junk of [undefined, 7, "", "a.b.c"])
      await expect(callee.admit(junk)).rejects.toThrow(/malformed|not valid/);
  });

  test("the deadline is shared by the whole chain", async () => {
    let now = 1_800_000_000_000;
    const clock = () => now;
    const root = service("a", { root: { maxWallMs: 5000 } }, clock).start();
    now += 2000;
    const { token } = await root.delegate();
    const callee = await service("b", {}, clock).admit(token);
    now += 3000;
    expect(() => callee.budget.check("wallMs")).toThrow("3000/3000");
    await expect(service("b", {}, clock).admit(token)).rejects.toThrow("deadline");
  });

  test("configuration that would not limit anything stops the start", () => {
    const ledger = new InMemoryInvocationLedger();
    const on = { AGENT_CHAIN_ENABLED: "true" };
    expect(agentChainServiceFromEnv({}, undefined, undefined)).toBeUndefined();
    expect(() => agentChainServiceFromEnv(on, undefined, ledger)).toThrow("signing");
    expect(() => agentChainServiceFromEnv(on, signing("a"), ledger)).toThrow("AGENT_CHAIN_MAX_TOKENS");
    for (const wrong of [
      { AGENT_CHAIN_SHARE: "0" },
      { AGENT_CHAIN_MAX_DEPTH: "x" },
      { AGENT_CHAIN_TRUSTED_ISSUERS: '{"a":"nope"}' },
    ])
      expect(() =>
        agentChainServiceFromEnv({ ...on, AGENT_CHAIN_MAX_TOKENS: "10", ...wrong }, signing("a"), ledger),
      ).toThrow("AGENT_CHAIN_");
  });
});

describe("agent chain over MCP", () => {
  const flow = { id: "research", name: "research", nodes: [], edges: [] } as unknown as FlowDefinition;
  const registry: FlowRegistry = { list: () => [flow], get: () => flow };

  /** Agent B as a real MCP server; its flow uses 70 tokens of what it is given. */
  function agentB(chains: AgentChainService | undefined, seen: AgentChain[]) {
    return createFlowMcpServer({
      flowRegistry: registry,
      graphEngine: {
        executeFlow: async (_id: string, _m: unknown, ctx: RequestContext) => {
          if (ctx.agentChain !== undefined) seen.push(ctx.agentChain);
          ctx.agentChain?.budget.addTokens(70);
        },
      } as unknown as GraphEngineService,
      ...(chains !== undefined ? { agentChains: chains } : {}),
    });
  }

  async function connect(server: ReturnType<typeof agentB>): Promise<Client> {
    const [there, here] = InMemoryTransport.createLinkedPair();
    await server.createServer().server.connect(there);
    const client = new Client({ name: "a", version: "1" });
    await client.connect(here);
    return client;
  }

  async function wrapperFor(client: Client, agentChain = true) {
    const wrapper = createMcpWrapper({
      clientFactory: () =>
        ({
          connect: async () => {},
          getInstructions: () => undefined,
          listTools: () => client.listTools(),
          callTool: (...args: Parameters<Client["callTool"]>) => client.callTool(...args),
          close: async () => {},
        }) as unknown as Client,
    });
    await wrapper.connect({ name: "b", transport: "http", url: "http://localhost:9/mcp", agentChain });
    return wrapper;
  }

  test("the wrapper passes a slice along and books the reported usage", async () => {
    const seen: AgentChain[] = [];
    const wrapper = await wrapperFor(await connect(agentB(service("b"), seen)));
    const chain = service("a").start();
    const ctx = { ssoToken: "t", executionId: "e", agentChain: chain } as RequestContext;
    const result = await wrapper.callTool("b", "research", { message: "hi" }, ctx);
    expect(result.isError).toBeFalsy();
    expect(seen[0]?.position).toMatchObject({ depth: 1, path: ["a"] });
    expect(spent(chain)).toEqual({ tokens: 70, tool_calls: 0 });

    // An agent server never gets a call that is outside the budget.
    await expect(
      wrapper.callTool("b", "research", { message: "hi" }, { ssoToken: "t", executionId: "e" }),
    ).rejects.toThrow("agent-chain budget");
    // Other servers do not see the chain.
    const plain = await wrapperFor(await connect(agentB(service("b"), seen)), false);
    await plain.callTool("b", "research", { message: "hi" }, ctx);
    expect(seen[1]?.position.depth).toBe(0);
  });

  test("a bad token is refused instead of run without limits", async () => {
    for (const chains of [service("b"), undefined]) {
      const seen: AgentChain[] = [];
      const client = await connect(agentB(chains, seen));
      const result = await client.callTool({
        name: "research",
        arguments: { message: "hi" },
        _meta: { [AGENT_CHAIN_META_KEY]: "a.b.c" },
      });
      expect(result.isError).toBe(true);
      expect(JSON.stringify(result.content)).toContain("Execution denied");
      expect(seen).toEqual([]);
    }
  });
});
