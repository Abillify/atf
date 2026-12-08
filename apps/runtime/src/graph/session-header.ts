// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * LLM session scope: carries the conversation id of the current flow
 * execution down to the provider fetch layer.
 *
 * A gateway in front of the model servers (LiteLLM and friends) can pin a
 * conversation to one upstream deployment when every request carries a stable
 * session header. The fetch layer does not know the request context, so the
 * execution publishes the conversation id through an AsyncLocalStorage scope —
 * the same pattern {@link ./llm-transport.ts} uses for connect-retry
 * diagnostics. Providers with `forwardSessionHeaders: true` read the scope at
 * request time and add the configured header; every other provider never
 * touches it, so its requests stay byte-identical.
 *
 * Without a scope (background jobs, simulations, direct calls outside an
 * execution) no header is sent, even for opted-in providers.
 */

import { AsyncLocalStorage } from "node:async_hooks";

export interface LlmSessionScope {
  /** Stable conversation/session id from the request context. */
  sessionId: string;
}

const sessionScope = new AsyncLocalStorage<LlmSessionScope>();

/**
 * Run `fn` (and every provider request it triggers) with `sessionId` visible
 * to opted-in providers. An undefined or empty id runs `fn` unscoped, so
 * requests carry no session header.
 */
export function runInLlmSessionScope<T>(
  sessionId: string | undefined,
  fn: () => T,
): T {
  if (sessionId === undefined || sessionId === "") return fn();
  return sessionScope.run({ sessionId }, fn);
}

/** The conversation id of the current execution, when one is in scope. */
export function currentLlmSessionId(): string | undefined {
  return sessionScope.getStore()?.sessionId;
}
