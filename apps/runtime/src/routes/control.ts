// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Control plane routes (`src/routes/control.ts`)
 *
 * Operator/reviewer endpoints for the three stateful features. They live in the
 * observability/operator plane under `/monitoring/*` and share the SAME token
 * gate as the rest of monitoring (`MONITORING_AUTH`), so the dashboard reaches
 * them with one auth model — never the per-end-user `/v1` JWT:
 *
 *   GET  /monitoring/approvals          — list currently-pending tool approvals
 *   POST /monitoring/approvals/:id      — approve/deny a pending tool call
 *   POST /monitoring/replay             — re-run a past execution (time-travel)
 *   GET  /monitoring/canary             — current canary rollout status
 *
 * Each route is only registered when its backing service is configured, so the
 * surface area exactly matches the enabled feature set.
 *
 * No `any` at module boundaries.
 */

import crypto from "node:crypto";
import { Hono } from "hono";
import type {
  ApprovalRegistry,
  PendingApproval,
  ResolvedApproval,
} from "../graph/approval-gate.js";
import {
  approvalOwnerKey,
  approvalRequesterOf,
  auditDecisionEvidence,
  effectiveRuleOf,
  isSelfApproval,
  type ApprovalSignature,
} from "../graph/approval-gate.js";
import { quorumSummary } from "../graph/approver-quorum.js";
import type { ApprovalRuleReport } from "../graph/approval-rule-scan.js";
import { ApprovalSignatureSchema } from "../security/approval-signature.js";
import type { ReplayService, ReplayOverrides } from "../graph/replay.js";
import {
  ReplayContentLoggingError,
  ReplayNotFoundError,
} from "../graph/replay.js";
import type { CanaryManager } from "../graph/canary.js";
import type { ChatMessage } from "../types/openai.js";
import {
  createOperatorAuthorizer,
  type OperatorAuthorizer,
} from "../middleware/operator-rbac.js";
import {
  checkApprovalLinkToken,
  readApprovalLinkExpiry,
  signApprovalConfirmToken,
  verifyApprovalConfirmToken,
  verifyApprovalLinkToken,
  type ApprovalLinkTokenStatus,
} from "../graph/approval-link.js";
import {
  approvalMessages,
  formatMessage,
  type ApprovalMessages,
} from "../graph/approval-messages.js";
import type { AuditLog } from "../observability/audit-log.js";
import {
  AUDIT_UNAVAILABLE_BODY,
  AUDIT_UNAVAILABLE_STATUS,
} from "../compliance/regulated-actions.js";

export interface ControlRouterDeps {
  approvalGate?: ApprovalRegistry;
  replayService?: ReplayService;
  canaryManager?: CanaryManager;
  /** Require a valid token (header or ?token=) — mirrors MONITORING_AUTH. */
  authRequired?: boolean;
  /** Operator RBAC authorizer (defaults to a back-compat one from authRequired). */
  operatorAuth?: OperatorAuthorizer;
  /**
   * HMAC secret used to verify per-approval capability tokens (`?token=`) that
   * the in-chat approval widget/links carry. Lets the end user's browser
   * authorize exactly the one approval it was shown — without holding an
   * operator credential — on an auth-gated monitoring plane. When unset,
   * capability tokens are ignored and only operator RBAC applies. Must match
   * the secret used to mint the links (see graph-engine `onApprovalRequired`).
   */
  approvalLinkSecret?: string;
  /** Optional audit log for recording approvals/replay actions. */
  auditLog?: AuditLog;
  /** Browser origins allowed to embed approval HTML; defaults to same-origin only. */
  approvalFrameAncestors?: readonly string[];
  /**
   * Two-step confirmation for `GET /monitoring/approvals/:id/decide`. Default
   * true: the first click renders a confirmation page and only the second,
   * signed click resolves the approval. Needed because chat and mail clients
   * fetch links automatically (previews, prefetchers, security scanners), and a
   * single state-changing GET would let such a fetch approve a consequential
   * tool call. The confirmation is an HMAC keyed with `approvalLinkSecret`,
   * or with a random per-process key when no secret is configured. Only an
   * explicit `false` restores the one-click behaviour.
   */
  approvalLinkConfirm?: boolean;
  /**
   * Language of every string rendered by the approval pages, matching the
   * language of the chat message that embeds them (`APPROVAL_MESSAGE_LOCALE`).
   * Unknown or unset values fall back to English.
   */
  approvalMessageLocale?: string;
  /**
   * Four-eyes separation (`APPROVAL_REQUIRE_DIFFERENT_APPROVER`). With it on,
   * an `approved` decision needs a verified operator identity: the open plane
   * (no RBAC) and the per-approval capability link — both of which reach the
   * browser of whoever triggered the execution and carry no verifiable
   * reviewer — may still deny (fail-closed) but no longer approve. Off
   * (default) keeps today's behaviour. The caller-scoped plane
   * (`/v1/approvals/mine`) blocks self-approval outright.
   */
  approvalRequireDifferentApprover?: boolean;
  /**
   * Live view of the effective approver rule per tool (ADR 0060 point 7,
   * WS05-T24): built from the loaded flows, the global gating list, the
   * tool-authorization rules and the tool inventory. A thunk because flows
   * reload at runtime — the report must reflect the current registry, not
   * the one at startup. When unset (no rule state wired), the endpoint
   * answers 501 instead of an empty report that would read as "no rules".
   */
  approvalRuleReport?: () => ApprovalRuleReport;
}

interface ResolveBody {
  approved?: boolean;
  reason?: string;
  by?: string;
  /** WebAuthn assertion, where approvals must be signed. */
  signature?: unknown;
}

interface ReplayBody {
  execution_id?: string;
  flow_id?: string;
  messages?: ChatMessage[];
  metadata?: Record<string, unknown>;
}

/** Bearer header or ?token= query — used as the replay run's identity token. */
function extractToken(
  authHeader: string | undefined,
  queryToken: string | undefined,
): string {
  if (authHeader !== undefined) {
    const m = /^Bearer\s+(\S.*)$/i.exec(authHeader.trim());
    if (m !== null) return (m[1] ?? "").trim();
  }
  return queryToken ?? "";
}

/** Escapes text for safe interpolation into HTML element content. */
function escapeHtml(s: string): string {
  return s
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

/** Shared HTML document shell for the approval iframe (no scripts — Open WebUI
 * sandboxes the frame without `allow-scripts`, so everything must work with
 * plain markup). `headExtra` injects extra `<head>` markup (e.g. a
 * `<meta http-equiv="refresh">` so a pending widget reloads itself when the
 * countdown ends — JS-free environments cannot reload on their own). */
function approvalShell(
  body: string,
  msg: ApprovalMessages,
  headExtra = "",
): string {
  return (
    `<!doctype html><html lang="${escapeHtml(msg.lang)}"><head><meta charset="utf-8">` +
    `<meta name="viewport" content="width=device-width,initial-scale=1">` +
    headExtra +
    `<style>` +
    `:root{color-scheme:light dark}` +
    `*{box-sizing:border-box}` +
    `body{font-family:system-ui,-apple-system,Segoe UI,Roboto,sans-serif;` +
    `margin:0;padding:12px;font-size:14px;line-height:1.4}` +
    `.tool{font-weight:600;margin-bottom:6px}` +
    `.message{margin:0 0 8px;white-space:pre-wrap}` +
    `.head{display:flex;align-items:flex-start;justify-content:space-between;gap:10px}` +
    `.head .tool{margin-bottom:6px}` +
    `code{background:rgba(127,127,127,.18);padding:1px 5px;border-radius:4px}` +
    `.args{color:#6b7280;font-size:12.5px;word-break:break-word;margin-bottom:10px}` +
    `.row{display:flex;gap:8px}` +
    `.btn{flex:1;display:block;text-align:center;text-decoration:none;` +
    `padding:9px 12px;border-radius:8px;border:1px solid transparent;` +
    `font-size:14px;font-weight:600;cursor:pointer}` +
    `.approve{background:#16a34a;color:#fff}` +
    `.deny{background:#dc2626;color:#fff}` +
    `.btn.done{cursor:default;opacity:.95}` +
    `.note{margin-top:8px;color:#6b7280;font-size:12px}` +
    `</style></head><body>${body}</body></html>`
  );
}

/**
 * Renders the first step of a two-click approval link: the question, the
 * confirmation link (which carries the signed `confirm` nonce) and a link back
 * to the widget. Script-free like the widget itself — the sandboxed iframe has
 * no `allow-scripts`, so the confirmation has to be an ordinary link.
 */
function renderApprovalConfirm(
  pending: PendingApproval | undefined,
  decision: "approved" | "denied",
  href: string,
  backHref: string,
  msg: ApprovalMessages,
): string {
  const verb = decision === "approved" ? msg.approve : msg.deny;
  const cls = decision === "approved" ? "approve" : "deny";
  const tool =
    pending?.tool.split("/").pop() ?? pending?.tool ?? msg.unnamedTool;
  // The template comes from the catalog and the tool name from the request:
  // escape the template first, then substitute an already-escaped tool name so
  // it keeps its <code> formatting.
  const question = formatMessage(
    escapeHtml(
      decision === "approved" ? msg.confirmApprove : msg.confirmDeny,
    ),
    { tool: `<code>${escapeHtml(tool)}</code>` },
  );
  return approvalShell(
    `<div class="tool">${question}</div>` +
      `<div class="note">${escapeHtml(msg.confirmExplanation)}</div>` +
      `<div class="row">` +
      `<a class="btn ${cls}" href="${escapeHtml(href)}" rel="nofollow">` +
      `${decision === "approved" ? "✅" : "🚫"} ${escapeHtml(verb)}</a>` +
      `<a class="btn" href="${escapeHtml(backHref)}" rel="nofollow">${escapeHtml(
        msg.back,
      )}</a>` +
      `</div>`,
    msg,
  );
}

/** Renders the final, single-button state (only the decision that was taken). */
function renderResolvedState(
  resolved: ResolvedApproval | undefined,
  msg: ApprovalMessages,
): string {
  if (resolved === undefined) {
    return approvalShell(
      `<div class="tool">⏳ ${escapeHtml(msg.approvalLabel)}</div>` +
        `<div class="note">${escapeHtml(msg.noLongerAvailable)}</div>`,
      msg,
    );
  }
  const cls = resolved.approved ? "approve" : "deny";
  const label = resolved.approved
    ? `✅ ${escapeHtml(msg.approved)}`
    : `🚫 ${escapeHtml(msg.denied)}`;
  const note =
    resolved.timedOut === true
      ? `<div class="note">${escapeHtml(msg.timedOut)}</div>`
      : resolved.by !== undefined
        ? `<div class="note">${escapeHtml(
            formatMessage(msg.resolvedBy, { by: resolved.by }),
          )}</div>`
        : "";
  return approvalShell(
    `<div class="row"><span class="btn ${cls} done">${label}</span></div>${note}`,
    msg,
  );
}

/**
 * Renders a script-free countdown — a draining ring plus the remaining whole
 * seconds — shown inside the approval iframe. Open WebUI sandboxes the frame
 * WITHOUT `allow-scripts`, so this is pure CSS: an SVG ring whose stroke drains
 * over `remainingMs`, and a number driven by an animated registered custom
 * property (`@property` + a CSS counter). Both reach zero exactly when the
 * gate's auto-deny fires.
 *
 * The remaining time is computed from `requestedAt` + `timeoutMs`, so the
 * animation stays accurate even when the widget is (re)loaded partway through
 * the window. The literal duration/step values are baked into a per-widget
 * `<style>` because CSS `steps()` does not accept custom properties.
 */
function renderCountdown(
  requestedAt: string,
  timeoutMs: number,
  msg: ApprovalMessages,
): string {
  const startedAt = Date.parse(requestedAt);
  const elapsed = Number.isFinite(startedAt) ? Date.now() - startedAt : 0;
  const remainingMs = Math.max(0, timeoutMs - elapsed);
  const remainingSec = Math.max(0, Math.ceil(remainingMs / 1000));
  const C = 100.531; // 2π·16 — the ring circumference for r=16
  // When (about to be) expired, render a static, fully-drained ring at 0.
  const animated = remainingMs > 0 && remainingSec > 0;
  const dur = `${remainingMs}ms`;
  const steps = Math.max(1, remainingSec);
  return (
    `<style>` +
    `@property --cd{syntax:"<integer>";inherits:false;initial-value:0}` +
    `.cd{position:relative;width:44px;height:44px;flex:0 0 auto}` +
    `.cd svg{width:44px;height:44px;transform:rotate(-90deg)}` +
    `.cd circle{fill:none;stroke-width:4}` +
    `.cd .trk{stroke:rgba(127,127,127,.25)}` +
    `.cd .prg{stroke:#dc2626;stroke-linecap:round;stroke-dasharray:${C};` +
    (animated
      ? `stroke-dashoffset:0;animation:cd-drain ${dur} linear forwards}`
      : `stroke-dashoffset:${C}}`) +
    (animated ? `@keyframes cd-drain{to{stroke-dashoffset:${C}}}` : "") +
    `.cd .num{position:absolute;inset:0;display:flex;align-items:center;` +
    `justify-content:center;font-size:13px;font-weight:700;` +
    `font-variant-numeric:tabular-nums;color:#dc2626;` +
    (animated
      ? `counter-reset:cd var(--cd);animation:cd-tick ${dur} steps(${steps}) forwards}`
      : `counter-reset:cd 0}`) +
    (animated ? `@keyframes cd-tick{from{--cd:${steps}}}` : "") +
    `.cd .num::after{content:counter(cd)}` +
    `</style>` +
    `<div class="cd" title="${escapeHtml(
      formatMessage(msg.countdownTitle, { seconds: String(remainingSec) }),
    )}" ` +
    `aria-label="${escapeHtml(
      formatMessage(msg.countdownAria, { seconds: String(remainingSec) }),
    )}">` +
    `<svg viewBox="0 0 44 44" aria-hidden="true">` +
    `<circle class="trk" cx="22" cy="22" r="16"></circle>` +
    `<circle class="prg" cx="22" cy="22" r="16"></circle></svg>` +
    `<span class="num"></span></div>`
  );
}

/**
 * Renders the self-contained HTML document loaded inside the in-chat approval
 * `<iframe>`. Open WebUI loads it in a sandboxed frame WITHOUT `allow-scripts`,
 * so the controls are plain `<a>` links — no JavaScript. Clicking a link
 * navigates the iframe's own browsing context (always allowed under sandbox)
 * to the decide endpoint, which resolves the approval and renders only the
 * chosen button. On a later reload the widget re-renders the final state from
 * the retained decision. While pending it also shows a CSS-only countdown (see
 * {@link renderCountdown}) that mirrors the gate's auto-deny timeout.
 */
function renderApprovalWidget(
  pending: PendingApproval | undefined,
  resolved: ResolvedApproval | undefined,
  timeoutMs: number,
  msg: ApprovalMessages,
  linkToken?: string,
  /** Multi-approver progress; rendered only when more than one vote is needed. */
  quorum?: { needed: number; received: number },
): string {
  // Already resolved (or resolved meanwhile): show only the chosen button.
  if (pending === undefined) return renderResolvedState(resolved, msg);

  const toolLabel = escapeHtml(pending.tool.split("/").pop() ?? pending.tool);
  const title = escapeHtml(
    pending.title ??
      `${msg.approvalRequired}: ${pending.tool.split("/").pop() ?? pending.tool}`,
  );
  const message = pending.message !== undefined
    ? `<div class="message">${escapeHtml(pending.message)}</div>`
    : "";
  const displayEntries = pending.fields !== undefined
    ? pending.fields.map((field) => [field.label, field.value] as const)
    : Object.entries(pending.args ?? {});
  const argSummary =
    displayEntries.length > 0
      ? displayEntries
          .map(
            ([label, value]) =>
              `<strong>${escapeHtml(label)}</strong>: ${escapeHtml(
                JSON.stringify(value),
              )}`,
          )
          .join(", ")
      : `<em>${escapeHtml(msg.noArguments)}</em>`;

  // The decide endpoint sits next to this one (…/:id/decide). A relative href
  // keeps the navigation on the backend origin that served the iframe document,
  // and a plain link targets the iframe itself — no new tab, no script needed.
  //
  // A relative href does NOT inherit the current URL's query string, so the
  // per-approval capability token that authorized loading this widget must be
  // carried forward explicitly onto the decide links — otherwise the click
  // would hit the operator-gated decide endpoint unauthenticated.
  const decideTokenQuery =
    linkToken !== undefined && linkToken !== ""
      ? `&token=${encodeURIComponent(linkToken)}`
      : "";
  //
  // The sandboxed frame cannot run JS, so when the auto-deny timeout fires the
  // widget cannot react on its own. A `<meta http-equiv="refresh">` makes it
  // reload itself just after the deadline; on that reload the pending record is
  // gone and {@link renderResolvedState} shows the "timed out / denied" state.
  const startedAt = Date.parse(pending.requestedAt);
  const elapsed = Number.isFinite(startedAt) ? Date.now() - startedAt : 0;
  const remainingSec = Math.max(0, Math.ceil((timeoutMs - elapsed) / 1000));
  // +1s buffer so the gate's server-side auto-deny has certainly fired before
  // the reload re-queries the (now resolved) state.
  const refreshMeta = `<meta http-equiv="refresh" content="${remainingSec + 1}">`;

  return approvalShell(
    `<div class="head">` +
      `<div class="tool">⏳ ${title} <code>${toolLabel}</code></div>` +
      renderCountdown(pending.requestedAt, timeoutMs, msg) +
      `</div>` +
      message +
      `<div class="args">${argSummary}</div>` +
      // Under a multi-approver rule the reviewer sees how many of the
      // required votes already counted — a single click no longer looks
      // final when it is only "1 of 2" (ADR 0060).
      (quorum !== undefined && quorum.needed > 1
        ? `<div class="note">${escapeHtml(
            formatMessage(msg.quorumProgress, {
              received: String(quorum.received),
              needed: String(quorum.needed),
            }),
          )}</div>`
        : "") +
      `<div class="row">` +
      `<a class="btn approve" href="decide?decision=approved${decideTokenQuery}" rel="nofollow">✅ ${escapeHtml(msg.approve)}</a>` +
      `<a class="btn deny" href="decide?decision=denied${decideTokenQuery}" rel="nofollow">🚫 ${escapeHtml(msg.deny)}</a>` +
      `</div>`,
    msg,
    refreshMeta,
  );
}

export function createControlRouter(deps: ControlRouterDeps): Hono {
  const router = new Hono();
  const { approvalGate, replayService, canaryManager, auditLog } = deps;
  const approvalFrameAncestors = [
    "'self'",
    ...(deps.approvalFrameAncestors ?? []),
  ];
  const approvalWidgetHeaders = (ctx: import("hono").Context): void => {
    ctx.header(
      "Content-Security-Policy",
      `frame-ancestors ${[...new Set(approvalFrameAncestors)].join(" ")};`,
    );
  };
  const authRequired = deps.authRequired ?? false;
  // One catalog for every approval page this router renders, matching the
  // language of the chat message that embeds them.
  const msg = approvalMessages(deps.approvalMessageLocale);
  const approvalLinkSecret = deps.approvalLinkSecret;
  // Two-step confirmation is on unless explicitly switched off. Its nonce is
  // signed with the link secret; a deployment without one (no capability
  // links, e.g. the open plane of a local stack) signs with a random
  // per-process key instead, so a prefetched `decide` URL is harmless there
  // too. A nonce from another replica then fails verification and the page
  // asks the reviewer to open the approval again — configure the shared
  // secret for multi-replica deployments.
  const approvalLinkConfirm = deps.approvalLinkConfirm ?? true;
  const approvalRequireDifferentApprover =
    deps.approvalRequireDifferentApprover ?? false;
  const confirmSecret =
    approvalLinkSecret ?? crypto.randomBytes(32).toString("base64url");
  const operatorAuth =
    deps.operatorAuth ?? createOperatorAuthorizer({ authRequired });

  /** Permission-aware guard: returns the actor when allowed, else null. */
  const guard = async (
    ctx: {
      req: {
        header: (k: string) => string | undefined;
        query: (k: string) => string | undefined;
      };
    },
    perm: Parameters<OperatorAuthorizer["authorize"]>[2],
  ): Promise<
    import("../middleware/operator-rbac.js").OperatorIdentity | null
  > => {
    const r = await operatorAuth.authorize(
      ctx.req.header("Authorization"),
      ctx.req.query("token"),
      perm,
    );
    return r.ok
      ? (r.actor ?? { name: "operator", role: "admin", via: "open" })
      : null;
  };

  /** Four-eyes: is the verified actor the person whose run opened the approval? */
  const isOwnRequest = (
    ctx: {
      req: {
        header: (k: string) => string | undefined;
        query: (k: string) => string | undefined;
      };
    },
    actor: import("../middleware/operator-rbac.js").OperatorIdentity,
    pending: PendingApproval | undefined,
  ): boolean => {
    const bearer =
      /^Bearer\s+(\S.*)$/i.exec(ctx.req.header("Authorization")?.trim() ?? "")?.[1] ??
      ctx.req.query("token");
    const bearerKey = approvalOwnerKey(
      bearer !== undefined ? { ssoToken: bearer.trim() } : {},
    );
    return isSelfApproval(pending, {
      ...(actor.subjects !== undefined ? { subjects: actor.subjects } : {}),
      ...(bearerKey !== undefined ? { bearerKey } : {}),
    });
  };

  const unauthorized = (ctx: import("hono").Context) =>
    ctx.json(
      {
        error: {
          message: "Unauthorized operator access.",
          type: "authentication_error",
        },
      },
      401,
    );

  /**
   * Authorizes an approval decision for `id` from a per-approval capability
   * token (`?token=`) minted for the in-chat widget/links. Returns true only
   * when a signing secret is configured AND the token is valid and bound to
   * this exact approval id. This lets the end user (whose browser cannot send
   * an operator bearer) act on the one approval they were shown, without any
   * broader operator access. Falls through to operator RBAC otherwise.
   */
  const approvalLinkAuthorized = (
    ctx: { req: { query: (k: string) => string | undefined } },
    id: string,
  ): boolean => {
    if (approvalLinkSecret === undefined) return false;
    return verifyApprovalLinkToken(
      ctx.req.query("token"),
      id,
      approvalLinkSecret,
    );
  };

  /**
   * Capability-token status for READ-ONLY rendering of one approval. An
   * expired token still proves which approval it was minted for, and that
   * approval has by then auto-denied, so its terminal state leaks nothing the
   * token holder was not already shown — while a 401 would leave the chat
   * widget dead for as long as the message is open. Never used to accept a
   * decision: that path keeps requiring {@link approvalLinkAuthorized}.
   */
  const approvalLinkStatus = (
    ctx: { req: { query: (k: string) => string | undefined } },
    id: string,
  ): ApprovalLinkTokenStatus => {
    if (approvalLinkSecret === undefined) return "invalid";
    return checkApprovalLinkToken(
      ctx.req.query("token"),
      id,
      approvalLinkSecret,
    );
  };

  // -------------------------------------------------------------------------
  // Approvals
  // -------------------------------------------------------------------------
  if (approvalGate !== undefined) {
    router.get("/monitoring/approvals", async (ctx) => {
      if (!(await guard(ctx, "monitoring:read"))) return unauthorized(ctx);
      // Every pending entry carries the rule it is decided under and the
      // current quorum progress, so the dashboard can show "1 of 2" instead
      // of implying a single click settles the request (ADR 0060).
      const serviceDefault =
        approvalGate.serviceDefaultRule ?? { approvers: "self" as const };
      return ctx.json({
        pending: (await approvalGate.listPending()).map((p) => {
          const rule = effectiveRuleOf(p.rule, serviceDefault);
          const { needed, received } = quorumSummary(
            rule,
            approvalRequesterOf(p),
            p.decisions ?? [],
          );
          return {
            ...p,
            required: { approvers: rule.approvers, scopes: rule.scopes },
            needed,
            received,
            ...(approvalGate.verifier !== undefined
              ? { signing: approvalGate.verifier.signing(p) }
              : {}),
          };
        }),
        resolved: await approvalGate.listResolved(),
      });
    });

    // GET /monitoring/approval-rules — the effective approver rule per tool
    // (ADR 0060 point 7, WS05-T24). Operators see which rule a tool call is
    // decided under and where every contributing declaration lives, before
    // any call reaches the gate. Read-only, monitoring scope.
    router.get("/monitoring/approval-rules", async (ctx) => {
      if (!(await guard(ctx, "monitoring:read"))) return unauthorized(ctx);
      if (deps.approvalRuleReport === undefined) {
        return ctx.json(
          {
            error: {
              message: "The approval rule report is not available.",
              type: "not_available_error",
            },
          },
          501,
        );
      }
      return ctx.json(deps.approvalRuleReport());
    });

    // GET /monitoring/approvals/:id/widget
    // Self-contained HTML widget embedded in the chat via an <iframe>. Renders
    // Approve/Deny link-buttons while pending; clicking navigates the iframe to
    // the decide endpoint (no script, no new window) which renders only the
    // chosen button. Re-renders the final state on reload.
    router.get("/monitoring/approvals/:id/widget", async (ctx) => {
      approvalWidgetHeaders(ctx);
      const id = ctx.req.param("id");
      // The widget is loaded by the end user's browser (an <iframe> in the
      // chat) which cannot send an operator bearer. Accept the per-approval
      // capability token bound to this id; otherwise require operator RBAC.
      //
      // Rendering is read-only, so an EXPIRED token still identifies the
      // approval it was minted for and is honoured here: the token expires
      // with the gate's auto-deny plus a grace, and a chat that stays open
      // must keep showing that outcome instead of turning into a 401. Deciding
      // (`decide`) never accepts an expired token.
      const linkStatus = approvalLinkStatus(ctx, id);
      if (linkStatus === "invalid") {
        const actor = await guard(ctx, "approvals:write");
        if (!actor) return unauthorized(ctx);
      }
      const pending = (await approvalGate.listPending()).find(
        (p) => p.id === id,
      );
      // Belt and braces: an expired capability never shows live request
      // details or working buttons, only the outcome. If the approval were
      // somehow still pending (clock skew, a replica that never ran the
      // timer), the neutral card is rendered instead.
      if (linkStatus === "expired" && pending !== undefined) {
        return ctx.html(renderResolvedState(undefined, msg));
      }
      const resolved =
        pending === undefined ? await approvalGate.getResolved(id) : undefined;
      const widgetRule = effectiveRuleOf(
        pending?.rule,
        approvalGate.serviceDefaultRule ?? { approvers: "self" as const },
      );
      const widgetQuorum =
        pending === undefined
          ? undefined
          : quorumSummary(
              widgetRule,
              approvalRequesterOf(pending),
              pending.decisions ?? [],
            );
      return ctx.html(
        renderApprovalWidget(
          pending,
          resolved,
          approvalGate.timeoutMs,
          msg,
          ctx.req.query("token"),
          widgetQuorum,
        ),
      );
    });

    // GET /monitoring/approvals/:id/decide?decision=approved|denied&by=name
    // Approve/deny link — designed for embedding in chat messages. No JSON
    // body required; decision comes from the query parameter. Renders the
    // shared approval shell so it looks identical to the widget (the iframe
    // navigates here on click). Shows only the chosen button. With
    // APPROVAL_LINK_CONFIRM (default) a link click first renders a
    // confirmation page and only the second click resolves.
    router.get("/monitoring/approvals/:id/decide", async (ctx) => {
      approvalWidgetHeaders(ctx);
      const id = ctx.req.param("id");
      // Authorize either via the per-approval capability token (the end user
      // clicking the in-chat widget/link, whose browser holds no operator
      // bearer) or via operator RBAC (the dashboard). The capability token is
      // scoped to this exact approval id and expires, so it grants no broader
      // access. A link-authorized actor is treated as the "open" reviewer so
      // the decision is attributed to the user who triggered the request.
      let actor:
        | import("../middleware/operator-rbac.js").OperatorIdentity
        | null;
      // True when the caller acts through the per-approval capability link
      // rather than an operator credential — the quorum rule treats such a
      // vote as link-scoped (it satisfies only `self`, ADR 0060).
      let viaCapabilityLink = false;
      if (approvalLinkAuthorized(ctx, id)) {
        actor = { name: "approval-link", role: "operator", via: "open" };
        viaCapabilityLink = true;
      } else {
        actor = await guard(ctx, "approvals:write");
        if (!actor) return unauthorized(ctx);
      }
      const decision = ctx.req.query("decision");
      if (decision !== "approved" && decision !== "denied") {
        return ctx.html(
          approvalShell(
            `<div class="tool">❌ ${escapeHtml(msg.invalidDecision)}</div>` +
              `<div class="note">${escapeHtml(msg.invalidDecisionNote)}</div>`,
            msg,
          ),
          400,
        );
      }
      const pending = (await approvalGate.listPending()).find(
        (p) => p.id === id,
      );
      // Four-eyes separation: approving requires a verified operator identity.
      // An actor with `via: "open"` is either the per-approval capability link
      // — minted for and shown in the chat of whoever triggered this execution
      // — or the unauthenticated open plane; neither proves a second
      // principal, so an approve is a self-approval by construction and is
      // rejected before the confirmation step. Denying stays allowed.
      if (
        approvalRequireDifferentApprover &&
        decision === "approved" &&
        (actor.via === "open" || isOwnRequest(ctx, actor, pending))
      ) {
        return ctx.html(
          approvalShell(
            `<div class="tool">🔒 ${escapeHtml(msg.selfApprovalBlocked)}</div>` +
              `<div class="note">${escapeHtml(msg.selfApprovalBlockedNote)}</div>`,
            msg,
          ),
          403,
        );
      }
      // A link carries no signature. Say so instead of failing later.
      if (approvalGate.verifier !== undefined && decision === "approved") {
        return ctx.html(
          approvalShell(
            `<div class="tool">🔒 ${escapeHtml(msg.signatureRequired)}</div>` +
              `<div class="note">${escapeHtml(msg.signatureRequiredNote)}</div>`,
            msg,
          ),
          403,
        );
      }
      // Two-step confirmation (default on whenever a secret exists). Every GET
      // caller goes through it, an authenticated operator too — the state
      // change should never hang off a URL a crawler can present. The Control
      // dashboard resolves through `POST /monitoring/approvals/:id`, which
      // stays a single step. First click renders the confirmation page with a
      // signed nonce, second click verifies it for THIS approval and decision.
      if (approvalLinkConfirm) {
        // Nothing left to confirm: show the outcome instead of asking a
        // question whose answer can no longer take effect.
        if (pending === undefined) {
          const prior = await approvalGate.getResolved(id);
          return ctx.html(renderResolvedState(prior, msg), prior ? 200 : 404);
        }
        const linkToken = ctx.req.query("token") ?? "";
        const confirm = ctx.req.query("confirm");
        // The confirmation is bound to the capability token's expiry, so it
        // cannot outlive the link it was minted from — not even when the same
        // approval id gets a freshly minted link later.
        const linkExpiresAtMs = readApprovalLinkExpiry(linkToken) ?? 0;
        if (confirm === undefined) {
          const nonce = signApprovalConfirmToken(
            id,
            decision,
            linkExpiresAtMs,
            confirmSecret,
          );
          // Relative hrefs, like the widget's own links: the Runtime may be
          // published under a path prefix (`APPROVAL_BASE_URL`), and a
          // root-absolute path would leave it.
          const tokenQuery =
            linkToken === ""
              ? ""
              : `&token=${encodeURIComponent(linkToken)}`;
          return ctx.html(
            renderApprovalConfirm(
              pending,
              decision,
              `decide?decision=${decision}${tokenQuery}&confirm=${encodeURIComponent(nonce)}`,
              `widget${linkToken === "" ? "" : `?token=${encodeURIComponent(linkToken)}`}`,
              msg,
            ),
          );
        }
        if (
          !verifyApprovalConfirmToken(
            confirm,
            id,
            decision,
            linkExpiresAtMs,
            confirmSecret,
          )
        ) {
          return ctx.html(
            approvalShell(
              `<div class="tool">❌ ${escapeHtml(msg.invalidConfirmation)}</div>` +
                `<div class="note">${escapeHtml(
                  msg.invalidConfirmationNote,
                )}</div>`,
              msg,
            ),
            400,
          );
        }
      }
      // Reviewer identity for the audit trail / widget. When the caller is an
      // AUTHENTICATED operator (`via` is "token"/"jwt"), the authenticated
      // identity is authoritative and `?by=` is ignored — otherwise a forged
      // query parameter would attribute the decision to someone else, exactly
      // the audit-falsification the POST handler already prevents. On the OPEN
      // plane (no RBAC / a link-scoped actor), where the reviewer is the end
      // user clicking their own in-chat widget, precedence is: an explicit
      // `?by=`, then the user who triggered the request, then the actor name.
      const by =
        actor.via === "open"
          ? (ctx.req.query("by") ?? pending?.requestedBy ?? actor.name)
          : actor.name;
      const approved = decision === "approved";
      // Admit the vote under the pending approval's effective rule (ADR 0060):
      // the quorum logic refuses ineligible identities (403), duplicate votes
      // (409) and reports a partial quorum as `recorded` — a deny settles
      // immediately (fail-closed), an approve needs every required approver.
      // A capability-link vote is marked as such: it satisfies only `self`.
      const outcome = await approvalGate.submitDecision(id, {
        approved,
        by,
        ...(actor.subjects !== undefined
          ? {
              ids: actor.subjects
                .map((s) => s.trim().toLowerCase())
                .filter((s) => s !== ""),
            }
          : {}),
        ...(actor.scopes !== undefined && actor.scopes.length > 0
          ? { scopes: [...actor.scopes] }
          : {}),
        ...(viaCapabilityLink ? { capabilityLink: true } : {}),
      });
      if (outcome.status === "rejected") {
        // A stricter rule than the link can satisfy is the case this plane
        // must explain in its own words: the reviewer has to sign in in
        // Control instead of clicking the one-click link.
        const signIn = outcome.code === "sign_in_required";
        return ctx.html(
          approvalShell(
            `<div class="tool">🔒 ${escapeHtml(
              signIn ? msg.signInRequired : msg.voteRejected,
            )}</div>` +
              `<div class="note">${escapeHtml(
                signIn ? msg.signInRequiredNote : outcome.message,
              )}</div>`,
            msg,
          ),
          outcome.httpStatus,
        );
      }
      if (outcome.status === "unknown") {
        // Already resolved (or expired): re-render the retained final state so
        // a double-click / reload still shows just the decision that was taken.
        const prior = await approvalGate.getResolved(id);
        return ctx.html(renderResolvedState(prior, msg), prior ? 200 : 404);
      }
      // Regulierte Aktion (Req 1.4): the decision is only presented as saved
      // once it is durably audited — otherwise 503 (never a success without a
      // trail). The approval itself is already consumed at this point and the
      // tool call proceeds accordingly, so the page must say that the decision
      // took effect and only the audit entry is missing — a retry would just
      // show the resolved state.
      if (auditLog !== undefined) {
        // Every decider with their time (ADR 0060 point 7): a settling vote
        // consumes the pending record, so the complete list comes from the
        // retained one; a partial quorum reads it back from the pending.
        const deciderEvidence =
          outcome.status === "settled"
            ? (await approvalGate.getResolved(id))?.decisions
            : (await approvalGate.listPending()).find((p) => p.id === id)
                ?.decisions;
        try {
          await auditLog.recordRequired({
            actor: by,
            role: actor.role,
            action: "approvals.resolve",
            target: id,
            details: {
              approved,
              via: "link",
              // The identity the request was actually authenticated as, kept
              // alongside (possibly different from) the reviewer name above.
              authenticatedAs: actor.name,
              // Evidence (ADR 0060 point 7): the rule this vote counted under
              // and the quorum state after it.
              ...(pending?.rule !== undefined
                ? { rule: pending.rule }
                : {}),
              ...(pending?.ruleSources !== undefined
                ? { ruleSources: pending.ruleSources }
                : {}),
              ...(deciderEvidence !== undefined
                ? { decisions: auditDecisionEvidence(deciderEvidence) }
                : {}),
              status: outcome.status,
              received: outcome.received,
              needed: outcome.needed,
            },
          });
        } catch {
          return ctx.html(
            approvalShell(
              `<div class="tool">⚠️ ${escapeHtml(
                formatMessage(msg.auditEntryMissing, {
                  decision: approved ? msg.approved : msg.denied,
                }),
              )}</div>` +
                `<div class="note">${escapeHtml(
                  msg.auditEntryMissingNote,
                )}</div>`,
              msg,
            ),
            AUDIT_UNAVAILABLE_STATUS,
          );
        }
      }
      // Partial quorum: the vote counts but the request stays pending and
      // denied until every required approver has decided (ADR 0060).
      if (outcome.status === "recorded") {
        return ctx.html(
          approvalShell(
            `<div class="tool">⏳ ${escapeHtml(msg.voteRecorded)}</div>` +
              `<div class="note">${escapeHtml(
                formatMessage(msg.voteRecordedNote, {
                  received: String(outcome.received),
                  needed: String(outcome.needed),
                }),
              )}</div>`,
            msg,
          ),
        );
      }
      return ctx.html(
        renderResolvedState(
          {
            id,
            approved,
            by,
            decidedAt: new Date().toISOString(),
          },
          msg,
        ),
      );
    });

    router.post("/monitoring/approvals/:id", async (ctx) => {
      const actor = await guard(ctx, "approvals:write");
      if (!actor) return unauthorized(ctx);
      const id = ctx.req.param("id");
      let body: ResolveBody;
      try {
        body = await ctx.req.json<ResolveBody>();
      } catch {
        return ctx.json(
          {
            error: {
              message: "Request body must be valid JSON.",
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
      if (typeof body.approved !== "boolean") {
        return ctx.json(
          {
            error: {
              message: "Field 'approved' (boolean) is required.",
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
      // Four-eyes separation: an approve needs a verified operator identity
      // (`via` token/jwt). On the open plane there is no verifiable reviewer,
      // so an approve there cannot be attributed to a principal other than
      // the one that triggered the execution and is rejected. Denying stays
      // allowed (fail-closed). See the GET decide route for the link plane.
      if (
        approvalRequireDifferentApprover &&
        body.approved &&
        (actor.via === "open" ||
          isOwnRequest(
            ctx,
            actor,
            (await approvalGate.listPending()).find((p) => p.id === id),
          ))
      ) {
        return ctx.json(
          {
            error: {
              message:
                "self-approval is disabled (APPROVAL_REQUIRE_DIFFERENT_APPROVER): " +
                "approving requires a verified operator other than the requester; denying stays allowed",
              type: "permission_error",
            },
          },
          403,
        );
      }
      const { verifier } = approvalGate;
      let signature: ApprovalSignature | undefined;
      // The verified key holder, when a security key decided the vote — used
      // as the voter's subject so the quorum sees the key owner, not the
      // (possibly spoofed) `by`/session name.
      let signatureSubject: string | undefined;
      if (verifier !== undefined && body.approved) {
        const forbidden = (message: string) =>
          ctx.json({ error: { message, type: "approval_signature_required" } }, 403);
        const parsed = ApprovalSignatureSchema.safeParse(body.signature);
        if (!parsed.success) {
          return forbidden("This approval needs a signature from an enrolled security key.");
        }
        const pending = (await approvalGate.listPending()).find((p) => p.id === id);
        if (pending !== undefined) {
          const check = verifier.verify(pending, parsed.data);
          if (!check.ok) return forbidden(`Approval not accepted: ${check.reason}.`);
          // A key proves its owner; the session must be the same person's,
          // and that person must not be the requester.
          const same = [actor.name, ...(actor.subjects ?? [])].some(
            (s) => s.toLowerCase() === check.subject.toLowerCase(),
          );
          if (actor.via !== "open" && !same) {
            return forbidden("The security key belongs to another operator.");
          }
          if (
            approvalRequireDifferentApprover &&
            isSelfApproval(pending, { subjects: [check.subject] })
          ) {
            return forbidden("The security key belongs to the requester.");
          }
          signatureSubject = check.subject;
        }
        signature = parsed.data;
      }
      // The rule this vote counts under lives on the pending record, which a
      // settling vote consumes — read it now so the audit entry can still name
      // it after the decision settles (ADR 0060 point 7).
      const pendingBefore = (await approvalGate.listPending()).find(
        (p) => p.id === id,
      );
      // Admit the vote under the pending approval's effective rule (ADR 0060):
      // the quorum logic refuses ineligible identities (403), duplicate votes
      // (409) and reports a partial quorum as `recorded` — a denial settles
      // immediately (fail-closed), an approval needs every required approver.
      // The verified identity travels with the vote: `ids`/`scopes` come only
      // from cryptographically verified claims (operator-rbac), never from the
      // request body. Where a security key decided, its verified subject is
      // the voter's subject — the key holder, not whatever `by` claimed.
      const outcome = await approvalGate.submitDecision(id, {
        approved: body.approved,
        ...(signature !== undefined ? { signature } : {}),
        ...(typeof body.reason === "string" ? { reason: body.reason } : {}),
        ...(signatureSubject !== undefined
          ? { subject: signatureSubject }
          : {}),
        ...(actor.subjects !== undefined
          ? {
              ids: actor.subjects
                .map((s) => s.trim().toLowerCase())
                .filter((s) => s !== ""),
            }
          : {}),
        ...(actor.scopes !== undefined && actor.scopes.length > 0
          ? { scopes: [...actor.scopes] }
          : {}),
        // With real RBAC the authenticated operator is authoritative; on the
        // open plane (no RBAC) honour a client-supplied `by`, else fall back to
        // the user who triggered the request (known from the pending record)
        // before the generic "anonymous" actor name.
        by:
          actor.via === "open"
            ? typeof body.by === "string"
              ? body.by
              : ((await approvalGate.listPending()).find((p) => p.id === id)
                  ?.requestedBy ?? actor.name)
            : actor.name,
      });
      if (outcome.status === "rejected") {
        return ctx.json(
          {
            error: {
              message: outcome.message,
              type: "permission_error",
              code: outcome.code,
            },
          },
          outcome.httpStatus,
        );
      }
      if (outcome.status === "unknown") {
        return ctx.json(
          {
            error: {
              message: `Approval '${id}' not found or already resolved.`,
              type: "not_found_error",
            },
          },
          404,
        );
      }
      // Regulierte Aktion (Req 1.4): durable audit before reporting the
      // decision as resolved.
      if (auditLog !== undefined) {
        // Every decider with their time (ADR 0060 point 7): a settling vote
        // consumes the pending record, so the complete list comes from the
        // retained one; a partial quorum reads it back from the pending.
        const deciderEvidence =
          outcome.status === "settled"
            ? (await approvalGate.getResolved(id))?.decisions
            : (await approvalGate.listPending()).find((p) => p.id === id)
                ?.decisions;
        try {
          await auditLog.recordRequired({
            actor: actor.name,
            role: actor.role,
            action: "approvals.resolve",
            target: id,
            details: {
              approved: body.approved,
              ...(body.reason !== undefined ? { reason: body.reason } : {}),
              ...(signature !== undefined ? { signature: { ...signature } } : {}),
              // Evidence (ADR 0060 point 7): the rule this vote counted under
              // and the quorum state after it. A settling vote consumes the
              // pending record, so the rule is read from `pendingBefore`.
              ...(pendingBefore?.rule !== undefined
                ? { rule: pendingBefore.rule }
                : {}),
              ...(pendingBefore?.ruleSources !== undefined
                ? { ruleSources: pendingBefore.ruleSources }
                : {}),
              ...(deciderEvidence !== undefined
                ? { decisions: auditDecisionEvidence(deciderEvidence) }
                : {}),
              status: outcome.status,
              received: outcome.received,
              needed: outcome.needed,
            },
          });
        } catch {
          return ctx.json(AUDIT_UNAVAILABLE_BODY, AUDIT_UNAVAILABLE_STATUS);
        }
      }
      return ctx.json({
        id,
        approved: outcome.status === "settled" ? outcome.approved : false,
        status: outcome.status === "settled" ? "resolved" : "recorded",
        received: outcome.received,
        needed: outcome.needed,
      });
    });
  }

  // -------------------------------------------------------------------------
  // Replay (time-travel)
  // -------------------------------------------------------------------------
  if (replayService !== undefined) {
    router.post("/monitoring/replay", async (ctx) => {
      const actor = await guard(ctx, "replay:write");
      if (!actor) return unauthorized(ctx);
      let body: ReplayBody;
      try {
        body = await ctx.req.json<ReplayBody>();
      } catch {
        return ctx.json(
          {
            error: {
              message: "Request body must be valid JSON.",
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
      if (!body.execution_id || body.execution_id.trim() === "") {
        return ctx.json(
          {
            error: {
              message: "Field 'execution_id' is required.",
              type: "invalid_request_error",
            },
          },
          400,
        );
      }
      // The replay run executes with the operator's token (passed via a reserved
      // metadata key the executor strips before building the request context —
      // it never lands in a snapshot).
      const token = extractToken(
        ctx.req.header("Authorization"),
        ctx.req.query("token"),
      );
      const overrides: ReplayOverrides = {
        ...(typeof body.flow_id === "string" ? { flowId: body.flow_id } : {}),
        ...(Array.isArray(body.messages) ? { messages: body.messages } : {}),
        metadata: { ...(body.metadata ?? {}), __token: token },
      };
      try {
        const result = await replayService.replay(body.execution_id, overrides);
        auditLog?.record({
          actor: actor.name,
          role: actor.role,
          action: "replay.run",
          target: body.execution_id,
          ...(typeof body.flow_id === "string"
            ? { details: { flowId: body.flow_id } }
            : {}),
        });
        return ctx.json(result);
      } catch (err) {
        if (err instanceof ReplayNotFoundError) {
          return ctx.json(
            { error: { message: err.message, type: "not_found_error" } },
            404,
          );
        }
        if (err instanceof ReplayContentLoggingError) {
          // T14.12: the tenant disabled content logging — the run exists,
          // its text was simply never stored. Clear hint instead of an
          // empty/confusing replay result.
          return ctx.json(
            {
              error: {
                message:
                  "This execution belongs to a tenant with content logging " +
                  "set to 'metadata-only': the prompt and response text were " +
                  "never stored, so it cannot be replayed.",
                type: "content_logging_metadata_only",
              },
            },
            409,
          );
        }
        const message = err instanceof Error ? err.message : String(err);
        return ctx.json({ error: { message, type: "execution_error" } }, 500);
      }
    });
  }

  // -------------------------------------------------------------------------
  // Canary status
  // -------------------------------------------------------------------------
  if (canaryManager !== undefined) {
    router.get("/monitoring/canary", async (ctx) => {
      if (!(await guard(ctx, "monitoring:read"))) return unauthorized(ctx);
      return ctx.json({ deployments: canaryManager.status() });
    });
  }

  return router;
}
