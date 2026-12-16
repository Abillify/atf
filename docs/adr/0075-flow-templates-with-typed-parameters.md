<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 75. Flow templates with typed parameters

Date: 2026-12-16

## Status

Proposed. Implementation is WS-21 of the current plan. The feature is
experimental and purely additive (docs/STABILITY.md): flows that do not use
`extends` are parsed exactly as before, and no new environment variable is
introduced.

## Context

A flow family that differs per customer only in a handful of literals
(collection name, model shortcut, step budget) is today copied per customer.
The reuse mechanisms that exist do not close this gap (verified in WS21-T01):

- `metadata.$include.subflows` (`flow-parser/normalize.ts`,
  `resolveSubflowIncludes`) merges nodes and edges from another file **by
  path**, with `patches` that may only address merged node ids. There is no
  parameter substitution and no versioning: the include names a concrete file.
- Flow `variables` (`flow-parser/validate.ts`) are `z.record(string, unknown)`
  — untyped — and are **deliberately overridable per request**
  (`request.variables` / `metadata.variables` become
  `requestCtx.variableOverrides` in `routes/chat.ts`). A customer constant
  that must never change at request time cannot be expressed with them.
- `nodeDefaults` and the `toolArgs` wildcards (`"*"`, `"<server>/*"`,
  `graph/tool-args-merge.ts`) remove repetition **inside one file**; they
  cannot share anything across files.

None of these produces an instance of a flow defined in a foreign file from a
few typed parameters, and none is versioned. That is what this ADR adds.

## Decision

**1. Template files and instances (D-13).** A template is a file under
`flows/templates/` named `*.template.yaml` (or `.json`) with two top-level
blocks: `template:` (`id`, `version` as SemVer, `description`, `params`) and
`flow:` — a normal flow body **without** `id` (an `id` inside `flow:` is a
load error; the id belongs to the instance). A flow file instantiates it with:

```yaml
id: acme-research
extends:
  template: research-assistant@^1.2
  params: { collection: acme }
metadata: { version: 3.0.0 }
patches: # same semantics as $include.patches
  research: { config: { maxToolSteps: 20 } }
```

`extends` is a top-level flow key; `patches` reuses the existing
`applyIncludePatches` semantics (objects merge, arrays replace, `null`
deletes, unknown node id is a load error). The `templates/` directory is
excluded from flow registration exactly like `subflows/` is
(`flow-parser/loader.ts`), and the watcher treats a changed template like a
changed include: all flows are re-validated (a dependent flow with a new
template error keeps its last valid revision, mirroring include-error
behaviour).

**2. One level only.** A template file may not contain `extends`, and a file
whose `flow:` block is a template body may not be extended transitively:
`extends` resolves against template files, never against instance flows.
A template extending a template is a load error. (Instance flows remain
composable with the existing `$include.subflows` mechanism — that is a
different, orthogonal axis.)

**3. Parameter types and constraints.** `params` declares one entry per
parameter:

| Field | Meaning |
| --- | --- |
| `type` | `string`, `integer`, `number`, `boolean`, `string[]` |
| `required` | `true` → omitting it in `extends.params` is a load error |
| `default` | used when the parameter is omitted; `required: true` **with** a `default` is a template-file error (ambiguous intent, fail closed) |
| `enum` | array of allowed values (checked after the type check); this is how enums are expressed — there is no separate `enum` type |
| `pattern` | regex, `string` only |
| `minimum` / `maximum` | `integer` / `number` only |
| `minLength` / `maxLength` | `string` (length of the value) and `string[]` (number of entries) |

Validation is Zod-based and runs at load time in the pure module
`flow-parser/template.ts` (`validateTemplateParams`). A parameter value that
passes validation is inserted with its **JSON type preserved** — an `integer`
stays a number, a `boolean` stays a boolean.

**4. Placeholder rules.** `{{params.<name>}}` is substituted **only at load
time**, recursively over objects and arrays of the template body:

- A string that is **exactly** one placeholder is replaced by the typed value
  (so `maxToolSteps: "{{params.max_steps}}"` yields a number).
- A placeholder **embedded** in a larger string is string-interpolated; this
  is allowed only for `string`, `integer` and `number` parameters (embedding
  a `boolean` or `string[]` is a load error).
- An unknown parameter name is a load error (typos must surface, not expand
  to empty).
- Any `{{params.` occurrence remaining after expansion (e.g. inside a key
  name, which substitution does not rewrite) is a load error.
- `{{vars.*}}`, `{{= …}}` and every other placeholder syntax are **left
  untouched** — template expansion runs before the existing variable pipeline
  and never collides with it.

`params` are never overridable per request: the request path only knows
`variables` (`routes/chat.ts`), and a test asserts `params` never appears in
the request override surface.

**5. Expansion order (fixed).** Template selection → parameter validation →
`{{params.*}}` substitution → overlay of instance fields (`id`, `metadata`,
`variables`, `nodeDefaults`, `patches`) → the existing pipeline unchanged
(`$include`, `nodeDefaults`, variables, model shortcuts, validation). The
resulting raw flow is then loaded as if it had been authored that way;
`extends` and `patches` are consumed and removed before validation, so
downstream code sees a plain flow.

**6. Version resolution.** `extends.template` is `<id>@<range>`. The range is
resolved against all template files declaring that `id` (several versions may
sit next to each other as separate files); the **highest matching version**
wins. `compareSemVer` from `eval/flow-release.ts` is reused for ordering; the
range grammar is a closed subset implemented in `template.ts` (no new
dependency — `semver` is not a runtime dependency of the app): exact (`1.2.3`),
`=`/`>=`/`>`/`<=`/`<`, `^` and `~`, whitespace-separated conjunctions, and
`||` alternatives. Prerelease versions match only when the range itself
mentions that exact prerelease. No matching version is a load error naming
the range and the versions that exist.

**7. Provenance: digest, debug trace, AI-BOM.** `computeFlowDigest` keeps
hashing the **expanded** definition — the digest of an instance is the digest
of the flow as executed, so receipts and revision handling do not change.
Template provenance is recorded under the metadata bookkeeping key
`$templateProvenance` (`{ id, version, sha256 }`, the SHA-256 of the template
file's raw bytes) and, like `$subflowVersions`, this key is added to the
non-behavioural metadata set so it never perturbs the digest. The debug trace
gains `template_id`, `template_version`, `template_sha256` next to
`flow_version` / `subflow_versions`; the AI-BOM gains a component of type
`data` with the template's hash, following the prompt-file pattern in
`compliance/aibom.ts` (path + hash, never content).

**8. Studio behaviour.** An instance file keeps its own YAML on disk — the
Studio edits the instance, not the expansion. Writing a node that originated
from the template is rejected with `409` and the message "edit the template
or add a patch"; the instance's own `patches`, `metadata`, `variables` and
`nodeDefaults` remain editable. (The sub-flow write-back path uses node
`origins` from `resolveFlowIncludes`; template-origin nodes carry no origin
and are therefore refused rather than flattened into the instance.)

**9. Error cases (load errors unless stated).**

| Case | Result |
| --- | --- |
| Required parameter missing | `extends.params.<name>: required` |
| Wrong type (e.g. `max_steps: "zehn"`) | load error naming type and path |
| `pattern` / `minimum` / `maximum` / length violated | load error naming the constraint |
| Unknown parameter in `extends.params` | load error (typo becomes visible) |
| Template id not found | load error naming the id and the available ids |
| No version satisfies the range | load error naming range and available versions |
| Template extends a template | load error (one level, D-13) |
| `patches` for an unknown node id | load error (as `$include.patches`) |
| `flow:` block contains `id` | load error |
| `required: true` together with `default` | template-file load error |
| Request sends `params` | ignored — `params` is not part of the request surface |

**10. No new environment variable; experimental.** Whether a flow uses a
template is a property of the flow file, so no configuration switch is
needed; the feature is inert until a file uses `extends`. It is listed under
Experimental in docs/STABILITY.md. The JSON-Schema export gains
`schemas/flow-template.schema.json` plus `extends`/`patches` in the flow
schema (generated, never hand-edited).

## Consequences

- New pure module `apps/runtime/src/graph/flow-parser/template.ts` (schemas,
  parameter validation, substitution, expansion, range resolution — no I/O);
  the loader gains one mount point, mirroring how `subflows/` is handled.
- Instance flows become short, but tooling that reads flows (lint, AI-BOM,
  benchmarks) must always operate on the **expanded** form; only the Studio
  and the linter's template-candidate hint look at source form.
- Because provenance is non-behavioural metadata, an instance's digest is
  stable across template-file reformatting **only if** the expansion is
  byte-identical; changing the template changes every dependent instance's
  digest and revision — intended, and visible in the debug trace.
- Versioned prompt packages (WS-21 stage 3, D-14) reuse the same range
  resolution and the `templates/`-style directory exclusion, so the range
  subset in `template.ts` must stay generic enough for `#[[pkg:…]]`.
- Lint hints (`repeated-tool-args`, `repeated-literal`, `template-candidate`)
  make the path from a copied flow to a template explicit; they are advisory
  and never fail validation.
