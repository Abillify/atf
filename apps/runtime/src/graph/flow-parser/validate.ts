// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Flow Parser — Zod Schemas and Validation Logic
 *
 * Implements schema validation for flow definitions per Requirements 3.3–3.9.
 * Per-node-type `configSchema` validation is delegated to the node handler
 * registry or the built-in config schema map.
 */

import { z } from "zod";
import { applyNodeDefaults, NODE_DEFAULTS_KEY } from "./normalize.js";
import { isKnownProviderName } from "../../config/providers.js";
import type {
	FlowDefinition,
	FlowEdge,
	FlowNode,
	LlmConfig,
	LlmParameters,
} from "../../types/flow.js";
import { DATA_CLASSES } from "../../types/flow.js";
import { defaultNodeHandlerRegistry } from "../node-handler-registry.js";
import { getModelCapabilities } from "../model-capabilities.js";
import { describeQuarantineSchemaIssues } from "../quarantine.js";
import { NodeApprovalEntrySchema } from "../approver-rule.js";

// ---------------------------------------------------------------------------
// Validation Error Type
// ---------------------------------------------------------------------------

export interface ValidationError {
	fileName?: string;
	reason: string;
	details?: unknown;
	/** Schema failures: each problem with its path (`nodes.3.llm.provider`). */
	issues?: Array<{ path: Array<string | number>; message: string }>;
}

/**
 * Zod issues → path + message pairs. For a union, the alternative that got
 * furthest (deepest paths) is reported instead of the bare "Invalid input",
 * which is what an operator actually needs to fix.
 */
export function describeSchemaIssues(
	issues: ReadonlyArray<{
		path: PropertyKey[];
		message: string;
		code?: string;
		errors?: unknown;
	}>,
	base: Array<string | number> = [],
): Array<{ path: Array<string | number>; message: string }> {
	const out: Array<{ path: Array<string | number>; message: string }> = [];
	for (const issue of issues) {
		const path = [
			...base,
			...issue.path.map((p) => (typeof p === "symbol" ? String(p) : p)),
		];
		const branches =
			issue.code === "invalid_union" && Array.isArray(issue.errors)
				? (issue.errors as Array<
						Array<{
							path: PropertyKey[];
							message: string;
							code?: string;
							errors?: unknown;
						}>
					>)
				: undefined;
		if (branches && branches.length > 0) {
			const depth = (b: (typeof branches)[number]): number =>
				Math.max(0, ...b.map((i) => i.path.length));
			const best = [...branches].sort(
				(a, b) => depth(b) - depth(a) || a.length - b.length,
			)[0];
			const nested = describeSchemaIssues(best, path);
			out.push(
				...(nested.length > 0 ? nested : [{ path, message: issue.message }]),
			);
			continue;
		}
		out.push({ path, message: issue.message });
	}
	return out;
}

// ---------------------------------------------------------------------------
// Load-failure ledger
// ---------------------------------------------------------------------------
/**
 * Flow files that currently fail to load, by file name. A failed load used to
 * leave one line on stderr and nothing else: readiness stayed green and no
 * metric moved, so a deploy that shipped a broken flow looked healthy while
 * the previous (or no) version kept serving. The ledger is what `/health/ready`
 * and the `aiperator_flow_load_failures` gauge read. An entry is removed when
 * the same file loads successfully again or is deleted.
 */
const flowLoadFailures = new Map<string, { reason: string; since: string }>();
/** Record (or refresh) the failure of one flow file. */
export function recordFlowLoadFailure(fileName: string, reason: string): void {
	const known = flowLoadFailures.get(fileName);
	flowLoadFailures.set(fileName, {
		reason,
		since: known?.since ?? new Date().toISOString(),
	});
}
/** Forget a file's failure: it loaded fine, or it no longer exists. */
export function clearFlowLoadFailure(fileName: string): void {
	flowLoadFailures.delete(fileName);
}
/** The files that currently fail to load, with the reason and first-seen time. */
export function getFlowLoadFailures(): Array<{
	file: string;
	reason: string;
	since: string;
}> {
	return [...flowLoadFailures.entries()].map(([file, v]) => ({ file, ...v }));
}
/** Test hook: start from an empty ledger. */
export function resetFlowLoadFailures(): void {
	flowLoadFailures.clear();
}
// ---------------------------------------------------------------------------
// Structured Error Logger
// ---------------------------------------------------------------------------

/**
 * Logs a structured validation error to stderr with fileName and reason.
 * Requirements 3.4: structured validation error log with filename and reason.
 */
export function logValidationError(
	fileName: string,
	reason: string,
	details?: unknown,
): void {
	recordFlowLoadFailure(fileName, reason);
	const entry: Record<string, unknown> = {
		level: "error",
		component: "flow-parser",
		fileName,
		reason,
	};
	if (details !== undefined) {
		entry.details = details;
	}
	process.stderr.write(`${JSON.stringify(entry)}\n`);
}

// ---------------------------------------------------------------------------
// Zod Schemas
// ---------------------------------------------------------------------------

/**
 * Matches a string that is exactly one `{{vars.<dotted.name>}}` reference.
 * Used by schemas to accept variable placeholders in otherwise constrained
 * fields (for example a provider name), since placeholders are only resolved to
 * concrete values at execution time.
 */
export const VAR_PLACEHOLDER_RE = /^\{\{\s*vars\.([\w.-]+)\s*\}\}$/;

/**
 * LlmParameters schema:
 * - temperature: 0.0–2.0
 * - maxTokens: 1–65536 (raised from 32768 to accommodate large-context local
 *   models, e.g. LM Studio with a 100k context window where thinking-enabled
 *   nodes need 40k+ output budget to avoid token-exhaustion empty responses)
 * - max 20 total keys
 */
export const LlmParametersSchema = z
	.record(z.string(), z.unknown())
	.refine(
		(obj) => {
			const temp = obj.temperature;
			if (temp !== undefined) {
				if (typeof temp !== "number" || temp < 0.0 || temp > 2.0) return false;
			}
			return true;
		},
		{ message: "temperature must be a number between 0.0 and 2.0" },
	)
	.refine(
		(obj) => {
			const maxTokens = obj.maxTokens;
			if (maxTokens !== undefined) {
				if (
					typeof maxTokens !== "number" ||
					!Number.isInteger(maxTokens) ||
					maxTokens < 1 ||
					maxTokens > 65536
				)
					return false;
			}
			return true;
		},
		{ message: "maxTokens must be an integer between 1 and 65536" },
	)
	.refine((obj) => Object.keys(obj).length <= 20, {
		message: "LlmParameters may have at most 20 keys",
	}) as z.ZodType<LlmParameters>;

/**
 * LlmConfig schema:
 * - provider: a name from `PROVIDERS`, a built-in protocol name, or a
 *   {{vars.*}} reference. Validated against the provider registry so a typo
 *   still fails the flow loudly instead of erroring at first model call.
 * - model: string max 256 chars
 * - parameters: optional LlmParameters
 * - pool: optional model pool (set by the parser when a POOL shortcut is
 *   expanded — see `LlmPoolConfig`). `candidates` are provider/model/parameters
 *   configs; a candidate MAY itself carry a nested `pool` (a pool shortcut that
 *   references another pool shortcut keeps its own strategy). The candidate
 *   schema is therefore recursive via `z.lazy`.
 */
const ProviderSchema = z.union([
	z.string().min(1).max(64).refine(isKnownProviderName, {
		message:
			"provider must be a configured PROVIDERS name or a built-in protocol",
	}),
	z
		.string()
		.regex(
			VAR_PLACEHOLDER_RE,
			"provider must be a known provider or a {{vars.*}} reference",
		),
]);

const PoolStrategySchema = z
	.enum([
		"fallback",
		"round-robin",
		"weighted-round-robin",
		"random",
		"weighted-random",
		"least-used",
		"prefix-affinity",
		"complexity",
		"adaptive",
	])
	.optional();

const QualityTierSchema = z.number().int().min(1).max(10);

/** `pool.complexity`: level → tier table and keyword overrides. */
const PoolComplexitySchema = z
	.object({
		tiers: z
			.object({
				simple: QualityTierSchema.optional(),
				medium: QualityTierSchema.optional(),
				complex: QualityTierSchema.optional(),
				reasoning: QualityTierSchema.optional(),
			})
			.optional(),
		keywords: z
			.object({
				simple: z.array(z.string().min(1).max(64)).max(32).optional(),
				medium: z.array(z.string().min(1).max(64)).max(32).optional(),
				complex: z.array(z.string().min(1).max(64)).max(32).optional(),
				reasoning: z.array(z.string().min(1).max(64)).max(32).optional(),
			})
			.optional(),
	})
	.optional();

/** `pool.adaptive`: exploration cap and price penalty of an adaptive pool. */
const PoolAdaptiveSchema = z
	.object({
		maxExploreShare: z.number().min(0).max(1).optional(),
		costWeight: z.number().finite().min(0).optional(),
	})
	.optional();

const PoolStickySchema = z
	.enum(["none", "execution", "conversation"])
	.optional();

/**
 * A pool candidate: a provider/model config that may itself carry a nested
 * `pool`. Recursive via `z.lazy` so an outer pool can hold an inner sub-pool.
 */
const LlmPoolCandidateSchema: z.ZodType<LlmConfig> = z.lazy(() =>
	z.object({
		provider: ProviderSchema,
		model: z.string().min(1).max(256),
		parameters: LlmParametersSchema.optional(),
		charsPerToken: z.number().min(1).max(8).optional(),
		weight: z.number().finite().positive().optional(),
		qualityTier: QualityTierSchema.optional(),
		pool: z
			.object({
				strategy: PoolStrategySchema,
				candidates: z.array(LlmPoolCandidateSchema).min(1),
				sticky: PoolStickySchema,
				complexity: PoolComplexitySchema,
				adaptive: PoolAdaptiveSchema,
			})
			.optional(),
	}),
) as unknown as z.ZodType<LlmConfig>;

export const LlmConfigSchema: z.ZodType<LlmConfig> = z
	.object({
		provider: ProviderSchema.describe(
			"A `PROVIDERS` instance name, a built-in protocol name, or a `{{vars.*}}` reference.",
		),
		model: z
			.string()
			.min(1)
			.max(256)
			.describe("Model id passed to the provider."),
		parameters: LlmParametersSchema.optional().describe(
			"Generation parameters (temperature 0–2, maxTokens 1–65536, contextLength, reasoningEffort, chatTemplateKwargs, extraBody, visionInput, providerOptions); max. 20 keys.",
		),
		charsPerToken: z
			.number()
			.min(1)
			.max(8)
			.optional()
			.describe(
				"Characters-per-token estimate (1–8) for context fitting and tool-result budgets on this node; overrides the `CHARS_PER_TOKEN` env default.",
			),
		pool: z
			.object({
				strategy: PoolStrategySchema,
				candidates: z.array(LlmPoolCandidateSchema).min(1),
				sticky: PoolStickySchema,
				complexity: PoolComplexitySchema,
				adaptive: PoolAdaptiveSchema,
			})
			.optional()
			.describe(
				"Set by the parser when a pool shortcut is expanded; not written by hand.",
			),
	})
	.describe(
		"The model of this node. In a flow file usually `{ shortcut: <name> }` from `model-shortcuts.yaml`, expanded to provider/model/parameters when the flow loads.",
	) as unknown as z.ZodType<LlmConfig>;

const FinalAnswerContractSchema = z
	.object({
		startMarker: z.string().min(8).max(128),
		endMarker: z.string().min(8).max(128),
		streamAfterStartMarker: z.boolean().optional(),
	})
	.superRefine((contract, ctx) => {
		if (contract.startMarker === contract.endMarker) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["endMarker"],
				message: "endMarker must differ from startMarker",
			});
		}
		if (
			contract.startMarker.includes(contract.endMarker) ||
			contract.endMarker.includes(contract.startMarker)
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["endMarker"],
				message: "final-answer markers must not contain each other",
			});
		}
	});

/**
 * Vision-inspection settings (`config.imageInspection`) of an `llm` node that
 * must stay text-only. The vision model is mandatory: once inline images are
 * parked as `img-N` references, that model is the ONLY way back to the pixels,
 * so a block without it would silently make every attached image unreadable.
 * `maxAnswerChars` is bounded because the answer is injected into the hosting
 * model's own context on every later turn.
 */
const ImageInspectionConfigSchema = z
	.object({
		llm: LlmConfigSchema,
		description: z.string().min(1).max(2_000).optional(),
		imageDescription: z.string().min(1).max(1_000).optional(),
		maxAnswerChars: z.number().int().min(200).max(100_000).optional(),
		assetSource: z
			.object({
				server: z.string().min(1),
				collection: z.string().min(1).optional(),
				variant: z.enum(["thumb", "preview", "full"]).optional(),
			})
			.optional(),
	})
	.superRefine(({ llm }, ctx) => {
		const capabilities = getModelCapabilities(llm.provider, llm.model);
		if (capabilities.visionInput || llm.parameters?.visionInput === true)
			return;
		ctx.addIssue({
			code: z.ZodIssueCode.custom,
			path: ["llm"],
			message:
				"imageInspection.llm must declare vision input support (known vision model or parameters.visionInput: true)",
		});
	});

/**
 * Figure-embedding settings (`config.figureEmbedding`) of an `llm` node whose
 * answer may show document figures via short-lived media links. The asset
 * source is mandatory — without an MCP `get_asset` server there is nothing to
 * embed — and the tool only appears when the deployment gate
 * (`EMBED_SEARCH_FIGURES` + `MEDIA_BASE_URL`) is on as well.
 */
const FigureEmbeddingConfigSchema = z.object({
	description: z.string().min(1).max(2_000).optional(),
	assetSource: z.object({
		server: z.string().min(1),
		collection: z.string().min(1).optional(),
		variant: z.enum(["thumb", "preview", "full"]).optional(),
	}),
});

/**
 * Model cascade (`config.cascade`): a cheap model answers first and is replaced
 * ONCE by `escalateTo` when the evidence is weak. `escalateTo` must be a
 * complete model reference, so an unknown shortcut (left unexpanded by the
 * loader) is a load error instead of a failure at run time. Defaults of `when`
 * are applied by the runtime (`graph/cascade.ts`).
 */
export const CascadeConfigSchema = z
	.object({
		escalateTo: LlmConfigSchema,
		when: z
			.object({
				minCitations: z.number().int().min(0).max(1_000).optional(),
				sourcesCheckFailed: z.boolean().optional(),
				maxTopScore: z.number().min(0).max(1).optional(),
				finishReasonLength: z.boolean().optional(),
			})
			.strict()
			.optional(),
	})
	.strict();

/**
 * LLM node config remains extensible, but security-sensitive output framing is
 * validated explicitly. By default the runtime buffers all ordinary content;
 * the opt-in live mode starts emitting only after the start marker while
 * retaining marker-sized lookbehind so framing tokens never reach clients.
 */
export const LlmNodeConfigSchema = z
	.object({
		finalAnswerContract: FinalAnswerContractSchema.optional(),
		maxOutputChars: z.number().int().min(1_000).max(1_000_000).optional(),
		imageInspection: ImageInspectionConfigSchema.optional(),
		figureEmbedding: FigureEmbeddingConfigSchema.optional(),
		cascade: CascadeConfigSchema.optional(),
		toolResultBudget: z
			.object({
				perResultChars: z.number().int().min(1_000).max(1_000_000).optional(),
				perTurnChars: z.number().int().min(1_000).max(2_000_000).optional(),
			})
			.optional(),
		// Context offload (T14.8): lossless parking of large low-relevance
		// content with a retrievable placeholder. Bounds mirror the runtime
		// defaults in `graph/context-offload.ts`; the ratio is exclusive-ish
		// (0..1) like historyCompression's.
		contextOffload: z
			.object({
				enabled: z.boolean().optional(),
				thresholdRatio: z.number().min(0.05).max(0.95).optional(),
				minItemChars: z.number().int().min(200).max(1_000_000).optional(),
			})
			.strict()
			.optional(),
		// Code mode (ADR-0048, T5.2): the model may run a JavaScript program
		// in the sandbox that calls the listed tools over the RPC bridge.
		// The allow-list is required when enabled — a code-mode node without
		// an explicit list of callable tools would be an unbounded surface,
		// so the flow fails to load rather than granting everything.
		codeMode: z
			.object({
				enabled: z.boolean().optional(),
				tools: z.array(z.string().min(1).max(512)).min(1).max(64).optional(),
				engine: z.enum(["sandbox", "dataflow"]).optional(),
			})
			.strict()
			.superRefine((codeMode, inner) => {
				if (codeMode.enabled === true && codeMode.tools === undefined) {
					inner.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["tools"],
						message: "codeMode.tools is required when codeMode.enabled is true",
					});
				}
			})
			.optional(),
		// Quarantined extraction (ADR-0047 §5, T4.5): the node may only emit
		// values of a deliberately narrow dialect — enums, numbers, booleans
		// and strings with a pattern or a maxLength of at most 200. The
		// dialect itself is validated in the superRefine below (and at run
		// time per produced value), so a flow whose quarantine could not
		// actually quarantine fails to load rather than at run time.
		quarantine: z
			.object({
				outputSchema: z.record(z.string(), z.unknown()),
			})
			.strict()
			.optional(),
		// Context policy (ADR-0047 §5): `trusted-only` keeps the raw text of
		// untrusted sources (injected retrieval context, tool results from
		// servers that are not explicitly trusted) out of this node's prompt.
		contextPolicy: z.enum(["trusted-only"]).optional(),
	})
	.passthrough()
	.superRefine((config, ctx) => {
		if (
			config.finalAnswerContract !== undefined &&
			config.outputSchema !== undefined
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["finalAnswerContract"],
				message: "finalAnswerContract cannot be combined with outputSchema",
			});
		}
		if (
			config.quarantine !== undefined &&
			config.outputSchema !== undefined
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["quarantine"],
				message: "quarantine cannot be combined with outputSchema",
			});
		}
		if (
			config.quarantine !== undefined &&
			config.finalAnswerContract !== undefined
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["quarantine"],
				message: "quarantine cannot be combined with finalAnswerContract",
			});
		}
		if (config.quarantine !== undefined) {
			for (const issue of describeQuarantineSchemaIssues(
				(config.quarantine as { outputSchema?: unknown }).outputSchema,
			)) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["quarantine", "outputSchema"],
					message: issue,
				});
			}
		}
	});

/**
 * HarnessConfigSchema validates the `config` field when a node's type is
 * "agent-harness". Applied as a superRefine on FlowNodeSchema below.
 */
export const HarnessConfigSchema = z
	.object({
		allowlist: z.array(z.string().min(1)).min(1, "allowlist must be non-empty"),
		maxIterations: z.number().int().positive().max(1000).optional(),
		maxCost: z.number().positive().optional(),
		maxTimeMs: z.number().int().positive().optional(),
		consequentialTargets: z.array(z.string().min(1)).max(200).optional(),
		plannerLlm: LlmConfigSchema.optional(),
		progressNarrator: z
			.object({
				enabled: z.boolean().optional(),
				llm: LlmConfigSchema,
				timeoutMs: z.number().int().min(1000).max(120000).optional(),
				maxOutputChars: z.number().int().min(80).max(500).optional(),
				includeHypotheses: z
					.object({
						active: z.boolean().optional(),
						confirmed: z.boolean().optional(),
						rejected: z.boolean().optional(),
					})
					.optional(),
			})
			.optional(),
		carryForward: z.enum(["full", "condensed"]).optional(),
		// A downstream synthesizer needs one clean context turn rather than every
		// delegated answer as a separate, potentially user-visible assistant turn.
		resultMode: z.enum(["delegated", "context"]).optional(),
		// Default true preserves the legacy live worker-streaming behaviour. Flows
		// with a final synthesizer can opt out to keep intermediary findings private.
		streamDelegates: z.boolean().optional(),
		stopSignal: z.string().min(1).max(256).optional(),
		requiredFindingMarkers: z
			.array(z.string().min(1).max(128))
			.min(1)
			.max(20)
			.optional(),
		plannerless: z.boolean().optional(),
		// Stops a plannerless loop after N consecutive passes without a unique
		// condensed finding. Opt-in to preserve existing harness behaviour.
		maxStagnantIterations: z.number().int().min(1).max(20).optional(),
		condensedFindingMaxChars: z.number().int().min(6000).max(30000).optional(),
		// Coverage workers receive the user/system request plus bounded verifier
		// feedback; the global dossier overview and prior findings are excluded.
		coverageWorkerContextMaxChars: z
			.number()
			.int()
			.min(16000)
			.max(300000)
			.optional(),
		// Complete verifier state budget, including the mandatory ledger manifest.
		verificationContextMaxChars: z
			.number()
			.int()
			.min(32000)
			.max(500000)
			.optional(),
		coverageQueue: z
			.object({
				enabled: z.boolean(),
				mode: z.enum(["legacy", "staged"]).optional(),
				targets: z
					.object({
						summary: z.string().trim().min(1).optional(),
						discovery: z.string().trim().min(1).optional(),
						original: z.string().trim().min(1).optional(),
					})
					.optional(),
				sourceTool: z.string().min(1).max(256),
				batchSize: z.number().int().min(1).max(100).optional(),
				lanes: z.number().int().min(1).max(8).optional(),
				maxOriginalsPerBatch: z.number().int().min(1).max(10).optional(),
				assignmentCharBudget: z.number().int().min(1000).max(100000).optional(),
				documentWindowChars: z.number().int().min(1000).max(100000).optional(),
				hybridSearch: z
					.object({
						minDistinctQueries: z.number().int().min(2).max(10),
						requireHydeVariants: z.boolean(),
						requireGroupedResults: z.boolean(),
						requireReranking: z.boolean().optional(),
						requireEffectiveHyde: z.boolean().optional(),
					})
					.optional(),
				// Second retrieval path: targeted search discovery whose hits promote
				// documents into original review independently of the summary triage.
				searchDiscovery: z
					.object({
						rounds: z.number().int().min(1).max(10),
						maxAttemptsPerRound: z.number().int().min(1).max(10),
						maxHitsPerPass: z.number().int().min(1).max(100),
						rerankScoreThreshold: z.number().min(0).max(1).optional(),
						maxExpansionRounds: z.number().int().min(0).max(2).optional(),
						maxExpansionSeeds: z.number().int().min(1).max(100).optional(),
						maxQueriesPerExpansionRound: z
							.number()
							.int()
							.min(1)
							.max(20)
							.optional(),
						maxCandidates: z.number().int().min(1).max(10000).optional(),
					})
					.optional(),
				// Reranker-backed summary triage (staged only). Shares are fractions of
				// the scored collection; an unresolved `{{vars.*}}` mode fails here.
				summaryTriage: z
					.object({
						mode: z.enum(["llm", "hybrid", "rerank"]).optional(),
						rerankOrder: z.boolean().optional(),
						acceptTopK: z.number().gt(0).lt(1).optional(),
						excludeBelowRank: z.number().gt(0).lt(1).optional(),
						excludeMaxScore: z.number().min(0).max(1).optional(),
						queries: z.array(z.string().min(1).max(2000)).min(1).max(6).optional(),
					})
					.refine(
						(triage) =>
							(triage.acceptTopK ?? 0.07) < (triage.excludeBelowRank ?? 0.35),
						{ message: "summaryTriage.acceptTopK must be below excludeBelowRank" },
					)
					.optional(),
				markers: z
					.object({
						start: z.string().min(1).max(128),
						end: z.string().min(1).max(128),
					})
					.refine((markers) => markers.start !== markers.end, {
						message: "coverage report markers must differ",
					})
					.optional(),
			})
			.optional(),
		// 0 is a valid, meaningful value (forbid nesting entirely) — hence
		// `nonnegative`, not `positive`. Capped at the same ceiling the runtime
		// enforces so a flow cannot declare an unreachable depth and appear to work.
		maxDelegationDepth: z.number().int().nonnegative().max(5).optional(),
		// Concurrency for `parallelizable` task batches. Capped at the same ceiling
		// the runtime enforces so a flow cannot declare a value it will not get.
		maxConcurrentTasks: z.number().int().min(1).max(8).optional(),
		// 0 disables retries, so `nonnegative` rather than `positive`.
		maxTaskAttempts: z.number().int().nonnegative().max(3).optional(),
		// Verification gate. `passSignal` is mandatory: a gate that can never pass
		// would turn every run into `verification-failed`, which is worse than no gate.
		verification: z
			.object({
				target: z.string().min(1),
				passSignal: z.string().min(1).max(256),
				maxAttempts: z.number().int().min(1).max(3).optional(),
				failClosed: z.boolean().optional(),
			})
			.optional(),
	})
	.superRefine((config, ctx) => {
		for (const [mode, target] of Object.entries(
			config.coverageQueue?.targets ?? {},
		)) {
			if (target !== undefined && !config.allowlist.includes(target)) {
				ctx.addIssue({
					code: "custom",
					path: ["coverageQueue", "targets", mode],
					message: "coverage target must be present in allowlist",
				});
			}
		}
	});

/**
 * RagSourceSchema validates one retrieval source inside a parallel node's
 * `config.ragProfiles`. Each source is compiled at request time into a
 * `vectorsearch/search` call. `tags` values may be `{{...}}` placeholders.
 */
export const RagSourceSchema = z.object({
	collection: z.string().min(1),
	tags: z.array(z.string()).max(20).optional(),
	limit: z.number().int().positive().max(100).optional(),
	hybrid: z.boolean().optional(),
	minScore: z.number().min(0).max(1).optional(),
	scoreWeight: z.number().optional(),
	when: z.string().max(1024).optional(),
	rerank: z.boolean().optional(),
	groupByDocument: z.boolean().optional(),
	includeAllVersions: z.boolean().optional(),
	validAt: z.string().datetime({ offset: true }).optional(),
	// Retrieval-scoping parameters forwarded to vectorsearch's `search` tool.
	filter: z.record(z.string(), z.unknown()).optional(),
	filterV2: z.record(z.string(), z.unknown()).optional(),
	pathPrefix: z.string().min(1).max(1024).optional(),
	hyde: z.boolean().optional(),
	// v2 retrieval parameters (Requirement 16.1) forwarded to vectorsearch's
	// `search` tool (task 3.9 accepts them). `expand` pulls in neighbours /
	// section / page context; `granularity` picks the unit size; `includeAssets`
	// controls whether figure assets (refs or thumbnails) come back on each hit.
	expand: z.enum(["none", "neighbors", "section", "page"]).optional(),
	granularity: z.enum(["chunk", "section", "page", "document"]).optional(),
	includeAssets: z.enum(["none", "refs", "thumbnails"]).optional(),
	// Asset-attach policy (Requirements 16.1/16.2). `attach` decides whether the
	// hit's figure images are attached as image parts to the responder message:
	// `none` never, `auto` only when the responder model confirms `visionInput`,
	// `always` regardless (base64 may bloat a non-vision model's context — use
	// with care). `maxImages` caps how many are attached; `variant` picks which
	// asset URL is used. Defaults (applied at execution time): attach=none,
	// maxImages=4, variant=preview.
	assets: z
		.object({
			attach: z.enum(["none", "auto", "always"]).optional(),
			maxImages: z.number().int().min(1).max(20).optional(),
			variant: z.enum(["thumb", "preview", "full"]).optional(),
		})
		.optional(),
});

/**
 * ParallelConfigSchema validates the `config` field when a node's type is
 * "parallel". Today that is only the optional `ragProfiles` data-driven
 * retrieval plan; `.passthrough()` keeps any future/unrelated keys valid.
 */
export const ParallelConfigSchema = z
	.object({
		ragProfiles: z
			.object({
				select: z
					.array(
						z.object({
							when: z.string().min(1).max(1024),
							use: z.string().min(1),
						}),
					)
					.max(50)
					.optional(),
				default: z.string().min(1).optional(),
				shared: z.array(RagSourceSchema).max(50).optional(),
				profiles: z.record(z.string(), z.array(RagSourceSchema).max(50)),
				rerank: z
					.object({
						topN: z.number().int().positive().max(50).optional(),
					})
					.optional(),
				maxDocuments: z.number().int().positive().max(50).optional(),
				minScore: z.number().min(0).max(1).optional(),
			})
			.optional(),
	})
	.passthrough();

/**
 * TransformConfigSchema validates the `config` field when a node's type is
 * "transform". `config.derive` holds static lookup rules; `config.extract`
 * holds bounded regex-capture rules for deterministic values from the request.
 */
export const TransformConfigSchema = z
	.object({
		derive: z
			.array(
				z.object({
					from: z.string().min(1),
					lookup: z.record(z.string(), z.record(z.string(), z.string())),
					default: z.record(z.string(), z.string()).optional(),
				}),
			)
			.min(1, "transform config.derive must have at least one rule")
			.max(50)
			.optional(),
		extract: z
			.array(
				z.object({
					from: z.string().min(1).max(128),
					pattern: z.string().min(1).max(200),
					target: z.string().min(1).max(128),
					group: z.number().int().min(0).max(20).optional(),
				}),
			)
			.min(1, "transform config.extract must have at least one rule")
			.max(20)
			.optional(),
	})
	.refine(
		(config) =>
			(config.derive !== undefined && config.derive.length > 0) ||
			(config.extract !== undefined && config.extract.length > 0),
		{ message: "transform config requires derive or extract rules" },
	)
	.passthrough();

/** Validates the `config` of a `plan` node (ADR 0058). */
export const PlanConfigSchema = z
	.object({ maxAttempts: z.number().int().min(1).max(5).optional() })
	.passthrough();

/**
 * Config schemas for BUILT-IN node types, consulted by the parser even when the
 * handler registry has not been populated.
 */
const BUILTIN_CONFIG_SCHEMAS: Record<string, z.ZodTypeAny> = {
	llm: LlmNodeConfigSchema,
	"agent-harness": HarnessConfigSchema,
	parallel: ParallelConfigSchema,
	transform: TransformConfigSchema,
	plan: PlanConfigSchema,
};

/**
 * Names of the built-in node types.
 */
const BUILTIN_NODE_TYPES: ReadonlySet<string> = new Set([
	"llm",
	"tool",
	"router",
	"classifier",
	"parallel",
	"retrieval",
	"memory",
	"agent-harness",
	"plan",
	"transform",
	"trigger",
	// Per-user assistant nodes. Listed here as well as registered in
	// `handlers/index.ts` because the parser is deliberately usable without the
	// engine — it must be able to validate a flow file without loading the runtime
	// that registers handlers. Adding a built-in therefore means touching both, and
	// `flow-parser-reserved.test.ts` pins the two lists against each other.
	"assistant-context",
	"assistant-learn",
]);

/**
 * Node ids that collide with a LangGraph state channel.
 *
 * LangGraph refuses to compile a graph whose node name matches a channel of its
 * state annotation ("context is already being used as a state attribute … cannot
 * also be used as a node name"). Without this check that failure surfaces only at
 * `compileFlow` — i.e. at REQUEST time for a file-based flow, with no signal until a
 * user hits it. Rejecting it in the parser turns a runtime outage into a load-time
 * error naming the offending node.
 *
 * Kept in sync with `AgentStateAnnotation` in `graph-engine/state.ts`. It is a
 * literal list rather than a derivation because the annotation object is built by
 * LangGraph's `Annotation.Root` and does not expose its channel names as a value the
 * parser could read without importing the engine — which the parser deliberately
 * does not do.
 */
const RESERVED_NODE_IDS: ReadonlySet<string> = new Set([
	"messages",
	"context",
	"citations",
	"toolResults",
	"errors",
	"currentNodeId",
	"classification",
	"classLabel",
	"turns",
	"seenDocRefs",
	"harness",
]);

/**
 * FlowNode schema:
 * - id: non-empty string
 * - type: validated dynamically (built-in OR registered plugin type)
 * - llm: optional LlmConfig
 * - tools: optional array of max 50 strings, each max 128 chars
 * - label: optional string
 * - config: optional record
 */
export const FlowNodeSchema: z.ZodType<FlowNode> = z
	.object({
		id: z
			.string()
			.min(1)
			.describe("Unique within the flow; edges and other nodes refer to it."),
		type: z
			.string()
			.min(1)
			.describe(
				"A built-in node type (see the node types below) or a registered plugin type.",
			),
		label: z
			.string()
			.optional()
			.describe("Display name in the Studio and in traces."),
		priority: z
			.number()
			.int()
			.min(0)
			.max(100)
			.optional()
			.describe(
				"Queue priority 0–100 of `llm`/`classifier` nodes; a flow's effective priority is the maximum of its own and its nodes'.",
			),
		llm: LlmConfigSchema.optional(),
		tools: z
			.array(z.string().max(128))
			.max(50)
			.optional()
			.describe(
				"MCP tool refs the node may call: `server/tool`, or `server/*` for all tools of a server; max. 50.",
			),
		config: z
			.record(z.string(), z.unknown())
			.optional()
			.describe("Type-specific settings; see the node type's settings table."),
		classifierSchema: z
			.object({
				schema: z
					.record(z.string(), z.unknown())
					.describe(
						"JSON Schema of the structured classification the model must return.",
					),
				classKey: z
					.string()
					.min(1)
					.describe(
						"Schema field whose value becomes `classLabel` for routing.",
					),
			})
			.optional()
			.describe("Required for `classifier` nodes."),
		systemPrompt: z
			.string()
			.max(65536)
			.optional()
			.describe(
				"System prompt; may include prompt files (`#[[file:prompts/x.md]]`) and runtime placeholders (`{{context.*}}`, `{{now.*}}`, …).",
			),
		overrides: z
			.array(
				z
					.object({
						whenClass: z
							.string()
							.min(1)
							.optional()
							.describe("Matches when `classLabel` equals this value."),
						whenClaim: z
							.string()
							.min(1)
							.max(1024)
							.optional()
							.describe("Condition expression over the caller's token claims."),
						whenParam: z
							.string()
							.min(1)
							.max(1024)
							.optional()
							.describe("Condition expression over the request parameters."),
						whenPlan: z
							.string()
							.min(1)
							.optional()
							.describe("Matches the tenant plan."),
						whenGroup: z
							.string()
							.min(1)
							.optional()
							.describe("Matches when the caller is in this group."),
						whenLanguage: z
							.string()
							.min(1)
							.optional()
							.describe("Matches the request language."),
						llm: LlmConfigSchema.optional(),
						tools: z
							.array(z.string().max(128))
							.max(50)
							.optional()
							.describe("Replaces the node's tools."),
						systemPrompt: z
							.string()
							.max(65536)
							.optional()
							.describe("Replaces the node's system prompt."),
					})
					.refine(
						(o) =>
							o.whenClass !== undefined ||
							o.whenClaim !== undefined ||
							o.whenParam !== undefined ||
							o.whenPlan !== undefined ||
							o.whenGroup !== undefined ||
							o.whenLanguage !== undefined,
						{
							message:
								"each override must declare at least one 'when…' condition",
						},
					)
					.refine(
						(o) =>
							o.llm !== undefined ||
							o.tools !== undefined ||
							o.systemPrompt !== undefined,
						{
							message:
								"each override must set at least one of llm, tools, or systemPrompt",
						},
					),
			)
			.max(20)
			.optional()
			.describe(
				"Up to 20 variants of llm/tools/systemPrompt; all `when…` conditions of an entry must match, the first matching entry wins.",
			),
		parallelNodes: z
			.array(
				z.union([
					z.string().min(1),
					z.object({
						node: z.string().min(1).describe("Child node id."),
						condition: z
							.string()
							.max(1024)
							.optional()
							.describe(
								"Condition expression; the child runs only when it is true.",
							),
					}),
				]),
			)
			.max(20)
			.optional()
			.describe(
				"Children of a `parallel` node: node ids, or `{ node, condition }` to run a child conditionally; max. 20.",
			),
	})
	.superRefine((node, ctx) => {
		if (RESERVED_NODE_IDS.has(node.id)) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["id"],
				message:
					`node id "${node.id}" is reserved: it collides with a graph state channel, ` +
					"and LangGraph refuses to compile such a graph. Rename the node.",
			});
		}
		const registration = defaultNodeHandlerRegistry.get(node.type);
		if (!BUILTIN_NODE_TYPES.has(node.type) && registration === undefined) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["type"],
				message: `unknown node type "${node.type}" (no built-in and no registered plugin handler)`,
			});
			return;
		}
		// `config.errorStrategy` is cross-cutting (it applies to every node type, so
		// it lives here rather than in any one type's config schema). Validated
		// explicitly because an unrecognised value silently resolves to the
		// "fail-fast" default — a flow that meant `continue` would keep aborting the
		// whole run and nothing would say why.
		const rawStrategy = (node.config as Record<string, unknown> | undefined)
			?.errorStrategy;
		if (rawStrategy !== undefined) {
			if (
				rawStrategy !== "continue" &&
				rawStrategy !== "fail-fast" &&
				rawStrategy !== "fallback"
			) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["config", "errorStrategy"],
					message: `invalid errorStrategy "${String(rawStrategy)}" (expected "continue", "fail-fast" or "fallback")`,
				});
			} else if (rawStrategy === "fallback") {
				const fallbackId = (node.config as Record<string, unknown>)
					.fallbackNodeId;
				if (fallbackId !== undefined && typeof fallbackId !== "string") {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["config", "fallbackNodeId"],
						message: "fallbackNodeId must be a string (a node id in this flow)",
					});
				}
			}
		}
		// `config.requiresApproval` is cross-cutting too (ADR 0060): the classic
		// string form and the per-tool rule form `{ tool, approval }` are both
		// valid, everything else is a typo that would silently gate nothing —
		// the node would run its consequential tool unapproved. Validated
		// against the shared schema so the parser and the gate never disagree.
		const rawRequiresApproval = (node.config as Record<string, unknown> | undefined)
			?.requiresApproval;
		if (rawRequiresApproval !== undefined) {
			if (!Array.isArray(rawRequiresApproval)) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					path: ["config", "requiresApproval"],
					message:
						'requiresApproval must be an array of tool patterns ("tool") or rules ({ tool, approval: { approvers } })',
				});
			} else {
				rawRequiresApproval.forEach((entry, i) => {
					const parsed = NodeApprovalEntrySchema.safeParse(entry);
					if (parsed.success) return;
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["config", "requiresApproval", i],
						message:
							'invalid requiresApproval entry (expected "tool" or { tool, approval: { approvers: "self" | "other" | { min: 2..5 }, scope? } } )',
					});
				});
			}
		}

		if (
			node.type === "llm" &&
			(node.config as Record<string, unknown> | undefined)
				?.finalAnswerContract !== undefined &&
			(node.tools?.length ?? 0) > 0
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["config", "finalAnswerContract"],
				message: "finalAnswerContract requires a tool-less LLM node",
			});
		}

		// Quarantined extraction (ADR-0047 §5): a node that may only hand on a
		// shape must not be able to act at all — no tools. The check fires
		// only for flows that set the field, so existing flows keep
		// validating (the field itself is new, hence new flows only).
		if (
			node.type !== "llm" &&
			(node.config as Record<string, unknown> | undefined)?.quarantine !==
				undefined
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["config", "quarantine"],
				message: "config.quarantine is only valid on an llm node",
			});
		}
		if (
			node.type === "llm" &&
			(node.config as Record<string, unknown> | undefined)?.quarantine !==
				undefined &&
			(node.tools?.length ?? 0) > 0
		) {
			ctx.addIssue({
				code: z.ZodIssueCode.custom,
				path: ["config", "quarantine"],
				message: "config.quarantine requires a tool-less LLM node",
			});
		}

		if (node.type === "plan") {
			// The program's author must know every tool by name, and so must the
			// reader of the flow.
			for (const [path, tools] of [
				["tools", node.tools ?? []] as const,
				...(node.overrides ?? []).flatMap((o) =>
					o.tools !== undefined ? [["overrides", o.tools] as const] : [],
				),
			]) {
				if (tools.length === 0 || tools.some((t) => t.includes("*"))) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: [path],
						message: "a plan node needs a list of tools without wildcards",
					});
				}
			}
			// These get filled in with what earlier nodes read.
			for (const prompt of [
				node.systemPrompt,
				...(node.overrides ?? []).map((o) => o.systemPrompt),
			]) {
				if (prompt !== undefined && /\{\{(?!\s*vars\.)/.test(prompt)) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["systemPrompt"],
						message:
							"the prompt of a plan node may only use {{vars.…}} placeholders: it must not depend on data the run has read",
					});
				}
			}
		}

		const configSchema =
			registration?.configSchema ?? BUILTIN_CONFIG_SCHEMAS[node.type];
		if (configSchema !== undefined) {
			const result = configSchema.safeParse(node.config ?? {});
			if (!result.success) {
				for (const issue of result.error.issues) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						path: ["config", ...issue.path],
						message: issue.message,
					});
				}
			}
		}
	}) as unknown as z.ZodType<FlowNode>;

/**
 * FlowEdge schema:
 * - id: optional string
 * - source: non-empty string
 * - target: non-empty string
 * - conditions: optional string max 1024 chars
 * - label: optional string
 */
export const FlowEdgeSchema: z.ZodType<FlowEdge> = z.object({
	id: z.string().optional().describe("Optional edge id."),
	source: z.string().min(1).describe("Id of the node the edge leaves."),
	target: z.string().min(1).describe("Id of the node the edge enters."),
	conditions: z
		.string()
		.max(1024)
		.optional()
		.describe(
			"Condition expression. Empty: the edge is always followed. The conditional edges leaving a node are checked in file order and the first that is true is taken; if none is, the run ends.",
		),
	label: z.string().optional().describe("Display label in the Studio."),
});

/**
 * FlowDefinition schema:
 * - id: non-empty string
 * - name: non-empty string
 * - nodes: 1–100 elements
 * - edges: 0–500 elements
 * - description: optional string
 * - metadata: optional record
 * - dataClasses: optional list of compliance data classifications this flow
 *   processes (see ADR-0009) — feeds the compliance-policy `dataRules` check.
 * - requiredScopes: optional OAuth/OIDC scopes required to discover and execute
 *   this flow; each entry is non-blank and all entries are required.
 * - recovery: optional crash-recovery policy for async execution (ADR-0023) —
 *   `retry` states whether re-running this flow from the beginning is safe,
 *   `maxAttempts` optionally lowers the per-flow ceiling.
 */
export const FlowDefinitionSchema: z.ZodType<FlowDefinition> = z.object({
	id: z
		.string()
		.min(1)
		.describe("Unique flow id; also the model name clients request."),
	name: z.string().min(1).describe("Display name."),
	description: z
		.string()
		.optional()
		.describe("What the flow does; shown in the Studio and model listing."),
	priority: z
		.number()
		.int()
		.min(0)
		.max(100)
		.optional()
		.describe(
			"Queue priority 0–100 under a concurrency cap (default 50); higher runs first.",
		),
	variables: z
		.record(z.string(), z.unknown())
		.optional()
		.describe(
			"Named values referenced as `{{vars.<name>}}` in nodes and edges; overridable per request. Values may reference other variables, constants, `FLOW_PUBLIC_*` env and calculations.",
		),
	pricing: z
		.record(
			z.string(),
			z.object({
				prompt: z.number().min(0),
				completion: z.number().min(0),
			}),
		)
		.optional()
		.describe(
			"Prices per 1,000,000 prompt/completion tokens keyed by model; override the central prices of `model-shortcuts.yaml` for cost accounting.",
		),
	dataClasses: z
		.array(z.enum(DATA_CLASSES))
		.optional()
		.describe(
			"Data classes this flow processes; matched by the compliance policy's data rules.",
		),
	requiredScopes: z
		.array(
			z
				.string()
				.trim()
				.min(1)
				.max(256)
				.regex(/\S/u, "scope must contain a non-whitespace character"),
		)
		.max(100)
		.optional()
		.describe(
			"OAuth/OIDC scopes a caller needs to discover and run this flow; all are required.",
		),
	recovery: z
		.object({
			retry: z.boolean(),
			// Upper bound matches JOB_RECOVERY_MAX_ATTEMPTS's own ceiling; the
			// effective value is additionally clamped to the global setting at
			// dispatch time, so a flow can never exceed what the operator allows.
			maxAttempts: z.number().int().min(1).max(10).optional(),
		})
		.optional()
		.describe(
			"Crash recovery of async runs: `retry` states whether re-running from the start is safe; `maxAttempts` (1–10) lowers the global ceiling.",
		),
	budgets: z
		.object({
			maxTokens: z
				.number()
				.int()
				.min(1)
				.max(50_000_000)
				.optional()
				.describe(
					"Maximum total tokens (prompt + completion of all LLM calls) for one execution of the flow.",
				),
			maxToolCalls: z
				.number()
				.int()
				.min(1)
				.max(10_000)
				.optional()
				.describe(
					"Maximum total MCP/tool calls for one execution of the flow.",
				),
			maxWallMs: z
				.number()
				.int()
				.min(1)
				.max(86_400_000)
				.optional()
				.describe(
					"Maximum wall-clock time in milliseconds since the execution started.",
				),
		})
		.optional()
		.describe(
			"Per-execution budgets: once a limit is reached the execution stops before the next model or tool call and finishes with `finishReason: budget_exceeded`.",
		),
	slo: z
		.object({
			window: z
				.number()
				.int()
				.min(10)
				.max(1000)
				.optional()
				.describe(
					"Number of recent executions to evaluate over, per replica (default 50).",
				),
			p50LatencyMs: z
				.number()
				.int()
				.min(1)
				.optional()
				.describe(
					"Upper bound for the median (p50) end-to-end execution latency in milliseconds.",
				),
			p95LatencyMs: z
				.number()
				.int()
				.min(1)
				.optional()
				.describe(
					"Upper bound for the 95th-percentile end-to-end execution latency in milliseconds.",
				),
			maxTokensP50: z
				.number()
				.int()
				.min(1)
				.optional()
				.describe(
					"Upper bound for the median (p50) total tokens of an execution.",
				),
			maxErrorRate: z
				.number()
				.min(0)
				.max(1)
				.optional()
				.describe(
					"Upper bound for the share of errored executions in the window (0–1).",
				),
		})
		.superRefine((slo, ctx) => {
			// An empty objectives block would silently evaluate nothing — require
			// at least one concrete objective so `slo:` always states a goal.
			if (
				slo.p50LatencyMs === undefined &&
				slo.p95LatencyMs === undefined &&
				slo.maxTokensP50 === undefined &&
				slo.maxErrorRate === undefined
			) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: "slo needs at least one objective",
				});
			}
		})
		.optional()
		.describe(
			"Service objectives for this flow. The Runtime evaluates them over the last `window` executions per replica; breaches show in GET /monitoring/flow-health and as aiperator_flow_slo_breach_total.",
		),
	topicGuard: z
		.object({
			allow: z
				.array(z.string().trim().min(1).max(500))
				.min(1)
				.max(200)
				.optional(),
			deny: z
				.array(z.string().trim().min(1).max(500))
				.min(1)
				.max(200)
				.optional(),
			threshold: z.number().gt(0).max(1).optional(),
			onViolation: z.enum(["refuse", "flag"]).optional(),
			refuseMessage: z.string().trim().min(1).max(2000).optional(),
		})
		.superRefine((guard, ctx) => {
			// An empty guard would embed the message against nothing and deny
			// every request with an allow list — require at least one example.
			if (
				guard.allow === undefined &&
				guard.deny === undefined
			) {
				ctx.addIssue({
					code: z.ZodIssueCode.custom,
					message: "topicGuard needs at least one example in allow or deny",
				});
			}
		})
		.optional()
		.describe(
			"Embedding-based topic guard: the latest user message is compared to the example sentences by cosine similarity. A deny match — or, with a non-empty allow list, no match at or above `threshold` (default 0.7) — is a violation: `refuse` (default) answers with `refuseMessage` before any node runs, `flag` records it and continues. Needs EMBEDDING_MODEL; without it or on embedding failure the guard fails open. Absent: no embedding call.",
		),
	nodes: z
		.array(FlowNodeSchema)
		.min(1)
		.max(100)
		.describe(
			"The steps; 1–100. In a flow file optional when `metadata.$include` merges them in from sub-flows.",
		),
	edges: z
		.array(FlowEdgeSchema)
		.min(0)
		.max(500)
		.describe(
			"Connections between nodes; 0–500. The run starts at the first node; a node without an outgoing edge ends it. In a flow file optional when `metadata.$include` merges them in.",
		),
	nodeDefaults: z
		.record(z.string(), z.record(z.string(), z.unknown()))
		.optional()
		.describe(
			"Defaults per node type: `{ <type>: <partial node> }` (for example `llm: { llm: { shortcut: fast }, tools: [...] }`). Every node of that type starts from the defaults and its own fields win: objects merge recursively, arrays and scalars replace, `null` drops the default key. The partial node must not set `id` or `type`. Applies to nodes merged in from sub-flows too. Expanded at load; the runtime definition carries the effective nodes.",
		),
	metadata: z
		.record(z.string(), z.unknown())
		.optional()
		.describe(
			"Free-form. Known keys: `version` (appears as flow_version in debug traces, next to flow_digest, a hash of the executed definition, and subflow_versions), `ui` (Studio layout), `$include.subflows` (sub-flow files) with optional `$include.patches` (`{ <nodeId>: <partial node> }`, deep-merged into the included node: objects merge, arrays replace, `null` deletes a key; an unknown node id is a load error), `hidden` (true = omit from GET /v1/models; the flow stays loadable and dispatchable).",
		),
});

// ---------------------------------------------------------------------------
// Semantic Validation Helpers
// ---------------------------------------------------------------------------

/**
 * Checks for duplicate node IDs within a flow definition.
 * Returns the first duplicate ID found, or null if none.
 */
function findDuplicateNodeId(nodes: FlowNode[]): string | null {
	const seen = new Set<string>();
	for (const node of nodes) {
		if (seen.has(node.id)) {
			return node.id;
		}
		seen.add(node.id);
	}
	return null;
}

/**
 * Checks that all edge source/target IDs reference valid node IDs.
 * Returns the first unknown ID reference found, or null if all are valid.
 */
function findUnknownEdgeReference(
	edges: FlowEdge[],
	nodeIds: Set<string>,
): { edgeIndex: number; unknownId: string } | null {
	for (let i = 0; i < edges.length; i++) {
		const edge: FlowEdge | undefined = edges[i];
		if (edge === undefined) continue;
		if (!nodeIds.has(edge.source)) {
			return { edgeIndex: i, unknownId: edge.source };
		}
		if (!nodeIds.has(edge.target)) {
			return { edgeIndex: i, unknownId: edge.target };
		}
	}
	return null;
}

/**
 * Validates a conditions string (basic non-empty check).
 * Returns the index of the first invalid edge, or null if all valid.
 */
function findInvalidConditions(
	edges: FlowEdge[],
): { edgeIndex: number; conditions: string } | null {
	for (let i = 0; i < edges.length; i++) {
		const edge: FlowEdge | undefined = edges[i];
		if (edge === undefined) continue;
		if (edge.conditions !== undefined && edge.conditions.trim().length === 0) {
			return { edgeIndex: i, conditions: edge.conditions };
		}
	}
	return null;
}

/**
 * Checks that nothing with tools can run after a `plan` node (ADR 0058): it
 * would read what the plan's tools returned and could act on it.
 * Returns what is wrong, or null.
 */
function findToolsAfterPlan(flow: FlowDefinition): string | null {
	const plans = new Set(
		flow.nodes.filter((n) => n.type === "plan").map((n) => n.id),
	);
	if (plans.size === 0) return null;
	const strings = (v: unknown): string[] =>
		Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : [];
	const children = (n: FlowNode): string[] =>
		(n.parallelNodes ?? []).map((c) => (typeof c === "string" ? c : c.node));
	const workers = (n: FlowNode): string[] =>
		n.type === "agent-harness" ? strings(n.config?.allowlist) : [];
	for (const n of flow.nodes) {
		const inner = [...children(n), ...workers(n)].find((id) => plans.has(id));
		if (inner !== undefined)
			return `Plan node "${inner}" cannot run inside "${n.id}": it has to be a step of its own`;
	}
	const byId = new Map(flow.nodes.map((n) => [n.id, n]));
	const next = (n: FlowNode): string[] => [
		...flow.edges.filter((e) => e.source === n.id).map((e) => e.target),
		...children(n),
		...(typeof n.config?.fallbackNodeId === "string"
			? [n.config.fallbackNodeId]
			: []),
	];
	const seen = new Set<string>();
	const queue = [...plans].flatMap((id) => {
		const n = byId.get(id);
		return n !== undefined ? next(n) : [];
	});
	for (let id = queue.pop(); id !== undefined; id = queue.pop()) {
		const n = byId.get(id);
		if (n === undefined || seen.has(id)) continue;
		seen.add(id);
		const codeMode = n.config?.codeMode as { enabled?: unknown } | undefined;
		if (
			n.type === "agent-harness" ||
			(n.type === "llm" &&
				((n.tools?.length ?? 0) > 0 ||
					n.overrides?.some((o) => (o.tools?.length ?? 0) > 0) === true ||
					codeMode?.enabled === true))
		)
			return `Node "${id}" runs after a plan node and has tools; only a node without tools may read what the plan's tools returned`;
		queue.push(...next(n));
	}
	return null;
}

// ---------------------------------------------------------------------------
// Main Validation Function
// ---------------------------------------------------------------------------

export type ValidationResult =
	| { success: true; data: FlowDefinition }
	| { success: false; error: ValidationError };

/**
 * Validates a raw unknown value as a FlowDefinition.
 *
 * Steps:
 * 1. Zod schema validation (structure + field constraints)
 * 2. Duplicate node ID check
 * 3. Edge source/target reference check (all IDs must exist in nodes)
 * 4. Conditions syntax validity (non-empty string check)
 *
 */
/**
 * Applies `nodeDefaults` to a copy of `raw` (the input is not mutated). Input
 * without them is returned as is.
 */
function expandNodeDefaults(
	raw: unknown,
): { ok: true; raw: unknown } | { ok: false; result: ValidationResult } {
	if (
		typeof raw !== "object" ||
		raw === null ||
		Array.isArray(raw) ||
		!(NODE_DEFAULTS_KEY in raw)
	) {
		return { ok: true, raw };
	}
	const clone = structuredClone(raw) as Record<string, unknown>;
	const problem = applyNodeDefaults(clone);
	if (problem !== undefined) {
		return {
			ok: false,
			result: {
				success: false,
				error: { reason: problem, details: { nodeDefaults: problem } },
			},
		};
	}
	return { ok: true, raw: clone };
}

export function validateFlowDefinition(raw: unknown): ValidationResult {
	// Step 0: `nodeDefaults` become part of the nodes (a no-op for a flow
	// without them, and after `validateFlowSource` has already expanded them).
	const expanded = expandNodeDefaults(raw);
	if (!expanded.ok) return expanded.result;
	raw = expanded.raw;
	// Step 1: Zod schema validation
	const zodResult = FlowDefinitionSchema.safeParse(raw);
	if (!zodResult.success) {
		return {
			success: false,
			error: {
				reason: "Schema validation failed",
				details: zodResult.error.flatten(),
				issues: describeSchemaIssues(zodResult.error.issues),
			},
		};
	}

	const flow = zodResult.data;

	// Step 2: Duplicate node ID check
	const duplicateId = findDuplicateNodeId(flow.nodes);
	if (duplicateId !== null) {
		return {
			success: false,
			error: {
				reason: `Duplicate node ID found: "${duplicateId}"`,
				details: { duplicateNodeId: duplicateId },
			},
		};
	}

	// Build node ID set for edge reference checks
	const nodeIds = new Set(flow.nodes.map((n) => n.id));

	// Step 3: Edge reference check
	const unknownRef = findUnknownEdgeReference(flow.edges, nodeIds);
	if (unknownRef !== null) {
		return {
			success: false,
			error: {
				reason: `Edge at index ${unknownRef.edgeIndex} references unknown node ID: "${unknownRef.unknownId}"`,
				details: {
					edgeIndex: unknownRef.edgeIndex,
					unknownNodeId: unknownRef.unknownId,
				},
			},
		};
	}

	// Step 4: Conditions syntax validity
	const invalidCond = findInvalidConditions(flow.edges);
	if (invalidCond !== null) {
		return {
			success: false,
			error: {
				reason: `Edge at index ${invalidCond.edgeIndex} has an empty conditions string`,
				details: {
					edgeIndex: invalidCond.edgeIndex,
					conditions: invalidCond.conditions,
				},
			},
		};
	}

	// Step 5: nothing with tools after a plan node
	const afterPlan = findToolsAfterPlan(flow);
	if (afterPlan !== null) {
		return {
			success: false,
			error: { reason: afterPlan, details: { plan: afterPlan } },
		};
	}

	return { success: true, data: flow };
}

/**
 * Validates a raw flow object that may contain `{{vars.<name>}}` references.
 *
 * Correctness is checked against the flow's *default* variable values. The
 * returned FlowDefinition keeps the placeholders intact when structurally
 * valid, so per-request `variables` overrides keep working.
 *
 * Model shortcuts must be expanded in BOTH forms: the placeholder-preserving
 * template would otherwise still carry `{ shortcut: ... }` without
 * provider/model, fail the LlmConfig schema, and silently fall back to the
 * fully baked defaults — killing every `{{vars.*}}` override
 * (fixed in 0.16.1). `expandShortcutsOnly` is the loader's shortcut-only
 * expansion (no variable resolution); without it — no shortcuts file, or the
 * facade's no-arg wrapper — the plain template form is used as before.
 */
export function validateFlowSource(
	raw: unknown,
	resolveRawFlowVariables: (
		raw: Record<string, unknown>,
		overrides: Record<string, unknown> | undefined,
		fileName: string,
	) => void,
	expandShortcutsOnly?: (
		raw: Record<string, unknown>,
		fileName: string,
	) => void,
): ValidationResult {
	if (typeof raw !== "object" || raw === null) {
		return validateFlowDefinition(raw);
	}

	// `nodeDefaults` first: variables and model shortcuts inside them must be
	// resolved on the nodes they land on.
	const withDefaults = expandNodeDefaults(raw);
	if (!withDefaults.ok) return withDefaults.result;
	raw = withDefaults.raw;

	// Validate against default variable values for full correctness checking.
	const defaultsClone = structuredClone(raw) as Record<string, unknown>;
	resolveRawFlowVariables(defaultsClone, undefined, "<validation>");
	const checked = validateFlowDefinition(defaultsClone);
	if (!checked.success) return checked;

	// Prefer registering the placeholder-preserving form so variables stay
	// overridable at execution time. Shortcuts are load-time-only
	// indirections and are expanded here too; variables stay placeholders.
	const templateClone = structuredClone(raw) as Record<string, unknown>;
	expandShortcutsOnly?.(templateClone, "<validation>");
	const template = validateFlowDefinition(templateClone);
	return template.success ? template : checked;
}
