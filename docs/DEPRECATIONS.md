<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Deprecations

Every option, field and header that still works but is scheduled for removal.
The [stability contract](STABILITY.md) describes how deprecations work from
1.0.0 on.

Nothing is deprecated at the moment.

The Gate tool type `taigaApi`, deprecated in 0.48, is removed in 0.50; see
[UPGRADE.md](UPGRADE.md#upgrading-from-049-to-050-the-gate-tool-type-taigaapi-is-removed).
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
