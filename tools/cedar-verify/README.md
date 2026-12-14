<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# cedar-verify — symbolic Cedar policy verifier (dev/CI tool)

A thin Rust primitive runner over
[`cedar-policy-symcc`](https://crates.io/crates/cedar-policy-symcc) (exact pin
`=0.9.1`, which pins `cedar-policy =4.15.0` — the same Cedar language version
as the runtime's `@cedar-policy/cedar-wasm` 4.15.0, ADR 0051/0067). It is a
development and CI tool and is never shipped to a deployment.

## Division of labour: `policy prove` vs `policy verify-smt`

The repository verifies policy invariants on two complementary surfaces.
Neither replaces the other (ADR 0067, decision 5).

| | `policy prove` | `policy verify-smt` |
| --- | --- | --- |
| Method | Bounded enumeration | Symbolic compilation to SMT + solver |
| Executor | `apps/runtime/src/policy/policy-prove.ts` (Bun) | this binary, driven by `apps/runtime/src/graph/cedar/smt-invariants.ts` via `bun run scripts/cli.ts policy verify-smt` |
| Covers | Flows, nodes, roles, the compliance policy, the tool inventory — everything the runtime machinery evaluates point by point | The exported Cedar decision set (what `cedar-translate.ts` emits and the WASM engine decides), quantified over **all** well-formed requests |
| Does not cover | Anything outside the enumerated universe (tenant ids, tool ids, argument values beyond the declared set) | Flows, nodes and the compliance policy — layers that are not part of the Cedar policy set (the approval gate and the tool inventory enter only through the named analysis model) |
| Counterexample | A named point (tool, flow, node, role) | A concrete request + entity store synthesised by the solver, re-checked with the Cedar authorizer before it is reported |
| Report | `atf.policy-proof`, Ed25519-signable, `atf-verify --policy-proof` | `atf-cedar-smt-verify/1`, Ed25519-signable (`--signing-key-file`), shown in the compliance dossier |

Use `policy prove` for claims about flows, nodes and the compliance policy.
Use `policy verify-smt` for claims that must hold for every well-formed
request against the tool-authorization policy set — cross-tenant isolation,
"no write without approval", "a deny rule is never overridden".

## How it works

The binary reads one JSON document on stdin — a Cedar schema, one or two named
policy sets, and a list of checks, each one primitive (`always-allows`,
`always-denies`, `implies`, `equivalent`, `disjoint`, `never-errors`) — and
writes one JSON report on stdout. All ATF knowledge (encoding an invariant
into primitives, the approval model, tenant pairs, translation disjointness)
lives in TypeScript, where it is unit-tested against the same translation the
engine uses. The Rust side contains no ATF semantics.

Every counterexample is replayed with `Authorizer::is_authorized` (the same
Cedar version) before it is reported; a counterexample the authorizer does not
confirm is reported as an error, never as a violation.

## Running

Normally invoked through the runtime CLI (from `apps/runtime`):

```bash
bun run scripts/cli.ts policy verify-smt \
  --invariants ../../deploy/examples/policy-verification/policy-invariants.yaml \
  --tool-authz ../../deploy/examples/policy-verification/tool-authz.example.json \
  --tools ../../deploy/examples/policy-verification/tools.example.json
```

The binary itself is found by walking up from the working directory for
`tools/cedar-verify/target/release/cedar-verify`, or given via
`ATF_CEDAR_VERIFY_BIN`. The solver defaults to `cvc5` (reference solver,
`CVC5` or `PATH`); any interactive SMT-LIB-2 process works via
`ATF_CEDAR_VERIFY_SOLVER`, e.g. `ATF_CEDAR_VERIFY_SOLVER="z3 -in"`.

Build: `cargo build --release --manifest-path tools/cedar-verify/Cargo.toml`.
CI (`.github/workflows/ci.yml`, job "Cedar symbolic verification") runs fmt,
`cargo deny` (`deny.toml`), `cargo audit`, a release build, and the example
policies from `deploy/examples/policy-verification/` against a checksum-pinned
Z3.
