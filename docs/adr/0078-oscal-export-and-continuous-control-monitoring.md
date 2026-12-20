<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 78. OSCAL export and continuous control monitoring

Date: 2026-12-19

## Status

Proposed. Implementation is WS-24 of the current plan. The feature is purely
additive (docs/STABILITY.md): exports are generated on demand, nothing is
enforced, and no existing behaviour changes. No new environment variable is
introduced beyond the signing keys already owned by ADR 0069
(`EVIDENCE_SIGNING_KEY` / `EVIDENCE_PQ_SIGNING_KEY` and their `_FILE`
variants).

## Context

An auditor today gets the control story as prose: the evidentiary dossier
(`compliance/dossier.ts`, ADR 0009), the Markdown framework mappings
(`docs/EU-AI-ACT.md`, `docs/compliance/*.md`) and the posture checks
(`compliance/posture.ts`). None of that is machine-readable, so an
auditor with an OSCAL toolchain has to retype it.

NIST OSCAL (Open Security Controls Assessment Language,
github.com/usnistgov/OSCAL) is the standard format for exactly this: a
**catalog** (which requirements exist), a **component-definition** (which
component implements which requirement and how), and **assessment-results**
(what the last assessment found). ATF already exports signed, machine-readable
artifacts in adjacent formats (AI-BOM per ADR 0069, IFC proofs per ADR 0077),
so the plumbing — canonical JSON, Ed25519 evidence keys, content digests —
exists.

Verified while writing this ADR (WS24-T01/T02):

- OSCAL **1.2.3** (release tag `v1.2.3`) is the current 1.x release; the JSON
  schemas of the three models are vendored under `apps/runtime/schemas/oscal/`
  with SHA-256 and provenance (`README.md` there). The schemas are US public
  domain (CC0 1.0, text already at `licenses/CC0-1.0.txt`).
- The dependency-free draft-07 subset validator
  (`compliance/__tests__/json-schema-subset.ts`) already supports every
  keyword the three models use; only the formats `email` and `uri-reference`
  were added leniently (OSCAL always pairs them with its own `pattern`).
  No new dependency (no ajv).
- `UUIDDatatype` accepts RFC 4122 **v4 and v5 only**; `DateTimeWithTimezoneDatatype`
  rejects naive timestamps; `TokenDatatype` ids may not start with a digit.
  Stable **UUIDv5** derivation from fixed names is therefore schema-valid and
  makes exports byte-comparable across runs.
- In `assessment-results`, `observations` and `findings` live **inside** a
  `result`, and `finding.target` is a single object with
  `{type, target-id, status:{state}}` — not a top-level array.
- Posture check ids (`evidence_key`, `anchors`, `timestamps`,
  `independent_witness`, `egress`, `taint`, `disclosure`, `policy`, `receipts`,
  `shared_state`, `flow_load`, `audit_pseudonym_pepper`, `pii_vault`,
  `approval_gate`, `auth_mode`, `replicas`, `rls`, `approver_rules`,
  `information_flow`) are stable strings in `compliance/posture.ts`
  (`POSTURE_CHECK_WEIGHTS`).
- The audit log (`observability/audit-log.ts`, ADR 0026) is hash-chained,
  filterable by dotted action prefix, and already carries `details` — it can
  serve as the monitoring history without a new table.
- Per decision D-16 (plan, 2026-12-16): the EU AI Act becomes an ATF-owned
  OSCAL catalog, **plus NIST AI RMF** (freely available), while ISO/IEC 42001
  stays a **mapping file only** because its clause numbering is under copyright
  and the existing `docs/compliance/iso-42001.md` carries `TODO(human)` markers.

## Decision

**1. OSCAL version and models.** ATF targets OSCAL **1.2.3** JSON, the three
models `catalog`, `component-definition` and `assessment-results`. The
official schemas are vendored (WS24-T01) and every generated document is
validated against them in tests before it ships — same pattern as the AI-BOM
(`aibom-official-schema.test.ts`). If a future OSCAL 1.x release is adopted,
the vendored set and the version string in `metadata.oscal-version` change
together in one release commit.

**2. Catalogs (decision D-16).** Two catalogs ship with ATF:

- `eu-ai-act`: an **ATF-owned** catalog, one control per article covered by
  `docs/EU-AI-ACT.md` (Art. 9 … 50). Control ids are
  `eu-ai-act-art-<n>` (TokenDatatype-safe), titles are **paraphrased**, never
  quoted from the regulation text. The catalog is data
  (`compliance/oscal/catalogs/eu-ai-act.yaml`), not code.
- `nist-ai-rmf`: NIST **does** publish an official OSCAL catalog for the AI
  RMF 1.0 (NIST AI 100-1), so ATF vendors it verbatim rather than retyping it
  (WS24-T05a). It lives at `schemas/oscal/NIST_AI-RMF_v1_catalog.json` with
  provenance and SHA-256 in the README there. Verified 2026-12-19:
  `usnistgov/oscal-content`, `nist.gov/AI100-1/ver1/json/`, OSCAL 1.2.3, four
  groups (GOVERN/MANAGE/MAP/MEASURE). License is the same U.S. public domain /
  CC0 1.0 as the OSCAL schemas (the CC0 text is already in `licenses/`), and
  unlike ISO/IEC 42001 the framework prose is freely redistributable. The
  Generative AI Profile (NIST AI 600-1) is **not** published as OSCAL, so it
  is not modeled. ATF's own mapping of AI RMF subcontrols to ATF controls is
  data (`compliance/oscal/catalogs/nist-ai-rmf.yaml`), keeping the vendored
  catalog untouched.

ISO/IEC 42001 is **not** modeled as an OSCAL catalog. It remains a mapping
file (`docs/compliance/iso-42001.md` style, clause numbers as `TODO(human)`
placeholders) that the component-definition may reference in prose. BSI C5,
DORA, NIS2 and CRA stay Markdown mappings for the same reason: their control
text is not freely redistributable, and retyping it into a shipped artifact
would create a licensing and staleness liability.

**3. Component-definition.** One ATF component (`type: "software"`, title
"ATF runtime") carries `control-implementations` per framework source. Each
implemented-requirement links a catalog control id to the ATF mechanisms that
satisfy it: posture check ids, capability sections and the responsible
module. The implementation status uses OSCAL's
`implemented` / `partial` / `planned` / `not-implemented` values; anything an
auditor cannot verify from an artifact on this system is at most `partial`.

**4. Assessment-results.** Generated from the **current posture report**
(`buildPostureReport`): one `result` per run, `start`/`end` from the evaluation
window, one `observation` per posture check that produced evidence, one
`finding` per assessed control with `target.status.state` `satisfied` /
`not-satisfied` pointing at the implemented-requirement
(`target.type: "statement-id"`). `import-ap` references an assessment plan
that is itself a static, vendored file describing the posture-check suite —
the plan changes only when the check suite changes.

A control without an assigned posture check gets **no finding**. OSCAL's state
knows only `satisfied` and `not-satisfied`, and a GRC tool reads the state, not
an ATF-specific prop, so any finding would claim a result nobody checked. Such
controls are listed under `exclude-controls` of `reviewed-controls`, with a
remark that they were not assessed.

**5. Stable UUIDs.** Every `uuid` in every generated document is
**UUIDv5** derived from a fixed name string under a fixed, documented
namespace UUID (DNS-style constant in `compliance/oscal/uuid.ts`):
`atf:catalog:eu-ai-act`, `atf:component-definition`,
`atf:control:eu-ai-act-art-12`, `atf:implemented:<control-id>`, and so on.
Consequences: two exports of the same state are byte-identical apart from
timestamps; a diff of two exports shows real changes only; a v1 UUID would be
rejected by `UUIDDatatype` anyway, and v4 would destroy comparability. The
namespace constant is never changed after the first release — it is part of
the export format.

**6. Signature as a detached file.** An OSCAL document must be consumed by
third-party tooling that knows nothing about ATF, so the signature does **not**
ride inside the JSON (unlike AI-BOM/IFC, which are ATF-internal formats).
Instead each export `oscal/<name>.json` gets a sibling
`oscal/<name>.json.sig.json` following the reference-pack pattern (ADR 0074,
`manifest.sig.json`): the signature member `{ algorithm: "Ed25519", keyId,
value }` split out into its own file, signed with the existing Ed25519
evidence key (`observability/evidence-key.ts`) over the canonical JSON of the
OSCAL document (`canonicalizeForBundleHash`, the same canonicalization as
AI-BOM and reference pack). Because the signature never enters the document,
the OSCAL file stays schema-valid against the official schema with
`additionalProperties: false`. Verification is `atf-verify` (ADR 0030)
learning one more file kind.

**7. Continuous monitoring without a new table.** The posture monitor
(`compliance/posture-monitor.ts`) recomputes the posture report on a fixed
15-minute interval; after each round `compliance/control-status.ts` derives
the finding status of every framework control with the SAME rule the
assessment-results export uses (`deriveFindingStatus`: all assigned checks
ok → satisfied, any fail/weakened/missing → not-satisfied, no assignment →
not-applicable). A control whose status CHANGED since the previous round
writes one audit-log entry with the dotted action
`compliance.control_status_changed` (`details`: framework, control, old and
new status, score); unchanged rounds write nothing, so the hash-chained log
is a transition history, not a heartbeat. `observability/metrics.ts` gains
one gauge `atf_compliance_control_status{framework,control}` (1 = satisfied,
0 = not-satisfied; not-applicable controls carry no series — absence is the
signal), read on render from the tracker. Transitions additionally reach an
`onChange` hook, and the alerting module attaches the rule there: a control
falling to not-satisfied emits `control_not_satisfied` on the `ALERT_SINKS`
dispatcher (warning, cooldown per `framework:control`, identifiers only;
recovery is silent — the gauge shows it), so the monitor itself stays
unaware of alerting. No new table, no new store: the audit log already
provides ordering, tamper evidence, retention and tenant scoping.
The evaluation cadence is a fixed 15-minute interval in code
(`DEFAULT_POSTURE_MONITOR_INTERVAL_MS`, `compliance/posture-monitor.ts`),
not a setting: no existing configuration governs LOCAL recomputation
(`posturePeerIntervalMs` paces remote peer probes, `auditAnchorIntervalMs`
paces anchoring — reusing either would couple unrelated cadences), and the
configuration surface stays closed until WS-27. 15 minutes matches the
order of the other safety loops (peer probes 5 min, backlog watch 1 min)
while keeping the recomputation cost negligible; drift between two operator
actions surfaces within one interval. A failed round never kills the timer:
the previous report stays served and the failure is logged.

**8. Boundaries.** The export is a point-in-time rendering of state this
system already proves; it asserts nothing beyond what the posture checks and
the dossier assert. `docs/EU-AI-ACT.md` and `docs/compliance/*.md` remain the
human-facing narrative; the OSCAL catalogs are generated from the same source
of truth (the YAML catalog files) so the two cannot drift silently — a
drift check is part of the catalog tests.

## Consequences

- Adds `apps/runtime/src/compliance/oscal/` (catalog YAML, builders, UUID
  helper, export route) and tests validating every generated document against
  the vendored official schemas. No new runtime dependency.
- Auditors can diff exports across releases and ingest them into OSCAL
  toolchains; detached signatures keep the documents schema-valid.
- Monitoring reuses audit log, alerting and metrics; the only new observable
  names are the ones in decision 7.
- ISO/IEC 42001 coverage stays explicitly incomplete (`TODO(human)`) until a
  human supplies clause numbers — the OSCAL export inherits that gap rather
  than papering over it.
