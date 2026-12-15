// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

import {
  createPeerPostureHandler,
  type PeerPostureCheck,
} from "@atf/security-kit";
import type { Express } from "express";
import rateLimit from "express-rate-limit";
import { logger } from "../logger.ts";
import { SERVICE_CONTRACTS, SERVICE_VERSION } from "../service-info.ts";

interface HealthDatabase {
  names(): string[];
  healthcheck(name: string): Promise<unknown>;
}
interface HealthDependency {
  backing: string;
  healthcheck?: () => Promise<unknown>;
}

export function installHealthRoutes(
  app: Express,
  dependencies: {
    db: HealthDatabase;
    toolCount: () => number;
    transactionLedger: HealthDependency;
    webhookReplayStore?: HealthDependency;
    approvalStore?: HealthDependency;
    /**
     * `auth.mode: disabled`: both probes then carry `auth: "disabled"`, so an
     * instance that answers every request anonymously says so.
     */
    authDisabled?: boolean;
    /**
     * Peer posture endpoint. Installed only when provided; the
     * handler answers 404 while `token()` yields no token, so an unwired
     * secret never exposes details. Checks are evaluated per request.
     */
    posture?: {
      token: () => string | null | undefined;
      checks: () => readonly PeerPostureCheck[];
    };
  },
): void {
  const authField = dependencies.authDisabled === true ? { auth: "disabled" } : {};
  // Version identity (ADR 0066): the unauthenticated probe carries the product
  // version plus the wire versions of every cross-service contract this service
  // speaks — identifiers only, never anything derived from request state.
  app.get("/healthz", (_req, res) =>
    res.json({
      status: "ok",
      ...authField,
      version: SERVICE_VERSION,
      contracts: SERVICE_CONTRACTS,
    }),
  );
  app.get("/readyz", async (_req, res) => {
    const databases = dependencies.db.names();
    const timeoutMs = 2_000;
    const bounded = async (label: string, check: Promise<unknown>) => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        await Promise.race([
          check,
          new Promise<never>((_, reject) => {
            timer = setTimeout(
              () => reject(new Error(`${label} readiness timed out`)),
              timeoutMs,
            );
            timer.unref?.();
          }),
        ]);
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    };
    try {
      await Promise.all([
        ...databases.map((name) =>
          bounded(`database:${name}`, dependencies.db.healthcheck(name)),
        ),
        ...(dependencies.transactionLedger.healthcheck
          ? [
              bounded(
                "transaction-redis",
                dependencies.transactionLedger.healthcheck(),
              ),
            ]
          : []),
        ...(dependencies.webhookReplayStore?.healthcheck
          ? [
              bounded(
                "webhook-replay-redis",
                dependencies.webhookReplayStore.healthcheck(),
              ),
            ]
          : []),
        ...(dependencies.approvalStore?.healthcheck
          ? [
              bounded(
                "approval-redis",
                dependencies.approvalStore.healthcheck(),
              ),
            ]
          : []),
      ]);
      res.json({
        status: "ok",
        ...authField,
        tools: dependencies.toolCount(),
        databases,
        dependencies: {
          transactionLedger: dependencies.transactionLedger.backing,
          ...(dependencies.webhookReplayStore
            ? { webhookReplay: dependencies.webhookReplayStore.backing }
            : {}),
          ...(dependencies.approvalStore
            ? { approvalConsumption: dependencies.approvalStore.backing }
            : {}),
        },
      });
    } catch (error) {
      logger.warn("readiness dependency check failed", {
        error: error instanceof Error ? error.message : String(error),
      });
      res
        .status(503)
        .json({
          status: "unready",
          tools: dependencies.toolCount(),
          databases,
        });
    }
  });

  // Peer posture endpoint: service-authenticated, polled by the
  // Runtime so its posture score rates the deployment. No token configured
  // here = endpoint disabled (404); details never leave without auth.
  if (dependencies.posture !== undefined) {
    const posture = dependencies.posture;
    // The global limiter in app.ts is registered after the health routes (the
    // probes must stay unlimited), so the authorized posture endpoint gets its
    // own modest per-IP budget: it verifies a static bearer token, and 30/min
    // still throttles token guessing hard while the Runtime's default poll
    // (every 5 min, POSTURE_PEER_INTERVAL_MS) never comes close. Deliberately
    // independent of server.rateLimit.enabled — the brute-force guard on the
    // one credentialed probe stays on even when the general limit is off.
    const postureLimiter = rateLimit({
      windowMs: 60_000,
      max: 30,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many requests" },
    });
    app.get(
      "/health/posture",
      postureLimiter,
      createPeerPostureHandler({
        service: "gate",
        checks: posture.checks,
        tokens: () => [posture.token()],
      }),
    );
  }
}
