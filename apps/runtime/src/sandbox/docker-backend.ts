// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Container-backed script execution (`src/sandbox/docker-backend.ts`)
 *
 * Runs one script in one throw-away container with only the assistant's own
 * workspace mounted.
 *
 * ## Ephemeral, not warm
 *
 * A fresh container per run, `--rm`. A long-lived per-assistant container would
 * save a second of startup and buy a much worse property: state left behind by one
 * run is visible to the next, so a script can plant something for a later run to
 * pick up, and a crashed run leaves a container that must be reaped. Correctness
 * over latency here — and the latency is paid in a background analysis step, not in
 * a user-visible reply.
 *
 * ## The hardening flags, and what each one is for
 *
 * Every flag below closes a specific hole. They are listed in
 * {@link buildContainerArgs} with the reason inline, because a flag whose purpose
 * is not recorded is a flag someone removes during a debugging session.
 *
 * ## What this does not do
 *
 * No image building, no dependency installation, no package manager access. The
 * image is operator-supplied and fixed. An assistant that could install packages
 * could install anything, and the network is off precisely so it cannot.
 *
 * No `any` at module boundaries.
 */

import { spawn } from "node:child_process";
import path from "node:path";
import type { Logger } from "../observability/logger.js";
import {
  boundSandboxOutput,
  type SandboxInterpreter,
  type SandboxLimits,
  type SandboxNetwork,
} from "./policy.js";

// ---------------------------------------------------------------------------
// Result
// ---------------------------------------------------------------------------

/** How a run ended. */
export type SandboxRunStatus =
  | "completed"
  | "failed"
  | "timeout"
  | "out-of-memory"
  | "runtime-error";

export interface SandboxRunResult {
  status: SandboxRunStatus;
  /** Process exit code, when the container produced one. */
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
  durationMs: number;
  /**
   * Model-facing summary. Written here rather than at the call site so a failure
   * mode always arrives with an explanation of what to try next.
   */
  summary: string;
}

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

export interface SandboxBackendConfig {
  /**
   * Container binary. `docker` or `podman`; both accept the flags used here.
   */
  binary: string;
  /**
   * Image to run. Operator-supplied and fixed — never model-selected, since an
   * arbitrary image is an arbitrary program.
   */
  image: string;
  /**
   * User inside the container, as `uid:gid`. Non-root so a container escape does
   * not start from root, and so files written into the mounted workspace are owned
   * by an unprivileged id.
   */
  user?: string;
  /** Mount point of the workspace inside the container. */
  workdir?: string;
  /**
   * Isolation tier (ADR 0064). `container` — or absent — keeps the runtime's
   * default OCI runtime; `gvisor`/`kata` add `--runtime=<name>` on top of the
   * existing hardening flags rather than replacing them.
   */
  isolation?: SandboxIsolation;
  /**
   * OCI runtime name override for `gvisor`/`kata`, for daemons where the
   * runtime is registered under a non-default name. Ignored under `container`.
   */
  ociRuntime?: string;
  /**
   * Egress allowlist handed to the script as `ATF_SANDBOX_EGRESS_ALLOWLIST`
   * when network is enabled. The list is informational inside the container —
   * enforcement lives in the egress proxy or network policy outside it — but
   * scripts must see it so they fail with a usable error rather than a
   * confusing timeout.
   */
  networkAllowlist?: string;
  logger?: Logger;
}

const DEFAULT_WORKDIR = "/workspace";
const DEFAULT_USER = "1000:1000";

/**
 * Hard ceiling for one spawn timer. The configured default limit is 60 s
 * (`DEFAULT_SANDBOX_LIMITS`); twice that bounds any legitimate run while
 * keeping a caller-supplied value from pinning a pending timer indefinitely.
 */
const MAX_SPAWN_TIMEOUT_MS = 120_000;

/**
 * Isolation tiers for sandboxed scripts (ADR 0064).
 *
 * `container` is the historical behaviour: the daemon's default OCI runtime
 * (runc on a stock Docker install). `gvisor` and `kata` run the same
 * hardening flags under a stronger guest-kernel boundary; they are strictly
 * additive — dropping back to `container` is an operator decision expressed
 * in configuration, never a silent fallback in code.
 */
export const SANDBOX_ISOLATIONS = ["container", "gvisor", "kata"] as const;

export type SandboxIsolation = (typeof SANDBOX_ISOLATIONS)[number];

/** Runtime names registered by a stock install of each sandbox runtime. */
const DEFAULT_OCI_RUNTIMES: Record<Exclude<SandboxIsolation, "container">, string> = {
  gvisor: "runsc",
  kata: "kata-runtime",
};

/**
 * The OCI runtime name a tier maps to, or `undefined` for `container`.
 *
 * Exported because the startup probe (ADR 0064) must ask the daemon for the
 * same name the backend will later pass to `--runtime` — one mapping, two
 * call sites, no drift.
 */
export function resolveOciRuntime(
  isolation: SandboxIsolation | undefined,
  override?: string,
): string | undefined {
  if (isolation === undefined || isolation === "container") return undefined;
  return override ?? DEFAULT_OCI_RUNTIMES[isolation];
}

/**
 * Interpreter binaries, resolved by name inside the container.
 *
 * A fixed map rather than a passed-through command: the model names an interpreter
 * from a closed set (see `policy.ts`) and this translates it. There is no path by
 * which model output becomes the executable.
 */
const INTERPRETER_BINARIES: Record<SandboxInterpreter, string> = {
  python: "python3",
  bash: "bash",
  node: "node",
};

// ---------------------------------------------------------------------------
// Backend
// ---------------------------------------------------------------------------

export interface SandboxRunRequest {
  /** Canonical host path of the workspace to mount. */
  workspacePath: string;
  /** Script path, relative to the workspace root, already validated. */
  relativeScriptPath: string;
  interpreter: SandboxInterpreter;
  args: readonly string[];
  limits: SandboxLimits;
  network: SandboxNetwork;
  /** Cancels the run — composed with the flow deadline by the caller. */
  signal?: AbortSignal;
}

/**
 * A run driven over stdin/stdout instead of fire-and-forget (ADR-0048).
 *
 * The program speaks NDJSON: {@link handshake} is the first frame it sees on
 * stdin, and every complete stdout line is delivered to {@link onLine} as it
 * arrives. The host answers calls through the returned handle while the
 * container is still running.
 */
export interface SandboxRpcRunRequest extends SandboxRunRequest {
  handshake: string;
  onLine: (line: string) => void;
}

/** Live handle on a running RPC program. */
export interface SandboxRpcHandle {
  /** Write one host→program frame (the line must include its newline). */
  writeFrame(line: string): void;
  /** Close the program's stdin so it can finish cleanly. */
  closeStdin(): void;
  /**
   * Terminate the run now (SIGKILL). Used when the host can no longer trust
   * the stream — a protocol violation, not a script failure.
   */
  kill(): void;
  /** Resolves when the container exits; never rejects for a script failure. */
  done: Promise<SandboxRunResult>;
}

/**
 * Ask the daemon which OCI runtimes it has registered (ADR 0064).
 *
 * `docker info --format '{{json .Runtimes}}'` prints a JSON object keyed by
 * runtime name (`{"io.containerd.runc.v2":{...},"runsc":{...}}`); the podman
 * equivalent is `podman info --format '{{json .Host.OCIRuntimes}}'`, same
 * shape. A daemon or version that knows neither format exits non-zero, which
 * is reported as "unknown" (`undefined`) rather than "empty" — the caller
 * must not treat a parse failure as a missing runtime, and in production an
 * unknown answer is treated as a refusal to confirm, i.e. fatal.
 *
 * Returns `undefined` when the probe itself failed (binary missing, timeout,
 * unparseable output); a successful probe with no extra runtimes returns a
 * set containing at least the daemon default.
 */
export async function probeContainerRuntimes(
  binary: string,
  timeoutMs = 5_000,
): Promise<Set<string> | undefined> {
  const formats =
    binary === "podman"
      ? ["{{json .Host.OCIRuntimes}}"]
      : ["{{json .Runtimes}}"];
  for (const format of formats) {
    let raw: SpawnOutcome;
    try {
      raw = await spawnCaptured(binary, ["info", "--format", format], timeoutMs);
    } catch {
      return undefined;
    }
    if (raw.exitCode !== 0) continue;
    try {
      const parsed: unknown = JSON.parse(raw.stdout.trim());
      if (
        typeof parsed === "object" &&
        parsed !== null &&
        !Array.isArray(parsed)
      ) {
        return new Set(Object.keys(parsed as Record<string, unknown>));
      }
    } catch {
      // Not JSON — older CLI without the format key. Try the next format.
    }
  }
  return undefined;
}

/** Minimal spawn-with-capture used by the runtime probe (no sandbox semantics). */
function spawnCaptured(
  binary: string,
  args: readonly string[],
  timeoutMs: number,
): Promise<SpawnOutcome> {
  return new Promise<SpawnOutcome>((resolve, reject) => {
    const child = spawn(binary, [...args], { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let settled = false;
    child.stdout?.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      child.kill("SIGKILL");
      reject(new Error(`${binary} info timed out after ${timeoutMs}ms`));
    }, timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();
    child.on("error", (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        exitCode: code ?? undefined,
        signal: signal ?? undefined,
        stdout,
        stderr,
        timedOut: false,
      });
    });
  });
}

/** The fixed set of arguments {@link buildContainerArgs} needs from config. */
export interface ContainerArgLayout {
  /** Image to run. Operator-supplied and fixed. */
  image: string;
  /** `uid:gid` inside the container. */
  user: string;
  /** Mount point of the workspace inside the container. */
  workdir: string;
  /** OCI runtime name from {@link resolveOciRuntime}; absent = daemon default. */
  ociRuntime?: string;
  /** Egress allowlist exposed to the script when network is enabled. */
  networkAllowlist?: string;
}

/** Executes scripts in throw-away containers. */
export class ContainerSandboxBackend {
  private readonly workdir: string;
  private readonly user: string;
  private readonly ociRuntime: string | undefined;

  constructor(private readonly config: SandboxBackendConfig) {
    this.workdir = config.workdir ?? DEFAULT_WORKDIR;
    this.user = config.user ?? DEFAULT_USER;
    this.ociRuntime = resolveOciRuntime(config.isolation, config.ociRuntime);
  }

  /**
   * Probes whether the container runtime is usable.
   *
   * Called once at startup, not per run: a per-run probe would double the process
   * spawns and the answer does not change while the process lives.
   */
  async probe(): Promise<boolean> {
    try {
      const result = await this.spawnProcess(
        this.config.binary,
        ["version", "--format", "{{.Server.Version}}"],
        5_000,
      );
      return result.exitCode === 0;
    } catch {
      return false;
    }
  }

  /**
   * Lists the OCI runtimes the daemon has registered (ADR 0064).
   *
   * Delegates to {@link probeContainerRuntimes}; see there for the docker and
   * podman formats and the failure semantics.
   */
  async probeRuntimes(): Promise<Set<string> | undefined> {
    return probeContainerRuntimes(this.config.binary);
  }

  async run(request: SandboxRunRequest): Promise<SandboxRunResult> {
    const startedAt = Date.now();
    const args = this.buildContainerArgs(request);

    this.config.logger?.debug("Sandbox run starting", {
      interpreter: request.interpreter,
      script: request.relativeScriptPath,
      network: request.network,
    });

    let raw: SpawnOutcome;
    try {
      raw = await this.spawnProcess(
        this.config.binary,
        args,
        request.limits.timeoutMs,
        request.signal,
      );
    } catch (err) {
      const durationMs = Date.now() - startedAt;
      return {
        status: "runtime-error",
        stdout: "",
        stderr: err instanceof Error ? err.message : String(err),
        truncated: false,
        durationMs,
        summary:
          "The container runtime could not start the script. This is an infrastructure problem, " +
          "not a problem with your script. Report it to the user rather than retrying.",
      };
    }

    const durationMs = Date.now() - startedAt;
    const bounded = boundSandboxOutput({
      stdout: raw.stdout,
      stderr: raw.stderr,
      maxChars: request.limits.maxOutputChars,
    });
    const status = classifyOutcome(raw, request.limits);

    return {
      status,
      ...(raw.exitCode !== undefined ? { exitCode: raw.exitCode } : {}),
      stdout: bounded.stdout,
      stderr: bounded.stderr,
      truncated: bounded.truncated,
      durationMs,
      summary: summarize(status, raw.exitCode, request.limits, bounded.truncated),
    };
  }

  /**
   * Runs an RPC program (ADR-0048): same container, same flags, plus a live
   * stdin.
   *
   * The only structural difference from {@link run} is `--interactive=true`
   * and a piped stdin, so the host can answer the program's calls while it
   * runs. Every hardening flag is shared with `run` on purpose — an RPC run
   * must not be a second, subtly weaker execution path.
   */
  runRpc(request: SandboxRpcRunRequest): SandboxRpcHandle {
    const startedAt = Date.now();
    const args = this.buildContainerArgs(request, true);

    this.config.logger?.debug("Sandbox RPC run starting", {
      interpreter: request.interpreter,
      script: request.relativeScriptPath,
      network: request.network,
    });

    let child: ReturnType<typeof spawn>;
    try {
      child = spawn(this.config.binary, [...args], {
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch (err) {
      return {
        writeFrame: () => {},
        closeStdin: () => {},
        kill: () => {},
        done: Promise.resolve({
          status: "runtime-error",
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          truncated: false,
          durationMs: Date.now() - startedAt,
          summary:
            "The container runtime could not start the program. This is an infrastructure problem, " +
            "not a problem with your code. Report it to the user rather than retrying.",
        }),
      };
    }

    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    let lineBuffer = "";

    // Raw stdout is kept for the result envelope, but a runaway print loop
    // must not grow host memory without bound. Frames are forwarded to
    // onLine regardless; only the retained copy is capped.
    const RAW_CAP = 8 * 1024 * 1024;
    let rawCapped = false;

    const emitLine = (line: string): void => {
      try {
        request.onLine(line);
      } catch {
        // A host-side handler error must not kill the container mid-run; the
        // bridge reports its own failures through answer frames.
      }
    };

    child.stdout?.on("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8");
      if (!rawCapped) {
        if (stdout.length + text.length > RAW_CAP) {
          rawCapped = true;
        } else {
          stdout += text;
        }
      }
      lineBuffer += text;
      let idx = lineBuffer.indexOf("\n");
      while (idx >= 0) {
        const line = lineBuffer.slice(0, idx);
        lineBuffer = lineBuffer.slice(idx + 1);
        idx = lineBuffer.indexOf("\n");
        if (line.length > 0) emitLine(line);
      }
    });
    child.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < RAW_CAP) stderr += chunk.toString("utf8");
    });

    // The handshake names the bridged functions; the program waits for it.
    try {
      child.stdin?.write(request.handshake);
    } catch {
      // A container that already died surfaces through the exit code instead.
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, request.limits.timeoutMs);
    (timer as unknown as { unref?: () => void }).unref?.();

    const onAbort = (): void => {
      child.kill("SIGKILL");
    };
    request.signal?.addEventListener("abort", onAbort, { once: true });

    const done = new Promise<SandboxRunResult>((resolve) => {
      const finish = (outcome: SpawnOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        if (lineBuffer.length > 0) emitLine(lineBuffer);
        const bounded = boundSandboxOutput({
          stdout: outcome.stdout,
          stderr: outcome.stderr,
          maxChars: request.limits.maxOutputChars,
        });
        const status = classifyOutcome(outcome, request.limits);
        this.config.logger?.info("Sandbox RPC run finished", {
          interpreter: request.interpreter,
          status,
          durationMs: Date.now() - startedAt,
        });
        resolve({
          status,
          ...(outcome.exitCode !== undefined ? { exitCode: outcome.exitCode } : {}),
          stdout: bounded.stdout,
          stderr: bounded.stderr,
          truncated: bounded.truncated || rawCapped,
          durationMs: Date.now() - startedAt,
          summary: summarize(status, outcome.exitCode, request.limits, bounded.truncated),
        });
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        request.signal?.removeEventListener("abort", onAbort);
        resolve({
          status: "runtime-error",
          stdout: "",
          stderr: err instanceof Error ? err.message : String(err),
          truncated: false,
          durationMs: Date.now() - startedAt,
          summary:
            "The container runtime could not start the program. This is an infrastructure problem, " +
            "not a problem with your code. Report it to the user rather than retrying.",
        });
      });

      child.on("close", (code, killSignal) => {
        finish({
          exitCode: code ?? undefined,
          signal: killSignal ?? undefined,
          stdout,
          stderr,
          timedOut,
        });
      });
    });

    return {
      writeFrame: (line: string): void => {
        try {
          child.stdin?.write(line);
        } catch {
          // The program is gone; its pending calls end with the run.
        }
      },
      closeStdin: (): void => {
        try {
          child.stdin?.end();
        } catch {
          // Already closed.
        }
      },
      kill: (): void => {
        try {
          child.kill("SIGKILL");
        } catch {
          // Already gone.
        }
      },
      done,
    };
  }

  /**
   * Builds the container argument vector.
   *
   * Delegates to the module-level {@link buildContainerArgs} so the argument
   * construction is testable without spawning anything.
   */
  private buildContainerArgs(
    request: SandboxRunRequest,
    interactive = false,
  ): string[] {
    return buildContainerArgs(
      {
        image: this.config.image,
        user: this.user,
        workdir: this.workdir,
        ...(this.ociRuntime !== undefined ? { ociRuntime: this.ociRuntime } : {}),
        ...(this.config.networkAllowlist !== undefined
          ? { networkAllowlist: this.config.networkAllowlist }
          : {}),
      },
      request,
      interactive,
    );
  }

  /**
   * Spawns a process with a hard timeout and no shell.
   *
   * `shell: false` (the default, stated explicitly by not passing `shell`) is
   * essential: with a shell, every argument becomes shell-parsed and the careful
   * argv construction above would be undone.
   */
  private spawnProcess(
    binary: string,
    args: readonly string[],
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<SpawnOutcome> {
    // timeoutMs can originate from flow-supplied tool limits, so clamp it
    // before the timer: an unbounded value pins a pending timer far past any
    // real run, a sub-second one kills the container before it starts.
    const effectiveTimeoutMs = Math.min(
      Math.max(timeoutMs, 1_000),
      MAX_SPAWN_TIMEOUT_MS,
    );
    return new Promise<SpawnOutcome>((resolve, reject) => {
      const child = spawn(binary, [...args], {
        stdio: ["ignore", "pipe", "pipe"],
      });

      let stdout = "";
      let stderr = "";
      let timedOut = false;
      let settled = false;

      // Output is accumulated in memory but the container's own limits bound how
      // much it can produce; the caller truncates for the model afterwards. A hard
      // in-process cap here would risk cutting a diagnosis mid-line.
      child.stdout?.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
      });
      child.stderr?.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });

      const timer = setTimeout(() => {
        timedOut = true;
        // SIGKILL, not SIGTERM: the container runtime forwards a stop request, and
        // a script that ignores termination is exactly the case the timeout exists
        // for. `--rm` still reaps the container.
        child.kill("SIGKILL");
      }, effectiveTimeoutMs); // codeql[js/resource-exhaustion] effectiveTimeoutMs is capped at MAX_SPAWN_TIMEOUT_MS above
      (timer as unknown as { unref?: () => void }).unref?.();

      const onAbort = (): void => {
        child.kill("SIGKILL");
      };
      signal?.addEventListener("abort", onAbort, { once: true });

      const finish = (outcome: SpawnOutcome): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        resolve(outcome);
      };

      child.on("error", (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
        reject(err);
      });

      child.on("close", (code, killSignal) => {
        finish({
          exitCode: code ?? undefined,
          signal: killSignal ?? undefined,
          stdout,
          stderr,
          timedOut,
        });
      });
    });
  }
}

interface SpawnOutcome {
  exitCode?: number;
  signal?: NodeJS.Signals;
  stdout: string;
  stderr: string;
  timedOut: boolean;
}

/**
 * Builds the container argument vector (module-level for tests).
 *
 * Each flag carries the reason it exists. They are not interchangeable defaults:
 * removing any one of them re-opens a specific hole, and the next person to debug
 * a failing script will be tempted to remove exactly the one that matters.
 */
export function buildContainerArgs(
  layout: ContainerArgLayout,
  request: SandboxRunRequest,
  interactive = false,
): string[] {
  const scriptInContainer = path.posix.join(
    layout.workdir,
    // Normalise separators so a Windows-authored relative path still addresses
    // the POSIX mount point correctly.
    request.relativeScriptPath.split(path.sep).join("/"),
  );

  return [
    "run",
    // Never leave a container behind. A reaper for orphaned containers would be a
    // second system to keep correct.
    "--rm",
    // No TTY. For a one-shot run stdin is closed as well, so the script cannot
    // prompt and hang waiting for input that will never arrive — a wedged
    // container that only the timeout resolves. An RPC run opens stdin on
    // purpose: that is the channel its calls are answered on.
    interactive ? "--interactive=true" : "--interactive=false",
    // Isolation tier (ADR 0064). Placed before the image so it is
    // part of the `docker run` option space, never parsed as the image name.
    // The startup probe has already confirmed the daemon knows
    // this runtime; there is deliberately no fallback to the default here.
    ...(layout.ociRuntime !== undefined
      ? ["--runtime", layout.ociRuntime]
      : []),
    // Unprivileged. A container escape should not begin as root, and files
    // written into the mounted workspace get an unprivileged owner.
    "--user",
    layout.user,
    // No new privileges: blocks setuid binaries inside the image from elevating.
    "--security-opt",
    "no-new-privileges",
    // Drop every Linux capability. A script needs none of them; leaving even
    // CAP_NET_RAW or CAP_CHOWN available is gratuitous attack surface.
    "--cap-drop",
    "ALL",
    // Read-only root filesystem. The image cannot be modified, so nothing can be
    // planted for a later run and no package manager can write.
    "--read-only",
    // A writable /tmp is still needed (interpreters use it), so it is a bounded
    // tmpfs — in memory, size-capped, gone when the container exits. `noexec`
    // stops a script from writing a binary there and running it.
    "--tmpfs",
    `/tmp:rw,noexec,nosuid,size=${request.limits.tmpfsMb}m`,
    // Network off by default. This is the single most important flag: a script
    // with network access can exfiltrate the workspace it was given to analyse.
    // `bridge` here is only reachable when the operator enabled network AND
    // (outside production) accepted an unbounded egress, or configured the
    // allowlist the prod gate requires — enforcement of that list
    // lives in the egress proxy / network policy, not in this flag.
    "--network",
    request.network === "none" ? "none" : "bridge",
    // Memory ceiling. Without it one script can push the host into swap or OOM.
    "--memory",
    `${request.limits.memoryMb}m`,
    // Disable swap by matching the swap limit to the memory limit: a script that
    // exceeds memory should fail fast, not degrade the host by swapping.
    "--memory-swap",
    `${request.limits.memoryMb}m`,
    "--cpus",
    String(request.limits.cpus),
    // Process ceiling, so a fork bomb hits a limit rather than the host's PID
    // space.
    "--pids-limit",
    String(request.limits.pids),
    // Only this assistant's workspace is visible, and it is the only writable
    // path. The isolation boundary of the whole feature is this one mount.
    "--volume",
    `${request.workspacePath}:${layout.workdir}:rw`,
    "--workdir",
    layout.workdir,
    // An empty environment. Inheriting the host environment would hand the
    // script every secret the server process holds.
    "--env",
    "HOME=/tmp",
    "--env",
    "PATH=/usr/local/bin:/usr/bin:/bin",
    // Interpreters buffer stdout when it is not a TTY; unbuffered output means a
    // timeout still yields the output produced so far instead of nothing.
    "--env",
    "PYTHONUNBUFFERED=1",
    // No writes to __pycache__ in the (read-only) image, and no stray files in
    // the mounted workspace.
    "--env",
    "PYTHONDONTWRITEBYTECODE=1",
    // The allowlist the operator configured, visible to the script so a blocked
    // request fails with "not on the allowlist" rather than a silent timeout.
    // Informational only — the container cannot widen it, and enforcement is
    // external.
    ...(request.network !== "none" && layout.networkAllowlist !== undefined
      ? [
          "--env",
          `ATF_SANDBOX_EGRESS_ALLOWLIST=${layout.networkAllowlist}`,
        ]
      : []),
    layout.image,
    INTERPRETER_BINARIES[request.interpreter],
    scriptInContainer,
    // Arguments are separate argv entries, never concatenated into a shell
    // string, so quoting and injection do not arise.
    ...request.args,
  ];
}

/**
 * Classifies how a run ended.
 *
 * Exit code 137 is the container-runtime convention for SIGKILL, which covers both
 * our timeout kill and the kernel's OOM killer. They are distinguished by whether
 * our timer fired, because the two need different advice: shorten the work versus
 * process less data at once.
 */
function classifyOutcome(outcome: SpawnOutcome, _limits: SandboxLimits): SandboxRunStatus {
  if (outcome.timedOut) return "timeout";
  if (outcome.exitCode === 0) return "completed";
  if (outcome.exitCode === 137 || outcome.signal === "SIGKILL") {
    return "out-of-memory";
  }
  // 125 = the runtime itself failed (bad flag, missing image); 126/127 = the
  // command could not be executed or was not found. All three are infrastructure
  // faults rather than script faults, and telling the model to fix its script
  // would send it in circles.
  if (outcome.exitCode === 125 || outcome.exitCode === 126 || outcome.exitCode === 127) {
    return "runtime-error";
  }
  return "failed";
}

/** Builds the model-facing summary for a run outcome. */
function summarize(
  status: SandboxRunStatus,
  exitCode: number | undefined,
  limits: SandboxLimits,
  truncated: boolean,
): string {
  const truncationNote = truncated
    ? " Output was truncated; the middle is missing, so do not assume the omitted part was empty."
    : "";
  switch (status) {
    case "completed":
      return `The script completed successfully.${truncationNote}`;
    case "failed":
      return (
        `The script exited with code ${exitCode ?? "unknown"}. Read stderr for the cause, fix the ` +
        `script, and run it again.${truncationNote}`
      );
    case "timeout":
      return (
        `The script was stopped after ${limits.timeoutMs / 1000} seconds. Any output above is what it ` +
        "produced before being stopped. Split the work into smaller steps or process less data per run." +
        truncationNote
      );
    case "out-of-memory":
      return (
        `The script was killed, most likely for exceeding the ${limits.memoryMb} MB memory limit. ` +
        "Process the data in chunks instead of loading it all at once." +
        truncationNote
      );
    case "runtime-error":
      return (
        "The container runtime could not run the script (bad image, missing interpreter, or a " +
        "runtime fault). This is an infrastructure problem, not a problem with your script: report " +
        "it to the user instead of rewriting the script."
      );
  }
}
