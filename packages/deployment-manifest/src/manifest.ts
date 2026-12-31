// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Deployment manifest schema (`src/manifest.ts`)
 *
 * `atf.yaml` is the declared source of a deployment (ADR 0065): one file that
 * says what the deployment *is* — profile, tenancy, identity, services, TLS,
 * keys — from which the per-service environment is generated. The services
 * never read this file; the generator does.
 *
 * Two layers live here:
 *   - `manifestSchema` — the structural shape (Zod, v0.1.0);
 *   - `validateManifest` — cross-service consistency rules the shape cannot
 *     express (multi-tenancy ⇒ RLS everywhere, production ⇒ TLS, Gate audience
 *     ∈ Runtime audience map). These belong to the manifest, not the services:
 *     a service must not refuse to boot because a *deployment* is inconsistent,
 *     but the manifest can refuse to render.
 *
 * Secrets are references, never values: `keys.*` and provider API keys accept
 * only `file:/path` or `env:VAR` forms (ADR 0040 pointers). A manifest is
 * therefore safe to commit; a rendered env file is not.
 */

import { z } from "zod";

/** The manifest document version this schema understands. */
export const MANIFEST_API_VERSION = "atf.dev/v1alpha1";

/** Operational profile — the production gate the services resolve at startup. */
const profileSchema = z.enum(["production", "staging", "dev"]);

/** Runtime preset (`apps/runtime/src/config/profiles.ts`). */
const presetSchema = z.enum([
  "dev",
  "secure",
  "regulated",
  "regulated-multitenant",
  "trust-proxy",
  "performance",
]);

/**
 * A secret reference: a mounted file (`file:/run/secrets/...`) or an existing
 * environment variable (`env:VAR_NAME`). Never a literal key. The generator
 * turns `file:` into the service's `NAME_FILE` pointer and `env:` into a
 * `${VAR}` reference, so the value stays outside the manifest.
 */
const secretRefSchema = z
  .string()
  .regex(/^(file:\S+|env:[A-Z_][A-Z0-9_]*)$/, {
    message:
      'secret must be a reference: "file:/path" or "env:VAR_NAME" (never a literal value)',
  });

/** A service base URL with a scheme; no trailing slash so joins stay clean. */
const urlSchema = z
  .string()
  .url()
  .refine((v) => !v.endsWith("/"), { message: "url must not end in '/'" });

const tenancySchema = z.object({
  /** `multi` binds issuers to tenants and turns on row level security. */
  mode: z.enum(["single", "multi"]).default("single"),
  /**
   * Issuer → tenants a token from that issuer may claim (Runtime
   * `JWT_ISSUER_TENANTS`). `"*"` allows every tenant for that issuer.
   */
  issuerTenants: z.record(z.string(), z.array(z.string().min(1)).min(1)).default({}),
});

const identitySchema = z.object({
  /** OIDC issuer URL shared by the services. */
  oidcIssuer: z.string().url().optional(),
  /** Named audiences; `transaction` is the agent-transaction audience. */
  audiences: z.record(z.string(), z.string().min(1)).default({}),
});

const runtimeServiceSchema = z.object({
  url: urlSchema.optional(),
  replicas: z.number().int().min(1).default(1),
});

const gateServiceSchema = z.object({
  /** Gate name; also the key in the Runtime's audience map. */
  name: z.string().min(1),
  url: urlSchema.optional(),
  /** Directory holding this Gate's config.yaml. */
  configDir: z.string().min(1).optional(),
  /** Expected audience of agent transaction tokens for this Gate. */
  transactionAudience: z.string().min(1).optional(),
});

const searchServiceSchema = z.object({
  url: urlSchema.optional(),
  replicas: z.number().int().min(1).default(1),
});

const extractServiceSchema = z.object({
  url: urlSchema.optional(),
  replicas: z.number().int().min(1).default(1),
  /** Where poppler/LibreOffice run: in-process or an isolated converter. */
  converter: z.enum(["local", "isolated"]).default("local"),
});

const servicesSchema = z.object({
  runtime: runtimeServiceSchema.default({ replicas: 1 }),
  gate: z.array(gateServiceSchema).default([]),
  search: searchServiceSchema.default({ replicas: 1 }),
  extract: extractServiceSchema.default({ replicas: 1, converter: "local" }),
});

const tlsSchema = z.object({
  /**
   * How TLS reaches the services. `terminated-by-proxy` is the quickstart
   * default (the proxy holds the certificate, services speak HTTP); `native`
   * gives Search/Extract their own `TLS_*_FILE`; `spiffe` is workload
   * identity. There is no `none`: an insecure deployment is a choice the
   * validator rejects for `profile: production`.
   */
  mode: z.enum(["terminated-by-proxy", "native", "spiffe"]).default("terminated-by-proxy"),
  /** Certificate/key material for `native` mode (Search/Extract listeners). */
  certFile: z.string().min(1).optional(),
  keyFile: z.string().min(1).optional(),
  clientCaFile: z.string().min(1).optional(),
});

const keysSchema = z.object({
  /** Runtime `EVIDENCE_SIGNING_KEY` reference. */
  evidence: secretRefSchema.optional(),
  /** Runtime `RECEIPT_SIGNING_KEY` reference. */
  receipts: secretRefSchema.optional(),
  /** Runtime `TRANSACTION_SIGNING_KEY` reference (Ed25519 PKCS8 PEM); Gates get the Runtime JWKS URL. */
  transaction: secretRefSchema.optional(),
});

const providerSchema = z.object({
  /** Instance name flows and `DEFAULT_LLM` reference. */
  name: z.string().min(1),
  /** Wire protocol; the closed set the engine speaks (`PROVIDER_PROTOCOLS`). */
  protocol: z.enum(["openai", "google", "ollama", "azure", "bedrock", "anthropic"]),
  url: z.string().min(1).optional(),
  region: z.string().min(1).optional(),
  /** API key as a `file:`/`env:` reference — never a literal. */
  apiKey: secretRefSchema.optional(),
});

/**
 * Read-only knowledge view in Control (ADR 0037). Off by default: Search and
 * Extract get `OPERATOR_READ_ENABLED=false`. On, the Runtime proxies the
 * knowledge reads to the Search and Extract URLs with an operator-read
 * transaction token, and both services verify it against the Runtime JWKS.
 */
const knowledgeViewSchema = z.object({
  enabled: z.boolean().default(false),
});

/** Per-service direct variable overrides — the escape hatch (ADR 0065 §5). */
const overridesSchema = z.partialRecord(
  z.enum(["runtime", "search", "extract", "gate"]),
  z.record(z.string(), z.string()),
);

export const manifestSchema = z
  .object({
    apiVersion: z.literal(MANIFEST_API_VERSION),
    profile: profileSchema,
    preset: presetSchema.optional(),
    tenancy: tenancySchema.default({ mode: "single", issuerTenants: {} }),
    identity: identitySchema.default({ audiences: {} }),
    services: servicesSchema.default({
      runtime: { replicas: 1 },
      gate: [],
      search: { replicas: 1 },
      extract: { replicas: 1, converter: "local" },
    }),
    tls: tlsSchema.default({ mode: "terminated-by-proxy" }),
    keys: keysSchema.default({}),
    providers: z.array(providerSchema).default([]),
    knowledgeView: knowledgeViewSchema.default({ enabled: false }),
    overrides: overridesSchema.default({}),
  })
  // A provider name must be unique — the Runtime rejects duplicates and the
  // generator would otherwise emit a PROVIDERS array the Runtime refuses.
  .superRefine((manifest, ctx) => {
    const seen = new Set<string>();
    for (const provider of manifest.providers) {
      if (seen.has(provider.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["providers"],
          message: `duplicate provider name "${provider.name}"`,
        });
      }
      seen.add(provider.name);
    }
    const gateNames = new Set<string>();
    for (const gate of manifest.services.gate) {
      if (gateNames.has(gate.name)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["services", "gate"],
          message: `duplicate gate name "${gate.name}"`,
        });
      }
      gateNames.add(gate.name);
    }
  });

export type Manifest = z.infer<typeof manifestSchema>;
export type Provider = z.infer<typeof providerSchema>;
export type GateService = z.infer<typeof gateServiceSchema>;
export type SecretRef = z.infer<typeof secretRefSchema>;

/** A consistency violation found by {@link validateManifest}. */
export interface ManifestIssue {
  /** Dot path of the offending field, e.g. `tenancy.mode`. */
  path: string;
  message: string;
}

/**
 * Cross-service consistency rules. These run after the structural
 * schema and report every violation at once, so an operator fixes the whole
 * manifest in one pass rather than one error per render.
 *
 * Rules:
 *   - `tenancy.mode: multi` requires row level security in Runtime *and*
 *     Search — unless an override explicitly disables it, which is reported
 *     rather than silently honoured;
 *   - `profile: production` forbids an insecure TLS posture;
 *   - every Gate's `transactionAudience` must be an entry of the shared
 *     audience map (the Runtime mints tokens for it, the Gate expects it);
 *   - `native` TLS requires both a certificate and a key;
 *   - `knowledgeView.enabled` requires the transaction key and the Runtime,
 *     Search and Extract URLs (the Runtime signs the operator-read tokens and
 *     publishes the JWKS the services verify them against).
 */
export function validateManifest(manifest: Manifest): ManifestIssue[] {
  const issues: ManifestIssue[] = [];

  // Multi-tenancy ⇒ RLS in Runtime and Search. An override that turns RLS off
  // while the manifest declares multi-tenancy is a contradiction, not a fix.
  if (manifest.tenancy.mode === "multi") {
    const runtimeRlsOff =
      manifest.overrides.runtime?.TENANT_RLS_ENABLED === "false" ||
      manifest.overrides.runtime?.TENANT_ISOLATION_ENABLED === "false";
    const searchRlsOff =
      manifest.overrides.search?.TENANT_RLS_ENABLED === "false" ||
      manifest.overrides.search?.TENANT_ISOLATION_ENABLED === "false";
    if (runtimeRlsOff) {
      issues.push({
        path: "overrides.runtime",
        message:
          "tenancy.mode is 'multi' but an override disables tenant isolation/RLS in the Runtime",
      });
    }
    if (searchRlsOff) {
      issues.push({
        path: "overrides.search",
        message:
          "tenancy.mode is 'multi' but an override disables tenant isolation/RLS in Search",
      });
    }
  }

  // Production must not run with plaintext service traffic. That rule is
  // enforced by the schema itself: `tls.mode` has no `none` member, so every
  // manifest — production or not — must pick `terminated-by-proxy`, `native`
  // or `spiffe`. `terminated-by-proxy` is accepted for production on the
  // assumption (Assumption) that the proxy holds the certificate; the manifest
  // cannot see it. What the validator *can* check is that a `native`
  // deployment without its certificate/key pair is a hole:
  if (manifest.tls.mode === "native") {
    if (!manifest.tls.certFile || !manifest.tls.keyFile) {
      issues.push({
        path: "tls",
        message: "tls.mode is 'native' but certFile and keyFile are both required",
      });
    }
  }

  // Every Gate's transaction audience must be a shared audience the Runtime
  // knows how to mint. The audience map is identity.audiences; the Runtime
  // renders it into AGENT_TRANSACTION_AUDIENCES keyed by gate name.
  const audienceValues = new Set(Object.values(manifest.identity.audiences));
  for (const gate of manifest.services.gate) {
    if (gate.transactionAudience && !audienceValues.has(gate.transactionAudience)) {
      issues.push({
        path: "services.gate",
        message: `gate "${gate.name}" transactionAudience "${gate.transactionAudience}" is not an entry of identity.audiences`,
      });
    }
  }

  if (manifest.knowledgeView.enabled) {
    const missing = [
      manifest.keys.transaction === undefined ? "keys.transaction" : undefined,
      manifest.services.runtime.url === undefined ? "services.runtime.url" : undefined,
      manifest.services.search.url === undefined ? "services.search.url" : undefined,
      manifest.services.extract.url === undefined ? "services.extract.url" : undefined,
    ].filter((m): m is string => m !== undefined);
    if (missing.length > 0) {
      issues.push({
        path: "knowledgeView",
        message: `knowledgeView.enabled requires ${missing.join(", ")}`,
      });
    }
  }

  return issues;
}

/**
 * Parse and validate a manifest object (already decoded from YAML/JSON).
 * Throws an `Error` listing every structural and consistency problem.
 */
export function parseManifest(unknown: unknown): Manifest {
  const parsed = manifestSchema.safeParse(unknown);
  if (!parsed.success) {
    const lines = parsed.error.issues.map(
      (issue) => `  ${issue.path.join(".") || "(root)"}: ${issue.message}`,
    );
    throw new Error(`invalid deployment manifest:\n${lines.join("\n")}`);
  }
  const issues = validateManifest(parsed.data);
  if (issues.length > 0) {
    const lines = issues.map((issue) => `  ${issue.path}: ${issue.message}`);
    throw new Error(`deployment manifest is inconsistent:\n${lines.join("\n")}`);
  }
  return parsed.data;
}
