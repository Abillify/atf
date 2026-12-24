// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Reversible PII tokenization vault (`src/graph/pii-vault.ts`)
 *
 * The output guardrail (`output-guardrails.ts`) can REDACT PII in model
 * output — a one-way `[REDACTED_EMAIL]` marker. That protects the end user
 * from seeing a leak, but it does nothing for the actual privacy problem:
 * the PII still went to the LLM provider in the prompt. A provider that logs
 * prompts, or a model that memorizes training-adjacent data, has already
 * seen the customer's email/IBAN/phone number.
 *
 * This module closes that gap by working at the OTHER boundary — the
 * request going OUT to the provider, not the response coming back:
 *
 *   1. Before a user's message is sent to any LLM, every PII span the
 *      detectors ({@link findPiiMatches}) find is replaced with a stable,
 *      meaningless placeholder token (e.g. `[[PII:a1b2c3d4]]`).
 *   2. The token → real value mapping is stored ENCRYPTED AT REST (reusing
 *      {@link SecretCipher}, the same AES-256-GCM primitive as BYOK keys),
 *      scoped to the single execution that created it.
 *   3. The LLM (and any provider/tool it calls) only ever sees the
 *      placeholder — never the real value.
 *   4. When the model's response streams back, every placeholder token is
 *      re-substituted with the real value BEFORE it reaches the end user —
 *      so from the human's point of view nothing changed; the PII is only
 *      hidden from the model and the network hop to the provider.
 *
 * This is strictly opt-in per flow/tenant (`PII_VAULT_ENABLED` or a flow-level
 * override) and orthogonal to the output guardrail — a deployment can run
 * both (vault at ingress, guardrail as a backstop on egress) or either alone.
 *
 * No `any` at module boundaries.
 */

import { linkNames, nameLinkNote, nameWords, type NamedPlaceholder } from "./pii-name-links.js";
import crypto from "node:crypto";
import type { Database } from "../db/database.js";
import type { SecretCipher } from "./secret-cipher.js";
import type { Logger } from "../observability/logger.js";
import { findPiiMatches, nerOnlyTypes, type PiiType } from "./output-guardrails.js";
import type { PiiDetectorResolver } from "./pii-detector.js";
import { PII_PLACEHOLDER_NOTE, type PiiPromptScope } from "./pii-prompt-scope.js";
import type { RequestContext } from "../types/monitoring.js";

/** Tenant of a run that carries none, as in the replay and execution stores. */
const DEFAULT_TENANT_ID = "default";

/**
 * Associated-data string binding a vault entry's ciphertext to the exact
 * (executionId, token) pair it was written for. See {@link SecretCipher} for
 * why this matters: without it, a ciphertext copied to a different row (a
 * different execution or a different token) would decrypt successfully but
 * resolve under the wrong identity.
 */
function vaultAad(executionId: string, token: string): string {
  return `pii-vault:${executionId}:${token}`;
}

// ---------------------------------------------------------------------------
// Tokenization (pure)
// ---------------------------------------------------------------------------

/**
 * Token wrapper — distinctive enough that a model reproducing it verbatim is
 * unambiguous, and cheap to detect on the way back out.
 *
 * Two forms exist (ADR 0036):
 *   - typed    `[[PII:EMAIL:<16 hex>]]` — the default; the model learns what
 *     kind of value stands there (an address, an IBAN, a name);
 *   - untyped  `[[PII:<16 hex>]]`       — the original form, still minted with
 *     `PII_VAULT_TYPED_TOKENS=false`.
 * Both are always accepted on the way back, so a response that quotes an
 * older placeholder still resolves. The 16-hex id alone identifies the vault
 * entry; the type tag is a hint for the model and is never trusted.
 */
const TOKEN_PREFIX = "[[PII:";
const TOKEN_SUFFIX = "]]";
/** Longest type tag a placeholder may carry. */
const TOKEN_TYPE_MAX = 16;
const TOKEN_PATTERN = `\\[\\[PII:(?:[A-Z_]{1,${TOKEN_TYPE_MAX}}:)?([a-f0-9]{16})\\]\\]`;
/** Marker a string must contain before it is worth scanning for placeholders. */
export const PII_TOKEN_MARKER = TOKEN_PREFIX;

/** Uppercase type tag of a placeholder, e.g. `creditCard` → `CREDIT_CARD`. */
export function piiTypeTag(type: PiiType): string {
  return type
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toUpperCase()
    .replace(/[^A-Z_]/g, "_")
    .slice(0, TOKEN_TYPE_MAX);
}

/** Renders the placeholder for a vault token id. */
export function piiPlaceholder(
  token: string,
  type: PiiType,
  typed: boolean,
): string {
  return typed
    ? `${TOKEN_PREFIX}${piiTypeTag(type)}:${token}${TOKEN_SUFFIX}`
    : TOKEN_PREFIX + token + TOKEN_SUFFIX;
}
/** Builds a fresh regex instance — never share one `g`-flagged RegExp across calls (its `lastIndex` is mutable shared state). */
function tokenRegex(): RegExp {
  return new RegExp(TOKEN_PATTERN, "g");
}

/** Generates an unpredictable, collision-resistant token id (not derived from the value — a value cannot be recovered from the token alone). */
function newTokenId(): string {
  // A token id must never look like personal data itself. Sixteen random hex
  // characters contain a run of seven or more decimal digits in a few percent
  // of all draws, and such a run is a phone number to the detectors: a second
  // pass over already tokenized text (tool output, a debug-trace redaction,
  // the output guardrail in front of the detokenizer) would then cut a
  // placeholder in half and leave it unresolvable. Ids with four or more
  // consecutive digits are therefore redrawn — about two bits of the 64 are
  // spent on it.
  for (;;) {
    const id = crypto.randomBytes(8).toString("hex");
    if (!/[0-9]{4}/.test(id)) return id;
  }
}

export interface TokenizeResult {
  /** The text with every detected PII span replaced by a placeholder token. */
  text: string;
  /** One entry per substitution made, in left-to-right order. */
  entries: Array<{
    token: string;
    type: PiiType;
    value: string;
    /** Which detector produced this span (provenance). */
    detector?: string;
  }>;
}

/**
 * Replaces every detected PII span in `text` with a fresh, untyped
 * `[[PII:<id>]]` placeholder. Pure — does not touch a vault and keeps no
 * state, so every occurrence gets its own token. This is the stateless
 * building block; {@link PiiVault.tokenize} is what a request goes through,
 * and it adds the type tag and the per-execution reuse of ADR 0036.
 */
export function tokenizeText(
  text: string,
  types?: readonly PiiType[],
): TokenizeResult {
  const matches = findPiiMatches(text, types);
  if (matches.length === 0) return { text, entries: [] };

  const entries: TokenizeResult["entries"] = [];
  let out = "";
  let cursor = 0;
  for (const m of matches) {
    out += text.slice(cursor, m.start);
    const token = newTokenId();
    out += TOKEN_PREFIX + token + TOKEN_SUFFIX;
    // This pure path is regex-only (findPiiMatches), so provenance is "regex".
    entries.push({ token, type: m.type, value: m.value, detector: "regex" });
    cursor = m.end;
  }
  out += text.slice(cursor);
  return { text: out, entries };
}

/**
 * Replaces every `[[PII:<id>]]` placeholder in `text` for which `resolve`
 * returns a value. Placeholders with no match (unknown token, expired entry,
 * or plain text that coincidentally looks like a token) are left as-is rather
 * than silently dropped, so a vault miss is visible instead of corrupting the
 * response.
 */
export function detokenizeText(
  text: string,
  resolve: (token: string) => string | undefined,
): string {
  return text.replace(tokenRegex(), (whole, token: string) => {
    const value = resolve(token);
    return value !== undefined ? value : whole;
  });
}

/**
 * Matches the start of a placeholder at the end of a text: any proper prefix
 * of the forms {@link TOKEN_PATTERN} accepts. It is bounded in length, so a
 * stream never holds back more than one unfinished placeholder.
 */
const PARTIAL_TOKEN_RE = new RegExp(
  `\\[(?:\\[(?:P(?:I(?:I(?::(?:[A-Z_]{0,${TOKEN_TYPE_MAX}}|(?:[A-Z_]{1,${TOKEN_TYPE_MAX}}:)?` +
    `(?:[a-f0-9]{0,15}|[a-f0-9]{16}\\]?)))?)?)?)?)?$`,
);

/**
 * The index up to which `buffer` can be emitted now. Only an unfinished
 * placeholder at the end is held back. Everything else must go out at once:
 * the run can pause right after a delta, as it does after the approval widget,
 * and held text would then stay invisible until the run continues.
 */
function safeCutIndex(buffer: string): number {
  const start = buffer.search(PARTIAL_TOKEN_RE);
  return start === -1 ? buffer.length : start;
}

/**
 * Streaming-safe detokenizer: holds back an unfinished placeholder until the
 * next delta completes it, so a token split across deltas is never missed.
 */
export class DetokenizeStream {
  private buffer = "";

  constructor(private readonly resolve: (token: string) => string | undefined) {}

  /** Feeds a delta; returns the detokenized text that is safe to emit now (may be ""). */
  push(delta: string): string {
    this.buffer += delta;
    const cut = safeCutIndex(this.buffer);
    if (cut === 0) return "";
    const head = this.buffer.slice(0, cut);
    this.buffer = this.buffer.slice(cut);
    return detokenizeText(head, this.resolve);
  }

  /** Drains and detokenizes any remaining buffered text. Call once at stream end. */
  flush(): string {
    if (this.buffer.length === 0) return "";
    const remaining = this.buffer;
    this.buffer = "";
    return detokenizeText(remaining, this.resolve);
  }
}

// ---------------------------------------------------------------------------
// Vault store
// ---------------------------------------------------------------------------

export interface PiiVaultEntry {
  token: string;
  type: PiiType;
  value: string;
  /** Which detector produced this span (provenance; ADR-0015). Optional for legacy callers. */
  detector?: string;
}

export interface PiiVaultStore {
  /** Persists a batch of entries for one execution (best-effort; never throws into the caller). */
  put(
    executionId: string,
    tenantId: string | undefined,
    entries: readonly PiiVaultEntry[],
  ): Promise<void>;
  /**
   * Resolves a single token's original value for an execution, or undefined when
   * absent/foreign. `tenantId` must be the one passed to `put`: under row-level
   * security a durable row is invisible to every other tenant.
   */
  resolve(
    executionId: string,
    token: string,
    tenantId?: string,
  ): Promise<string | undefined>;
  /**
   * Deletes every entry for an execution (called when the run finishes
   * streaming). Same `tenantId` rule as {@link resolve}.
   */
  clear(executionId: string, tenantId?: string): Promise<number>;
  /**
   * Age-based purge — safety net for orphaned entries from a crashed/abandoned
   * run. Errors MUST propagate to the caller (Req 2.1): a retention sweep that
   * silently returns `0` would report a completed purge that never happened.
   */
  purgeOlderThan?(cutoffIso: string): Promise<number>;
  /**
   * Right-to-be-forgotten — deletes every entry for a tenant/user across all
   * executions, including the in-memory mirror (Req 2.2). Errors MUST
   * propagate to the caller (Req 2.1): a DSAR response may only claim success
   * when the durable delete actually succeeded.
   */
  eraseTenant?(tenantId: string): Promise<number>;
}

// ---------------------------------------------------------------------------
// In-memory store (per-replica; lost on restart — fine, since entries are
// meant to live only for the duration of one streaming response)
// ---------------------------------------------------------------------------

interface MemEntry {
  type: PiiType;
  value: string;
  tenantId: string | undefined;
  createdAtMs: number;
}

export class InMemoryPiiVaultStore implements PiiVaultStore {
  private readonly byExecution = new Map<string, Map<string, MemEntry>>();

  async put(
    executionId: string,
    tenantId: string | undefined,
    entries: readonly PiiVaultEntry[],
  ): Promise<void> {
    let m = this.byExecution.get(executionId);
    if (m === undefined) {
      m = new Map();
      this.byExecution.set(executionId, m);
    }
    const now = Date.now();
    for (const e of entries) {
      m.set(e.token, { type: e.type, value: e.value, tenantId, createdAtMs: now });
    }
  }

  async resolve(
    executionId: string,
    token: string,
  ): Promise<string | undefined> {
    return this.byExecution.get(executionId)?.get(token)?.value;
  }

  async clear(executionId: string): Promise<number> {
    const m = this.byExecution.get(executionId);
    if (m === undefined) return 0;
    this.byExecution.delete(executionId);
    return m.size;
  }

  async purgeOlderThan(cutoffIso: string): Promise<number> {
    const cutoffMs = new Date(cutoffIso).getTime();
    let purged = 0;
    for (const [execId, m] of this.byExecution) {
      for (const [token, e] of m) {
        if (e.createdAtMs < cutoffMs) {
          m.delete(token);
          purged++;
        }
      }
      if (m.size === 0) this.byExecution.delete(execId);
    }
    return purged;
  }

  async eraseTenant(tenantId: string): Promise<number> {
    let erased = 0;
    for (const [execId, m] of this.byExecution) {
      for (const [token, e] of m) {
        if (e.tenantId === tenantId) {
          m.delete(token);
          erased++;
        }
      }
      if (m.size === 0) this.byExecution.delete(execId);
    }
    return erased;
  }
}

// ---------------------------------------------------------------------------
// Postgres store (durable; values encrypted at rest)
// ---------------------------------------------------------------------------

interface VaultRow {
  token: string;
  pii_type: string;
  encrypted_value: string;
}

/**
 * Columns written per vault entry, in statement order. One entry contributes
 * exactly this many positional parameters, which is what
 * {@link vaultInsertBatchRows} divides the driver's parameter ceiling by.
 */
const VAULT_INSERT_COLUMNS =
  "token, execution_id, tenant_id, pii_type, encrypted_value, detector";
const VAULT_INSERT_PARAMS_PER_ROW = 6;

/**
 * Largest batch written by one statement. PostgreSQL's ceiling is 65 535
 * parameters, which six parameters per row would put at over 10 000 rows — the
 * limit here is 500 instead, well clear of it, so that a column added to
 * {@link VAULT_INSERT_COLUMNS} later cannot push a full batch past the ceiling,
 * and so a single statement stays small enough that a failure tells the warning
 * log which 500 entries were lost rather than which 10 000.
 */
const VAULT_INSERT_MAX_ROWS = 500;

/** How many entries fit in one INSERT without exceeding the parameter ceiling. */
export function vaultInsertBatchRows(
  paramsPerRow: number = VAULT_INSERT_PARAMS_PER_ROW,
): number {
  if (paramsPerRow < 1) return VAULT_INSERT_MAX_ROWS;
  return Math.max(1, Math.min(VAULT_INSERT_MAX_ROWS, Math.floor(65_535 / paramsPerRow)));
}

/**
 * One multi-row `INSERT … ON CONFLICT (token) DO NOTHING` for `rowCount`
 * entries. Placeholders are positional across the whole statement, so row `i`
 * occupies `$6i+1 … $6i+6` — {@link vaultInsertParams} builds the values in the
 * same order.
 */
function vaultInsertStatement(rowCount: number): string {
  const rows: string[] = [];
  for (let i = 0; i < rowCount; i++) {
    const base = i * VAULT_INSERT_PARAMS_PER_ROW;
    rows.push(
      `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, $${base + 5}, $${base + 6})`,
    );
  }
  return (
    `INSERT INTO pii_vault_entries (${VAULT_INSERT_COLUMNS}) VALUES ${rows.join(", ")} ` +
    "ON CONFLICT (token) DO NOTHING"
  );
}

/** Flatten one batch of entries into positional parameters, row by row. */
function vaultInsertParams(
  batch: readonly PiiVaultEntry[],
  executionId: string,
  tenantId: string,
  encrypt: (value: string, token: string) => string,
): unknown[] {
  const params: unknown[] = [];
  for (const e of batch) {
    params.push(
      e.token,
      executionId,
      tenantId,
      e.type,
      // AAD binds the ciphertext to (executionId, token) — the exact pair the
      // WHERE clause in `resolve()` looks up by. Copying an `encrypted_value`
      // row into a different execution_id/token (SQL-injection, backup
      // restore, or an insider with DB access) then fails to decrypt instead
      // of silently resolving under the wrong execution's authority.
      encrypt(e.value, e.token),
      e.detector ?? null,
    );
  }
  return params;
}

export class PostgresPiiVaultStore implements PiiVaultStore {
  private readonly mirror = new InMemoryPiiVaultStore();

  constructor(
    private readonly db: Database,
    private readonly cipher: SecretCipher,
    private readonly logger?: Logger,
  ) {}

  /**
   * Runs `cb` with the tenant bound for row-level security. A run without a
   * tenant belongs to the default tenant, as in the replay store.
   */
  private scoped<T>(
    tenantId: string | undefined,
    cb: (db: Database, tenant: string) => Promise<T>,
  ): Promise<T> {
    const tenant = tenantId ?? DEFAULT_TENANT_ID;
    return this.db.withTenant !== undefined
      ? this.db.withTenant(tenant, (db) => cb(db, tenant))
      : cb(this.db, tenant);
  }

  /**
   * Writes `entries` in as few statements as possible — one multi-row INSERT
   * per {@link vaultInsertBatchRows} entries — instead of one round-trip per
   * entry. A single message that tokenizes 1 200 spans used to cost 1 200
   * sequential queries on the request path, before the first provider call;
   * it now costs three (500 rows each). Encryption and the per-entry AAD are unchanged, and so
   * is the durability contract: a failing database logs a warning, stops
   * issuing batches, and the in-memory mirror below still serves every
   * `resolve()`/`clear()` for this execution.
   */
  async put(
    executionId: string,
    tenantId: string | undefined,
    entries: readonly PiiVaultEntry[],
  ): Promise<void> {
    if (entries.length === 0) return;
    const maxRows = vaultInsertBatchRows();
    try {
      for (let offset = 0; offset < entries.length; offset += maxRows) {
        const batch = entries.slice(offset, offset + maxRows);
        await this.scoped(tenantId, (db, tenant) =>
          db.query(
            vaultInsertStatement(batch.length),
            vaultInsertParams(
              batch,
              executionId,
              tenant,
              (value, token) => this.cipher.encrypt(value, vaultAad(executionId, token)),
            ),
          ),
        );
      }
    } catch (err) {
      this.logger?.warn("Failed to persist PII vault entries; falling back to in-memory mirror", {
        executionId,
        error: err instanceof Error ? err.message : String(err),
      });
    }
    // Always mirror — a same-process resolve()/clear() must succeed even if
    // the durable write failed (best-effort persistence, never blocks the
    // request path), and cross-replica resolution simply isn't needed since a
    // single execution streams from one replica.
    await this.mirror.put(executionId, tenantId, entries);
  }

  async resolve(
    executionId: string,
    token: string,
    tenantId?: string,
  ): Promise<string | undefined> {
    const memHit = await this.mirror.resolve(executionId, token);
    if (memHit !== undefined) return memHit;
    try {
      const rows = await this.scoped(tenantId, (db) =>
        db.query<VaultRow>(
          `SELECT token, pii_type, encrypted_value FROM pii_vault_entries
             WHERE execution_id = $1 AND token = $2`,
          [executionId, token],
        ),
      );
      const row = rows[0];
      if (row === undefined) return undefined;
      return this.cipher.decrypt(row.encrypted_value, vaultAad(executionId, token));
    } catch (err) {
      this.logger?.warn("PII vault resolve query failed", {
        executionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return undefined;
    }
  }

  async clear(executionId: string, tenantId?: string): Promise<number> {
    await this.mirror.clear(executionId);
    try {
      const rows = await this.scoped(tenantId, (db) =>
        db.query<{ token: string }>(
          `DELETE FROM pii_vault_entries WHERE execution_id = $1 RETURNING token`,
          [executionId],
        ),
      );
      return rows.length;
    } catch (err) {
      this.logger?.warn("Failed to clear PII vault entries", {
        executionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return 0;
    }
  }

  async purgeOlderThan(cutoffIso: string): Promise<number> {
    // Mirror first, then durable — and let DB errors propagate (Req 2.1):
    // a sweep that swallowed the failure and returned `0` would report a
    // completed purge that never happened. The mirror is always cleaned so a
    // retry (or the next sweep) never resolves PII from this process while
    // the durable rows are gone or being re-purged.
    const mirrorPurged = await this.mirror.purgeOlderThan(cutoffIso);
    const rows = await this.db.withOperator((db) =>
      db.query<{ token: string }>(
        `DELETE FROM pii_vault_entries WHERE created_at < $1 RETURNING token`,
        [cutoffIso],
      ),
    );
    return Math.max(rows.length, mirrorPurged);
  }

  async eraseTenant(tenantId: string): Promise<number> {
    // See purgeOlderThan: mirror always cleaned (Req 2.2), DB errors
    // propagate (Req 2.1) so the DSAR layer reports the store as failed
    // instead of claiming a completed erasure.
    const mirrorErased = await this.mirror.eraseTenant(tenantId);
    const rows = await this.db.withOperator((db) =>
      db.query<{ token: string }>(
        `DELETE FROM pii_vault_entries WHERE tenant_id = $1 RETURNING token`,
        [tenantId],
      ),
    );
    return Math.max(rows.length, mirrorErased);
  }
}

// ---------------------------------------------------------------------------
// Facade
// ---------------------------------------------------------------------------

/**
 * Narrow metrics sink the vault uses to emit per-detector tokenization counts.
 * Structurally satisfied by the app-wide `Metrics` (`observability/metrics.ts`)
 * — kept minimal here so the vault does not depend on the full interface.
 */
export interface PiiVaultMetrics {
  recordCounter(name: string, labels: Record<string, string>, by?: number): void;
}

/** Prometheus counter name for per-detector, per-type tokenization counts. */
export const PII_VAULT_TOKENS_METRIC = "aiperator_pii_vault_tokens_total";

export interface PiiVaultConfig {
  enabled: boolean;
  /** When non-empty, only these PII detectors run. Empty/absent = all types. */
  piiTypes?: PiiType[];
  /**
   * Optional per-flow detector resolver for the extensible pipeline (ADR-0015).
   * When set (and a `flowId` is supplied to `tokenize`), the vault resolves the
   * detector registry for that flow and uses the async pipeline (NER + remote).
   * When absent — or when the resolver returns `undefined` for a flow — the
   * vault falls back to the sync regex-only path (`findPiiMatches`).
   * Can also be injected after construction via {@link PiiVault.setDetectorResolver}
   * (the resolver depends on the guardrail policy, which is built later at bootstrap).
   */
  detectorResolver?: PiiDetectorResolver;
  /**
   * Mint typed placeholders (`[[PII:EMAIL:…]]`). Default true
   * (`PII_VAULT_TYPED_TOKENS`); false keeps the untyped form.
   */
  typedTokens?: boolean;
  /**
   * Reuse one placeholder for a repeated value of the same type within one
   * execution, so the model can tell that two mentions are the same entity.
   * Default true (`PII_VAULT_CONSISTENT_TOKENS`); false mints a fresh token
   * per occurrence. Never shared across executions.
   */
  consistentTokens?: boolean;
  /**
   * Whether the vault covers the text that enters the model context during a
   * run (`PII_VAULT_SCOPE=messages+context`). Then the caller's own name and
   * e-mail address are placeholders in prompts as well. Default false.
   */
  coversContext?: boolean;
}

/**
 * Facade combining tokenization + the store, scoped to one execution.
 * `tokenize` is called once per outbound message (ingress); `detokenize` /
 * `createDetokenizeStream` are called on every chunk of the model's response
 * (egress) so the end user always sees their real data.
 */
export interface PiiVault extends PiiPromptScope {
  enabled: boolean;
  /**
   * Prepares a run before any of its text is tokenized: whether its flow uses
   * the vault, and which placeholders stand for the caller's own data.
   * Ends with {@link release}.
   */
  beginRun(flowId: string, ctx: RequestContext): void;
  /**
   * Tokenizes text and persists the mapping for `executionId`. Returns the
   * tokenized text. `flowId` (when supplied by the engine decorator) selects
   * the per-flow detector set via the resolver; when omitted, the vault uses
   * its sync regex-only path.
   *
   * @throws when detection runs under a fail-closed registry and a detector
   *         failed — the vault refuses to forward un-tokenized text.
   */
  tokenize(
    executionId: string,
    tenantId: string | undefined,
    text: string,
    flowId?: string,
  ): Promise<string>;
  /**
   * Detokenizes a complete text (non-streaming path). Here and below,
   * `tenantId` is the one the execution was tokenized with.
   */
  detokenize(executionId: string, text: string, tenantId?: string): Promise<string>;
  /** Creates a per-stream incremental detokenizer for the SSE path. */
  createDetokenizeStream(executionId: string, tenantId?: string): DetokenizeStreamHandle;
  /**
   * Marks the names tokenized so far as those of the conversation, which
   * {@link nameNote} looks for in tool results. Called once, after the inbound
   * messages.
   */
  conversationRead(executionId: string): void;
  /**
   * What the model should know about the names in `text`, an already tokenized
   * tool result: which of them may be a name from the conversation written
   * differently ("Müller" and "Hans Müller"). Carries placeholders only.
   */
  nameNote(executionId: string, text: string): string | undefined;
  /** Releases the vault entries for a finished execution. */
  release(executionId: string, tenantId?: string): Promise<void>;
  /** Late-binds the per-flow detector resolver (built after the guardrail policy at bootstrap). */
  setDetectorResolver(resolver: PiiDetectorResolver): void;
  /** Late-binds the metrics sink for per-detector tokenization counts (built after persistence at bootstrap). */
  setMetrics(metrics: PiiVaultMetrics): void;
  /**
   * Reads the (PII-value-free) action summary for a past execution, or
   * `undefined` when the execution never tokenized anything or has aged out of
   * the bounded ring (see {@link PiiVaultActionSummary}). Survives `release()`.
   */
  getActionSummary(executionId: string): PiiVaultActionSummary | undefined;
}

export interface DetokenizeStreamHandle {
  push(delta: string): Promise<string>;
  flush(): Promise<string>;
}

/**
 * Per-execution summary of vault actions — counts of tokenized spans by PII
 * type and by detector, plus the total. Unlike the vault ENTRIES (the actual
 * token→value mappings, released as soon as the run finishes streaming per
 * ADR-0007), this summary carries no PII values and is deliberately kept in a
 * short-lived bounded ring AFTER `release()` so a post-completion caller (the
 * Decision-Provenance Explainability Card, `GET
 * /monitoring/explain/:executionId`) can still report "this run tokenized N
 * PII spans (email×2, iban×1)" without needing to read the vault while the
 * run is still streaming.
 */
export interface PiiVaultActionSummary {
  executionId: string;
  totalTokenized: number;
  byType: Record<string, number>;
  byDetector: Record<string, number>;
}

/**
 * Distinct values one execution may map to a reusable token. Beyond it new
 * values still get a placeholder, just not a reusable one, so a pathological
 * input cannot grow the per-execution map without bound.
 */
const VALUE_TOKEN_CAP = 10_000;

/** Bounded ring size for post-release action summaries (per replica). */
const ACTION_SUMMARY_RING_SIZE = 500;

/** The caller's own data in one run: value → placeholder, and back. */
interface RunIdentity {
  byValue: ReadonlyMap<string, { token: string; type: PiiType }>;
  byToken: ReadonlyMap<string, string>;
  /** Values looked for literally, whatever the detectors find. */
  literals: readonly string[];
}

const NO_IDENTITY: RunIdentity = { byValue: new Map(), byToken: new Map(), literals: [] };

/** Token claims that hold the caller's name. */
const NAME_CLAIMS = ["name", "given_name", "family_name"] as const;

/** Every whole-word occurrence of `value` in `text`. */
function literalSpans(text: string, value: string): Array<{ start: number; end: number }> {
  const spans: Array<{ start: number; end: number }> = [];
  const wordChar = /[\p{L}\p{N}_]/u;
  for (let at = text.indexOf(value); at !== -1; at = text.indexOf(value, at + value.length)) {
    const end = at + value.length;
    if (!wordChar.test(text.charAt(at - 1)) && !wordChar.test(text.charAt(end))) {
      spans.push({ start: at, end });
    }
  }
  return spans;
}

/** Copies `value` with every string that `replace` knows exchanged. */
function replaceLeaves(
  value: unknown,
  replace: (text: string) => string | undefined,
  depth = 0,
): unknown {
  if (typeof value === "string") return replace(value) ?? value;
  if (value === null || typeof value !== "object" || depth >= 8) return value;
  if (Array.isArray(value)) return value.map((item) => replaceLeaves(item, replace, depth + 1));
  return Object.fromEntries(
    Object.entries(value).map(([key, item]) => [key, replaceLeaves(item, replace, depth + 1)]),
  );
}

interface VaultSpan {
  start: number;
  end: number;
  type: PiiType;
  detector?: string;
}

class PiiVaultImpl implements PiiVault {
  readonly enabled = true;
  private readonly piiTypes: PiiType[] | undefined;
  private detectorResolver?: PiiDetectorResolver;
  private metrics?: PiiVaultMetrics;
  private readonly actionSummaries = new Map<string, PiiVaultActionSummary>();
  private readonly actionSummaryOrder: string[] = [];
  private readonly typedTokens: boolean;
  private readonly consistentTokens: boolean;
  /** executionId → (`type\0value` → token id); see {@link mintToken}. */
  private readonly valueTokens = new Map<string, Map<string, string>>();
  private readonly coversContext: boolean;
  /** Runs whose flow uses the vault, with the caller's data. */
  private readonly runs = new Map<string, RunIdentity>();
  /** executionId → token → name, as of the conversation; see {@link conversationRead}. */
  private readonly askedNames = new Map<string, Map<string, string>>();
  /** Runs whose inbound messages are being tokenized. */
  private readonly reading = new Set<string>();
  /** Keys the caller's placeholders, so nobody outside can predict them. */
  private readonly identityKey = crypto.randomBytes(32);

  constructor(
    private readonly store: PiiVaultStore,
    config: PiiVaultConfig,
  ) {
    this.piiTypes = config.piiTypes;
    this.detectorResolver = config.detectorResolver;
    this.typedTokens = config.typedTokens ?? true;
    this.consistentTokens = config.consistentTokens ?? true;
    this.coversContext = config.coversContext ?? false;
  }

  conversationRead(executionId: string): void {
    this.reading.delete(executionId);
    // The prompt states the caller's own name. Only the full one: their first
    // name alone would match every colleague who shares it.
    for (const [value, { token, type }] of this.runs.get(executionId)?.byValue ?? []) {
      if (type === "person" && nameWords(value).size > 1) this.rememberAsked(executionId, token, value);
    }
  }

  nameNote(executionId: string, text: string): string | undefined {
    const asked = this.askedNames.get(executionId);
    if (asked === undefined || !text.includes(TOKEN_PREFIX)) return undefined;
    const known = this.namesByToken(executionId);
    const found = new Map<string, string>();
    for (const [, token] of text.matchAll(tokenRegex())) {
      const value = token === undefined ? undefined : known.get(token);
      if (token !== undefined && value !== undefined) found.set(token, value);
    }
    const named = (names: ReadonlyMap<string, string>): NamedPlaceholder[] =>
      [...names].map(([token, value]) => ({
        value,
        placeholder: piiPlaceholder(token, "person", this.typedTokens),
      }));
    return nameLinkNote(linkNames(named(asked), named(found)));
  }

  private rememberAsked(executionId: string, token: string, value: string): void {
    let names = this.askedNames.get(executionId);
    if (names === undefined) {
      names = new Map();
      this.askedNames.set(executionId, names);
    }
    names.set(token, value);
  }

  /** Every person's name this run has a reusable placeholder for. */
  private namesByToken(executionId: string): Map<string, string> {
    const names = new Map<string, string>();
    const prefix = "person\u0000";
    for (const [key, token] of this.valueTokens.get(executionId) ?? []) {
      if (key.startsWith(prefix)) names.set(token, key.slice(prefix.length));
    }
    for (const [value, { token, type }] of this.runs.get(executionId)?.byValue ?? []) {
      if (type === "person") names.set(token, value);
    }
    return names;
  }

  beginRun(flowId: string, ctx: RequestContext): void {
    const plan = this.detectorResolver?.resolve(flowId);
    if (plan !== undefined && plan.registry.size() === 0) return;
    // Without the wider scope no name in a tool result is a placeholder.
    if (this.coversContext) this.reading.add(ctx.executionId);
    if (!this.coversContext) {
      this.runs.set(ctx.executionId, NO_IDENTITY);
      return;
    }
    const types = plan?.piiTypes ?? this.piiTypes;
    const covers = (type: PiiType): boolean =>
      types === undefined || types.length === 0 || types.includes(type);
    // Patterns do not find names. If nothing else runs, names in tool results
    // stay readable, and a placeholder in the prompt would match none of them.
    const findsNames = plan?.registry.listDetectors().some((name) => name !== "regex") ?? false;

    const byValue = new Map<string, { token: string; type: PiiType }>();
    const byToken = new Map<string, string>();
    const literals: string[] = [];
    const add = (value: unknown, type: PiiType): void => {
      if (typeof value !== "string" || value.trim() === "" || byValue.has(value)) return;
      if (!covers(type) || (type === "person" && !findsNames)) return;
      const token = this.identityToken(ctx.clientId, type, value);
      byValue.set(value, { token, type });
      byToken.set(token, value);
      // A single word may be an ordinary word ("Rose"), so only the detectors
      // decide about it inside a text.
      if (type === "email" || /\S\s+\S/.test(value)) literals.push(value);
    };
    add(ctx.userEmail, "email");
    add(ctx.claims?.email, "email");
    add(ctx.userName, "person");
    for (const claim of NAME_CLAIMS) add(ctx.claims?.[claim], "person");
    this.runs.set(ctx.executionId, { byValue, byToken, literals });
  }

  /**
   * The placeholder id of the caller's own data. The same in every run of the
   * caller, because it stands near the top of the system prompt and a changing
   * id would defeat the provider's prompt cache on every turn. It is never
   * stored: the value comes with each request.
   */
  private identityToken(tenantId: string | undefined, type: PiiType, value: string): string {
    for (let round = 0; ; round++) {
      const id = crypto
        .createHmac("sha256", this.identityKey)
        .update(JSON.stringify([tenantId ?? DEFAULT_TENANT_ID, type, value, round]))
        .digest("hex")
        .slice(0, 16);
      // Same rule as in newTokenId().
      if (!/[0-9]{4}/.test(id)) return id;
    }
  }

  promptNote(executionId: string): string | undefined {
    return this.runs.has(executionId) ? PII_PLACEHOLDER_NOTE : undefined;
  }

  promptContext(ctx: RequestContext): RequestContext {
    const identity = this.runs.get(ctx.executionId);
    if (identity === undefined || identity.byValue.size === 0) return ctx;
    const replace = (text: string): string | undefined => {
      const known = identity.byValue.get(text);
      return known && piiPlaceholder(known.token, known.type, this.typedTokens);
    };
    const view: RequestContext = { ...ctx };
    if (ctx.userName !== undefined) view.userName = replace(ctx.userName) ?? ctx.userName;
    if (ctx.userEmail !== undefined) view.userEmail = replace(ctx.userEmail) ?? ctx.userEmail;
    if (ctx.userId !== undefined) view.userId = replace(ctx.userId) ?? ctx.userId;
    if (ctx.claims !== undefined) {
      view.claims = replaceLeaves(ctx.claims, replace) as Record<string, unknown>;
    }
    return view;
  }

  /**
   * Adds the caller's own name and address to the detected spans. Detectors
   * miss names in bare lists, and then the caller could not be found in one. A
   * detected span that reaches further than the known value is kept instead.
   */
  private withIdentitySpans(
    executionId: string,
    text: string,
    matches: readonly VaultSpan[],
  ): readonly VaultSpan[] {
    const identity = this.runs.get(executionId);
    if (identity === undefined || identity.literals.length === 0) return matches;
    let spans = [...matches];
    for (const value of identity.literals) {
      const type = identity.byValue.get(value)?.type;
      if (type === undefined) continue;
      for (const { start, end } of literalSpans(text, value)) {
        const overlapping = spans.filter((m) => m.start < end && m.end > start);
        if (overlapping.some((m) => m.start < start || m.end > end)) continue;
        spans = spans.filter((m) => !overlapping.includes(m));
        spans.push({ start, end, type, detector: "identity" });
      }
    }
    return spans.sort((a, b) => a.start - b.start);
  }

  /** The value behind a placeholder: the caller's own data, else the store. */
  private async resolveToken(
    executionId: string,
    token: string,
    tenantId: string | undefined,
  ): Promise<string | undefined> {
    return (
      this.runs.get(executionId)?.byToken.get(token) ??
      (await this.store.resolve(executionId, token, tenantId))
    );
  }

  /** Merges a batch of tokenized entries into the execution's action summary. */
  private recordActionSummary(
    executionId: string,
    entries: readonly PiiVaultEntry[],
  ): void {
    if (entries.length === 0) return;
    let summary = this.actionSummaries.get(executionId);
    if (summary === undefined) {
      summary = {
        executionId,
        totalTokenized: 0,
        byType: {},
        byDetector: {},
      };
      this.actionSummaries.set(executionId, summary);
      this.actionSummaryOrder.push(executionId);
      while (this.actionSummaryOrder.length > ACTION_SUMMARY_RING_SIZE) {
        const oldest = this.actionSummaryOrder.shift();
        if (oldest !== undefined) this.actionSummaries.delete(oldest);
      }
    }
    for (const e of entries) {
      summary.totalTokenized += 1;
      summary.byType[e.type] = (summary.byType[e.type] ?? 0) + 1;
      const detector = e.detector ?? "regex";
      summary.byDetector[detector] = (summary.byDetector[detector] ?? 0) + 1;
    }
  }

  getActionSummary(executionId: string): PiiVaultActionSummary | undefined {
    return this.actionSummaries.get(executionId);
  }

  setDetectorResolver(resolver: PiiDetectorResolver): void {
    this.detectorResolver = resolver;
  }

  setMetrics(metrics: PiiVaultMetrics): void {
    this.metrics = metrics;
  }

  /**
   * Emits one `aiperator_pii_vault_tokens_total{detector,type}` increment per
   * tokenized span — the runtime consumer of detector provenance. Cheap and
   * safe when no metrics sink is wired (no-op).
   */
  private recordProvenance(entries: readonly PiiVaultEntry[]): void {
    if (this.metrics === undefined) return;
    for (const e of entries) {
      this.metrics.recordCounter(PII_VAULT_TOKENS_METRIC, {
        detector: e.detector ?? "unknown",
        type: e.type,
      });
    }
  }

  async tokenize(
    executionId: string,
    tenantId: string | undefined,
    text: string,
    flowId?: string,
  ): Promise<string> {
    // With a resolver and a concrete flow, use the per-flow async pipeline
    // (regex/NER/remote). A plan of undefined means "this flow has no detector
    // config" → fall through to the sync regex-only path below. The plan may
    // carry a per-flow PII type subset; when absent, the vault's global default
    // (`PII_VAULT_TYPES`) applies.
    //
    // Fail-mode of the pipeline: `registry.detect` returns `[]` when detection
    // ran and found no PII (→ the text passes through unchanged), and THROWS a
    // `PiiDetectionError` when a detector failed under `failMode: "closed"`.
    // That throw propagates out of `tokenize` so the request fails rather than
    // forwarding un-tokenized PII to the provider.
    if (this.detectorResolver !== undefined && flowId !== undefined) {
      const plan = this.detectorResolver.resolve(flowId);
      if (plan !== undefined) {
        const matches = await plan.registry.detect(
          text,
          plan.piiTypes ?? this.piiTypes,
        );
        return this.replaceSpans(executionId, tenantId, text, matches);
      }
    }
    // The sync path is regex-only (findPiiMatches), so provenance is "regex".
    const matches = findPiiMatches(text, this.piiTypes).map((m) => ({
      start: m.start,
      end: m.end,
      type: m.type,
      detector: "regex",
    }));
    return this.replaceSpans(executionId, tenantId, text, matches);
  }

  /**
   * Returns the token id standing for `(type, value)` in this execution and
   * whether it was minted now. With consistent tokens a repeated value gets
   * the id it already has, so the model sees one entity instead of two; the
   * map lives only in this process and only until `release()`, and it is never
   * consulted for another execution. Past {@link VALUE_TOKEN_CAP} distinct
   * values the execution keeps working with a fresh token per occurrence.
   */
  private mintToken(
    executionId: string,
    type: PiiType,
    value: string,
  ): { token: string; fresh: boolean } {
    const own = this.runs.get(executionId)?.byValue.get(value);
    if (own !== undefined && own.type === type) return { token: own.token, fresh: false };
    if (!this.consistentTokens) return { token: newTokenId(), fresh: true };
    let byValue = this.valueTokens.get(executionId);
    if (byValue === undefined) {
      byValue = new Map();
      this.valueTokens.set(executionId, byValue);
    }
    const key = `${type}\u0000${value}`;
    const known = byValue.get(key);
    if (known !== undefined) return { token: known, fresh: false };
    const token = newTokenId();
    if (byValue.size < VALUE_TOKEN_CAP) byValue.set(key, token);
    return { token, fresh: true };
  }

  /**
   * Replaces every detected span with its placeholder and persists the
   * mappings minted for it. Spans are expected sorted and non-overlapping; one
   * that runs backwards or outside the text is skipped (defensive — the remote
   * detector already validates, and the merge keeps spans ordered).
   *
   * The vault stores the ACTUAL sliced text, not a detector-reported value, so
   * the egress round-trip restores exactly what was removed even if a detector
   * normalized its report (e.g. NER subword artifacts).
   */
  private async replaceSpans(
    executionId: string,
    tenantId: string | undefined,
    text: string,
    detected: readonly VaultSpan[],
  ): Promise<string> {
    const matches = this.withIdentitySpans(executionId, text, detected);
    if (matches.length === 0) return text; // ran, found nothing → pass through

    /** Every replaced occurrence — what the summary and the metric count. */
    const occurrences: PiiVaultEntry[] = [];
    /** The mappings minted here — what the store still has to learn. */
    const minted: PiiVaultEntry[] = [];
    let out = "";
    let cursor = 0;
    for (const m of matches) {
      if (m.start < cursor || m.end > text.length || m.end <= m.start) continue;
      const value = text.slice(m.start, m.end);
      const { token, fresh } = this.mintToken(executionId, m.type, value);
      if (m.type === "person" && this.reading.has(executionId)) {
        this.rememberAsked(executionId, token, value);
      }
      out += text.slice(cursor, m.start);
      out += piiPlaceholder(token, m.type, this.typedTokens);
      const entry: PiiVaultEntry = {
        token,
        type: m.type,
        value,
        ...(m.detector !== undefined ? { detector: m.detector } : {}),
      };
      occurrences.push(entry);
      if (fresh) minted.push(entry);
      cursor = m.end;
    }
    out += text.slice(cursor);

    if (minted.length > 0) {
      await this.store.put(executionId, tenantId, minted);
    }
    if (occurrences.length > 0) {
      this.recordProvenance(occurrences);
      this.recordActionSummary(executionId, occurrences);
    }
    return out;
  }

  async detokenize(executionId: string, text: string, tenantId?: string): Promise<string> {
    const tokens = new Set<string>();
    for (const [, token] of text.matchAll(tokenRegex())) {
      if (token !== undefined) tokens.add(token);
    }
    if (tokens.size === 0) return text;
    const resolved = new Map<string, string>();
    await Promise.all(
      [...tokens].map(async (token) => {
        const value = await this.resolveToken(executionId, token, tenantId);
        if (value !== undefined) resolved.set(token, value);
      }),
    );
    return detokenizeText(text, (token) => resolved.get(token));
  }

  createDetokenizeStream(executionId: string, tenantId?: string): DetokenizeStreamHandle {
    // Own buffering (mirrors DetokenizeStream's hold-back) so token
    // resolution always runs against the FULL accumulated buffer, not just
    // the latest delta — a token can straddle two push() calls, and scanning
    // only the incoming delta would miss the half that arrived earlier.
    let buffer = "";
    const cache = new Map<string, string | undefined>();

    const resolvePendingIn = async (chunk: string): Promise<void> => {
      const pending: string[] = [];
      for (const [, token] of chunk.matchAll(tokenRegex())) {
        if (token !== undefined && !cache.has(token)) pending.push(token);
      }
      if (pending.length === 0) return;
      await Promise.all(
        pending.map(async (token) => {
          cache.set(token, await this.resolveToken(executionId, token, tenantId));
        }),
      );
    };

    return {
      push: async (delta: string): Promise<string> => {
        buffer += delta;
        const cut = safeCutIndex(buffer);
        if (cut === 0) return "";
        const head = buffer.slice(0, cut);
        buffer = buffer.slice(cut);
        await resolvePendingIn(head);
        return detokenizeText(head, (token) => cache.get(token));
      },
      flush: async (): Promise<string> => {
        if (buffer.length === 0) return "";
        const remaining = buffer;
        buffer = "";
        await resolvePendingIn(remaining);
        return detokenizeText(remaining, (token) => cache.get(token));
      },
    };
  }

  async release(executionId: string, tenantId?: string): Promise<void> {
    this.valueTokens.delete(executionId);
    this.runs.delete(executionId);
    this.askedNames.delete(executionId);
    this.reading.delete(executionId);
    await this.store.clear(executionId, tenantId);
  }
}

/** Builds a {@link PiiVault}, or undefined when disabled. */
export function createPiiVault(
  store: PiiVaultStore,
  config: PiiVaultConfig,
  logger?: Logger,
): PiiVault | undefined {
  if (config.enabled !== true) return undefined;
  const requestedNerOnly = nerOnlyTypes(config.piiTypes ?? []);
  if (requestedNerOnly.length > 0 && config.detectorResolver === undefined) {
    logger?.warn(
      "PII vault configured with NER-only PII types but no detector pipeline is wired — " +
        "these types tokenize NOTHING on the regex-only path. Enable PII_DETECTORS (e.g. regex,ner) " +
        "so a NER/remote detector can produce person/location/organization spans.",
      { nerOnlyTypes: requestedNerOnly },
    );
  }
  logger?.info("Reversible PII tokenization vault enabled", {
    piiTypes: config.piiTypes && config.piiTypes.length > 0 ? config.piiTypes : "all",
    typedTokens: config.typedTokens ?? true,
    consistentTokens: config.consistentTokens ?? true,
  });
  return new PiiVaultImpl(store, config);
}
