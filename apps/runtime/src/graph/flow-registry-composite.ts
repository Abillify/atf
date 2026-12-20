// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Composite flow registry (`src/graph/flow-registry-composite.ts`)
 *
 * Lets the platform be configured *fully online* OR *fully file/image based*
 * (or any mix) without the engine knowing the difference. It overlays the
 * online {@link FlowStore}'s published flows on top of the file-based
 * {@link FlowRegistry}:
 *
 *   - File-only deploy  → DB source is empty, behaves exactly as before.
 *   - Fully online       → FLOWS_DIR is empty, every flow comes from the DB.
 *   - Mixed              → DB-published flows OVERRIDE a same-id file flow
 *                          (an explicit online edit is the newer intent).
 *
 * The DB side is an in-memory snapshot refreshed (a) immediately after a local
 * mutation (publish/rollback/delete via the editor) and (b) periodically, so a
 * publish on another replica is picked up within the poll interval — matching
 * the existing ~10s file hot-reload latency. The engine recompiles a flow lazily
 * by checksum, so a changed definition is rebuilt automatically; no explicit
 * cache invalidation is needed here.
 *
 * No `any` at module boundaries.
 */

import type { FlowDefinition } from "../types/flow.js";
import type { FlowRegistry } from "./flow-parser.js";
import type { FlowStore } from "./flow-store.js";
import type { Logger } from "../observability/logger.js";
import { materializeFlowSource } from "./flow-parser.js";
import {
  clearFlowLoadFailure,
  getFlowLoadFailures,
  recordFlowLoadFailure,
} from "./flow-parser/validate.js";
import type { IfcLoadGate } from "../compliance/ifc/load-gate.js";

/** Ledger name prefix of flows that come from the online store. */
const ONLINE_PREFIX = "online:";

/**
 * Online flows are stored in the editor's SOURCE form (model shortcuts,
 * `{{vars.*}}`, prompt includes kept as references). Expand them exactly like a
 * flow file on load before the engine sees them. Already-expanded definitions
 * pass through unchanged; one that cannot be expanded is kept as stored (and
 * logged) rather than silently dropped from the registry.
 */
export function materializeStoredFlow(
  def: FlowDefinition,
  flowsDir: string | undefined,
  logger?: Logger,
): FlowDefinition {
  if (flowsDir === undefined) return def;
  const result = materializeFlowSource(def, flowsDir, `online:${def.id}`);
  if (result.success) return result.data;
  logger?.warn("Online flow could not be expanded; serving it as stored", {
    flow: def.id,
    reason: result.error.reason,
  });
  return def;
}

/** Read snapshot of the online (DB) published flows. */
export interface DbFlowSource {
  get(id: string): FlowDefinition | undefined;
  list(): FlowDefinition[];
  /** Reloads the snapshot from the store. */
  refresh(): Promise<void>;
  /** Starts periodic background refresh. */
  startPolling(intervalMs: number): void;
  /** Stops the background refresh. */
  stop(): void;
}

class DbFlowSourceImpl implements DbFlowSource {
  private snapshot = new Map<string, FlowDefinition>();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly store: FlowStore,
    private readonly logger?: Logger,
    private readonly flowsDir?: string,
    private readonly ifcGate?: () => IfcLoadGate | undefined,
  ) {}

  get(id: string): FlowDefinition | undefined {
    return this.snapshot.get(id);
  }

  list(): FlowDefinition[] {
    return [...this.snapshot.values()];
  }

  async refresh(): Promise<void> {
    try {
      const published = await this.store.listPublished();
      this.snapshot = new Map(
        published.map((f) => [
          f.id,
          materializeStoredFlow(f, this.flowsDir, this.logger),
        ]),
      );
      this.checkInformationFlow();
    } catch (err) {
      this.logger?.warn("Failed to refresh online flow snapshot", {
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * Reports online flows the information-flow policy refuses (ADR 0077) in the
   * same load-failure ledger as flow files, so readiness and the posture
   * report see them. The refusal itself happens at execution admission. The
   * flow stays in the snapshot on purpose: dropping it would silently serve an
   * older file flow with the same id instead.
   */
  private checkInformationFlow(): void {
    const gate = this.ifcGate?.();
    const refused = new Set<string>();
    if (gate !== undefined) {
      for (const flow of this.snapshot.values()) {
        const verdict = gate.check(flow);
        if (!verdict.blocked) continue;
        refused.add(`${ONLINE_PREFIX}${flow.id}`);
        recordFlowLoadFailure(
          `${ONLINE_PREFIX}${flow.id}`,
          verdict.reason ?? "IFC analysis blocked this flow",
        );
      }
    }
    for (const { file } of getFlowLoadFailures()) {
      if (file.startsWith(ONLINE_PREFIX) && !refused.has(file)) clearFlowLoadFailure(file);
    }
  }

  startPolling(intervalMs: number): void {
    if (this.timer !== null) return;
    this.timer = setInterval(() => void this.refresh(), intervalMs);
    if (typeof this.timer === "object" && "unref" in this.timer) {
      (this.timer as { unref: () => void }).unref();
    }
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

export function createDbFlowSource(
  store: FlowStore,
  logger?: Logger,
  /** Flows directory for shortcut/prompt-include expansion (read-only). */
  flowsDir?: string,
  /** Live information-flow gate (ADR 0077); absent = not checked. */
  ifcGate?: () => IfcLoadGate | undefined,
): DbFlowSource {
  return new DbFlowSourceImpl(store, logger, flowsDir, ifcGate);
}

/**
 * Ids of file flows that a DB-published flow overrides (same id in both).
 * These are the flows a `git push` cannot change at runtime — the online
 * version wins — so every surface that reloads or publishes reports them
 * instead of letting the override stay silent (ADR 0034).
 */
export function findShadowedFlowIds(
  fileRegistry: Pick<FlowRegistry, "list">,
  dbSource: Pick<DbFlowSource, "list">,
): string[] {
  const dbIds = new Set(dbSource.list().map((f) => f.id));
  return fileRegistry
    .list()
    .map((f) => f.id)
    .filter((id) => dbIds.has(id))
    .sort();
}

/**
 * Builds a {@link FlowRegistry} that serves DB-published flows over file flows.
 * `get` prefers the DB; `list` merges with DB entries winning on id collision.
 */
export function createCompositeRegistry(
  fileRegistry: FlowRegistry,
  dbSource: Pick<DbFlowSource, "get" | "list">,
): FlowRegistry {
  return {
    get(id: string): FlowDefinition | undefined {
      return dbSource.get(id) ?? fileRegistry.get(id);
    },
    list(): FlowDefinition[] {
      const byId = new Map<string, FlowDefinition>();
      for (const f of fileRegistry.list()) byId.set(f.id, f);
      for (const f of dbSource.list()) byId.set(f.id, f); // DB overrides file
      return [...byId.values()];
    },
  };
}

/**
 * Wraps a registry so synthetic versioned flow ids (`flow@version`) produced by
 * A/B experiments resolve to the pinned version definition, while every other
 * id delegates to the base registry. `list()` is unchanged (versioned ids are
 * never advertised). This lets the engine execute a specific flow version by id
 * without any version awareness of its own.
 */
export function createVersionedRegistry(
  base: FlowRegistry,
  resolveVersioned: (id: string) => FlowDefinition | undefined,
): FlowRegistry {
  return {
    get(id: string): FlowDefinition | undefined {
      if (id.includes("@")) {
        const pinned = resolveVersioned(id);
        if (pinned !== undefined) return pinned;
      }
      return base.get(id);
    },
    list(): FlowDefinition[] {
      return base.list();
    },
  };
}
