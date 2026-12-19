# Vendored OSCAL JSON Schemas

Machine-readable compliance exports (WS-24, ADR 0078) validate against the
official NIST OSCAL JSON schemas vendored here. Files are kept **verbatim** so
upstream stays diffable; no SPDX header is added (the SPDX gate covers `*.ts`
/ `*.tsx` only, same as the CycloneDX schemas one directory up).

## Provenance

- Source: NIST OSCAL release **v1.2.3** (tag `v1.2.3`,
  <https://github.com/usnistgov/OSCAL/releases/tag/v1.2.3>), downloaded as the
  published release assets on 2026-12-19.
- Upstream paths: release assets `oscal_catalog_schema.json`,
  `oscal_component_schema.json`, `oscal_assessment-results_schema.json` from
  `https://github.com/usnistgov/OSCAL/releases/download/v1.2.3/<file>`.
- SHA-256 of the vendored bytes (must equal the release assets):
  - `oscal_catalog_schema.json` —
    `ab95836e9e8dfeb6fde80007f6cc76fa3192f595d427c751a3f3923c3f474fc2`
  - `oscal_component_schema.json` —
    `95e76881151ececd5cb1a93ff0f70ad74b8cc1aa58771626ac8b262bf2c8e001`
  - `oscal_assessment-results_schema.json` —
    `4034e2032332dbf597e59e0646ec16c2c31df992962490371e91f47b219ff42c`
- Schema dialect: JSON Schema **draft-07** (each file's `$schema`), so the
  local subset validator in
  `apps/runtime/src/compliance/__tests__/json-schema-subset.ts` applies.
- `$id` namespace: `http://csrc.nist.gov/ns/oscal/1.2.3/...` — the three
  models are self-contained (no cross-file `$ref`), unlike the CycloneDX set.

## License

The OSCAL repository is a work of the U.S. Government: public domain in the
United States (17 U.S.C. § 105) and dedicated worldwide under **CC0 1.0
Universal** (`LICENSE.md` of the upstream tag). These are validation fixtures,
not linked code. The CC0 legal code is already vendored in the repository at
`licenses/CC0-1.0.txt`; no new license text is required and the supply-chain
gate (npm packages only) is unaffected.

## Model notes (for ADR 0078 and the exporters)

- `catalog` — required: `uuid`, `metadata`; `control` requires `id`, `title`.
- `component-definition` — required: `uuid`, `metadata`;
  `implemented-requirement` requires `uuid`, `control-id`, `description`;
  `statement` requires `statement-id`, `uuid`, `description`.
- `assessment-results` — required: `uuid`, `metadata`, `import-ap`, `results`;
  `result` requires `uuid`, `title`, `description`, `start`,
  `reviewed-controls`; `observation` requires `uuid`, `description`,
  `methods`, `collected`; `finding` requires `uuid`, `title`, `description`,
  `target`.
- `metadata` (all models) — required: `title`, `last-modified`, `version`,
  `oscal-version`.
- `UUIDDatatype`: RFC 4122 **version 4 or 5** only
  (`^[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[45]...`), so stable UUIDv5 derivation is
  schema-compatible.
- Times: `DateTimeWithTimezoneDatatype` — ISO 8601 **with** a timezone offset
  (`Z` is fine); naive timestamps fail.

## Vendored NIST AI RMF catalog (WS24-T05a)

Besides the three schemas, this directory also carries the **official** NIST
OSCAL catalog for the AI Risk Management Framework, so ATF does not have to
retype it (decision D-16; the plan's fallback catalog is not needed).

- File: `NIST_AI-RMF_v1_catalog.json` — the AI RMF 1.0 (NIST AI 100-1)
  catalog, `metadata.oscal-version` `v1.2.3` (NIST's own content uses the
  `v`-prefixed form; the schema accepts it), four groups (GOVERN, MANAGE, MAP,
  MEASURE) with 19 top-level controls and their subcontrols (ids like
  `GOVERN_1.1`).
- Source: `usnistgov/oscal-content`, path
  `nist.gov/AI100-1/ver1/json/NIST_AI-RMF_v1_catalog.json`, pinned to commit
  `5006f18c8047643eaa70e35dd0d20a58bcc41856` (2026-10-22), downloaded
  2026-12-19. The `main` bytes equal the pinned bytes.
- SHA-256 of the vendored bytes:
  `09de09ecd15f861c4ec05aa192872dc2faafc3bef41c4bc57e19247e84f92545`.
- The sibling `NIST_AI-RMF_v1_catalog-min.json` is byte-for-byte the same
  content (whitespace only), so only the canonical file is vendored.
- License: same as the OSCAL schemas above — U.S. public domain / CC0 1.0
  (`LICENSE.md` of `usnistgov/oscal-content`); the CC0 text is already in
  `licenses/CC0-1.0.txt`. The catalog prose is NIST's own framework text,
  freely redistributable, unlike ISO/IEC 42001 clause text.
- The Generative AI Profile (NIST AI 600-1) is **not** published as an OSCAL
  catalog in `usnistgov/oscal-content` (checked 2026-12-19: no `AI600-1`
  path); ATF therefore does not model it as OSCAL.
