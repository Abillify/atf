<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Deprecations

Every option, field and header that still works but is scheduled for removal.
The [stability contract](STABILITY.md) describes how deprecations work from
1.0.0 on.

| What | Deprecated in | Removed in | Replacement |
| --- | --- | --- | --- |
| Gate tool type `taigaApi` | 0.48 | 0.50 | An `http` tool with the caller's transaction token, or the `taigaApi` executor as an out-of-tree example that 0.50 ships under `deploy/examples/gate/` with its tests. The type is specific to one product and does not belong in the generic Gate core. |


The options that were on this list until 0.42 are removed. The table with their
replacements is in
[UPGRADE.md](UPGRADE.md#upgrading-to-043-the-deprecated-options-are-removed). A
service that still finds one of them in its configuration stops at startup and
names the replacement, because most of them decide who may call what and must
not be ignored silently.

## How you are told

A deprecated setting logs a warning at startup when it is set, in the form
`<NAME> is deprecated and will be removed in <VERSION>; use <REPLACEMENT>`.

## Not on this list

Source-level `@deprecated` markers on internal TypeScript names are not
operator-facing and carry no promise; they are removed when unused.
