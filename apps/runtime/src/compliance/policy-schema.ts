// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Policy-as-Code schema (`src/compliance/policy-schema.ts`)
 *
 * Defines the Zod schemas and TypeScript types for the declarative compliance
 * policy. A policy file (`flows/compliance-policy.yaml`) contains:
 *
 *   - dataRules:   which data classifications may flow through which providers
 *                  and regions (GDPR / EU AI Act data-residency controls).
 *   - approvalRules: which tool patterns require human approval (extends the
 *                    existing approval-gate config into per-flow, per-role rules).
 *   - retentionRules: per-data-class retention overrides (augments env-based
 *                     RETENTION_MAX_AGE_DAYS).
 *   - auditRules:  which actions must always be audited and at what verbosity.
 *   - modelRules:  which models / providers are allowed or blocked per tenant /
 *                  data-classification context.
 *   - informationFlow: static information-flow analysis settings (WS-23,
 *                  ADR 0077): forbidden data classes, per-collection classes
 *                  and load-time enforcement mode. Consumed by the pre-deploy
 *                  IFC analyzer, not by the request path.
 *
 * The loader validates the schema when a policy file is present. A malformed
 * file is rejected by the loader, which currently disables the policy and
 * therefore behaves allow-all; `failClosed` applies only to exceptions raised
 * while evaluating an already loaded policy. Deployments that require policy
 * enforcement must monitor the loaded state.
 *
 * No `any` at module boundaries.
 */

import { z } from "zod";
import { DATA_CLASSES } from "../types/flow.js";
import type { DataClass } from "../types/flow.js";

// ---------------------------------------------------------------------------
// Data classification labels
// ---------------------------------------------------------------------------

// Canonical definition lives in `types/flow.ts` (so `FlowDefinition.dataClasses`
// can reference it without the core flow-type module depending on this feature
// module) — re-exported here so existing imports from this module keep working.
export { DATA_CLASSES };
export type { DataClass };

// ---------------------------------------------------------------------------
// Sub-schemas
// ---------------------------------------------------------------------------

export const DataClassSchema = z.enum(DATA_CLASSES);

const ProviderRegionSchema = z.object({
  /** LLM provider id as used in LlmConfig.provider. */
  provider: z.string().min(1),
  /**
   * Optional list of allowed cloud regions for this provider. An empty array
   * means "any region". Region values are provider-specific strings
   * (e.g. "eu-central-1" for Bedrock, "europe-west3" for Google).
   */
  allowedRegions: z.array(z.string()).optional(),
});

const DataRuleSchema = z.object({
  /** Data class this rule applies to. */
  dataClass: DataClassSchema,
  /**
   * Providers+regions that are allowed to process this data class.
   * An empty array means "no provider allowed" (effectively blocks all LLM calls
   * when this data class is present).
   */
  allowedProviders: z.array(ProviderRegionSchema).min(0),
  /**
   * When true, the system checks response content for this data class and blocks
   * or redacts matching output even if the model processed it correctly.
   */
  enforceOutputScan: z.boolean().optional(),
  /** Human-readable description for audit reports. */
  description: z.string().optional(),
});

const ApprovalRuleSchema = z.object({
  /**
   * Tool id glob patterns that require approval under this rule.
   * Supports "*" suffix wildcard (e.g. "postgres-*", "*-delete").
   */
  toolPatterns: z.array(z.string().min(1)).min(1),
  /** Flow ids this rule applies to. Empty = all flows. */
  flows: z.array(z.string()).optional(),
  /** Roles that are exempt from the approval requirement. */
  exemptRoles: z.array(z.string()).optional(),
  /** Approval timeout override in ms. Falls back to global APPROVAL_TIMEOUT_MS. */
  timeoutMs: z.number().int().min(1000).max(3_600_000).optional(),
  description: z.string().optional(),
});

const RetentionRuleSchema = z.object({
  dataClass: DataClassSchema,
  /** Maximum age in days for data of this class. Overrides env-based defaults. */
  maxAgeDays: z.number().int().min(1).max(36_500),
  description: z.string().optional(),
});

const AuditRuleSchema = z.object({
  /** Action prefix to audit at this verbosity. E.g. "flows." or "approvals.". */
  actionPrefix: z.string().min(1),
  /** "full" = include full request details; "minimal" = action + actor + target. */
  verbosity: z.enum(["minimal", "full"]),
  description: z.string().optional(),
});

const ModelRuleSchema = z.object({
  /**
   * Tenant id this rule applies to. "*" = all tenants. The special value
   * "default" applies to unauthenticated / unresolved tenants.
   */
  tenant: z.string().min(1),
  /**
   * Explicitly allowed provider+model combinations. When non-empty, any
   * provider/model NOT in this list is blocked.
   */
  allowedModels: z
    .array(
      z.object({
        provider: z.string().min(1),
        model: z.string().min(1),
      }),
    )
    .optional(),
  /**
   * Explicitly blocked provider+model combinations (takes precedence over
   * allowedModels when both are specified).
   */
  blockedModels: z
    .array(
      z.object({
        provider: z.string().min(1),
        /** Supports "*" suffix wildcard, e.g. "gpt-3*". */
        model: z.string().min(1),
      }),
    )
    .optional(),
  description: z.string().optional(),
});

/**
 * Static information-flow configuration (WS-23, ADR 0077). Consumed by the
 * pre-deploy IFC analyzer (`compliance/ifc/analyze.ts`), not by the runtime
 * request path. Absent means "no information-flow policy configured": the
 * analyzer then applies the D-17 defaults and `enforcement: off`, and flow
 * loading behaves exactly as before this field existed.
 */
/** `server/tool` without wildcards. */
const ExactToolIdSchema = z
  .string()
  .regex(
    /^[^/\s*?]+\/[^\s*?]+$/,
    "must be an exact `server/tool` id without wildcards",
  );

const DeclaredToolAnnotationsSchema = z
  .object({
    readOnlyHint: z.boolean(),
    destructiveHint: z.boolean().optional(),
    openWorldHint: z.boolean().optional(),
  })
  .strict();

const InformationFlowSchema = z
  .object({
    /**
     * Data classes that must not reach a sink (egress tool, non-approved
     * provider, memory write, external agent) without a release
     * (declassification). Optional: when absent, the analyzer applies the
     * D-17 default (every class except `public` and `internal`).
     */
    forbiddenClasses: z.array(DataClassSchema).optional(),
    /**
     * Optional data classes per retrieval collection name. A retrieval node
     * reading one of these collections sources the listed classes; a
     * collection not listed here sources `flow.dataClasses` (fail safe).
     */
    collections: z
      .record(z.string().min(1), z.array(DataClassSchema))
      .optional(),
    /**
     * Behaviour of tools the runtime cannot list at startup, keyed by the
     * exact `server/tool` id (no wildcards: a pattern would also cover a tool
     * added later). Meant for servers called with the caller's token
     * (`forwardAuthToken`). A tool the runtime did list keeps its listed
     * annotations. Checked against the server's own annotations on each call.
     */
    toolAnnotations: z
      .record(ExactToolIdSchema, DeclaredToolAnnotationsSchema)
      .optional(),
    /**
     * Exact `server/tool` ids whose own server asks a human before it acts
     * (e.g. an ATF Gate rule with `effect: approval`). Counts as a release
     * like a local approval. The operator vouches for it: the runtime cannot
     * see the server's rules.
     */
    externalApprovals: z.array(ExactToolIdSchema).optional(),
    /**
     * Data classes a flow may write to the memory of the user it runs for.
     * Does not cover writes that are not bound to one user.
     */
    userMemory: z.array(DataClassSchema).optional(),
    /**
     * When flow definitions are loaded: `off` = no analysis, `warn` = log
     * violations, `enforce` = refuse to register a violating flow
     * (fail closed). Default `off` keeps existing deployments unchanged.
     */
    enforcement: z.enum(["off", "warn", "enforce"]).default("off"),
  })
  .strict();

const OscalMappingRefSchema = z
  .object({
    /**
     * Framework the mapping file covers, e.g. "iso-iec-42001". Lowercase
     * kebab-case by convention; the OSCAL export uses it as the framework
     * reference of the generated implemented-requirements.
     */
    framework: z.string().min(1),
    /**
     * Mapping file path, resolved relative to this policy file's directory
     * (same rule as `extends`: the target must stay inside the flows
     * directory). The file assigns the framework's control ids to ATF
     * controls; see compliance/oscal/mapping-schema.ts for its format and
     * deploy/examples/compliance-policies/iso-iec-42001.mapping.example.yaml
     * for a template (WS24-T06, ADR 0078).
     */
    file: z.string().min(1),
  })
  .strict();

const OscalSectionSchema = z
  .object({
    /**
     * Customer framework mappings consumed by the OSCAL component-definition
     * export (WS-24, ADR 0078). Purely declarative: nothing on the request
     * path reads this section, a malformed entry is a load-time schema error.
     */
    mappings: z.array(OscalMappingRefSchema).min(1),
  })
  .strict();

const PolicyScopeSchema = z.object({
  /**
   * Tenant id this scope covers. "*" = all tenants; supports the same
   * "*" prefix/suffix wildcards as tool patterns (e.g. "crm-*").
   */
  tenant: z.string().min(1).optional(),
  /** Flow id this scope covers; supports "*" wildcards (e.g. "support-*"). */
  flow: z.string().min(1).optional(),
  /** LLM provider id this scope covers; supports "*" wildcards. */
  provider: z.string().min(1).optional(),
  /** Model id this scope covers; supports "*" wildcards (e.g. "gpt-4*"). */
  model: z.string().min(1).optional(),
  /** Human-readable description for audit reports. */
  description: z.string().optional(),
});

// ---------------------------------------------------------------------------
// Top-level policy schema
// ---------------------------------------------------------------------------

export const CompliancePolicySchema = z.object({
  /**
   * Policy schema version for forward-compatibility. Currently "1".
   */
  version: z.literal("1").default("1"),
  /**
   * Human-readable description / change note for the policy.
   */
  description: z.string().optional(),
  /**
   * When true, a policy evaluation error (e.g. malformed rule, runtime
   * exception) causes the request to be *rejected* rather than allowed through.
   * Default true (fail-closed). Set to false only in development.
   */
  failClosed: z.boolean().default(true),
  /**
   * Optional base policy this file inherits from (resolved relative to this
   * file's directory, `.yaml`/`.yml`/`.json` extension optional; the target
   * must stay inside the flows directory). The loader merges the base rules
   * under this file's rules — this file's entries win for first-match rule
   * kinds (data/approval/retention/audit), model rules combine as a union —
   * and strips nothing else. Absent means no inheritance: the file is the
   * whole policy, exactly as before this field existed.
   */
  extends: z.string().min(1).optional(),
  /**
   * Optional list of scopes this policy governs. Absent or empty = global
   * (unchanged behavior). When present, the policy's rules only apply to
   * requests matching at least one scope entry; fields a request does not
   * carry are treated as matching (a scoped policy still covers requests
   * whose tenant/flow is unknown, so scoping can never open a bypass).
   */
  scopes: z.array(PolicyScopeSchema).min(1).optional(),
  dataRules: z.array(DataRuleSchema).optional(),
  approvalRules: z.array(ApprovalRuleSchema).optional(),
  retentionRules: z.array(RetentionRuleSchema).optional(),
  auditRules: z.array(AuditRuleSchema).optional(),
  modelRules: z.array(ModelRuleSchema).optional(),
  /** Static information-flow analysis configuration (WS-23, ADR 0077). */
  informationFlow: InformationFlowSchema.optional(),
  /**
   * Customer framework mappings for the OSCAL export (WS24-T06, ADR 0078).
   * Optional and additive: a policy without it exports only the built-in
   * frameworks (EU AI Act catalog, NIST AI RMF mapping).
   */
  oscal: OscalSectionSchema.optional(),
});

export type CompliancePolicy = z.infer<typeof CompliancePolicySchema>;
export type PolicyScope = z.infer<typeof PolicyScopeSchema>;
export type DataRule = z.infer<typeof DataRuleSchema>;
export type ApprovalRule = z.infer<typeof ApprovalRuleSchema>;
export type RetentionRule = z.infer<typeof RetentionRuleSchema>;
export type AuditRule = z.infer<typeof AuditRuleSchema>;
export type ModelRule = z.infer<typeof ModelRuleSchema>;
export type ProviderRegion = z.infer<typeof ProviderRegionSchema>;
export type InformationFlow = z.infer<typeof InformationFlowSchema>;
export type OscalSection = z.infer<typeof OscalSectionSchema>;
export type OscalMappingRef = z.infer<typeof OscalMappingRefSchema>;
