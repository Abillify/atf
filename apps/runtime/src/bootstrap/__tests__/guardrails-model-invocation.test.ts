// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Tests for the T1.2 startup warning in `buildGuardrails`: an invocation
 * mode that asks for the model classifier (`always`, or `sample` with a
 * non-zero rate) without a configured `INPUT_GUARDRAIL_MODEL` must emit a
 * warning — the heuristic guardrail keeps running, the start must not fail.
 */

import { describe, test, expect } from "bun:test";
import { buildGuardrails } from "../guardrails.js";
import type { AppConfig } from "../../config/index.js";
import type { Logger } from "../../observability/logger.js";
import type { GuardrailPolicyService } from "../../graph/guardrail-policy.js";

function createLoggerFake(): {
  logger: Logger;
  warnings: { msg: string; fields?: Record<string, unknown> }[];
} {
  const warnings: { msg: string; fields?: Record<string, unknown> }[] = [];
  const logger = {
    info: () => {},
    warn: (msg: string, fields?: Record<string, unknown>) => {
      warnings.push({ msg, fields });
    },
    error: () => {},
    debug: () => {},
    child: () => logger,
  } as unknown as Logger;
  return { logger, warnings };
}

function baseConfig(overrides: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    flowsDir: "./flows",
    monitoringTransport: "sse",
    mcpServers: [],
    corsOrigins: ["*"],
    monitoringAuthRequired: false,
    logLevel: "error",
    maxToolSteps: 5,
    maxConcurrentExecutions: 50,
    ...overrides,
  } as AppConfig;
}

const fakePolicy = {
  hasPolicy: () => false,
  listRules: () => [],
} as unknown as GuardrailPolicyService;

function modelWarnings(
  warnings: { msg: string; fields?: Record<string, unknown> }[],
): { msg: string; fields?: Record<string, unknown> }[] {
  return warnings.filter((w) => w.msg.includes("INPUT_GUARDRAIL_MODEL"));
}

describe("buildGuardrails — invocation mode without a model warns (T1.2)", () => {
  test("always without INPUT_GUARDRAIL_MODEL → warn, heuristic still built", async () => {
    const { logger, warnings } = createLoggerFake();
    const result = await buildGuardrails(
      baseConfig({
        inputGuardrailsEnabled: true,
        inputGuardrailModelInvocation: "always",
      }),
      logger,
      fakePolicy,
      undefined,
    );
    expect(result.inputGuardrail).toBeDefined();
    expect(result.inputGuardrailClassify).toBeUndefined();
    const relevant = modelWarnings(warnings);
    expect(relevant.length).toBe(1);
    expect(relevant[0].fields?.invocation).toBe("always");
  });

  test("sample with a non-zero rate but no model → warn", async () => {
    const { logger, warnings } = createLoggerFake();
    await buildGuardrails(
      baseConfig({
        inputGuardrailsEnabled: true,
        inputGuardrailModelInvocation: "sample",
        inputGuardrailModelSampleRate: 0.2,
      }),
      logger,
      fakePolicy,
      undefined,
    );
    expect(modelWarnings(warnings).length).toBe(1);
  });

  test("sample with rate 0 → no warning (nothing is being asked for)", async () => {
    const { logger, warnings } = createLoggerFake();
    await buildGuardrails(
      baseConfig({
        inputGuardrailsEnabled: true,
        inputGuardrailModelInvocation: "sample",
        inputGuardrailModelSampleRate: 0,
      }),
      logger,
      fakePolicy,
      undefined,
    );
    expect(modelWarnings(warnings).length).toBe(0);
  });

  test("gray-zone default without a model → no warning (historical behaviour)", async () => {
    const { logger, warnings } = createLoggerFake();
    await buildGuardrails(
      baseConfig({ inputGuardrailsEnabled: true }),
      logger,
      fakePolicy,
      undefined,
    );
    expect(modelWarnings(warnings).length).toBe(0);
  });
});
