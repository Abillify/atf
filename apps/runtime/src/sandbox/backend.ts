// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * The backend contract (`src/sandbox/backend.ts`)
 *
 * `SandboxService` executes through exactly four methods and does not care
 * where they run (ADR 0064, WS08-T06). The container backend implements them
 * by spawning `docker`/`podman` in this process; the runner client implements
 * them over a Unix socket against the runner sidecar; the Wasm backend (PR3)
 * implements the RPC subset in-process. Keeping the contract in its own module
 * — rather than letting `ContainerSandboxBackend` be the type — is what lets a
 * deployment move daemon access out of the Runtime without the service, the
 * policy or the approval gate noticing.
 *
 * The contract is deliberately the *existing* surface of the container
 * backend, not a redesign: a second execution path that is subtly weaker than
 * the first is the failure mode this whole lane is about.
 *
 * No `any` at module boundaries.
 */

import type {
  SandboxRpcHandle,
  SandboxRpcRunRequest,
  SandboxRunRequest,
  SandboxRunResult,
} from "./docker-backend.js";

/**
 * Anything `SandboxService` can run a script through.
 *
 * Implementations must keep the semantics of the container backend, in
 * particular: `run` and `runRpc` never reject for a script failure (the
 * outcome is a `SandboxRunResult` with a status), `probe` answers whether the
 * execution machinery is reachable at all, and `probeRuntimes` distinguishes
 * "the daemon said which runtimes it has" (a Set, possibly empty) from "the
 * question could not be answered" (`undefined`) — production treats unknown
 * as unconfirmed (ADR 0064).
 */
export interface SandboxBackend {
  /** Run a script to completion and return its bounded result. */
  run(request: SandboxRunRequest): Promise<SandboxRunResult>;
  /** Start an RPC program (ADR-0048) and return its live handle. */
  runRpc(request: SandboxRpcRunRequest): SandboxRpcHandle;
  /** Whether the execution machinery is reachable. Called once at startup. */
  probe(): Promise<boolean>;
  /** OCI runtimes the execution host reports; `undefined` = unknown. */
  probeRuntimes(): Promise<Set<string> | undefined>;
}
