// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * One budget for a whole chain of agents (ADR 0085).
 *
 * Limits per service multiply along a call graph: ten agents with 100,000
 * tokens each may spend a million. Here the calling agent hands a SLICE of what
 * it has left to the agent it calls, in a signed, single-use token, and books
 * the slice as spent until the answer reports the real usage. Every agent stays
 * within its slice and the slices never add up to more than the root had, so
 * the total is bounded without a store all services would have to share.
 *
 * A peer that reports nothing, or fails, has used its whole slice. A peer that
 * reports more than its slice is booked with what it reports: limits are checked
 * between model steps, so the last step may overshoot.
 */

import { randomUUID } from "node:crypto";
import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  decodeProtectedHeader,
  importPKCS8,
  jwtVerify,
  SignJWT,
} from "jose";
import { z } from "zod";
import { ExecutionBudget, type BudgetSlice } from "../graph/execution-budget.js";
import { egressFetch } from "../security/egress.js";
import type { FlowExecutionBudget } from "../types/flow.js";
import type { InvocationLedgerStore } from "./ledger.js";
import { transactionPublicJwk, type TransactionTokenConfig } from "./token.js";

export const AGENT_CHAIN_META_KEY = "atf/agentChain";
export const AGENT_CHAIN_USAGE_META_KEY = "atf/agentChainUsage";
const AUDIENCE = "atf-agent-chain";
const TYPE = "atf-chain+jwt";
/** The token only has to survive the way to the peer. */
const TOKEN_TTL_SECONDS = 60;

export class AgentChainError extends Error {
  override readonly name = "AgentChainError";
}

export interface AgentChainConfig {
  /** Name of this agent service in the path of a chain. */
  agentId: string;
  /** Agents below the root; 0 forbids delegation. */
  maxDepth: number;
  /** Share of the remaining budget one call may take along. */
  share: number;
  /** Budget of a chain that starts here. */
  root: { maxTokens?: number; maxToolCalls?: number; maxWallMs?: number };
  /** Issuer → JWKS URL of the agent services whose chains are accepted. */
  trustedIssuers: Readonly<Record<string, string>>;
}

const ClaimsSchema = z.object({
  ver: z.literal("atf.agent-chain/1"),
  iss: z.string().min(1),
  jti: z.string().min(1).max(128),
  exp: z.number().int(),
  chain: z.string().min(1).max(128),
  depth: z.number().int().min(1).max(64),
  max_depth: z.number().int().min(1).max(64),
  path: z.array(z.string().max(256)).max(64),
  max_tokens: z.number().int().positive().optional(),
  max_tool_calls: z.number().int().nonnegative().optional(),
  deadline_ms: z.number().int().positive().optional(),
});

const UsageSchema = z.object({
  tokens: z.number().int().nonnegative(),
  tool_calls: z.number().int().nonnegative(),
});

export interface AgentChainPosition {
  readonly chain: string;
  readonly depth: number;
  readonly maxDepth: number;
  readonly path: readonly string[];
}

export interface Delegation {
  readonly token: string;
  /** Books the real usage; without a valid report the whole slice is spent. */
  settle(report?: unknown): void;
}

/** This service's place in a chain, with the budget it may spend and pass on. */
export class AgentChain {
  constructor(
    readonly position: AgentChainPosition,
    /** Budget of everything this request does, over all its executions. */
    readonly budget: ExecutionBudget,
    private readonly config: AgentChainConfig,
    private readonly signing: TransactionTokenConfig,
    private readonly now: () => number = Date.now,
  ) {}

  /** The same place, spending from the budget of one execution as well. */
  within(limits: FlowExecutionBudget): AgentChain {
    return new AgentChain(
      this.position,
      new ExecutionBudget(limits, this.now, this.budget),
      this.config,
      this.signing,
      this.now,
    );
  }

  /** What the caller of this service is told. */
  usage(): z.infer<typeof UsageSchema> {
    return { tokens: this.budget.usedTokens, tool_calls: this.budget.usedToolCalls };
  }

  /** Reserve a slice and sign the token that carries it to the peer. */
  async delegate(): Promise<Delegation> {
    const { chain, depth, maxDepth, path } = this.position;
    if (depth >= maxDepth) {
      throw new AgentChainError(
        `The agent chain is ${depth} deep and may not go further (AGENT_CHAIN_MAX_DEPTH).`,
      );
    }
    const slice = this.budget.reserveShare(this.config.share);
    if (slice === undefined) {
      throw new AgentChainError("The agent chain has no budget left to delegate.");
    }
    try {
      const issuedAt = Math.floor(this.now() / 1000);
      const token = await sign(
        {
          ver: "atf.agent-chain/1",
          chain,
          depth: depth + 1,
          max_depth: maxDepth,
          path: [...path, this.config.agentId].slice(-64),
          ...(slice.tokens !== undefined ? { max_tokens: slice.tokens } : {}),
          ...(slice.toolCalls !== undefined ? { max_tool_calls: slice.toolCalls } : {}),
          ...(slice.wallMs !== undefined
            ? { deadline_ms: Math.floor(this.now() + slice.wallMs) }
            : {}),
        },
        this.signing,
        issuedAt,
      );
      return { token, settle: (report) => this.settle(slice, report) };
    } catch (error) {
      // Nothing left this service, so nothing was spent.
      this.budget.settle(slice, { tokens: 0, toolCalls: 0 });
      throw error;
    }
  }

  private settle(slice: BudgetSlice, report: unknown): void {
    const parsed = UsageSchema.safeParse(report);
    this.budget.settle(
      slice,
      parsed.success
        ? { tokens: parsed.data.tokens, toolCalls: parsed.data.tool_calls }
        : undefined,
    );
  }
}

async function sign(
  claims: Record<string, unknown>,
  config: TransactionTokenConfig,
  issuedAt: number,
): Promise<string> {
  const builder = new SignJWT(claims)
    .setIssuer(config.issuer)
    .setAudience(AUDIENCE)
    .setIssuedAt(issuedAt)
    .setExpirationTime(issuedAt + TOKEN_TTL_SECONDS)
    .setJti(randomUUID());
  const alg = config.alg ?? (config.signingKeyPem ? "EdDSA" : "HS256");
  if (alg === "HS256") {
    return builder
      .setProtectedHeader({ alg, typ: TYPE })
      .sign(new TextEncoder().encode(config.secret ?? ""));
  }
  const pem = config.signingKeyPem ?? "";
  const { kid } = await transactionPublicJwk(pem, alg);
  return builder
    .setProtectedHeader({ alg, typ: TYPE, kid })
    .sign(await importPKCS8(pem, alg));
}

/**
 * `undefined` unless `AGENT_CHAIN_ENABLED`. A chain without any limit, or without
 * a key to sign it, would only look like a control, so both stop the start.
 */
export function agentChainServiceFromEnv(
  env: Record<string, string | undefined>,
  signing: TransactionTokenConfig | undefined,
  ledger: Pick<InvocationLedgerStore<unknown>, "claim" | "transition"> | undefined,
): AgentChainService | undefined {
  if (!["1", "true", "yes", "on"].includes((env.AGENT_CHAIN_ENABLED ?? "").trim().toLowerCase()))
    return undefined;
  if (signing === undefined || ledger === undefined)
    throw new Error(
      "AGENT_CHAIN_ENABLED needs transaction signing (TRANSACTION_SIGNING_KEY or AGENT_TRANSACTION_SECRET)",
    );
  const number = (name: string, value: string | undefined, integer = true): number | undefined => {
    const raw = value?.trim();
    if (!raw) return undefined;
    const parsed = Number(raw);
    if (!Number.isFinite(parsed) || parsed < 0 || (integer && !Number.isInteger(parsed)))
      throw new Error(`${name} must be a non-negative ${integer ? "integer" : "number"}`);
    return parsed;
  };
  const maxTokens = number("AGENT_CHAIN_MAX_TOKENS", env.AGENT_CHAIN_MAX_TOKENS);
  const maxToolCalls = number("AGENT_CHAIN_MAX_TOOL_CALLS", env.AGENT_CHAIN_MAX_TOOL_CALLS);
  const maxWallMs = number("AGENT_CHAIN_MAX_WALL_MS", env.AGENT_CHAIN_MAX_WALL_MS);
  if (!maxTokens && !maxToolCalls && !maxWallMs)
    throw new Error(
      "AGENT_CHAIN_ENABLED needs AGENT_CHAIN_MAX_TOKENS, AGENT_CHAIN_MAX_TOOL_CALLS or AGENT_CHAIN_MAX_WALL_MS",
    );
  const maxDepth = number("AGENT_CHAIN_MAX_DEPTH", env.AGENT_CHAIN_MAX_DEPTH) ?? 3;
  if (maxDepth > 16) throw new Error("AGENT_CHAIN_MAX_DEPTH must be at most 16");
  const share = number("AGENT_CHAIN_SHARE", env.AGENT_CHAIN_SHARE, false) ?? 0.5;
  if (share <= 0 || share > 1) throw new Error("AGENT_CHAIN_SHARE must be above 0 and at most 1");
  const issuers = z
    .record(z.string().min(1), z.string().url())
    .safeParse(JSON.parse(env.AGENT_CHAIN_TRUSTED_ISSUERS?.trim() || "{}"));
  if (!issuers.success)
    throw new Error("AGENT_CHAIN_TRUSTED_ISSUERS must be a JSON object of issuer to JWKS URL");
  return new AgentChainService(
    {
      agentId: signing.issuer,
      maxDepth,
      share,
      root: {
        ...(maxTokens ? { maxTokens } : {}),
        ...(maxToolCalls ? { maxToolCalls } : {}),
        ...(maxWallMs ? { maxWallMs } : {}),
      },
      trustedIssuers: issuers.data,
    },
    signing,
    ledger,
  );
}

/** Starts chains and admits the ones other agent services started. */
export class AgentChainService {
  private readonly jwks = new Map<string, ReturnType<typeof createRemoteJWKSet>>();

  constructor(
    readonly config: AgentChainConfig,
    private readonly signing: TransactionTokenConfig,
    /** Shared ledger: a token counts once, on whichever replica it arrives. */
    private readonly ledger: Pick<InvocationLedgerStore<unknown>, "claim" | "transition">,
    private readonly now: () => number = Date.now,
    private readonly fetchFn: typeof fetch = egressFetch,
  ) {}

  /** A chain that begins with this request. */
  start(): AgentChain {
    return new AgentChain(
      { chain: randomUUID(), depth: 0, maxDepth: this.config.maxDepth, path: [] },
      new ExecutionBudget(this.config.root, this.now),
      this.config,
      this.signing,
      this.now,
    );
  }

  /**
   * The chain a caller passed on. Throws {@link AgentChainError} for a token
   * that is forged, expired, from an unknown issuer or used before: running
   * such a call without its limits would be the very gap this closes.
   */
  async admit(token: unknown): Promise<AgentChain> {
    if (typeof token !== "string" || token.length > 16_384)
      throw new AgentChainError("The agent-chain token is malformed.");
    let claims: z.infer<typeof ClaimsSchema>;
    try {
      claims = ClaimsSchema.parse(await this.verify(token));
    } catch (error) {
      if (error instanceof AgentChainError) throw error;
      throw new AgentChainError("The agent-chain token is not valid.");
    }
    if (claims.depth > claims.max_depth)
      throw new AgentChainError("The agent chain is deeper than allowed.");
    const wallMs =
      claims.deadline_ms !== undefined ? claims.deadline_ms - this.now() : undefined;
    if (wallMs !== undefined && wallMs <= 0)
      throw new AgentChainError("The deadline of the agent chain has passed.");
    const invocationId = `agent-chain:${claims.iss}:${claims.jti}`;
    const { acquired } = await this.ledger.claim({
      invocationId,
      payloadFingerprint: claims.chain,
      sideEffect: { tool: "agent-chain", semantics: "non_idempotent" },
    });
    if (!acquired)
      throw new AgentChainError("The agent-chain token was already used.");
    // Final at once: the recovery sweep must not take it for a lost call.
    await this.ledger.transition(invocationId, "running");
    await this.ledger.transition(invocationId, "committed");
    return new AgentChain(
      {
        chain: claims.chain,
        depth: claims.depth,
        // The own limit applies as well; the stricter one wins.
        maxDepth: Math.min(claims.max_depth, claims.depth + this.config.maxDepth),
        path: claims.path,
      },
      new ExecutionBudget(
        {
          ...(claims.max_tokens !== undefined ? { maxTokens: claims.max_tokens } : {}),
          ...(claims.max_tool_calls !== undefined
            ? { maxToolCalls: claims.max_tool_calls }
            : {}),
          ...(wallMs !== undefined ? { maxWallMs: wallMs } : {}),
        },
        this.now,
      ),
      this.config,
      this.signing,
      this.now,
    );
  }

  private async verify(token: string): Promise<unknown> {
    const { alg } = decodeProtectedHeader(token);
    const { iss } = decodeJwt(token);
    const options = {
      audience: AUDIENCE,
      typ: TYPE,
      currentDate: new Date(this.now()),
    };
    if (alg === "HS256") {
      // Only services that share the secret can sign; there is no JWKS for it.
      if (this.signing.secret === undefined || this.signing.alg !== "HS256")
        throw new AgentChainError("HS256 agent-chain tokens are not accepted here.");
      const { payload } = await jwtVerify(
        token,
        new TextEncoder().encode(this.signing.secret),
        { ...options, algorithms: ["HS256"] },
      );
      return payload;
    }
    const url =
      iss !== undefined && Object.hasOwn(this.config.trustedIssuers, iss)
        ? this.config.trustedIssuers[iss]
        : undefined;
    if (iss === undefined || url === undefined)
      throw new AgentChainError("The issuer of the agent chain is not trusted (AGENT_CHAIN_TRUSTED_ISSUERS).");
    let keys = this.jwks.get(url);
    if (keys === undefined) {
      keys = createRemoteJWKSet(new URL(url), {
        [customFetch]: (input, init) => this.fetchFn(input, init as RequestInit),
      });
      this.jwks.set(url, keys);
    }
    const { payload } = await jwtVerify(token, keys, {
      ...options,
      issuer: iss,
      algorithms: ["EdDSA", "ES256"],
    });
    return payload;
  }
}
