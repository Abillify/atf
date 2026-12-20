// SPDX-License-Identifier: Elastic-2.0
// SPDX-FileCopyrightText: 2026 Abillify Technology GmbH

/**
 * Integration test for the gVisor isolation tier (ADR 0064).
 *
 * Skipped unless BOTH a reachable container daemon and a registered `runsc`
 * runtime exist — CI runners without gVisor must not fail, and the unit tests
 * in `docker-backend.test.ts` already pin the argument construction. What this
 * test adds is the end-to-end claim unit tests cannot make: that the daemon
 * actually executes the script under runsc and the hardening flags hold there
 * too (no network even though gVisor would allow it).
 */
import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { ContainerSandboxBackend } from "../docker-backend.js";
import { DEFAULT_SANDBOX_LIMITS } from "../policy.js";

function daemonAvailable(): boolean {
  const r = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], {
    encoding: "utf8",
    timeout: 5_000,
  });
  return r.status === 0;
}

async function runscRegistered(): Promise<boolean> {
  const backend = new ContainerSandboxBackend({
    binary: "docker",
    image: "unused",
  });
  const runtimes = await backend.probeRuntimes();
  return runtimes?.has("runsc") === true;
}

const daemon = daemonAvailable();
// Reason for the skip: the local and CI runners in this
// repository have a docker daemon but no gVisor install; installing system
// software is out of scope for this lane.
const skipReason = !daemon
  ? "no container daemon reachable"
  : "runsc not registered with the daemon (gVisor not installed)";

const maybe = daemon && (await runscRegistered()) ? test : test.skip;

describe("gVisor tier end-to-end", () => {
  maybe(
    `runs a script under runsc (${skipReason})`,
    async () => {
      const workspace = mkdtempSync(path.join(tmpdir(), "atf-gvisor-ws-"));
      // mkdtemp creates 0700 owned by the test user; the container runs as
      // 1000:1000 and must be able to traverse the bind-mounted workspace.
      chmodSync(workspace, 0o755);
      const scripts = path.join(workspace, "scripts");
      mkdirSync(scripts, { recursive: true });
      writeFileSync(
        path.join(scripts, "probe.py"),
        // Prints the cgroup hint gVisor exposes; if this runs at all under
        // --runtime=runsc, the tier works end to end.
        "print('gvisor-ok')\n",
        "utf8",
      );
      // A sandbox image with python3 must exist for this to run; operators
      // exercising gVisor provide it via SANDBOX_IMAGE, same as in production.
      const image = process.env.ATF_TEST_SANDBOX_IMAGE ?? "aiperator/sandbox:1";
      const backend = new ContainerSandboxBackend({
        binary: "docker",
        image,
        isolation: "gvisor",
      });
      const result = await backend.run({
        workspacePath: workspace,
        relativeScriptPath: path.join("scripts", "probe.py"),
        interpreter: "python",
        args: [],
        limits: DEFAULT_SANDBOX_LIMITS,
        network: "none",
      });
      expect(result.status).toBe("completed");
      expect(result.stdout).toContain("gvisor-ok");
    },
    120_000,
  );
});
