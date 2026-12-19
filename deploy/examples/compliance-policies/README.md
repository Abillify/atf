# Compliance policy templates

Neutral, synthetic starting points for `compliance-policy.yaml` and the base
policies it inherits from via `extends` (ADR-0009). These files are **not**
loaded at runtime — the runtime only reads `FLOWS_DIR/compliance-policy.yaml`
and the base files that file references. Copy what you need into your flows
directory and adapt every provider, model, region, tool pattern, tenant and
retention period to your deployment. None of this is legal or regulatory
advice.

| File | Purpose |
| --- | --- |
| `gdpr-baseline.yaml` | Base policy: EU data residency for personal data, a global legacy-model block, audit verbosity for approvals. |
| `local-only-personal.yaml` | Extends the baseline: personal data may only go to on-premise/self-hosted providers. |
| `approve-writing-tools.yaml` | Requires human approval for every write/delete tool, scoped to one flow family. |
| `iso-iec-42001.mapping.example.yaml` | Customer framework mapping for the OSCAL export (ADR 0078): assigns ISO/IEC 42001 topics to ATF controls. Referenced from `oscal.mappings` in a policy, **not** a policy document itself. Clause numbers are `TODO(human)` — fill them in from your licensed standard. |

## Inheritance and scoping

- `extends: <name>` pulls in a base policy (relative to this file, extension
  optional). The child's rules win: for data/approval/retention/audit rules a
  child entry replaces the base entry for the same key, and `modelRules`
  combine as a union. `failClosed` and `scopes` are inherited unless the child
  sets them.
- `scopes: [...]` confines a policy to matching requests (tenant / flow /
  provider / model, `*` wildcards allowed). A policy without `scopes` is
  global. A scoped policy still governs requests whose tenant or flow is
  unknown, so scoping never opens a bypass.

Validate a candidate before deploying it:

```bash
bun apps/runtime/scripts/cli.ts validate <flows-dir>
```
