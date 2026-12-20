// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Central alerting (T14.16): dispatcher behaviour (sinks, filters, cooldown,
 * redaction, failure handling), the `ALERT_SINKS` schema, and one test per
 * event type through the subsystem that raises it.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { EnvSchema } from "../../config/schema.js";
import {
  AlertDispatcher,
  alertingActive,
  emitAlert,
  emitAlertAndWait,
  prepareAlert,
  renderAlert,
  sanitizeAlertFields,
  setAlertDispatcher,
  type AlertFetch,
  type AlertSinkConfig,
} from "../alert-dispatcher.js";
import {
  AlertSinksSchema,
  type EmailAlertSinkConfig,
  type HttpAlertSinkConfig,
} from "../alert-types.js";
import { alertOptimizerRecommendation } from "../optimizer-recommendation-alert.js";
import { type MailMessage, PermanentSmtpError } from "../smtp-client.js";
import { checkApprovalBacklog } from "../approval-backlog-watcher.js";
import { alertControlNotSatisfied } from "../control-status-alert.js";
import { ProviderInstancesSchema, setProviderRegistry } from "../../config/providers.js";
import { recordProviderResponse, resetProviderCooldowns } from "../../graph/provider-cooldown.js";
import { createProviderCircuitBreaker } from "../../graph/provider-circuit-breaker.js";
import { resetEndpointLoad, trackEndpointLoad } from "../../graph/endpoint-load.js";
import { createSloRegistry } from "../../graph/slo.js";
import {
  InMemoryTokenLimitStore,
  TokenLimitEnforcer,
  TokenLimitService,
  type TokenUsageTotals,
  type UsageAnalytics,
} from "../../observability/token-limits.js";
import { createCompliancePolicyLoader } from "../../compliance/policy-loader.js";
import { createErasureOrchestrator } from "../../compliance/erasure-orchestrator.js";
import { RetentionService } from "../../observability/retention.js";
import { BudgetAlerter } from "../../observability/budget-alerts.js";

interface Sent {
  url: string;
  body: Record<string, unknown>;
}

function recorder(status = 200): { sent: Sent[]; fetchFn: AlertFetch } {
  const sent: Sent[] = [];
  return {
    sent,
    fetchFn: async (url, init) => {
      sent.push({ url, body: JSON.parse(init.body) as Record<string, unknown> });
      return { ok: status < 400, status };
    },
  };
}

const webhook = (extra: Partial<HttpAlertSinkConfig> = {}): HttpAlertSinkConfig => ({
  type: "webhook",
  url: "https://alerts.example.test/hook",
  ...extra,
});

/** Installs a dispatcher over `sinks`; returns what it delivered. */
function install(sinks: AlertSinkConfig[], clock?: () => number, status = 200) {
  const rec = recorder(status);
  const dispatcher = new AlertDispatcher({
    sinks,
    fetchFn: rec.fetchFn,
    ...(clock !== undefined ? { clock } : {}),
  });
  setAlertDispatcher(dispatcher);
  return { ...rec, dispatcher };
}

/** Lets fire-and-forget deliveries finish. */
const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

const types = (sent: Sent[]): unknown[] => sent.map((s) => s.body.type);

beforeEach(() => {
  setAlertDispatcher(undefined);
});
afterEach(() => {
  setAlertDispatcher(undefined);
  setProviderRegistry([]);
  resetProviderCooldowns();
  resetEndpointLoad();
});

describe("dispatcher", () => {
  test("is inert without sinks", async () => {
    const { sent } = install([]);
    expect(alertingActive()).toBe(false);
    emitAlert({ type: "slo_breach", severity: "warning", key: "f", summary: "x" });
    await settle();
    expect(sent).toEqual([]);
  });

  test("delivers a webhook payload with source, type, severity, fields and time", async () => {
    const { sent } = install([webhook()], () => Date.parse("2026-01-02T03:04:05Z"));
    await emitAlertAndWait({
      type: "provider_unavailable",
      severity: "critical",
      key: "openai",
      summary: "Provider openai is unreachable.",
      fields: { provider: "openai", failures: 2 },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]?.url).toBe("https://alerts.example.test/hook");
    expect(sent[0]?.body).toEqual({
      source: "atf",
      type: "provider_unavailable",
      severity: "critical",
      key: "openai",
      summary: "Provider openai is unreachable.",
      fields: { provider: "openai", failures: 2 },
      at: "2026-01-02T03:04:05.000Z",
    });
  });

  test("a Slack sink gets a text message", () => {
    const body = renderAlert(
      { type: "slack", url: "https://hooks.example.test/x" },
      prepareAlert(
        { type: "queue_congested", severity: "warning", key: "llm", summary: "Overloaded.", fields: { provider: "llm" } },
        new Date(0),
      ),
    ) as { text: string };
    expect(body.text).toContain("[warning] queue_congested");
    expect(body.text).toContain("Overloaded.");
    expect(body.text).toContain("provider: llm");
  });

  test("sinks filter by event type and minimum severity", async () => {
    const { sent } = install([
      webhook({ url: "https://a.example.test", events: ["slo_breach"] }),
      webhook({ url: "https://b.example.test", minSeverity: "critical" }),
    ]);
    await emitAlertAndWait({ type: "queue_congested", severity: "warning", key: "k", summary: "s" });
    expect(sent).toEqual([]);
    await emitAlertAndWait({ type: "slo_breach", severity: "warning", key: "k", summary: "s" });
    expect(sent.map((s) => s.url)).toEqual(["https://a.example.test"]);
    await emitAlertAndWait({ type: "erasure_failed", severity: "critical", key: "k2", summary: "s" });
    expect(sent.map((s) => s.url)).toEqual(["https://a.example.test", "https://b.example.test"]);
  });

  test("the cooldown holds back a repeat per type and key, not other keys or types", async () => {
    let now = 1_000_000;
    const { sent } = install([webhook({ cooldownMs: 60_000 })], () => now);
    const event = { type: "provider_unavailable" as const, severity: "warning" as const, summary: "s" };
    await emitAlertAndWait({ ...event, key: "a" });
    await emitAlertAndWait({ ...event, key: "a" });
    expect(sent).toHaveLength(1);
    await emitAlertAndWait({ ...event, key: "b" });
    await emitAlertAndWait({ ...event, type: "queue_congested", key: "a" });
    expect(sent).toHaveLength(3);
    now += 61_000;
    await emitAlertAndWait({ ...event, key: "a" });
    expect(sent).toHaveLength(4);
  });

  test("a failed delivery is logged, never thrown, and does not start the cooldown", async () => {
    const warnings: string[] = [];
    let ok = false;
    const sent: number[] = [];
    const dispatcher = new AlertDispatcher({
      sinks: [webhook({ cooldownMs: 60_000 })],
      logger: { warn: (m: string) => void warnings.push(m) },
      fetchFn: async () => {
        sent.push(1);
        return { ok, status: 503 };
      },
    });
    setAlertDispatcher(dispatcher);
    const event = { type: "slo_breach" as const, severity: "warning" as const, key: "f", summary: "s" };
    await dispatcher.dispatch(event);
    expect(warnings).toEqual(["Alert delivery failed"]);
    ok = true;
    await dispatcher.dispatch(event);
    expect(sent).toHaveLength(2);
    await dispatcher.dispatch(event);
    expect(sent).toHaveLength(2); // now cooling down
  });

  test("a throwing transport does not reach the caller", async () => {
    const dispatcher = new AlertDispatcher({
      sinks: [webhook()],
      logger: { warn: () => {} },
      fetchFn: async () => {
        throw new Error("connection refused");
      },
    });
    await expect(
      dispatcher.dispatch({ type: "slo_breach", severity: "warning", key: "f", summary: "s" }),
    ).resolves.toBeUndefined();
  });
});

describe("redaction", () => {
  test("content-like and non-scalar fields are dropped, scalars kept", () => {
    expect(
      sanitizeAlertFields({
        provider: "openai",
        count: 3,
        flag: true,
        prompt: "tell me secrets",
        messages: [{ role: "user", content: "hi" }],
        user_message: "hello",
        completion_text: "world",
        api_token: "abc",
        nested: { a: 1 },
        gone: undefined,
        nan: Number.NaN,
      }),
    ).toEqual({ provider: "openai", count: 3, flag: true });
  });

  test("credentials inside values are masked and long strings are cut", () => {
    const fields = sanitizeAlertFields({
      note: "failed with Bearer abcdef0123456789abcdef0123456789",
      long: "x".repeat(500),
    });
    expect(String(fields.note)).not.toContain("abcdef0123456789abcdef");
    expect(String(fields.long).length).toBeLessThanOrEqual(260);
    const alert = prepareAlert(
      { type: "slo_breach", severity: "info", key: "k", summary: "token Bearer abcdef0123456789abcdef0123456789 seen" },
      new Date(0),
    );
    expect(alert.summary).not.toContain("abcdef0123456789abcdef");
  });

  test("nothing of a request text can reach a sink through fields", async () => {
    const { sent } = install([webhook()]);
    await emitAlertAndWait({
      type: "slo_breach",
      severity: "warning",
      key: "f",
      summary: "Flow f breached.",
      fields: { flow: "f", prompt: "SECRET-PROMPT", input: "SECRET-INPUT", answer: "SECRET-ANSWER" },
    });
    expect(JSON.stringify(sent)).not.toContain("SECRET");
  });
});

describe("ALERT_SINKS", () => {
  const parse = (value: string | undefined) => EnvSchema.safeParse(value === undefined ? {} : { ALERT_SINKS: value });

  test("unset or blank means no sinks", () => {
    for (const v of [undefined, "", "  "]) {
      const r = parse(v);
      expect(r.success && r.data.ALERT_SINKS).toBeUndefined();
    }
  });

  test("a valid list is parsed", () => {
    const r = parse(
      JSON.stringify([
        { type: "slack", url: "https://hooks.example.test/a", events: ["slo_breach"], minSeverity: "warning", cooldownMs: 1000 },
        { type: "webhook", url: "https://hooks.example.test/b" },
      ]),
    );
    expect(r.success && r.data.ALERT_SINKS?.length).toBe(2);
  });

  test.each([
    ["not json", "{"],
    ["not an array", '{"type":"webhook"}'],
    ["unknown type", '[{"type":"email","url":"https://x.test"}]'],
    ["bad url", '[{"type":"webhook","url":"nope"}]'],
    ["unknown event", '[{"type":"webhook","url":"https://x.test","events":["nothing"]}]'],
    ["negative cooldown", '[{"type":"webhook","url":"https://x.test","cooldownMs":-1}]'],
  ])("%s is rejected", (_name, value) => {
    expect(parse(value).success).toBe(false);
  });

  test("the schema bounds the number of sinks", () => {
    const many = Array.from({ length: 17 }, () => ({ type: "webhook", url: "https://x.test" }));
    expect(AlertSinksSchema.safeParse(many).success).toBe(false);
  });
});

describe("event types", () => {
  test("provider_unavailable: a cooldown starts", async () => {
    const { sent } = install([webhook()]);
    setProviderRegistry(
      ProviderInstancesSchema.parse([{ name: "p", protocol: "openai", url: "http://p.test/v1", cooldown: {} }]),
    );
    recordProviderResponse("p", "m", 429, new Headers({ "retry-after": "30" }));
    await settle();
    expect(types(sent)).toEqual(["provider_unavailable"]);
    expect(sent[0]?.body).toMatchObject({ severity: "warning", fields: { provider: "p", model: "m", status: 429, reason: "cooldown" } });
    // An extension of the running cooldown is not a new alert.
    recordProviderResponse("p", "m", 429, new Headers({ "retry-after": "60" }));
    await settle();
    expect(sent).toHaveLength(1);
  });

  test("provider_unavailable: the circuit breaker opens once", async () => {
    const { sent } = install([webhook({ cooldownMs: 0 })]);
    const breaker = createProviderCircuitBreaker({ failureThreshold: 2 });
    breaker.recordTransportFailure("down", "ECONNREFUSED");
    await settle();
    expect(sent).toEqual([]);
    breaker.recordTransportFailure("down", "ECONNREFUSED");
    breaker.recordTransportFailure("down", "ECONNREFUSED");
    await settle();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.body).toMatchObject({ type: "provider_unavailable", severity: "critical", fields: { provider: "down", reason: "circuit_open", error_code: "ECONNREFUSED" } });
  });

  test("queue_congested: an endpoint answers 429", async () => {
    const { sent } = install([webhook({ cooldownMs: 0 })]);
    setProviderRegistry(
      ProviderInstancesSchema.parse([
        { name: "llm", protocol: "openai", url: "http://llm.example.test/v1", overloadQueue: { enabled: true, maxWaitMs: 50, probeBackoffMs: 10 } },
      ]),
    );
    const tracked = trackEndpointLoad("llm", (async () => new Response("busy", { status: 429 })) as unknown as typeof fetch);
    await tracked("http://llm.example.test/v1/chat");
    await tracked("http://llm.example.test/v1/chat");
    await settle();
    // Only the turn into congestion reports, not every further 429.
    expect(types(sent)).toEqual(["queue_congested"]);
    expect(sent[0]?.body).toMatchObject({ fields: { provider: "llm" } });
  });

  test("slo_breach: a proven objective is missed", async () => {
    const { sent } = install([webhook()]);
    const reg = createSloRegistry(() => 0);
    reg.setTargets([{ flow: "support", minQualityScore: 0.9, minSamples: 2 }]);
    reg.record("support", { qualityScore: 0.2 });
    reg.record("support", { qualityScore: 0.2 });
    await settle();
    expect(types(sent)).toEqual(["slo_breach"]);
    expect(sent[0]?.body).toMatchObject({ key: "support", fields: { flow: "support", meets_quality: false } });
    // Edge-triggered: staying in breach is silent.
    reg.record("support", { qualityScore: 0.2 });
    await settle();
    expect(sent).toHaveLength(1);
  });

  test("slo_breach: the existing webhook still works next to the dispatcher", async () => {
    const { sent } = install([webhook()]);
    const direct: string[] = [];
    const reg = createSloRegistry(() => 0, undefined, {
      webhookUrl: "https://slo.example.test",
      fetchFn: async (url) => {
        direct.push(url);
        return { ok: true };
      },
    });
    reg.setTargets([{ flow: "f", minQualityScore: 0.9, minSamples: 1 }]);
    reg.record("f", { qualityScore: 0.1 });
    await settle();
    expect(direct).toEqual(["https://slo.example.test"]);
    expect(types(sent)).toEqual(["slo_breach"]);
  });

  test("slo_breach: without any sink nothing is evaluated or sent (today's behaviour)", async () => {
    const reg = createSloRegistry(() => 0);
    reg.setTargets([{ flow: "f", minQualityScore: 0.9, minSamples: 1 }]);
    expect(() => reg.record("f", { qualityScore: 0.1 })).not.toThrow();
  });

  const usage = (totalTokens: number): UsageAnalytics => {
    const totals: TokenUsageTotals = { promptTokens: totalTokens, completionTokens: 0, totalTokens, cost: 0 };
    return {
      totals: async () => totals,
      series: async () => [],
      distinctModels: async () => [],
      byModel: async () => ({}),
    };
  };

  test.each([
    [850, "warning", 0.8],
    [1000, "critical", 1],
  ])("budget_threshold: a limit at %i of 1000 tokens", async (used, severity, threshold) => {
    const { sent } = install([webhook()]);
    const store = new InMemoryTokenLimitStore();
    await store.upsert({ scopeType: "tenant", scopeId: "acme", period: "day", limitTokens: 1000 });
    const enforcer = new TokenLimitEnforcer(new TokenLimitService(store, usage(used)));
    await enforcer.check({ tenantId: "acme" });
    await settle();
    expect(types(sent)).toEqual(["budget_threshold"]);
    expect(sent[0]?.body).toMatchObject({ severity, fields: { scope: "tenant", scope_id: "acme", threshold } });
  });

  test("budget_threshold: a limit below 80 % stays quiet", async () => {
    const { sent } = install([webhook()]);
    const store = new InMemoryTokenLimitStore();
    await store.upsert({ scopeType: "global", period: "day", limitTokens: 1000 });
    await new TokenLimitEnforcer(new TokenLimitService(store, usage(700))).check({});
    await settle();
    expect(sent).toEqual([]);
  });

  test("budget_threshold: the tenant daily cap alerter reaches the dispatcher through its sink", async () => {
    const { sent } = install([webhook()]);
    const alerter = new BudgetAlerter({
      thresholds: [0.8, 1],
      cap: 10,
      sink: async (alert) => {
        emitAlert({
          type: "budget_threshold",
          severity: alert.threshold >= 1 ? "critical" : "warning",
          key: `tenant:${alert.tenant}:${alert.threshold}`,
          summary: "s",
          fields: { tenant: alert.tenant, threshold: alert.threshold },
        });
        return true;
      },
    });
    await alerter.observe("acme", 8.5);
    await alerter.observe("acme", 10.5);
    await settle();
    expect(sent.map((s) => (s.body.fields as { threshold: number }).threshold)).toEqual([0.8, 1]);
  });

  test("approval_backlog: too many or too old", async () => {
    const { sent } = install([webhook()]);
    const now = Date.parse("2026-01-01T12:00:00Z");
    const at = (minutesAgo: number) => new Date(now - minutesAgo * 60_000).toISOString();
    expect(await checkApprovalBacklog({ listPending: () => [], clock: () => now })).toBe(false);
    expect(await checkApprovalBacklog({ listPending: () => [{ requestedAt: at(5) }], clock: () => now })).toBe(false);
    expect(await checkApprovalBacklog({ listPending: () => [{ requestedAt: at(45) }], clock: () => now })).toBe(true);
    expect(
      await checkApprovalBacklog({
        listPending: () => Array.from({ length: 20 }, () => ({ requestedAt: at(1) })),
        clock: () => now,
      }),
    ).toBe(true);
    expect(await checkApprovalBacklog({ listPending: () => { throw new Error("db down"); }, clock: () => now })).toBe(false);
    await settle();
    expect(types(sent)).toEqual(["approval_backlog"]); // second one is inside the cooldown
    expect(sent[0]?.body).toMatchObject({ fields: { pending: 1, oldest_wait_minutes: 45 } });
  });

  test("approval_backlog: without sinks nothing is read", async () => {
    let read = 0;
    await checkApprovalBacklog({ listPending: () => { read += 1; return []; } });
    expect(read).toBe(0);
  });

  test("erasure_failed: a request that erased nothing", async () => {
    const { sent } = install([webhook()]);
    const orch = createErasureOrchestrator({ retention: new RetentionService([]) });
    const requestId = randomUUID();
    const op = await orch.execute({
      requestId,
      tenantId: "acme",
      subject: { userId: "u@x.de", externalIds: [] },
      scope: "subject",
      dryRun: false,
    });
    expect(op.status).toBe("failed");
    await settle();
    expect(types(sent)).toEqual(["erasure_failed"]);
    expect(sent[0]?.body).toMatchObject({ severity: "critical", key: requestId, fields: { request_id: requestId, tenant: "acme", status: "failed", failed_stores: 1 } });
    // The subject's identifier is not part of the alert.
    expect(JSON.stringify(sent)).not.toContain("u@x.de");
  });

  describe("compliance_policy_invalid", () => {
    let dir: string;
    beforeEach(() => {
      dir = mkdtempSync(path.join(tmpdir(), "atf-alert-policy-"));
    });
    afterEach(() => rmSync(dir, { recursive: true, force: true }));
    const VALID = 'version: "1"\nmodelRules:\n  - tenant: "*"\n    blockedModels:\n      - provider: openai\n        model: "gpt-3*"\n';
    const write = (content: string) => writeFileSync(path.join(dir, "compliance-policy.yaml"), content);

    test("a hot reload breaks the policy: warning, last valid policy stays", async () => {
      const { sent } = install([webhook()]);
      write(VALID);
      const loader = createCompliancePolicyLoader(dir);
      await settle();
      expect(sent).toEqual([]);
      write("modelRules: [unclosed\n");
      loader.reload();
      await settle();
      expect(types(sent)).toEqual(["compliance_policy_invalid"]);
      expect(sent[0]?.body).toMatchObject({ severity: "warning", fields: { file: "compliance-policy.yaml", enforcing_last_valid: true } });
    });

    test("no valid policy at all: critical", async () => {
      const { sent } = install([webhook()]);
      write("modelRules: [unclosed\n");
      createCompliancePolicyLoader(dir);
      await settle();
      expect(sent[0]?.body).toMatchObject({ severity: "critical", fields: { enforcing_last_valid: false } });
    });
  });

  describe("control_not_satisfied", () => {
    const fall = {
      framework: "eu-ai-act",
      control: "eu-ai-act-art-12",
      from: "satisfied",
      to: "not-satisfied",
    };

    test("a control falling to not-satisfied emits one warning", async () => {
      const { sent } = install([webhook()]);
      alertControlNotSatisfied(fall);
      await settle();
      expect(types(sent)).toEqual(["control_not_satisfied"]);
      expect(sent[0]?.body).toMatchObject({
        severity: "warning",
        key: "eu-ai-act:eu-ai-act-art-12",
        fields: {
          framework: "eu-ai-act",
          control: "eu-ai-act-art-12",
          from: "satisfied",
          to: "not-satisfied",
        },
      });
    });

    test("recovery and other transitions are silent", async () => {
      const { sent } = install([webhook()]);
      alertControlNotSatisfied({ ...fall, from: "not-satisfied", to: "satisfied" });
      alertControlNotSatisfied({ ...fall, from: "not-applicable", to: "satisfied" });
      await settle();
      expect(sent).toEqual([]);
    });

    test("without sinks the rule is a no-op", async () => {
      install([]);
      expect(alertingActive()).toBe(false);
      expect(() => alertControlNotSatisfied(fall)).not.toThrow();
      await settle();
    });

    test("cooldown is per framework:control, not shared across controls", async () => {
      let now = 1_000_000;
      const { sent } = install([webhook({ cooldownMs: 60_000 })], () => now);
      alertControlNotSatisfied(fall);
      alertControlNotSatisfied(fall);
      await settle();
      expect(sent).toHaveLength(1);
      alertControlNotSatisfied({ ...fall, control: "eu-ai-act-art-10" });
      await settle();
      expect(sent).toHaveLength(2);
      now += 61_000;
      alertControlNotSatisfied(fall);
      await settle();
      expect(sent).toHaveLength(3);
    });
  });
});

describe("e-mail sink", () => {
  const email: EmailAlertSinkConfig = {
    type: "email",
    url: "smtp://user:pw@mail.example.test:587",
    from: "atf@example.test",
    to: ["ops@example.test"],
    events: ["optimizer_recommendation"],
  };
  const run = { id: "opt-1", flowId: "support", baselineScore: 0.7 };
  const variant = { label: "short", avgScore: 0.9 };

  function mailbox(failures: Error[] = [], rejected = 0) {
    const mails: MailMessage[] = [];
    const warnings: unknown[] = [];
    let attempts = 0;
    setAlertDispatcher(
      new AlertDispatcher({
        sinks: [email],
        mailRetryDelaysMs: [1, 1],
        logger: { warn: (message, context) => void warnings.push({ message, ...context }) },
        mailer: async (_sink, message) => {
          attempts += 1;
          const failure = failures.shift();
          if (failure !== undefined) throw failure;
          mails.push(message);
          return { rejected };
        },
      }),
    );
    return { mails, warnings, attempts: () => attempts };
  }

  test("a recommendation is mailed with ids and scores, and says that a human publishes", async () => {
    const { mails } = mailbox();
    alertOptimizerRecommendation(run, variant);
    await settle();
    expect(mails).toHaveLength(1);
    expect(mails[0]?.to).toEqual(["ops@example.test"]);
    expect(mails[0]?.subject).toBe("[ATF] optimizer_recommendation: support (opt-1)");
    expect(mails[0]?.text).toContain('recommends variant "short" for flow "support"');
    expect(mails[0]?.text).toContain("only when you promote it");
    expect(mails[0]?.text).toContain("score: 0.9");
    expect(mails[0]?.text).toContain("canary: not requested");
  });

  test("the mail tells a running canary from a refused one", async () => {
    const { mails } = mailbox();
    alertOptimizerRecommendation({ ...run, canaryRegistered: true, candidateVersion: 4 }, variant);
    alertOptimizerRecommendation({ ...run, id: "opt-2", canaryGateReason: "no bench file" }, variant);
    await settle();
    // Two runs of one flow within the cooldown are two mails.
    expect(mails).toHaveLength(2);
    expect(mails[0]?.text).toContain("canary: running\ncanaryVersion: 4");
    expect(mails[1]?.text).toContain("canaryRefusedBecause: no bench file");
  });

  test("retries a temporary failure, not a permanent one, and logs no login", async () => {
    const temporary = mailbox([new Error("450 greylisted"), new Error("450 greylisted")]);
    alertOptimizerRecommendation(run, variant);
    await settle();
    expect(temporary.mails).toHaveLength(1);
    expect(temporary.warnings).toEqual([]);

    const permanent = mailbox([new PermanentSmtpError("535 bad login")]);
    alertOptimizerRecommendation(run, variant);
    await settle();
    expect(permanent.attempts()).toBe(1);
    expect(permanent.warnings).toHaveLength(1);
    expect(JSON.stringify(permanent.warnings)).not.toContain("user:pw");
  });

  test("logs when some recipients were refused", async () => {
    const { warnings } = mailbox([], 1);
    alertOptimizerRecommendation(run, variant);
    await settle();
    expect(JSON.stringify(warnings)).toContain("refused for some recipients");
  });

  test("the schema refuses unsafe or incomplete e-mail sinks", () => {
    const valid = (over: object): boolean =>
      AlertSinksSchema.safeParse([{ ...email, ...over }]).success;
    expect(valid({})).toBe(true);
    expect(valid({ url: "https://mail.example.test" })).toBe(false);
    expect(valid({ to: [] })).toBe(false);
    expect(valid({ to: ["a@b.test>\r\nRCPT TO:<x@y.test"] })).toBe(false);
    expect(valid({ from: "ATF <atf@example.test>" })).toBe(false);
    expect(valid({ allowPlaintext: true })).toBe(false);
    expect(valid({ url: "smtp://relay.internal:25", allowPlaintext: true })).toBe(true);
    expect(
      AlertSinksSchema.safeParse([{ type: "webhook", url: "https://x.test", to: ["a"] }]).success,
    ).toBe(true);
  });
});
