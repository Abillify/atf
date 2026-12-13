// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Container argument construction and the OCI-runtime probe (ADR 0064).
 *
 * The load-bearing assertions: every isolation tier keeps the full hardening
 * flag set (a tier is additive, never a replacement), `gvisor`/`kata` map to
 * the stock runtime names and honour the override, the egress allowlist only
 * reaches the container when network is actually enabled, and a probe that
 * cannot parse the daemon's answer reports "unknown" rather than "empty" —
 * the startup gate must be able to tell those apart.
 */
import { describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  buildContainerArgs,
  probeContainerRuntimes,
  resolveOciRuntime,
  type ContainerArgLayout,
  type SandboxRunRequest,
} from "../docker-backend.js";
import { DEFAULT_SANDBOX_LIMITS } from "../policy.js";

function layout(overrides: Partial<ContainerArgLayout> = {}): ContainerArgLayout {
  return {
    image: "sandbox.test/image:1",
    user: "1000:1000",
    workdir: "/workspace",
    ...overrides,
  };
}

function request(overrides: Partial<SandboxRunRequest> = {}): SandboxRunRequest {
  return {
    workspacePath: "/work/assistants/assistant-1",
    relativeScriptPath: "scripts/report.py",
    interpreter: "python",
    args: [],
    limits: DEFAULT_SANDBOX_LIMITS,
    network: "none",
    ...overrides,
  };
}

/** Every hardening flag that must survive on every tier. */
const HARDENING_FLAGS = [
  "--rm",
  "--security-opt",
  "no-new-privileges",
  "--cap-drop",
  "ALL",
  "--read-only",
  "--tmpfs",
  "--memory",
  "--memory-swap",
  "--cpus",
  "--pids-limit",
  "--user",
  "1000:1000",
] as const;

describe("resolveOciRuntime", () => {
  test("container tier and unset tier use the daemon default", () => {
    expect(resolveOciRuntime(undefined)).toBeUndefined();
    expect(resolveOciRuntime("container")).toBeUndefined();
    // An override without a tier stays inert — the override only names the
    // runtime for a tier that asked for one.
    expect(resolveOciRuntime("container", "runsc")).toBeUndefined();
  });

  test("stock runtime names per tier", () => {
    expect(resolveOciRuntime("gvisor")).toBe("runsc");
    expect(resolveOciRuntime("kata")).toBe("kata-runtime");
  });

  test("SANDBOX_OCI_RUNTIME overrides the stock name", () => {
    expect(resolveOciRuntime("gvisor", "runsc-systrap")).toBe("runsc-systrap");
    expect(resolveOciRuntime("kata", "kata-qemu")).toBe("kata-qemu");
  });
});

describe("buildContainerArgs — isolation tiers (WS08-T02)", () => {
  test("container tier passes no --runtime flag", () => {
    const args = buildContainerArgs(layout(), request());
    expect(args).not.toContain("--runtime");
  });

  test("gvisor tier adds --runtime runsc before the image", () => {
    const args = buildContainerArgs(
      layout({ ociRuntime: resolveOciRuntime("gvisor") }),
      request(),
    );
    const idx = args.indexOf("--runtime");
    expect(idx).toBeGreaterThan(-1);
    expect(args[idx + 1]).toBe("runsc");
    // Before the image name: after it, the daemon would read the option as
    // the command to run.
    expect(idx).toBeLessThan(args.indexOf("sandbox.test/image:1"));
  });

  test("kata tier with an override uses the overridden name", () => {
    const args = buildContainerArgs(
      layout({ ociRuntime: resolveOciRuntime("kata", "kata-qemu") }),
      request(),
    );
    const idx = args.indexOf("--runtime");
    expect(args[idx + 1]).toBe("kata-qemu");
  });

  test("every tier keeps the full hardening flag set", () => {
    for (const ociRuntime of [
      undefined,
      resolveOciRuntime("gvisor"),
      resolveOciRuntime("kata"),
    ]) {
      const args = buildContainerArgs(
        layout(ociRuntime !== undefined ? { ociRuntime } : {}),
        request(),
      );
      for (const flag of HARDENING_FLAGS) {
        expect(args).toContain(flag);
      }
      expect(args).toContain("--network");
      expect(args[args.indexOf("--network") + 1]).toBe("none");
    }
  });

  test("RPC runs stay interactive on every tier", () => {
    const args = buildContainerArgs(
      layout({ ociRuntime: "runsc" }),
      request(),
      true,
    );
    expect(args).toContain("--interactive=true");
    expect(args).toContain("--runtime");
  });
});

describe("buildContainerArgs — egress allowlist (WS08-T04)", () => {
  test("allowlist env appears only with network enabled", () => {
    const offline = buildContainerArgs(
      layout({ networkAllowlist: "api.example.com,cdn.example.test" }),
      request({ network: "none" }),
    );
    expect(
      offline.some((a) => a.startsWith("ATF_SANDBOX_EGRESS_ALLOWLIST=")),
    ).toBe(false);

    const online = buildContainerArgs(
      layout({ networkAllowlist: "api.example.com,cdn.example.test" }),
      request({ network: "egress" }),
    );
    expect(online).toContain(
      "ATF_SANDBOX_EGRESS_ALLOWLIST=api.example.com,cdn.example.test",
    );
    expect(online[online.indexOf("--network") + 1]).toBe("bridge");
  });

  test("no allowlist configured means no allowlist env", () => {
    const args = buildContainerArgs(layout(), request({ network: "egress" }));
    expect(
      args.some((a) => a.startsWith("ATF_SANDBOX_EGRESS_ALLOWLIST=")),
    ).toBe(false);
  });
});

/** Write an executable stub that answers `info --format <fmt>` like a daemon. */
function stubBinary(name: string, body: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), "atf-runtime-probe-"));
  const file = path.join(dir, name);
  writeFileSync(file, `#!/bin/sh\n${body}\n`);
  chmodSync(file, 0o755);
  return file;
}

describe("probeContainerRuntimes (WS08-T03)", () => {
  test("parses the docker JSON object into runtime names", async () => {
    const bin = stubBinary(
      "docker",
      `if [ "$1" = "info" ]; then printf '{"io.containerd.runc.v2":{},"runsc":{"path":"runsc"}}'; exit 0; fi\nexit 1`,
    );
    const runtimes = await probeContainerRuntimes(bin);
    expect(runtimes).toBeDefined();
    expect(runtimes?.has("runsc")).toBe(true);
    expect(runtimes?.has("io.containerd.runc.v2")).toBe(true);
  });

  test("a daemon without the format key reports unknown, not empty", async () => {
    // Non-zero exit and non-JSON output must NOT collapse into an empty set:
    // the production gate treats unknown as "cannot confirm" (fatal), while
    // an empty set is a definite "runtime missing".
    const bin = stubBinary("docker", "echo 'Error: no such format' >&2; exit 1");
    expect(await probeContainerRuntimes(bin)).toBeUndefined();

    const garbage = stubBinary("docker", "echo 'not json' ; exit 0");
    expect(await probeContainerRuntimes(garbage)).toBeUndefined();
  });

  test("a missing binary reports unknown", async () => {
    const missing = path.join(
      mkdtempSync(path.join(tmpdir(), "atf-probe-missing-")),
      "docker",
    );
    expect(await probeContainerRuntimes(missing)).toBeUndefined();
  });

  test("an empty runtime map is a definite empty set", async () => {
    const bin = stubBinary("docker", `if [ "$1" = "info" ]; then printf '{}'; exit 0; fi\nexit 1`);
    const runtimes = await probeContainerRuntimes(bin);
    expect(runtimes).toBeDefined();
    expect(runtimes?.size).toBe(0);
  });
});
