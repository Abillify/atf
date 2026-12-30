// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH
/**
 * `<atf-answer-seal>` — the verifiable-answer badge for any chat frontend.
 *
 *   <script type="module" src="/answer-seal.js"></script>
 *   <atf-answer-seal receipt-url="https://atf.example.com/v1/receipts/rcpt_…"
 *                    jwks-url="https://atf.example.com/.well-known/atf-receipt-jwks.json"></atf-answer-seal>
 *
 * The receipt id comes from the `X-ATF-Receipt` response header of the chat
 * call (or the AG-UI stream). Set `element.answerText` to the text the user
 * sees so the badge also proves the text itself; set `element.token` (or
 * `credentials="include"`) when the receipt route needs authentication.
 * Alternatively pass the documents directly: `element.receipt` and
 * `element.jwks`.
 *
 * Rendering uses only DOM APIs and an adopted stylesheet: no inline scripts,
 * no `style=` attributes, no `innerHTML` of server data, so the element runs
 * under a strict CSP. Labels follow `lang` (de, en; default en).
 */
import { type JwkEntry, type ReceiptDocument, type SealResult, verifyAnswerSeal } from "./verify.ts";

const LABELS = {
  en: {
    checking: "Checking answer…",
    verified: "Verified answer",
    mismatch: "Answer text differs from the signed record",
    invalid: "Not verified",
    unverifiable: "Cannot be verified",
    details: "Details",
    flow: "Flow",
    models: "Models",
    sources: "Sources",
    passages: "passages",
    pii: "Pseudonymised before the model",
    approvals: "Approvals",
    approved: "approved",
    denied: "denied",
    timedOut: "rejected on timeout",
    tools: "Tool calls",
    grounding: "Supported claims",
    signedAt: "Signed",
    none: "none",
    textChecked: "This exact text was produced by the recorded run.",
    textUnchecked: "Text not compared (no answer text given).",
  },
  de: {
    checking: "Antwort wird geprüft …",
    verified: "Geprüfte Antwort",
    mismatch: "Antworttext weicht vom signierten Nachweis ab",
    invalid: "Nicht bestätigt",
    unverifiable: "Nicht prüfbar",
    details: "Details",
    flow: "Flow",
    models: "Modelle",
    sources: "Quellen",
    passages: "Passagen",
    pii: "Vor dem Modell pseudonymisiert",
    approvals: "Freigaben",
    approved: "freigegeben",
    denied: "abgelehnt",
    timedOut: "wegen Zeitablauf abgelehnt",
    tools: "Tool-Aufrufe",
    grounding: "Belegte Aussagen",
    signedAt: "Signiert",
    none: "keine",
    textChecked: "Genau dieser Text stammt aus dem protokollierten Lauf.",
    textUnchecked: "Text nicht verglichen (kein Antworttext übergeben).",
  },
} as const;

type Labels = { readonly [K in keyof (typeof LABELS)["en"]]: string };

const CSS = `
:host { display: inline-block; font: 13px/1.4 system-ui, sans-serif; color: #1f2937; }
.badge { display: inline-flex; gap: 6px; align-items: center; padding: 2px 10px; border-radius: 999px;
  border: 1px solid #d1d5db; background: #f9fafb; cursor: pointer; }
.badge.ok { border-color: #10b981; background: #ecfdf5; color: #065f46; }
.badge.bad { border-color: #ef4444; background: #fef2f2; color: #991b1b; }
.badge.warn { border-color: #f59e0b; background: #fffbeb; color: #92400e; }
dl { margin: 8px 0 0; padding: 8px 12px; border: 1px solid #e5e7eb; border-radius: 8px; background: #fff;
  display: grid; grid-template-columns: max-content 1fr; gap: 4px 12px; }
dt { font-weight: 600; } dd { margin: 0; }
.note { grid-column: 1 / -1; color: #6b7280; }
[hidden] { display: none !important; }
`;

let sheet: CSSStyleSheet | undefined;
function styles(): CSSStyleSheet {
  if (sheet === undefined) {
    sheet = new CSSStyleSheet();
    sheet.replaceSync(CSS);
  }
  return sheet;
}

export class AtfAnswerSeal extends HTMLElement {
  static observedAttributes = ["receipt-url", "jwks-url", "lang"];
  /** Bearer token for the receipt route (never written to the DOM). */
  token: string | undefined;
  /** The answer text exactly as shown to the user. */
  answerText: string | undefined;
  receipt: ReceiptDocument | undefined;
  jwks: { keys: readonly JwkEntry[] } | undefined;
  /** Last verification result, also dispatched as the `atf-seal` event. */
  result: SealResult | undefined;
  private readonly root: ShadowRoot;
  private run = 0;

  constructor() {
    super();
    this.root = this.attachShadow({ mode: "open" });
    this.root.adoptedStyleSheets = [styles()];
  }

  connectedCallback(): void {
    void this.refresh();
  }

  attributeChangedCallback(): void {
    if (this.isConnected) void this.refresh();
  }

  private labels(): Labels {
    const lang = (this.getAttribute("lang") ?? this.closest("[lang]")?.getAttribute("lang") ?? "en").slice(0, 2);
    return lang === "de" ? LABELS.de : LABELS.en;
  }

  private async load<T>(url: string): Promise<T> {
    const headers: Record<string, string> = { accept: "application/json" };
    if (this.token !== undefined) headers.authorization = `Bearer ${this.token}`;
    const credentials = (this.getAttribute("credentials") as RequestCredentials | null) ?? "same-origin";
    const res = await fetch(url, { headers, credentials });
    if (!res.ok) throw new Error(`HTTP ${res.status} for ${new URL(url, location.href).pathname}`);
    return (await res.json()) as T;
  }

  /** Re-runs the verification (e.g. after setting `answerText`). */
  async refresh(): Promise<SealResult | undefined> {
    const run = ++this.run;
    const t = this.labels();
    this.render(t, undefined);
    let result: SealResult;
    try {
      const receiptUrl = this.getAttribute("receipt-url");
      const jwksUrl = this.getAttribute("jwks-url");
      const receipt = this.receipt ?? (receiptUrl !== null ? await this.load<ReceiptDocument>(receiptUrl) : undefined);
      const jwks = this.jwks ?? (jwksUrl !== null ? await this.load<{ keys: JwkEntry[] }>(jwksUrl) : undefined);
      if (receipt === undefined || jwks === undefined) {
        result = { verdict: "unverifiable", signatureValid: false, answerMatches: null, kid: null, error: "receipt-url and jwks-url are required" };
      } else {
        result = await verifyAnswerSeal({ receipt, jwks, ...(this.answerText !== undefined ? { answerText: this.answerText } : {}) });
      }
    } catch (err) {
      result = { verdict: "unverifiable", signatureValid: false, answerMatches: null, kid: null, error: err instanceof Error ? err.message : String(err) };
    }
    if (run !== this.run) return this.result;
    this.result = result;
    this.render(t, result);
    this.dispatchEvent(new CustomEvent("atf-seal", { detail: result, bubbles: true, composed: true }));
    return result;
  }

  private render(t: Labels, r: SealResult | undefined): void {
    const el = <K extends keyof HTMLElementTagNameMap>(tag: K, text?: string, cls?: string): HTMLElementTagNameMap[K] => {
      const node = document.createElement(tag);
      if (text !== undefined) node.textContent = text;
      if (cls !== undefined) node.className = cls;
      return node;
    };
    const badge = el("button", undefined, "badge");
    badge.type = "button";
    if (r === undefined) {
      badge.textContent = `⏳ ${t.checking}`;
      this.root.replaceChildren(badge);
      return;
    }
    const map = {
      verified: ["✔", t.verified, "ok"],
      "answer-mismatch": ["⚠", t.mismatch, "bad"],
      invalid: ["✖", t.invalid, "bad"],
      unverifiable: ["?", t.unverifiable, "warn"],
    } as const;
    const [icon, text, cls] = map[r.verdict];
    badge.classList.add(cls);
    badge.textContent = `${icon} ${text}`;
    badge.setAttribute("aria-expanded", "false");
    const details = el("dl");
    details.hidden = true;
    const row = (k: string, v: string): void => {
      details.append(el("dt", k), el("dd", v));
    };
    const s = r.summary;
    if (s !== undefined) {
      row(t.flow, `${s.flowId}${s.flowVersion !== null ? ` ${s.flowVersion}` : ""}`);
      row(t.models, s.models.join(", ") || t.none);
      row(
        t.sources,
        s.sources.length === 0 ? t.none : s.sources.map((src) => `${src.collection} (${src.chunkIds.length || src.retrieved} ${t.passages})`).join(", "),
      );
      const pii = Object.entries(s.piiByType).map(([k, v]) => `${k} ${v}`).join(", ");
      row(t.pii, s.piiTokenized === 0 ? t.none : `${s.piiTokenized}${pii !== "" ? ` (${pii})` : ""}`);
      row(
        t.approvals,
        s.approvals.length === 0
          ? t.none
          : s.approvals.map((a) => `${a.tool ?? "?"}: ${a.timedOut ? t.timedOut : a.approved ? t.approved : t.denied}`).join(", "),
      );
      row(t.tools, String(s.toolCalls));
      if (s.groundedRatio !== null) row(t.grounding, `${Math.round(s.groundedRatio * 100)} %`);
      row(t.signedAt, s.finishedAt);
      details.append(el("dd", r.answerMatches === true ? t.textChecked : r.answerMatches === null ? t.textUnchecked : t.mismatch, "note"));
    }
    if (r.error !== undefined) details.append(el("dd", r.error, "note"));
    badge.addEventListener("click", () => {
      details.hidden = !details.hidden;
      badge.setAttribute("aria-expanded", String(!details.hidden));
    });
    const wrap = el("div");
    wrap.append(badge, details);
    this.root.replaceChildren(wrap);
  }
}

export function defineAnswerSeal(name = "atf-answer-seal"): void {
  if (typeof customElements !== "undefined" && customElements.get(name) === undefined) {
    customElements.define(name, AtfAnswerSeal);
  }
}

defineAnswerSeal();
