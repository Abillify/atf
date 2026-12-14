# Symbolic policy verification examples

Neutral, synthetic starting points for the symbolic verification of a
`tool-authz.json` policy (ADR 0067). These files are **not** loaded at runtime —
the runtime only reads `FLOWS_DIR/tool-authz.json`. Copy them next to your own
policy, adapt the tenants and tool patterns to your deployment, and run the
checks before you deploy a policy change.

| File | Purpose |
| --- | --- |
| `tool-authz.example.json` | Two-tenant read policy: `search/*` per tenant, `db/write` denied. Deny-by-default. |
| `tools.example.json` | Minimal tool inventory (analysis model): two read-only tools, one write tool. |
| `policy-invariants.yaml` | The three deployment invariants of ADR 0067: no write tool without the approval gate, tenant isolation, denies not overridden. |

## Run the checks

The verifier needs the Rust binary from `tools/cedar-verify` and an SMT solver
(`z3` or `cvc5`):

```bash
cargo build --release --manifest-path tools/cedar-verify/Cargo.toml
cd apps/runtime
ATF_CEDAR_VERIFY_SOLVER="z3 -in" bun run scripts/cli.ts policy verify-smt \
  --invariants ../../deploy/examples/policy-verification/policy-invariants.yaml \
  --tool-authz ../../deploy/examples/policy-verification/tool-authz.example.json \
  --tools ../../deploy/examples/policy-verification/tools.example.json
```

Exit 0 means every invariant holds for **all** requests, not just an
enumerated sample; exit 1 prints a concrete counterexample per violated
invariant. Add `--signing-key-file <key>` to sign the report with your Ed25519
evidence key and `--out smt-verify.json` to write it; point
`CEDAR_VERIFY_REPORT` at that file and the compliance dossier embeds it
(`GET /admin/compliance/dossier`).

The CI job "Cedar symbolic verification" runs exactly this check on the
examples here, and additionally proves that a deliberately open policy is
reported as violated — so the gate cannot silently go green.
