// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * WS24-T12: the OSCAL export routes (`routes/compliance-oscal.ts`, mounted
 * through `createComplianceRouter`). Pins the Admin guard (401 without an
 * operator token), the `application/oscal+json` media type and
 * `X-OSCAL-Digest` header, validation of both documents against the official
 * vendored 1.2.3 schemas, that a policy-declared customer mapping appears in
 * the component-definition, and that a declared-but-broken mapping file
 * fails the request with 500 `oscal_export_error` instead of silently
 * dropping the framework (ADR 0078 decision 5).
 */

import { describe, it, expect } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Hono } from "hono";

import { createComplianceRouter } from "../compliance.js";
import {
  RetentionService,
  type RetentionTarget,
} from "../../observability/retention.js";
import { createOperatorAuthorizer } from "../../middleware/operator-rbac.js";
import type { AppConfig } from "../../config/schema.js";
import { createCompliancePolicyLoader } from "../../compliance/policy-loader.js";
import {
  createJsonSchemaValidator,
  type JsonSchema,
} from "../../compliance/__tests__/json-schema-subset.js";

const SCHEMA_DIR = new URL(
  "../../../schemas/oscal/",
  import.meta.url,
);

function validatorFor(schemaFile: string) {
  const schema = JSON.parse(
    readFileSync(new URL(schemaFile, SCHEMA_DIR), "utf8"),
  ) as JsonSchema;
  return createJsonSchemaValidator(schema, {});
}

const componentValidator = validatorFor("oscal_component_schema.json");
const resultsValidator = validatorFor(
  "oscal_assessment-results_schema.json",
);

const adminAuth = createOperatorAuthorizer({
  authRequired: true,
  tokens: [
    { token: "admin-tok", role: "admin", name: "alice" },
    { token: "viewer-tok", role: "viewer" },
  ],
});

function config(over: Partial<AppConfig> = {}): AppConfig {
  return {
    port: 3000,
    flowsDir: "./flows",
    monitoringTransport: "sse",
    mcpServers: [],
    corsOrigins: ["https://app.example.com"],
    appEnv: "production",
    evidenceSigningKey: "dGVzdC1lZDI1NTE5LXNlZWQtZm9yLW9zY2FsLXRlc3RzLTAwMDA=",
    auditAnchorFile: "/var/lib/atf/anchors.jsonl",
    egressAllowedHosts: ["api.openai.com"],
    taintWriteToolsRequireApproval: true,
    aiDisclosure: "field",
    decisionReceiptsEnabled: true,
    receiptSigningKey: "receipt-secret",
    redisUrl: "redis://127.0.0.1:6379",
    ...over,
  } as AppConfig;
}

const NO_TARGETS: RetentionTarget[] = [];

function buildApp(
  oscalExport: Partial<
    NonNullable<Parameters<typeof createComplianceRouter>[0]["oscalExport"]>
  > = {},
) {
  const app = new Hono();
  app.route(
    "/",
    createComplianceRouter({
      retention: new RetentionService(NO_TARGETS),
      operatorAuth: adminAuth,
      oscalExport: {
        config: config(),
        flowLoadFailures: () => 0,
        now: () => new Date("2026-12-20T10:00:00Z"),
        ...oscalExport,
      },
    }),
  );
  return app;
}

const GET = (token: string) => ({
  method: "GET",
  headers: { Authorization: `Bearer ${token}` },
});

const COMPONENT_URL = "/admin/compliance/oscal/component-definition";
const RESULTS_URL = "/admin/compliance/oscal/assessment-results";

describe("GET /admin/compliance/oscal/* (WS24-T12)", () => {
  it("requires the admin guard on both routes", async () => {
    const app = buildApp();
    for (const url of [COMPONENT_URL, RESULTS_URL]) {
      const anon = await app.request(url);
      expect(anon.status).toBe(401);
      const viewer = await app.request(url, GET("viewer-tok"));
      expect(viewer.status).toBe(401);
    }
  });

  it("serves a schema-valid component-definition with digest header", async () => {
    const app = buildApp();
    const res = await app.request(COMPONENT_URL, GET("admin-tok"));
    expect(res.status).toBe(200);
    expect(res.headers.get("Content-Type")).toContain("application/oscal+json");
    const digest = res.headers.get("X-OSCAL-Digest");
    expect(digest).toMatch(/^[0-9a-f]{64}$/);
    const doc = await res.json();
    expect(componentValidator.validate(doc)).toEqual([]);
    const metadata = (doc["component-definition"] as {
      metadata: { "oscal-version": string; "last-modified": string };
    }).metadata;
    expect(metadata["oscal-version"]).toBe("1.2.3");
    // deps.now reaches the document — the export is deterministic per state.
    expect(metadata["last-modified"]).toBe("2026-12-20T10:00:00.000Z");
  });

  it("serves a schema-valid assessment-results referencing the plan", async () => {
    const app = buildApp();
    const res = await app.request(RESULTS_URL, GET("admin-tok"));
    expect(res.status).toBe(200);
    expect(res.headers.get("X-OSCAL-Digest")).toMatch(/^[0-9a-f]{64}$/);
    const doc = await res.json();
    expect(resultsValidator.validate(doc)).toEqual([]);
    const importAp = (doc["assessment-results"] as {
      "import-ap": { href: string };
    })["import-ap"];
    expect(importAp.href).toBe("oscal/assessment-plan.json");
  });

  it("the digest is stable for the same state and changes with it", async () => {
    const a = await buildApp().request(COMPONENT_URL, GET("admin-tok"));
    const b = await buildApp().request(COMPONENT_URL, GET("admin-tok"));
    expect(a.headers.get("X-OSCAL-Digest")).toBe(
      b.headers.get("X-OSCAL-Digest"),
    );
    const changed = await buildApp({
      config: config({ egressAllowedHosts: undefined }),
    }).request(COMPONENT_URL, GET("admin-tok"));
    expect(changed.headers.get("X-OSCAL-Digest")).not.toBe(
      a.headers.get("X-OSCAL-Digest"),
    );
  });

  it("includes a policy-declared customer mapping in the sources", async () => {
    const flowsDir = mkdtempSync(join(tmpdir(), "atf-oscal-routes-"));
    try {
      writeFileSync(
        join(flowsDir, "acme.mapping.yaml"),
        [
          "framework: acme-controls",
          "title: ACME internal controls",
          'version: "1"',
          "description: Test mapping.",
          "mappings:",
          "  - control_id: ACME-1",
          "    topic: Egress control",
          "    status: supported",
          "    rationale: The runtime restricts egress.",
          "    posture_checks:",
          "      - egress",
        ].join("\n"),
      );
      writeFileSync(
        join(flowsDir, "compliance-policy.yaml"),
        [
          'version: "1"',
          "dataRules:",
          "  - dataClass: personal",
          "    allowedProviders: []",
          "oscal:",
          "  mappings:",
          "    - framework: acme-controls",
          "      file: acme.mapping.yaml",
        ].join("\n"),
      );
      const cfg = config({ flowsDir });
      const app = buildApp({
        config: cfg,
        policyLoader: createCompliancePolicyLoader(flowsDir),
      });
      const res = await app.request(COMPONENT_URL, GET("admin-tok"));
      expect(res.status).toBe(200);
      const doc = await res.json();
      const sources = (doc["component-definition"] as {
        components: {
          "control-implementations": { source: string }[];
        }[];
      }).components[0]["control-implementations"].map((ci) => ci.source);
      expect(sources).toContain("eu-ai-act");
      expect(sources).toContain("nist-ai-rmf");
      expect(sources).toContain("acme-controls");
    } finally {
      rmSync(flowsDir, { recursive: true, force: true });
    }
  });

  it("a declared mapping file that is missing fails with 500 oscal_export_error", async () => {
    const flowsDir = mkdtempSync(join(tmpdir(), "atf-oscal-routes-"));
    try {
      writeFileSync(
        join(flowsDir, "compliance-policy.yaml"),
        [
          'version: "1"',
          "dataRules:",
          "  - dataClass: personal",
          "    allowedProviders: []",
          "oscal:",
          "  mappings:",
          "    - framework: acme-controls",
          "      file: does-not-exist.mapping.yaml",
        ].join("\n"),
      );
      const app = buildApp({
        config: config({ flowsDir }),
        policyLoader: createCompliancePolicyLoader(flowsDir),
      });
      const res = await app.request(COMPONENT_URL, GET("admin-tok"));
      expect(res.status).toBe(500);
      const body = (await res.json()) as {
        error: { type: string; message: string };
      };
      expect(body.error.type).toBe("oscal_export_error");
      expect(body.error.message).toContain("does-not-exist.mapping.yaml");
    } finally {
      rmSync(flowsDir, { recursive: true, force: true });
    }
  });

  it("is not mounted at all without oscalExport deps", async () => {
    const app = new Hono();
    app.route(
      "/",
      createComplianceRouter({
        retention: new RetentionService(NO_TARGETS),
        operatorAuth: adminAuth,
      }),
    );
    const res = await app.request(COMPONENT_URL, GET("admin-tok"));
    expect(res.status).toBe(404);
  });
});
