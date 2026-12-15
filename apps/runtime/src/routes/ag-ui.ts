// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * AG-UI protocol endpoint — `POST /v1/ag-ui` (ADR 0072).
 *
 * The transport entry point for frontends that speak AG-UI (Agent–User
 * Interaction protocol, `docs.ag-ui.com`, 1.0 HTTP+SSE binding). It does not
 * run a pipeline of its own: the `RunAgentInput` is translated into a Chat
 * Completions request and handed to the chat router in-process, so guardrails,
 * routing (flows first, then `PROXY_MODELS`), authorization, compliance,
 * budgets, admission, the PII vault, metering, audit and decision receipts are
 * exactly the ones `/v1/chat/completions` applies. The chunk stream that comes
 * back is translated into the AG-UI event sequence by the pure adapter in
 * `streaming/ag-ui-adapter.ts`.
 *
 * Registered under `/v1/*`, so the standard auth, tenant isolation,
 * content-logging resolution and rate-limit middleware run first; the identity
 * they established is handed to the inner request unchanged (middleware reuse,
 * not duplication — ADR 0072, decision 1).
 *
 * A resume run (`resume: [{ interruptId, status, payload }]`, ADR 0072
 * decision 4) does NOT execute anything: the route looks the interrupt up on
 * the approval registry — scoped to the verified caller exactly like
 * `/v1/approvals/mine` — records the payload as an unverified hint, and
 * streams the approval's state until the approval API settles it. It never
 * calls `submitDecision`/`resolve`: an SSE body carries no verified identity,
 * so only the approval API (or a capability link) decides, under the ADR 0060
 * quorum. Continuation chunks (the tool result, the final answer) stay on the
 * original run's stream — the resume stream observes and reports, it does not
 * take over the execution.
 *
 * Per the 1.0 binding: errors before the run starts are plain HTTP status
 * codes; once the stream is open, failures are `RUN_ERROR` events inside it.
 *
 * No `any` at module boundaries.
 */

import type { Context } from "hono";
import { Hono } from "hono";
import { stream } from "hono/streaming";
import type {
	ApprovalRegistry,
	PendingApproval,
	ResolvedApproval,
} from "../graph/approval-gate.js";
import {
	approvalRequesterOf,
	approvalSubjectFields,
	effectiveRuleOf,
} from "../graph/approval-gate.js";
import { approvalProgressBus } from "../graph/approval-progress-bus.js";
import { quorumSummary } from "../graph/approver-quorum.js";
import type { AuthContext } from "../middleware/auth.js";
import {
	API_KEY_IDENTITY_KEY,
	AUTH_PRINCIPAL_KEY,
	CONTENT_LOGGING_KEY,
	TOKEN_KEY,
	TRACE_CONTEXT_KEY,
} from "../middleware/auth.js";
import type { Logger } from "../observability/logger.js";
import { AgUiEventTranslator } from "../streaming/ag-ui-adapter.js";
import {
	AgUiRequestError,
	type AgUiResumeInputOut,
	type AgUiTranslatedInput,
	agUiErrorEnvelope,
	translateRunInput,
} from "./ag-ui/translate.js";
import { ownerKeyOf, ownsBySubject } from "./approvals-mine.js";

/** The request variables the inner chat request must see unchanged. */
type ForwardedVars = Partial<AuthContext["Variables"]>;

/** Response headers worth passing through to the AG-UI client. */
const FORWARDED_RESPONSE_HEADERS = [
	"x-execution-id",
	"x-atf-receipt",
	"x-ai-generated",
	"retry-after",
	"idempotent-replayed",
];

export interface AgUiRouterDeps {
	/**
	 * The approval registry behind the approval API. A resume run observes it
	 * (pending / resolved state, partial quorums) but never decides through
	 * it — decisions stay on the approval routes with verified identity
	 * (ADR 0072, decision 4). Absent ≡ resume runs refuse with 409.
	 */
	approvalGate?: ApprovalRegistry;
	/** Server log for the unverified-hint record (payload shape, not content). */
	logger?: Logger;
}

/** How long a resume stream keeps observing a pending approval, past the
 * gate's own auto-deny deadline. The gate fail-closes at `timeoutMs`; the
 * extra window covers a settle racing the poll. */
const RESUME_OBSERVE_SLACK_MS = 5_000;
/** Poll interval for settlement (progress arrives via the bus; the settle of
 * a single-approver approval fires no bus event, so polling is required). */
const RESUME_POLL_MS = 250;

/** One validated resume entry paired with the approval it refers to. */
interface ResumeTarget {
	entry: AgUiResumeInputOut["resume"][number];
	pending?: PendingApproval;
	resolved?: ResolvedApproval;
	/**
	 * The approval settled outside this caller's visibility (resolved-record
	 * cap, or a replica whose mirror did not carry the owner key). Reported
	 * as `unknown` — the state is not guessed.
	 */
	gone?: boolean;
}

/** Caller-scoped match of a settled approval (mirrors the pending match:
 * same bearer, or the same verified person under a refreshed token). A
 * resolved record without `ownerKey`/`requester` (a distributed mirror that
 * did not carry them) stays invisible — fail-closed. */
function resolvedOwnedBy(
	ctx: Context<AuthContext>,
	key: string,
	resolved: ResolvedApproval,
): boolean {
	if (resolved.ownerKey !== undefined && resolved.ownerKey === key) return true;
	const principal = ctx.get(AUTH_PRINCIPAL_KEY);
	const requesterSubject = resolved.requester?.subject;
	if (principal?.verified !== true || requesterSubject === undefined) {
		return false;
	}
	return (
		approvalSubjectFields(principal.claims, principal.tenantId)
			.approvalSubject === requesterSubject
	);
}

/** The operational approval state a resume stream reports (STATE_SNAPSHOT).
 * Mirrors what `/v1/approvals/mine` shows the owner — nothing more. */
function resumeSnapshot(targets: ResumeTarget[]): Record<string, unknown> {
	return {
		atf: {
			resume: targets.map((t) => {
				if (t.pending !== undefined) {
					const p = t.pending;
					const rule = effectiveRuleOf(p.rule, { approvers: "self" as const });
					const { needed, received } = quorumSummary(
						rule,
						approvalRequesterOf(p),
						p.decisions ?? [],
					);
					return {
						interrupt_id: p.id,
						status: "pending",
						tool: p.tool,
						args: p.args,
						requested_at: p.requestedAt,
						quorum: { needed, received },
					};
				}
				if (t.gone === true) {
					return {
						interrupt_id: t.entry.interruptId,
						status: "unknown",
					};
				}
				const r = t.resolved;
				return {
					interrupt_id: r?.id ?? t.entry.interruptId,
					status: r?.approved === true ? "approved" : "denied",
					...(r?.tool !== undefined ? { tool: r.tool } : {}),
					...(r?.requestedAt !== undefined
						? { requested_at: r.requestedAt }
						: {}),
					decided_at: r?.decidedAt ?? new Date().toISOString(),
					...(r?.timedOut === true ? { timed_out: true } : {}),
				};
			}),
		},
	};
}

/**
 * Builds the router. `chat` is the mounted chat router; it is invoked
 * in-process for every request, exactly like the Anthropic Messages layer
 * (ADR 0038) does. Resume runs bypass it entirely (ADR 0072, decision 4).
 */
export function createAgUiRouter(
	chat: Hono<AuthContext>,
	deps: AgUiRouterDeps = {},
): Hono<AuthContext> {
	const { approvalGate, logger } = deps;
	// Inner app: restores the outer request's verified identity, then lets the
	// chat router handle the translated request.
	const inner = new Hono<AuthContext & { Bindings: { vars: ForwardedVars } }>();
	inner.use("*", async (c, next) => {
		const vars = c.env.vars;
		if (vars[TOKEN_KEY] !== undefined) c.set(TOKEN_KEY, vars[TOKEN_KEY]);
		if (vars[AUTH_PRINCIPAL_KEY] !== undefined) {
			c.set(AUTH_PRINCIPAL_KEY, vars[AUTH_PRINCIPAL_KEY]);
		}
		if (vars[TRACE_CONTEXT_KEY] !== undefined) {
			c.set(TRACE_CONTEXT_KEY, vars[TRACE_CONTEXT_KEY]);
		}
		if (vars[API_KEY_IDENTITY_KEY] !== undefined) {
			c.set(API_KEY_IDENTITY_KEY, vars[API_KEY_IDENTITY_KEY]);
		}
		if (vars[CONTENT_LOGGING_KEY] !== undefined) {
			c.set(CONTENT_LOGGING_KEY, vars[CONTENT_LOGGING_KEY]);
		}
		await next();
	});
	inner.route("/", chat as unknown as Hono);

	const router = new Hono<AuthContext>();

	router.post("/v1/ag-ui", async (ctx) => {
		let body: unknown;
		try {
			body = await ctx.req.json();
		} catch {
			return ctx.json(
				agUiErrorEnvelope(400, "Request body must be valid JSON."),
				400,
			);
		}
		let translated: AgUiTranslatedInput;
		try {
			translated = translateRunInput(body);
		} catch (err) {
			if (err instanceof AgUiRequestError) {
				return ctx.json(agUiErrorEnvelope(400, err.message), 400);
			}
			throw err;
		}
		if (translated.ignored.length > 0) {
			ctx.header("X-ATF-Ignored-Fields", translated.ignored.join(", "));
		}
		if (translated.kind === "resume") {
			return resumeRun(ctx, translated, approvalGate, logger);
		}

		// Same headers as the client sent (identity headers, idempotency keys,
		// tracing), but a JSON body of the Chat Completions shape.
		const headers = new Headers(ctx.req.raw.headers);
		headers.delete("content-length");
		headers.set("content-type", "application/json");
		const url = new URL(ctx.req.url);
		url.pathname = "/v1/chat/completions";
		const innerRequest = new Request(url.toString(), {
			method: "POST",
			headers,
			body: JSON.stringify(translated.request),
			signal: ctx.req.raw.signal,
		});
		const vars: ForwardedVars = {
			[TOKEN_KEY]: ctx.get(TOKEN_KEY),
			[AUTH_PRINCIPAL_KEY]: ctx.get(AUTH_PRINCIPAL_KEY),
			[TRACE_CONTEXT_KEY]: ctx.get(TRACE_CONTEXT_KEY),
			[API_KEY_IDENTITY_KEY]: ctx.get(API_KEY_IDENTITY_KEY),
			[CONTENT_LOGGING_KEY]: ctx.get(CONTENT_LOGGING_KEY),
		};
		const response = await inner.fetch(innerRequest, { vars });

		for (const name of FORWARDED_RESPONSE_HEADERS) {
			const value = response.headers.get(name);
			if (value !== null) ctx.header(name, value);
		}

		// Pre-run refusals (auth, admission, budget, unknown flow, …) stay plain
		// HTTP status codes with the pipeline's own error body — the binding
		// forbids error events before a run starts, and rewording the pipeline's
		// answer would hide why the run never began.
		if (!response.ok) {
			const status = response.status;
			let errBody: unknown;
			try {
				errBody = await response.json();
			} catch {
				errBody = undefined;
			}
			return ctx.json(
				agUiErrorEnvelope(status, extractErrorMessage(errBody, status)),
				status as Parameters<typeof ctx.json>[1],
			);
		}

		const contentType = response.headers.get("content-type") ?? "";
		if (!contentType.includes("text/event-stream")) {
			// The translation always requests `stream: true`, so a JSON answer here
			// means the pipeline answered the run without a stream (e.g. an
			// idempotent replay of a finished run). There is no faithful AG-UI
			// rendering of that; refuse rather than fabricate events.
			return ctx.json(
				agUiErrorEnvelope(
					502,
					"The pipeline answered this run without a stream; replay it through /v1/chat/completions.",
				),
				502,
			);
		}

		// The run is accepted: from here on, every failure is an event, never a
		// status code (a 200 alone is not success — the terminal event decides).
		const upstream = response.body;
		ctx.header("Content-Type", "text/event-stream");
		ctx.header("Cache-Control", "no-cache");
		return stream(ctx, async (s) => {
			const translator = new AgUiEventTranslator(
				String(translated.request.metadata?.conversation_id ?? ""),
				String(translated.request.metadata?.message_id ?? ""),
			);
			if (upstream === null) {
				await s.write(
					translator.start() + translator.fail("No upstream stream."),
				);
				return;
			}
			const reader = upstream.getReader();
			const decoder = new TextDecoder();
			// A client that goes away cancels the inner stream, which aborts the
			// execution through the chat route's own disconnect handling.
			s.onAbort(() => {
				void reader.cancel().catch(() => {});
			});
			try {
				await s.write(translator.start());
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					const out = translator.push(decoder.decode(value, { stream: true }));
					if (out !== "") await s.write(out);
					// The 1.0 binding ends the body at the terminal event. Stop
					// reading there without cancelling the inner stream: an
					// approval interrupt stays pending on the approval API.
					if (translator.isFinished) break;
				}
				if (!translator.isFinished) {
					const tail = decoder.decode();
					if (tail !== "") {
						const out = translator.push(tail);
						if (out !== "") await s.write(out);
					}
					await s.write(translator.end());
				}
			} catch (err) {
				const message = err instanceof Error ? err.message : "Stream failed.";
				await s.write(translator.fail(message, "stream_error")).catch(() => {});
			} finally {
				reader.releaseLock();
			}
		});
	});

	return router;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

/**
 * Handles a resume run (ADR 0072, decision 4). Refusals happen before the
 * stream opens (plain HTTP status, per the binding); once open, the stream
 * reports the approval's state until the approval API settles it — and never
 * decides anything itself.
 */
async function resumeRun(
	ctx: Context<AuthContext>,
	input: AgUiResumeInputOut,
	approvalGate: ApprovalRegistry | undefined,
	logger: Logger | undefined,
): Promise<Response> {
	// Pre-run refusals stay plain HTTP status codes (1.0 binding).
	if (approvalGate === undefined) {
		return ctx.json(
			agUiErrorEnvelope(
				409,
				"Resume runs need the approval gate; it is disabled on this server.",
			),
			409,
		);
	}
	const key = ownerKeyOf(ctx.get(TOKEN_KEY));
	if (key === undefined) {
		return ctx.json(agUiErrorEnvelope(401, "unauthenticated"), 401);
	}
	const pendingAll = await approvalGate.listPending();
	const targets: ResumeTarget[] = [];
	for (const entry of input.resume) {
		// Caller-scoped exactly like /v1/approvals/mine: same bearer, or the
		// same verified person under a refreshed token.
		const pending = pendingAll.find(
			(p) =>
				p.id === entry.interruptId &&
				(p.ownerKey === key || ownsBySubject(ctx, p)),
		);
		if (pending !== undefined) {
			targets.push({ entry, pending });
			continue;
		}
		const resolved = await approvalGate.getResolved(entry.interruptId);
		if (resolved !== undefined && resolvedOwnedBy(ctx, key, resolved)) {
			targets.push({ entry, resolved });
			continue;
		}
		// Unknown id or another caller's approval: one indistinguishable 404,
		// so the resume path cannot probe for approvals it does not own.
		return ctx.json(agUiErrorEnvelope(404, "not found"), 404);
	}

	// The resume payload is an UNVERIFIED hint (ADR 0072 decision 4): it is
	// recorded next to the trace id in the server log and never forwarded to
	// the gate. Only its shape is logged — a resume body must not smuggle
	// prompt or document content into logs the content-logging mode governs.
	for (const target of targets) {
		logger?.info("AG-UI resume hint recorded (unverified, decides nothing)", {
			traceId: ctx.get(TRACE_CONTEXT_KEY)?.traceId,
			threadId: input.threadId,
			runId: input.runId,
			interruptId: target.entry.interruptId,
			hintStatus: target.entry.status,
			hintPayloadKeys: isRecord(target.entry.payload)
				? Object.keys(target.entry.payload).sort()
				: typeof target.entry.payload,
			approvalState:
				target.pending !== undefined
					? "pending"
					: target.resolved?.approved === true
						? "approved"
						: "denied",
		});
	}

	ctx.header("Content-Type", "text/event-stream");
	ctx.header("Cache-Control", "no-cache");
	return stream(ctx, async (s) => {
		const translator = new AgUiEventTranslator(input.threadId, input.runId);
		// Progress events arrive synchronously from the VOTING request (a
		// different request than this stream) through the approval progress
		// bus. They are queued here so every write to this stream happens in
		// this loop's order — concurrent writers would interleave frames.
		const queue: string[] = [];
		let wake: (() => void) | undefined;
		const notify = (): void => {
			const w = wake;
			wake = undefined;
			w?.();
		};
		const unregisters: Array<() => void> = [];
		let timer: ReturnType<typeof setTimeout> | undefined;
		const drain = async (): Promise<void> => {
			while (queue.length > 0) {
				const event = queue.shift();
				if (event !== undefined) await s.write(event);
			}
		};
		try {
			await s.write(translator.start());
			// Observe partial quorums (ADR 0060 "1 of 2") on the still-pending
			// executions. The bus only fires for partial quorums; a single
			// approver settles without any event, hence the poll below.
			const executionIds = [
				...new Set(
					targets
						.filter((t) => t.pending !== undefined)
						.map((t) => (t.pending as PendingApproval).executionId),
				),
			];
			for (const executionId of executionIds) {
				unregisters.push(
					approvalProgressBus.register(executionId, (pending, summary) => {
						queue.push(
							translator.customEvent("atf:approval_progress", {
								id: pending.id,
								received: summary.received,
								needed: summary.needed,
							}),
						);
						notify();
					}),
				);
			}
			s.onAbort(() => {
				for (const unregister of unregisters) unregister();
				if (timer !== undefined) clearTimeout(timer);
			});
			// The gate fail-closes (auto-denies) at requestedAt + timeoutMs;
			// observing past that + slack only covers a settle racing the poll.
			const deadline =
				Date.now() + approvalGate.timeoutMs + RESUME_OBSERVE_SLACK_MS;
			for (;;) {
				const allSettled = await refreshTargets(
					approvalGate,
					ctx,
					key,
					targets,
				);
				await drain();
				await s.write(translator.stateSnapshot(resumeSnapshot(targets)));
				if (allSettled) break;
				if (Date.now() >= deadline) break;
				await new Promise<void>((resolve) => {
					wake = resolve;
					timer = setTimeout(resolve, RESUME_POLL_MS);
				});
				timer = undefined;
			}
			// The stream ends; a still-pending approval stays pending on the
			// approval API. Ending the observation never decides anything.
			await drain();
			await s.write(translator.finish());
		} catch (err) {
			const message =
				err instanceof Error ? err.message : "Resume stream failed.";
			await s.write(translator.fail(message, "resume_error")).catch(() => {});
		} finally {
			for (const unregister of unregisters) unregister();
			if (timer !== undefined) clearTimeout(timer);
		}
	});
}

/**
 * Re-reads every still-pending target: still pending (record refreshed in
 * place, so quorum counts update), settled (the retained resolved record
 * replaces it, still caller-scoped), or gone (a resolved record this caller
 * cannot see — reported as unknown, never guessed). Returns true when no
 * target is pending anymore.
 */
async function refreshTargets(
	approvalGate: ApprovalRegistry,
	ctx: Context<AuthContext>,
	key: string,
	targets: ResumeTarget[],
): Promise<boolean> {
	let allSettled = true;
	for (const target of targets) {
		if (target.pending === undefined) continue;
		const pending = (await approvalGate.listPending()).find(
			(p) => p.id === target.pending?.id,
		);
		if (pending !== undefined) {
			target.pending = pending;
			allSettled = false;
			continue;
		}
		target.pending = undefined;
		const resolved = await approvalGate.getResolved(target.entry.interruptId);
		if (resolved !== undefined && resolvedOwnedBy(ctx, key, resolved)) {
			target.resolved = resolved;
		} else {
			// Settled somewhere this caller cannot observe (cap eviction,
			// another replica without a mirrored owner). Honest unknown.
			target.gone = true;
		}
	}
	return allSettled;
}

/** Best-effort message extraction from the pipeline's error body. */
function extractErrorMessage(body: unknown, status: number): string {
	if (body !== null && typeof body === "object") {
		const record = body as Record<string, unknown>;
		const error =
			record.error !== null && typeof record.error === "object"
				? (record.error as Record<string, unknown>)
				: undefined;
		const message =
			typeof error?.message === "string"
				? error.message
				: typeof record.message === "string"
					? record.message
					: undefined;
		if (message !== undefined) return message;
	}
	return `Request failed with status ${status}.`;
}
