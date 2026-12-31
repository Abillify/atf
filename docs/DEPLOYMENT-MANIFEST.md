# Deployment Manifest (`atf.yaml`)

One file says what a deployment *is*; the environment of every service is
generated from it. The manifest is the declared source, the environment stays
the runtime interface — no service ever reads `atf.yaml`
([ADR 0065](adr/0065-deployment-manifest-as-config-source.md)).

This exists because the full configuration surface is large (every variable is
documented in [CONFIGURATION.md](CONFIGURATION.md)) and operators who have to
set hundreds of variables consistently tend to switch governance off instead.
The manifest encodes the few real decisions — profile, tenancy, identity,
service URLs, TLS, key locations, model providers — and derives the rest.

## Quickstart example

[`deploy/examples/atf.yaml`](../deploy/examples/atf.yaml) is the declared form
of the local quickstart stack:

```yaml
apiVersion: atf.dev/v1alpha1
profile: dev
services:
  runtime: {}
  gate:
    - name: quickstart
      configDir: /config
  search: {}
  extract: {}
providers:
  - name: quickstart
    protocol: openai
    url: http://model-mock:8080/v1
overrides:
  runtime:
    AUTHN_MODE: "disabled"
    APPROVAL_TIMEOUT_MS: "600000"
```

A hardened multi-tenant production deployment fits in under 40 lines —
tenancy, per-audience identity, three Runtime replicas, an isolated converter,
and key references:

```yaml
apiVersion: atf.dev/v1alpha1
profile: production
preset: regulated-multitenant
tenancy:
  mode: multi
  issuerTenants:
    https://idp.example.com/: [acme, globex]
identity:
  oidcIssuer: https://idp.example.com/
  audiences:
    runtime: atf-runtime
    crm: atf-crm-txn
services:
  runtime: { url: https://atf.example.com, replicas: 3 }
  gate:
    - name: crm
      url: https://crm.example.com
      configDir: /etc/atf/gate/crm
      transactionAudience: atf-crm-txn
  search: { url: https://search.example.com }
  extract: { url: https://extract.example.com, converter: isolated }
tls:
  mode: terminated-by-proxy
keys:
  evidence: file:/run/secrets/evidence.pem
  receipts: file:/run/secrets/receipts.pem
  transaction: file:/run/secrets/txn.pem
```

## Rendering

```bash
bun run atf-config render --manifest atf.yaml --out out/
```

With the default `--format env` this writes `runtime.env`, `search.env`,
`extract.env`, one `gate-<name>.env` per Gate, and a `gate-<name>.config.yaml`
fragment per Gate (merge it into the Gate's config directory — the fragment
carries only manifest settings). `--format helm` writes a `values.yaml`
fragment for the chart in `deploy/helm/atf`; `--format compose` writes
`environment:` blocks per service. The generator is deterministic: the same
manifest always produces byte-identical files, so the rendered output belongs
in the deployment system and can be diffed in review.

Validate before writing: rendering refuses an invalid manifest (exit 1) and
lists every problem. Then check the whole deployment in one pass:

```bash
bun run atf-doctor --manifest atf.yaml
```

The doctor renders internally and probes every service exactly as
`atf-doctor --service` does per service — configuration load, production gate,
governance posture. Infrastructure the manifest does not declare (databases,
model endpoints) shows up as the service's own config error: the doctor reports
what would actually fail at boot instead of pretending the deployment is
complete.

## Schema

The JSON Schema for editor validation is generated from the Zod schema and
lives at
[`packages/deployment-manifest/schema.json`](../packages/deployment-manifest/schema.json)
(`bun run manifest-schema:check` keeps it current).

| Field | Meaning |
| --- | --- |
| `apiVersion` | `atf.dev/v1alpha1` — the only version so far. |
| `profile` | `production` \| `staging` \| `dev`. Sets `ATF_PROFILE` for every service. |
| `preset` | One of the runtime presets (`secure`, `regulated`, `regulated-multitenant`, `trust-proxy`, `performance`); rendered as `ATF_PRESET`. |
| `tenancy` | `mode: single` (default) or `multi` with `issuerTenants` mapping each OIDC issuer to its tenant ids. |
| `identity` | `oidcIssuer` plus `audiences` (a map of audience name → value, e.g. `runtime`, per-Gate transaction audiences). |
| `services.runtime` | `url`, `replicas`. |
| `services.gate` | List of Gates: `name`, `url`, `configDir`, `transactionAudience`. |
| `services.search` | `url`, `replicas`. |
| `services.extract` | `url`, `replicas`, `converter: local` \| `isolated`. |
| `tls` | `mode: terminated-by-proxy` (default) \| `native` \| `spiffe`. `native` requires `certFile` and `keyFile`. |
| `keys` | Signing keys as `file:`/`env:` references only — `evidence`, `receipts`, `transaction`. A manifest never contains key material. |
| `providers` | Model provider instances (`name`, `protocol`, `url`, `region`, `apiKey` as a `file:`/`env:` reference). Rendered into the Runtime's `PROVIDERS`. |
| `knowledgeView` | `enabled: false` (default) \| `true`. The read-only knowledge view in Control ([ADR 0037](adr/0037-knowledge-management-in-control.md)). Disabled, Search and Extract get `OPERATOR_READ_ENABLED=false`. Enabled, the Runtime gets `KNOWLEDGE_SEARCH_URL`, `KNOWLEDGE_EXTRACT_URL`, the `KNOWLEDGE_*_AUDIENCE` pair and both hosts in `EGRESS_ALLOW_PRIVATE_HOSTS` (an override of that variable or of `EGRESS_ALLOWED_HOSTS` stays verbatim; the render report names the hosts it leaves out), and Search and Extract get `OPERATOR_READ_ENABLED=true`, `TRANSACTION_JWKS_URI` (the Runtime JWKS), `TRANSACTION_ISSUER` and `TRANSACTION_AUDIENCE` matching the Runtime. |
| `overrides` | Per-service direct variable overrides (`runtime`/`search`/`extract`/`gate`) — the escape hatch; every applied override is listed in the render report and should be reviewed. |

## Consistency rules

The manifest validator enforces cross-service invariants that no single
service schema can see (they live in
[`packages/deployment-manifest`](../packages/deployment-manifest/src/manifest.ts),
not in the services):

- `tenancy.mode: multi` turns on row level security in the Runtime **and**
  Search; an override that switches either side off is rejected.
- `profile: production` requires TLS: the schema has no `tls.mode: none`, and
  `native` mode must carry both `certFile` and `keyFile`.
- A Gate's `transactionAudience` must appear in the Runtime's `identity.audiences`.
- `knowledgeView.enabled: true` requires `keys.transaction` and the URLs of
  the Runtime, Search and Extract.

## Relationship to the environment files

The rendered `*.env` files are the interface the services consume — the same
variables documented per service in
[CONFIGURATION.md](CONFIGURATION.md), nothing more. The manifest is a build-
time input, not a second runtime source: deploy the rendered files, not the
manifest, and regenerate on every change. `overrides` exists for variables the
manifest does not model yet; if one becomes a real deployment decision, it
belongs in the schema instead.

Production deployment context — images, Helm chart, Secrets handling — is in
[../DEPLOYMENT.md](../DEPLOYMENT.md).
