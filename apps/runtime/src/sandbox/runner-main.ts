// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The runner sidecar entrypoint (`src/sandbox/runner-main.ts`)
 *
 * The second entry point of the Runtime image (ADR 0064, WS08-T10), started
 * as `bun run src/sandbox/runner-main.ts` in a sidecar container that mounts
 * the container daemon and the assistant workspace volume — while the Runtime
 * container itself mounts neither (decision D-08). It mirrors the Extract
 * converter's shape: same image, different command, minimal environment.
 *
 * It deliberately does NOT call `loadConfig()`. The full config demands flows,
 * provider keys, a database URL — the entire application contract — and a
 * sidecar whose only job is to start hardened containers must not carry any
 * of it: every variable the runner reads is a variable an attacker who owns
 * the runner pod can read, and the runner should own as little as possible.
 * So this file parses its own small, closed environment instead (ANNAHME
 * logged in the lane plan): the SANDBOX_* variables it needs, the socket
 * path, the token (via the `*_FILE` pattern, ADR 0040), and the workspace
 * root.
 *
 * Fail-closed rules enforced here, in the runner's own process:
 *
 *  - `SANDBOX_RUNNER_WORKSPACE_ROOT` is required and must exist — a runner
 *    with no workspace root has nothing legitimate to run.
 *  - `APP_ENV=production` without a token refuses to start. The socket file
 *    mode is not a boundary between containers that share a volume, so in
 *    production the token is the only authentication the protocol has.
 *
 * No `any` at module boundaries.
 */

import { fileURLToPath } from "node:url";
import fs from "node:fs";
import { z } from "zod";
import { materializeSecrets } from "@atf/security-kit";
import { createLogger, type LogLevel } from "../observability/logger.js";
import { ContainerSandboxBackend } from "./docker-backend.js";
import { startRunnerServer } from "./runner-server.js";

const RunnerEnvSchema = z.object({
  /** Unix socket the runner listens on; shared with the Runtime via volume. */
  SANDBOX_RUNNER_SOCKET: z.string().min(1).default("/run/atf-sandbox/runner.sock"),
  /** Shared token; supplied through SANDBOX_RUNNER_TOKEN_FILE (ADR 0040). */
  SANDBOX_RUNNER_TOKEN: z.string().min(1).optional(),
  /**
   * Absolute path the assistant workspaces live under, mounted from the same
   * volume the Runtime mounts at the same location. Required: the containment
   * check in `runner-server.ts` is only as meaningful as this root.
   */
  SANDBOX_RUNNER_WORKSPACE_ROOT: z.string().min(1),
  SANDBOX_RUNTIME: z.enum(["docker", "podman"]).default("docker"),
  SANDBOX_IMAGE: z.string().min(1).default("aiperator/sandbox:1"),
  SANDBOX_USER: z
    .string()
    .regex(/^\d+:\d+$/, "SANDBOX_USER must be numeric uid:gid, e.g. 1000:1000")
    .default("1000:1000"),
  SANDBOX_ISOLATION: z.enum(["container", "gvisor", "kata"]).optional(),
  SANDBOX_OCI_RUNTIME: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/)
    .optional(),
  SANDBOX_NETWORK_ALLOWLIST: z.string().min(1).optional(),
  APP_ENV: z.string().optional(),
  LOG_LEVEL: z
    .enum(["debug", "info", "warn", "error"])
    .default("info"),
});

/** Parse, validate and act on the runner environment. Exits non-zero on refusal. */
export async function runRunner(): Promise<{ close: () => Promise<void> }> {
  // Resolve SANDBOX_RUNNER_TOKEN_FILE before parsing (ADR 0040), same helper
  // the Runtime uses, so a mounted secret file works identically here.
  try {
    materializeSecrets(["SANDBOX_RUNNER_TOKEN"]);
  } catch (err) {
    process.stderr.write(`[sandbox-runner] ${(err as Error).message}\n`);
    process.exit(1);
  }
  const parsed = RunnerEnvSchema.safeParse(process.env);
  if (!parsed.success) {
    const names = [
      ...new Set(parsed.error.issues.map((issue) => issue.path.join("."))),
    ];
    process.stderr.write(
      `[sandbox-runner] Invalid configuration: ${names.join(", ")}\n`,
    );
    process.exit(1);
  }
  const env = parsed.data;
  const logger = createLogger(env.LOG_LEVEL as LogLevel);

  if (!fs.existsSync(env.SANDBOX_RUNNER_WORKSPACE_ROOT)) {
    process.stderr.write(
      `[sandbox-runner] SANDBOX_RUNNER_WORKSPACE_ROOT does not exist: ${env.SANDBOX_RUNNER_WORKSPACE_ROOT}\n`,
    );
    process.exit(1);
  }
  if (env.APP_ENV === "production" && env.SANDBOX_RUNNER_TOKEN === undefined) {
    process.stderr.write(
      "[sandbox-runner] Refusing to start: APP_ENV=production without " +
        "SANDBOX_RUNNER_TOKEN_FILE. On a shared socket volume the file mode " +
        "is not a boundary between containers; the token is the only " +
        "authentication the runner protocol has (ADR 0064).\n",
    );
    process.exit(1);
  }

  const backend = new ContainerSandboxBackend({
    binary: env.SANDBOX_RUNTIME,
    image: env.SANDBOX_IMAGE,
    user: env.SANDBOX_USER,
    ...(env.SANDBOX_ISOLATION !== undefined
      ? { isolation: env.SANDBOX_ISOLATION }
      : {}),
    ...(env.SANDBOX_OCI_RUNTIME !== undefined
      ? { ociRuntime: env.SANDBOX_OCI_RUNTIME }
      : {}),
    ...(env.SANDBOX_NETWORK_ALLOWLIST !== undefined
      ? { networkAllowlist: env.SANDBOX_NETWORK_ALLOWLIST }
      : {}),
    logger,
  });

  const server = await startRunnerServer({
    socketPath: env.SANDBOX_RUNNER_SOCKET,
    workspaceRoot: env.SANDBOX_RUNNER_WORKSPACE_ROOT,
    ...(env.SANDBOX_RUNNER_TOKEN !== undefined
      ? { token: env.SANDBOX_RUNNER_TOKEN }
      : {}),
    backend,
    logger,
  });
  logger.info("Sandbox runner listening", {
    socket: env.SANDBOX_RUNNER_SOCKET,
    token: env.SANDBOX_RUNNER_TOKEN !== undefined,
  });
  return server;
}

const isMain =
  process.argv[1] !== undefined &&
  fileURLToPath(import.meta.url) === process.argv[1];

if (isMain) {
  void runRunner().then((server) => {
    const shutdown = (): void => {
      void server.close().then(() => process.exit(0));
    };
    process.on("SIGTERM", shutdown);
    process.on("SIGINT", shutdown);
  });
}
