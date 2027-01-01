# Security Policy

## Reporting a vulnerability

**Do not open a public issue for a security problem.**

Report privately through either channel:

- GitHub private vulnerability reporting: use the **Report a vulnerability** button under the
  repository's Security tab. Preferred, because it keeps the report, the fix, and the advisory
  together.
- Email: <security@abillify.me>.

Please include:

- affected component (`runtime`, `control`, `search`, `gate`, `extract`, or a contract package)
  and version or commit;
- impact and the attacker capability required;
- reproduction steps or a minimal proof of concept;
- relevant configuration, since many behaviors are configuration-dependent.

## What to expect

| Stage | Target |
| --- | --- |
| Acknowledgement of your report | 3 working days |
| Initial assessment and severity | 10 working days |
| Fix or documented mitigation for critical and high severity | 30 days from assessment |
| Coordinated public disclosure | After a fix is available, by agreement with you |

If we cannot meet a target we will say so rather than go silent. We will credit you in the
advisory unless you prefer otherwise.

Please give us a reasonable window before publishing. We will not pursue legal action over
good-faith research that respects these terms and does not involve third-party systems, data
belonging to others, denial of service, or social engineering.

There is no bug bounty program.

## Supported versions

### Product support period

The support-period model below implements [ADR 0062](docs/adr/0062-support-period-and-vulnerability-handling.md).
From 1.0.0, ATF has a support period of **at least five years from the date of purchase**.
The end date (month and year) is stated in the sales documents at the time of purchase,
as required for products with digital elements under the Cyber Resilience Act.

Every release, tag and attested release artifact stays available for at least ten years
after it was issued, or until the end of the support period if that is later.

During the support period, **security fixes ship in the latest release and upgrading to
it is free of charge**. We do not patch old versions by default: the way to get a fix on
a supported version is to move to the newest release, and [ADR 0062](docs/adr/0062-support-period-and-vulnerability-handling.md)
gates every breaking change (upgrade guide section, pre-upgrade check, release-notes
note) so that moving involves no undocumented steps and no additional cost. Exceptions
are the maintenance windows below and any designated LTS release.

### Before 1.0

ATF is pre-1.0 and ships minor releases often, sometimes several in a week, so the window is
counted in days rather than in releases: **every minor release is supported for 90 days from
the date it was released.** Security fixes land on `main` and ship in the latest minor. For an
older minor that is still inside its 90 days, the fix ships as a patch release from the
`release/X.Y` branch of that minor; the branch is cut from the minor's last tag when the first
fix for it is needed. Moving to the latest minor is always the quickest way to a fix, and
[UPGRADE.md](docs/UPGRADE.md) lists every step it takes.

| Version | Supported |
| --- | --- |
| `main` | Yes (development branch, not a support channel) |
| Latest minor (currently `0.49.1`) | Yes, all fixes |
| Any minor released in the last 90 days | Security fixes, as patch releases from `release/X.Y` |
| Minors released more than 90 days ago | No — upgrade to a supported minor |

### From 1.0.0

The latest minor release receives all fixes, per the product support period above. The
previous minor additionally receives security fixes for 90 days after the next minor is
released, as patch releases cut from its maintenance branch `release/X.Y`.

| Version | Supported |
| --- | --- |
| Latest minor | Yes (product support period) |
| Previous minor | Security fixes for 90 days after the next minor |
| Designated LTS minor | — none designated yet; the maintainers may designate one LTS minor per calendar year, with its own patch cadence and LTS end date recorded here |

## Regulatory reporting

ATF is a product with digital elements under Regulation (EU) 2024/2847 (Cyber Resilience
Act). When a vulnerability in ATF is actively exploited, or a security incident has an
impact on the security of the product, the manufacturer reports through ENISA's Single
Reporting Platform to the coordinating CSIRT of its main establishment — deadlines: 24
hours for the early warning, 72 hours for the vulnerability notification, and a final
report within 14 days of a corrective measure being available (actively exploited
vulnerabilities) or one month of the notification (severe incidents). The process, roles
and templates are in [docs/runbooks/vulnerability-reporting.md](docs/runbooks/vulnerability-reporting.md).
Please report vulnerabilities in ATF to us through the channels at the top of this
document. The CSIRT path above is the manufacturer's own regulatory duty; it does not
replace or restrict any reporting right researchers have under the CRA.

## Scope

In scope: authentication and authorization bypass, tenant isolation escape, SQL or command
injection, prompt injection that escalates to tool execution or data access beyond the
caller's scope, PII vault leakage, audit log forgery, approval gate bypass, SSRF through tool,
provider, conversion-callback, or `source_url` configuration, escape from the document
conversion path,
secret disclosure, and privilege escalation in the operator plane. Two mechanisms bound the
blast radius of such findings and are therefore in scope:
- **Evidence signing.** Evidence bundles, audit anchors and erasure receipts are signed with
  Ed25519 (with a `kid`) when `EVIDENCE_SIGNING_KEY` is set, otherwise with the legacy
  HMAC-SHA256 secret (erasure receipts prefer `ERASURE_RECEIPT_SIGNING_KEY` when it is set);
  decision receipts are COSE_Sign1 (Ed25519, `RECEIPT_SIGNING_KEY`).
  Verification keys are published at `GET /.well-known/atf-evidence-jwks.json`,
  `GET /.well-known/atf-receipt-jwks.json` and, combined, `GET /.well-known/atf-jwks.json`.
  Forging or replaying signed evidence, or weakening signature verification, is in scope.
- **Content trust / taint.** Untrusted tool and retrieval results taint the execution
  (`_meta["io.atf/content-trust"]` between services; `TAINT_MODE`,
  `TAINT_WRITE_TOOLS_REQUIRE_APPROVAL`). Bypassing taint — e.g. a tainted result performing
  writes without the required approval — is in scope.

Out of scope: findings that only apply to `deploy/examples`, which is documented as an
unauthenticated local stack and is not a production template; missing hardening in a
configuration the documentation already warns against; vulnerabilities in third-party
dependencies without a demonstrated path through ATF (report those upstream, and tell us so we
can bump); and results from automated scanners without a demonstrated impact.

## Deployment security

ATF provides production-readiness gates and multiple fail-closed controls, but individual
features and fail modes remain configuration-dependent. Runtime refuses to start under selected
unsafe settings under the production profile (`ATF_PROFILE=production`; without it the service
variable, e.g. `APP_ENV=production` for Runtime, `MCPGATE_ENV` for the Gate, `NODE_ENV` for
Search and Extract), for example open CORS, unverified JWTs, or an
unauthenticated monitoring endpoint. Treat that gate as a safety net, not as a substitute for
the review described in [DEPLOYMENT.md](DEPLOYMENT.md).

### Extract v2 source intake (resumable upload and `source_url`)

The v2 ingestion path accepts document sources two ways, and both are treated as untrusted
input under authentication and the `extract.ingest` scope.

**Resumable, content-addressed upload (`/v2/uploads`).** Bytes are never buffered whole: each
chunk is streamed straight to a scratch file and its per-chunk sha256 (when the client supplies
`X-Chunk-Checksum-Sha256`) is verified before the confirmed offset advances. A wrong
`Upload-Offset` is refused with `409` carrying the true offset, so a chunk can never be written
to the wrong place, and a failed chunk is truncated away so a re-send behaves as if it never
happened. On `complete`, the whole-file sha256 is verified before the assembled file is moved
into the content-addressed source store; a mismatch reopens the session rather than storing
corrupt bytes. `MAX_UPLOAD_BYTES` bounds the total. Session state lives in the `extract` schema,
so the checks hold across process restarts and replicas.

**`source_url` pull (SSRF controls).** Pulling a caller-supplied URL is the same server-side
request forgery primitive as the conversion callback (`X-Callback-URL`), and it reuses those
controls rather than inventing a second set:

- Link-local and cloud-metadata host names are refused unconditionally.
- The host is resolved (all A/AAAA records) and refused when **any** address is not public
  unicast. This applies whether or not an allowlist is set, and IP literals are checked the same
  way. Refused IPv4 ranges: `0.0.0.0/8`, `10.0.0.0/8`, `100.64.0.0/10` (CGNAT, incl. the
  `100.100.100.200` metadata address), `127.0.0.0/8`, `169.254.0.0/16`, `172.16.0.0/12`,
  `192.0.0.0/24`, the documentation ranges `192.0.2.0/24`, `198.51.100.0/24` and `203.0.113.0/24`,
  `192.168.0.0/16`, `198.18.0.0/15`, `224.0.0.0/4`, and `240.0.0.0/4`.
  Refused IPv6: `::` and `::1`, `fc00::/7` (ULA, incl. `fd00:ec2::254`), `fe80::/10`,
  `fec0::/10`, `ff00::/8`, `2001:db8::/32` (documentation), and the IPv4-mapped, IPv4-compatible, NAT64 (`64:ff9b::/96`), and 6to4
  (`2002::/16`) forms of a refused IPv4 address. Unparseable addresses are refused. The
  connection is pinned to the validated address, so a second DNS answer (DNS rebinding) cannot
  redirect it.
- `SOURCE_URL_ALLOWED_HOSTS`, when set, is an allowlist (with the same `.example.com`-matches-
  subdomains rule as the callback allowlist), applied in addition to the address check: an
  allowlisted host that resolves to private space is still refused. Left unset it permits any
  host that passes the checks above, and the production-readiness gate flags the empty list
  whenever the v2 routes are mounted (fatal in production).
- Only `http`/`https` schemes are accepted, URLs carrying credentials are rejected, and
  redirects are followed manually up to a small bound with **every hop re-validated**, so a
  permitted host cannot `302` the request onto a forbidden one.
- The body streams into the source store while `SOURCE_URL_MAX_BYTES` is enforced, and
  `SOURCE_URL_TIMEOUT_MS` bounds each request, so a hostile or oversized target cannot exhaust
  memory or hang the pull.

**Conversion callback (`X-Callback-URL`).** The callback uses the same address classification
with one difference: an operator-named host may be internal.

- Link-local and cloud-metadata addresses are refused unconditionally, even for an allowlisted
  host.
- Without `CALLBACK_ALLOWED_HOSTS`, every resolved address must be public unicast (the list
  above); private, loopback, CGNAT, ULA, and multicast targets are refused — IP literals at
  request time, DNS names at delivery. An internal orchestrator must therefore be listed in
  `CALLBACK_ALLOWED_HOSTS`. The production-readiness gate flags the empty list (fatal in
  production).
- With `CALLBACK_ALLOWED_HOSTS` set, only listed hosts are accepted, and they may resolve to
  private space.
- The connection is pinned to the validated address, and every retry resolves and validates
  again.

Escape from the document conversion path and SSRF through the conversion configuration are both
explicitly in scope (see below); the `source_url` allowlist and the upload checksum chain are
the controls a deployment must configure and monitor.

### Outpost (local ingestion agent)

The Outpost ([`apps/outpost`](apps/outpost),
[`apps/outpost-desktop`](apps/outpost-desktop),
[`packages/outpost-core`](packages/outpost-core)) runs on customer-controlled machines and
pushes source content into Extract. In-scope findings specific to it:

- credential disclosure: Extract or cloud tokens must stay in the OS keychain (desktop) or
  `_FILE` secrets (Docker), must never reach the WebView, logs, or disk outside the store,
  and cloud tokens are read-only-scoped by design;
- sidecar protocol abuse: the desktop sidecar performs a 32-byte token handshake on stdio
  and binds its control API to loopback only — reaching or influencing it from outside the
  host process pair is an escape;
- path-guard escape: a configured local source must never read outside its declared root
  (symlink and traversal handling at the adapter boundary);
- delete-mirroring abuse: the `confirm-deletes` threshold is a safety control; forcing a
  large mirrored delete through it is in scope.

The desktop Tauri updater is currently disabled (`createUpdaterArtifacts: false`, empty
endpoint list, placeholder signing key). Until it is enabled with a provisioned signing key,
update-channel findings do not apply; when enabled, unsigned or replayed update payloads
become in-scope (see `docs/THREAT-MODEL.md`).

## Contributing securely

Never commit secrets, real endpoints, production flows, customer data, or internal
assessments. `.env.example` files contain placeholders only.

Run `bun run verify:public` before sharing or pushing a tree. The tag-release workflow runs the
same verifier with `--require-rules` against the exact tag commit and requires the confidential
`ATF_REDACTION_RULES_JSON` repository Actions secret, so missing rules or literal matches block
publication.
