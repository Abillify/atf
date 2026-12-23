# Production-profile example manifest

This directory is the reference deployment for the `production` profile
(ADR 0065, ADR 0074): [`atf.yaml`](atf.yaml) declares the stack,
[`gate/config.yaml`](gate/config.yaml) is the Gate's own configuration.
Unlike the [quickstart example](../atf.yaml) — unauthenticated, single-tenant,
dev profile — this one shows what every production gate in the four services
expects: OIDC on every edge, multi-tenancy with row level security, secrets
only as `file:` references, asymmetric (EdDSA) transaction tokens, gVisor
sandboxing and an approval-governed Gate.

Every hostname lives under `example.test` and every secret path under
`/run/secrets/...`. Copy the files, replace the names, generate the keys
below — the structure is the deliverable, the names are placeholders.

## Render and check

```sh
# Render the per-service env files (runtime.env, search.env, extract.env,
# gate-prod.env + gate-prod.config.yaml fragment):
bun run atf-config render deploy/examples/production/atf.yaml --out /tmp/atf-render

# One-pass check of the rendered deployment:
bun run atf-doctor --manifest deploy/examples/production/atf.yaml
```

The committed manifest uses **container paths** (`/run/secrets/...`,
`configDir: /config`) because that is how the deployment runs. On a developer
machine neither exists, so the doctor reports `config_dir: fail` for the Gate
and a config error per secret. To check the example locally, substitute the
paths for real files:

```sh
secrets=/tmp/atf-secrets
mkdir -p "$secrets" /tmp/atf-gate-config

# Asymmetric keys (Ed25519 PKCS#8 PEM):
openssl genpkey -algorithm ed25519 -out "$secrets/evidence-signing-key.pem"
openssl genpkey -algorithm ed25519 -out "$secrets/receipt-signing-key.pem"
openssl genpkey -algorithm ed25519 -out "$secrets/transaction-signing-key.pem"
openssl genpkey -algorithm ed25519 -out "$secrets/gate-approval-signing-key.pem"

# Opaque secrets (>= 32 chars of entropy):
for name in monitoring-ticket-secret sandbox-runner-token \
            search-converter-token extract-search-token; do
  openssl rand -hex 32 > "$secrets/$name"
done

# Database URLs — app role and RLS operator role, per service:
for name in runtime-database-url runtime-database-operator-url \
            search-postgres-url search-postgres-operator-url \
            extract-database-url extract-database-operator-url; do
  printf 'postgresql://atf:changeme@db.example.test:5432/atf' > "$secrets/$name"
done

cp deploy/examples/production/gate/config.yaml /tmp/atf-gate-config/
sed -e 's|/run/secrets/|'"$secrets"'/|g' \
    -e 's|configDir: /config|configDir: /tmp/atf-gate-config|' \
    deploy/examples/production/atf.yaml > /tmp/atf-prod-check.yaml

bun run atf-doctor --manifest /tmp/atf-prod-check.yaml
```

Every row should be `ok` or `warn` — no `fail`. The warnings are the
deployment's conscious trade-offs (HS256-free transactions already avoided;
e.g. single-replica notes or empty `requiredGroups` if you enable the monitor).

## Which file needs which key

| Secret file (`/run/secrets/…`) | Consumed by | How to generate |
| --- | --- | --- |
| `evidence-signing-key.pem` | Runtime (`EVIDENCE_SIGNING_KEY_FILE`, from `keys.evidence`) | `openssl genpkey -algorithm ed25519` |
| `receipt-signing-key.pem` | Runtime (`RECEIPT_SIGNING_KEY_FILE`, from `keys.receipts`) | `openssl genpkey -algorithm ed25519` |
| `transaction-signing-key.pem` | Runtime (`TRANSACTION_SIGNING_KEY_FILE`, EdDSA) | `cd apps/runtime && bun run scripts/cli.ts keys generate --purpose transaction` (or `openssl genpkey -algorithm ed25519`) |
| `gate-approval-signing-key.pem` | Gate (`MCPGATE_APPROVAL_SIGNING_KEY_FILE`) | `openssl genpkey -algorithm ed25519` |
| `monitoring-ticket-secret` | Runtime (`MONITORING_TICKET_SECRET_FILE`) | `openssl rand -hex 32` |
| `sandbox-runner-token` | Runtime + sandbox runner sidecar | `openssl rand -hex 32` |
| `search-postgres-url` / `-operator-url` | Search (`POSTGRES_URL_FILE`, `POSTGRES_OPERATOR_URL_FILE`) | DDL: app role + RLS operator role (ADR 0061) |
| `search-converter-token` | Search → Extract converter call | `openssl rand -hex 32` |
| `extract-database-url` / `-operator-url` | Extract (`EXTRACT_DATABASE_URL_FILE`, `EXTRACT_DATABASE_OPERATOR_URL_FILE`) | DDL: app role + RLS operator role |
| `extract-search-token` | Extract → Search writes | `openssl rand -hex 32` (needs the `vectorsearch.write` scope) |
| `runtime-database-url` / `-operator-url` | Runtime (`DATABASE_URL_FILE`, `DATABASE_OPERATOR_URL_FILE`) | DDL: app role + RLS operator role |

In addition the orchestrator must inject:

- `ATF_LLM_API_KEY` — the provider key (`providers[].apiKey: env:…`; the
  renderer rejects `file:` for provider keys on purpose, so the key stays in
  the secret store the orchestrator reads).
- The Gate client secret if the monitor is enabled (`clientSecretEnv` in
  `gate/config.yaml`).

## Design notes (why the manifest looks like this)

- **No `preset`.** The compliance presets imply a policy file and the
  regulated-only fatals (audit anchor, egress list); the example states each
  control explicitly instead so every setting is visible.
- **`keys.transaction` is absent on purpose.** It renders the HS256 shared
  secret; HS256 transaction tokens are **fatal in the production profile
  since 0.38**. The Runtime signs EdDSA
  (`TRANSACTION_SIGNING_ALG: EdDSA` + `TRANSACTION_SIGNING_KEY_FILE`) and
  publishes the public key under
  `/.well-known/atf-transaction-jwks.json`; Search verifies it via
  `TRANSACTION_JWKS_URI`. The Gate verifies the same way via
  `MCPGATE_TRANSACTION_JWKS_URI` once transaction enforcement is turned on
  there — which additionally needs `MCPGATE_TRANSACTION_REDIS_URL` (the
  replay ledger must survive replicas and restarts), so the example leaves
  Gate-side enforcement off and says so.
- **`AGENT_TRANSACTION_AUDIENCES`** maps server name → audience. The manifest
  renders the Gate entry from `transactionAudience`; the override adds
  `"vectorsearch"` so Search calls carry the audience Search verifies
  (`TRANSACTION_AUDIENCE: vectorsearch`).
- **`API_OIDC_ISSUERS` overrides on Search and Extract.** The renderer emits
  issuer + audience only; the production gates additionally require
  `tenantClaim` (with tenant isolation) and `scopesClaim` (with authz) on
  every entry — and emit nothing at all for Extract. The full JSON in the
  override is the shape both gates accept. `AUTHN_MODE` is inferred from it
  on Search/Extract; the Runtime does not infer and needs the explicit
  `AUTHN_MODE: oidc`.
- **Sandbox**: production defaults already pick the runner sidecar and
  gVisor; the manifest states them and provides the runner token (fatal
  without it). `SANDBOX_NETWORK_ENABLED=false` because an enabled sandbox
  network without `SANDBOX_NETWORK_ALLOWLIST` is fatal.
- **Tool policy** (ADR 0011): the Runtime does not start in this profile without a
  `tool-authz.json` in its flows directory. The manifest renders environment
  files only, so put the policy next to your flows. An intended allow-all is
  `{ "defaultAction": "allow", "rules": [] }`.
- **Approver rules** (ADR 0060): `APPROVAL_GATE_ENABLED` +
  `APPROVAL_REQUIRE_DIFFERENT_APPROVER` on the Runtime, mirrored by
  `policies.approval.requireDifferentApprover` and the write-tool
  `effect: approval` rule in `gate/config.yaml`. With approval rules
  present the Gate demands a signing key — hence
  `MCPGATE_APPROVAL_SIGNING_KEY_FILE`.
- **`converter: isolated`**: `local` forks converters inside Extract and is a
  production fatal.
- **RLS split** (ADR 0061): every service gets an application connection and
  a separate operator connection (`*_OPERATOR_URL`); with
  `TENANT_RLS_REQUIRED=true` the services refuse a superuser/BYPASSRLS role
  at startup.

## Negative case

The production profile must fail loudly when a control is missing. Removing
`keys.evidence` from the manifest (and the `EVIDENCE_SIGNING_KEY_FILE` it
renders) makes the Runtime posture report a **fatal** — evidence signatures
are a core guarantee. See `scripts/atf-doctor.test.ts` for the automated
version of both directions.
