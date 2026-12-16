# VEX statements (OpenVEX 0.2.0)

This directory holds the curated [OpenVEX](https://openvex.dev/) statements for
ATF. They are the answer to scanner findings that a rebuild of the same version
cannot fix because the vulnerable code is not reachable in what ATF ships — the
Cyber Resilience Act expects those judgements to be documented, machine-readable
and attributable (see
[ADR 0062](../../docs/adr/0062-support-period-and-vulnerability-handling.md)).

At release time `bun run vex` merges every statement file here into a single
OpenVEX document that is published as a release asset and attested
(`.github/workflows/release.yml`), and the image scan passes it to Trivy with
`--vex` so justified `not_affected` findings do not block the pipeline
([SECURITY.md](../../SECURITY.md)).

## Input format

Every `*.json` file directly in this directory is a complete, valid OpenVEX
0.2.0 document with at least one statement. Keeping the inputs valid documents
(not a custom fragment format) means each file can be published or consumed on
its own and is validated against the same schema as the merged output.

```json
{
  "@context": "https://openvex.dev/ns/v0.2.0",
  "@id": "https://aiperator.dev/vex/<file-specific-id>",
  "author": "Abillify Technology GmbH <info@abillify.me>",
  "timestamp": "2026-12-13T00:00:00Z",
  "version": 1,
  "tooling": "Hand-curated by the ATF security team (see security/vex/README.md)",
  "statements": [
    {
      "vulnerability": {
        "name": "GHSA-xxxx-xxxx-xxxx",
        "aliases": ["CVE-2099-00001"]
      },
      "products": [{ "identifiers": { "purl": "pkg:npm/example@1.2.3" } }],
      "status": "not_affected",
      "justification": "vulnerable_code_not_in_execute_path",
      "status_notes": "Why this code path cannot run in ATF — required substance, see rules below."
    }
  ]
}
```

The merged release document gets its own `@id`
(`https://aiperator.dev/vex/atf-<product-version>`) and timestamp from
`scripts/generate-vex.ts`; the document-level metadata of the input files is
not carried over.

## Rules for a statement here

1. **Only `not_affected` (or `fixed`) for findings in ATF's own dependency
   trees.** A statement is a judgement about ATF's shipped artifacts, not about
   the world; upstream scanner output is not filtered for anything else.
2. **Every statement needs a `status_notes` that a reviewer can check.** Name
   the dependency chain that pulls the package in and the reason the vulnerable
   code cannot run (not shipped, wrong platform, code path unreachable,
   feature not configured). "Trust me" notes fail review.
3. **A statement is tied to the exact package version** in the product purl.
   When the dependency bumps, delete or revise the statement — the osv-scan CI
   job re-reports the finding against the new version and the old statement no
   longer matches.
4. **`justification` must be the true OpenVEX enum value** for the situation
   (see the schema). `component_not_present` is only honest when the package is
   not in the artifact at all — if Trivy found it in the image, it is present.
5. Statements are curated by the security process in
   [the incident runbook](../../docs/runbooks/incident.md), added with the
   review that produces the judgement, and never added just to make a scan
   green.

## Validating

```bash
bun run vex:check          # every file here + the merge, against the vendored schema
bun test ./scripts/generate-vex.test.ts
```

## Vendored schema

`schema/openvex_json_schema_0.2.0.json` is the official OpenVEX 0.2.0 JSON
Schema (draft 2020-12), vendored so validation and the generator run offline
and hermetically:

- Source: <https://raw.githubusercontent.com/openvex/spec/main/openvex_json_schema.json>
- Fetched from spec `main` at commit `93139bd2c65390b504e47f82f11c50451289f93a`
  (2026-10-30), file SHA-256
  `9373597734ed1d3ea5161a8b46d3866c4a8cfe76fd632fdd16aef01fb34b3238`
- License: CC0-1.0 (the `openvex/spec` repository is dedicated to the public
  domain, see <https://github.com/openvex/spec/blob/main/LICENSE>)

`scripts/openvex-validate.ts` encodes this schema's constraints directly
(fail-closed, no dependency); the test suite asserts the encoding matches the
vendored file's structure.
