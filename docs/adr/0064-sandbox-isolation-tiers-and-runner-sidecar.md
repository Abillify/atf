<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 64. Sandbox isolation tiers and a runner sidecar

Date: 2026-12-13

## Status

Accepted (2026-12-15). Implemented: the isolation tiers, runner sidecar and Wasm
code mode below are in force (production defaults `gvisor` / `runner` / `wasm`).

## Context

Model-authored code runs in two places. Scripts (`sandbox/sandbox-service.ts` →
`sandbox/docker-backend.ts`) run one interpreter in a throw-away container with the
assistant's own workspace mounted. Code-mode programs
(`sandbox/tool-program.ts`, ADR 0048) run generated JavaScript in the same kind of
container and call bridged tools over an NDJSON stdio RPC.

Both share one structural weakness: the **Runtime process itself holds the
container-daemon access**. `ContainerSandboxBackend` spawns `docker`/`podman`
directly, so the process that also holds the database credentials, the OIDC secret
and the signing keys is the process that can talk to the daemon. A prompt injection
that achieves code execution inside the Runtime — not the sandbox — gets daemon
access and with it the ability to start a privileged container. The ADR that
introduced the converter sidecar for Extract (ADR 0028) exists for exactly this
reason: the component that parses attacker-controlled bytes is separated from the
component that holds the secrets. The sandbox is the same shape of problem and was
never separated.

The second weakness is the kernel. The hardening flags in `buildContainerArgs`
(`--cap-drop ALL`, `no-new-privileges`, read-only rootfs, bounded tmpfs, network
off) are real, but every container still shares the host kernel with the Runtime.
A kernel vulnerability is a sandbox escape, and runc offers no second layer against
it. gVisor (`runsc`) intercepts syscalls in userspace and Kata runs each container
in a micro-VM; both are selected with a single `--runtime=` flag on the same
argument vector, so the hardening flags carry over unchanged.

The third weakness is specific to code mode. A code-mode program is pure
computation plus tool calls: the generated prelude touches only `process.stdout`,
`process.stdin`, `JSON`, `console`, `Promise`/`Map` and the bridged functions —
never the filesystem or the network (verified in `buildToolProgramScript`). Running
that in a full container pays container startup for a workload that needs an
interpreter and a pipe. An in-process Wasm interpreter gives a smaller boundary
(no filesystem, no network, no process) with per-run isolation and interrupt-based
time limits.

Decisions D-04 and D-08 fix the production posture: production scripts run under
gVisor (or Kata), code mode runs in Wasm; the Runtime may keep direct daemon access
only outside `production`, and in production only through a runner sidecar.

## Decision

### Three isolation tiers (`SANDBOX_ISOLATION`)

`SANDBOX_ISOLATION=container | gvisor | kata` selects the OCI runtime for the
container backend.

- `container` — today's behaviour, runc (the daemon default). No `--runtime` flag.
- `gvisor` — `--runtime=<name>`, default name `runsc`.
- `kata` — `--runtime=<name>`, default name `kata-runtime`.

The runtime name is configurable through `SANDBOX_OCI_RUNTIME` because operators
register runtimes under arbitrary names in the daemon config; the tier only picks
the default. The flag is added to the existing argument vector, so every hardening
flag applies identically on all three tiers — a tier is not a weaker path.

The default is `container` everywhere except the production operational profile,
where it is `gvisor` (D-04). A deployment whose daemon has no gVisor sets
`SANDBOX_ISOLATION=container` explicitly; the startup probe (below) makes the
difference visible instead of failing at the first run.

### Startup probe for the requested runtime

`ContainerSandboxBackend.probe()` already answers "is the daemon reachable". A
second probe, `probeRuntimes()`, reads `docker info --format '{{json .Runtimes}}'`
(podman: `podman info --format '{{json .Client.DefaultRuntime}}'` plus the
runtimes map where present) and reports whether the configured OCI runtime is
registered. When `SANDBOX_ISOLATION` demands a runtime the daemon does not have:

- production: startup refuses (the posture was promised and cannot be met);
- otherwise: a warning, and the backend keeps running with the daemon default so a
  development box without gVisor still works.

The probe runs once at startup, like the existing one — the answer does not change
while the process lives.

### Network egress in production

Today `--network bridge` is used whenever `SANDBOX_NETWORK_ENABLED=true`, in every
environment. There is no allowlist anywhere in the sandbox path (verified: no
egress-allowlist exists in `sandbox/`). A bridge network in production means a
script can reach the host network namespace's other containers and, depending on
firewalling, the internet — which is the exfiltration path the policy module names
as the reason for `none`.

Rule: `SANDBOX_NETWORK_ENABLED=true` combined with `APP_ENV=production` is fatal in
the production gate **unless** `SANDBOX_NETWORK_ALLOWLIST` is set. The allowlist is
a comma-separated list of `host:port` destinations; when set, the container still
runs with `--network none` and egress is expected to be enforced by the operator's
network layer (the sidecar's egress proxy or a documented firewall), which ATF
records in the run's audit metadata but does not implement itself. Without the
allowlist there is no way to give a production script network access at all. This
is a breaking change for any production deployment that had egress enabled; UPGRADE
documents it.

### Runner sidecar (`SANDBOX_MODE=direct|runner`)

The daemon access moves out of the Runtime into a **runner** process that listens
on a Unix socket. The Runtime becomes a client.

- `sandbox/runner-protocol.ts` — NDJSON request/response frames, one frame per
  line, size-capped with the same `MAX_FRAME_BYTES` discipline as
  `tool-program.ts`. Frames: `run` (a plain script run), `run_rpc_open` /
  `run_rpc_frame` / `run_rpc_close` (an RPC run whose stdout lines stream back),
  plus `probe` and `probe_runtimes`. Every response is either `result` (a
  serialised `SandboxRunResult`) or `error`.
- `sandbox/runner-server.ts` — the listening side. It re-validates every request
  independently of the client: the workspace path must be inside a configured
  workspace root, the interpreter must be in the closed set, the limits must not
  exceed the runner's own maxima. Then it executes through the existing
  `ContainerSandboxBackend`. Re-validation is the point: a compromised Runtime must
  not be able to ask the runner for a run the Runtime itself would have refused.
- `sandbox/runner-client.ts` — implements the same `SandboxBackend` interface the
  service already uses, so `SandboxService` does not care which side the backend
  lives on.
- Authentication: the socket's filesystem permissions are the primary boundary
  (only the Runtime and runner containers mount the socket volume), plus a shared
  token supplied through `SANDBOX_RUNNER_TOKEN_FILE` (the `*_FILE` pattern, ADR
  0040). The first frame of every connection must present the token; a mismatch
  closes the connection without a response. The token is required in production
  and optional in development, where the socket alone is the boundary — the same
  stance the Extract converter takes, with the token added because the sandbox
  socket can start processes.

`SANDBOX_MODE=direct|runner` selects the client. Default `direct` outside
production, `runner` in production (D-08). The production gate makes
`SANDBOX_ENABLED=true` with `SANDBOX_MODE=direct` fatal.

The runner ships as a second entry point in the Runtime image
(`apps/runtime/src/sandbox/runner-main.ts`, mirroring how the Extract converter is
a second entry in the Extract image), and as a sidecar container in the Compose and
Helm examples. The Runtime container in the sidecar configuration mounts the socket
volume and **no** Docker socket; the runner container mounts the Docker socket and
the workspace root.

### Wasm tier for code mode (`SANDBOX_CODE_MODE=wasm`)

Code mode gains a Wasm execution backend, selected by the deployment variable
`SANDBOX_CODE_MODE` (`container | wasm`) rather than a per-node flow key — the
implementation note below records why. `sandbox/wasm-backend.ts` runs the
generated program in a Wasm JavaScript interpreter — QuickJS compiled to Wasm,
used through the `quickjs-emscripten` package (MIT, verified against the
registry at implementation time; license check per `licenses/README.md`).

- Same frame protocol: the host feeds the handshake to the interpreter's virtual
  stdin and parses every produced line with `parseProgramFrame`, the exact function
  the container path uses. Tool calls are answered through a host function instead
  of a pipe, but the validation is the same code, so a frame that is a protocol
  violation over stdio is a protocol violation in Wasm too.
- Limits from `sandbox/policy.ts`: wall-clock deadline enforced with the
  interpreter's interrupt handler (a callback checked on every instruction), memory
  capped by the runtime's heap ceiling, tool-call count and output size capped by
  the existing code-mode constants. Exceeding any of them ends the run with the
  same status classification the container path produces.
- Isolation per run: a fresh interpreter instance per program, destroyed after. No
  state — not a global, not a heap allocation — survives from one run to the next.
- No filesystem, no network, no process access: the interpreter host object exposes
  only the stdin/stdout pipes the prelude uses.

The default code-mode backend stays `container`; `wasm` is selected per
deployment with `SANDBOX_CODE_MODE`, whose default is `wasm` in production and
`container` elsewhere (D-04). The original sketch of this ADR offered `wasm` as
a fourth `codeMode.engine` value; implementation chose the deployment variable
instead, for two reasons. First, the engine is decided where the execution
machinery is decided — the same place `SANDBOX_MODE` and `SANDBOX_ISOLATION`
live — so an operator sees one knob per boundary rather than one per node plus
one per deployment. Second, a flow author choosing `wasm` per node would put a
security-posture decision into a reviewed artefact that a different deployment
may not even offer: a deployment without the Wasm engine would silently run
such a node in a container, which is the opposite of fail-closed. With the
variable, a deployment that cannot initialise the engine reports code mode
unavailable instead (the startup probe logs it; programs are refused by policy,
never silently downgraded). The `dataflow` engine of ADR 0054 is untouched and
remains a per-node choice, because there the value labels are the point, not
the isolation.

Implementation notes (verified against `quickjs-emscripten` 0.32.0):

- **One fresh Wasm module per run, not one runtime reused.** An out-of-memory
  error raised inside an async continuation leaves QuickJS's object list
  non-empty, and freeing that runtime then triggers a hard abort inside the
  Wasm module. Caught in JavaScript it costs the run, but the module is
  poisoned for every later run. Instantiating a module per run (~4 ms, the
  WASM blob itself is cached by the loader) bounds the blast radius of such an
  abort to the run that caused it.
- **Host-side deadline, not only the interrupt handler.** The interrupt
  callback is only consulted while JavaScript executes, so a program parked on
  a pending promise would never reach it. A host timer marks the run timed out
  and wakes the pump; the interrupt handler enforces the same deadline while
  code is actually running.
- **Status classification follows host flags first.** An OOM raised inside a
  host callback can surface as an opaque rejection whose text says nothing
  useful, so `killed` / `timedOut` / engine-fault flags decide the status
  before any error text is read. The resulting statuses and exit codes are the
  container contract's (SIGKILL is 137 here too), and the model-facing
  summaries are the container backend's, so a run that moved to Wasm reads the
  same to the model.
- **`cpus`, `pids` and tmpfs limits do not map.** They are container
  properties; the Wasm tier is in-process and its program has no filesystem at
  all. Wall clock, heap size, tool-call count and output size carry over from
  `sandbox/policy.ts` unchanged.

## Consequences

- The Runtime no longer needs the Docker socket in production. That removes the
  highest-value container-escape target from the process holding the secrets.
- Three tiers and two modes mean more configuration surface. The defaults are the
  safe values and the production gate refuses the unsafe combinations, so the
  surface is mostly "confirm what production already requires".
- gVisor/Kata cost startup time and some syscall-heavy workloads. The sandbox runs
  in a background analysis step, not a user-visible reply (the reasoning that
  already chose ephemeral containers over warm ones), so the cost is acceptable.
- The runner is a second process to operate. The Compose and Helm examples make the
  intended topology explicit; running without it outside production is unchanged.
- Wasm removes the container from code mode entirely, which also removes the
  workspace mount: a Wasm code-mode program has no files, only tool calls. That is
  a capability reduction, and it is deliberate — the prelude never used files.
- Frame parsing becomes a fuzz target worth testing directly; a property test
  covers that arbitrary bytes never produce a tool call.
- Breaking: production with `SANDBOX_NETWORK_ENABLED=true` and no allowlist refuses
  to start; production with `SANDBOX_MODE=direct` refuses to start. Both are
  documented in `docs/UPGRADE.md`.
