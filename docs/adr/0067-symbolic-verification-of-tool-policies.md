<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 67. Symbolic verification of tool policies

Date: 2026-12-14

## Status

Accepted (2026-12-14).

## Context

ADR 0051 introduced Cedar as an opt-in decision engine for tool authorization.
The only analysis the repository has since then is `policy prove`
(`apps/runtime/src/policy/policy-prove.ts`): a bounded checker that enumerates
a finite universe (tools × flows × nodes × roles) and evaluates the existing
policy machinery on each point. Its own doc comment states the limitation:
"The Cedar WASM build has no SMT analysis." A proof there means "no point of
this universe fails" — it says nothing about tenant ids, tool ids or argument
values outside the enumerated set.

This ADR wants invariants like "no tool without `readOnlyHint` is allowed without
approval" proven for **all** well-formed requests. That requires symbolic
compilation of the Cedar policy set to SMT and a solver.

### State of the art (checked 2026-12-14, not from memory)

Sources: `github.com/cedar-policy/cedar` (workspace layout,
`cedar-policy-symcc/README.md`, `cedar-policy-symcc/Cargo.toml`,
`cedar-policy-symcc/CHANGELOG.md`), crates.io, and a local build of the crate
against the ATF request model.

- The Cedar project ships a symbolic compiler as its own crate,
  **`cedar-policy-symcc`**, in the `cedar-policy/cedar` workspace. Latest
  release at the time of writing: **0.9.1** (tag `cedar-policy-symcc-v0.9.1`,
  2026-11-25). It is on crates.io and builds with the toolchain available
  here (rustc 1.100).
- `cedar-policy-symcc` 0.9.x depends on `cedar-policy = "=4.15.0"` and
  `cedar-policy-core = "=4.15.0"` (exact pins). The runtime's WASM build is
  `@cedar-policy/cedar-wasm` **4.15.0**, i.e. the same Cedar language version —
  the policies `cedar-translate.ts` emits for the WASM engine are the policies
  the symbolic compiler analyses, with no translation gap.
- Verified properties (each with a `check_*_with_counterexample_opt` variant
  that synthesises a concrete request and entity store):
  `check_never_errors_opt`, `check_always_allows_opt`, `check_always_denies_opt`,
  `check_implies_opt` (subsumption), `check_equivalent_opt`,
  `check_disjoint_opt`. The symbolic compiler and these checks are themselves
  modelled and verified in Lean (`cedar-policy/cedar-spec`), so a `holds` is a
  statement about the Lean semantics, not about a test corpus.
- API shape (0.9.x): `CompiledSchema::new(&schema)` once per schema,
  `CompiledPolicySet::compile(&policy_set, &req_env, &compiled_schema)` per
  request environment, then `CedarSymCompiler::check_*_opt`. The 0.x series
  changes this API in breaking ways roughly every minor release (0.9.0 made
  `CompiledSchema` a required parameter), so the dependency must be pinned
  exactly.
- Solver: the README pins **cvc5 1.3.1** (`CVC5` environment variable or
  `cvc5` on `PATH`, invoked as `cvc5 --lang smt`). The `Solver` trait is
  generic over any interactive SMT-LIB-2 process:
  `LocalSolver::from_command(&mut tokio::process::Command)` spawns it over
  stdin/stdout. A local end-to-end run of the crate's example flow against
  **Z3** (`z3 -in`) worked, including model decoding and re-checking the
  synthesised counterexample with `Authorizer::is_authorized`. cvc5 remains
  the reference solver (it is what the crate's CI and the Lean model target);
  Z3 is a supported convenience path, and the re-check of every counterexample
  through the Cedar authorizer makes a solver defect visible rather than
  silent.
- There is **no official verification CLI**: `cedar-policy-cli` covers
  authorize/validate/format, not the symbolic checks. The analysis is a Rust
  library only. It cannot run in Bun/JavaScript — the WASM package exports no
  symbolic compilation (ADR 0051 already recorded this).

### What SMT can and cannot prove about the ATF policy set

`cedar-translate.ts` emits a decision set that is exactly the native engine's
first-match-wins semantics over the declarative tool-authz policy
(`context.tool`, `context.clientId`/`userId`/`role`, `argsJson`/`argsFloor`/
`argsCeil`). Two runtime layers are **not** part of that set: the approval
gate (`approval-gate.ts`, driven by `readOnlyHint` and
`APPROVAL_REQUIRE_TOOLS`) and the tool inventory itself. An invariant that
mixes the policy set with those layers is therefore only provable against an
**analysis model**: the exported decision set plus the declared tool
annotations, with the runtime layer expressed as an additional Cedar policy
(the approval guard) or as the request restriction of a check. The verifier
must state which model each invariant is proved against; a `holds` is a
theorem about that model, and the model's fidelity to the runtime is covered
by the existing parity tests (`tool-authz-cedar-parity.test.ts`).

## Decision

1. **A small Rust binary `tools/cedar-verify` in this repository.** There is
   no official verification CLI (the context rules that out), so the analysis
   runs through the crate. The binary is a dev/CI tool, never shipped to a
   deployment. It is its own Cargo workspace member with an exact pin
   (`cedar-policy = "=4.15.0"`, `cedar-policy-symcc = "=0.9.1"` — the crate
   itself pins `cedar-policy` exactly, and the 0.x API breaks per minor
   release), a committed `Cargo.lock`, and the same supply-chain treatment as
   Outpost Desktop: `deny.toml`, `cargo deny check` and `cargo audit` in CI.
2. **The binary is a thin primitive runner; the semantics live in TypeScript.**
   It reads one JSON document on stdin — a schema, one or two named policy
   sets, and a list of checks, each one primitive: `always-allows`,
   `always-denies`, `implies`, `equivalent`, `disjoint`, `never-errors` — and
   writes one JSON report on stdout with `holds` / `counterexample` per check.
   Encoding an ATF invariant (approval model, tenant pairs, translation
   disjointness, version diff) into primitives is done by the runtime's
   `policy verify-smt` command in TypeScript, where it is unit-testable with
   `bun test` against the same translation the engine uses. The Rust side
   contains no ATF knowledge and stays reviewable at a few hundred lines.
3. **Solver: cvc5 1.3.1 is the reference, any SMT-LIB-2 process works.** The
   binary uses `CVC5`/`cvc5` on `PATH` by default and accepts
   `ATF_CEDAR_VERIFY_SOLVER` (a command like `z3 -in`) through the crate's
   `LocalSolver::from_command`. CI downloads the pinned cvc5 release; local
   runs may use a locally installed solver. **Every counterexample is
   re-checked** by the binary with `Authorizer::is_authorized` (the same Cedar
   version) before it is reported; a counterexample the authorizer does not
   confirm is reported as an error, never as a violation. Solver output is
   therefore never trusted for a `violated` verdict without a Cedar-side
   replay.
4. **Declared universes stay declared.** The tool inventory and the tenant
   list are finite declared inputs (they are what a deployment exposes); SMT
   quantifies over principals, client/user/role values, argument values and
   entity graphs, not over the inventory. Each invariant's report names its
   model: `policy-set` (pure Cedar, no declared universe) or
   `analysis-model` (policy set plus the named declared inputs).
5. **`policy prove` (bounded enumeration) stays.** It covers flows, nodes and
   the compliance policy — layers SMT does not see. `policy verify-smt`
   complements it for the Cedar decision set. The docs state the split.

## Consequences

- `tools/cedar-verify` is the first Rust workspace outside
  `apps/outpost-desktop`; CI gains a job for it (fmt, deny, audit, build,
  test) modelled on the existing Outpost Rust job.
- The runtime gains `policy export --cedar <dir>` (policy set + `.cedarschema`
  as files) and `policy verify-smt` (invariant file → signed report), reusing
  `cedar-translate.ts` so the analysed set is byte-identical to the decided
  one.
- The verification report is signed with the evidence key like `policy prove`
  and referenced from the compliance dossier, so an audited deployment can
  show *which* policy set was proven against *which* invariants *when*.
- A `holds` is a theorem about the exported policy set and the named model;
  the gap between that model and the running engine is covered by the Cedar
  parity tests, not by SMT. The report says so in words.
