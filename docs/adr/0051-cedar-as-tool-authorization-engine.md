<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 51. Cedar as an opt-in decision engine for tool authorization

Date: 2026-12-09

## Status

Accepted (2026-12-09). Implemented behind `TOOL_AUTHZ_ENGINE=cedar`; the default stays the native
engine. Experimental until it has run in a deployment.

## Context

Tool authorization (ADR 0011, extended by the argument rules of ADR 0047) is a JSON rule list
evaluated first-match-wins by `graph/tool-authz.ts`. It is easy to write and to hot-reload, but
the only way to know what a rule set permits is to run calls against it. Reviewers and auditors
want a policy language with a published semantics and tooling that can reason about it. Cedar
(Apache-2.0) is such a language and has an official WASM build.

Facts, checked in the package itself (`@cedar-policy/cedar-wasm` 4.15.0):

- `package.json` declares `Apache-2.0`. The package ships no LICENSE file; the supply-chain gate
  accepts it through the canonical Apache text it already vendors for Apache-2.0 packages.
- The package is 13.5 MB unpacked (three builds of a 4.4 MB `.wasm`; the runtime loads the
  `nodejs` build). It runs under Bun from `node_modules`, which is how the runtime image starts
  (`bun run src/index.ts`); it would not survive a single-file bundle.
- Its exports cover parsing, validation, formatting and `isAuthorized`. They do **not** include
  the SMT-based analysis (symbolic compilation, equivalence, implication checks). That analysis
  is not available from JavaScript in this release.
- Cedar integers are 64-bit; the only fractional type is a decimal with four places. JavaScript
  numbers are doubles.
- Cedar has no rule order: a satisfied `forbid` beats every `permit`. The native engine is
  first-match-wins.

## Decision

1. **`TOOL_AUTHZ_ENGINE=native|cedar`, default `native`.** Unset and `native` behave exactly as
   before; the config key is `undefined` unless `cedar` is chosen, so the effective defaults of
   every existing deployment do not change.
2. **The JSON file stays the policy of record.** With `cedar` the same `tool-authz.json` is parsed
   by the same schema and translated to Cedar at load (and at every hot reload). The policy hash
   in receipts is the hash of the JSON policy under both engines, so a receipt does not change
   with the engine.
3. **Exact translation.** Rule i becomes a policy that is satisfied only when its own condition
   holds and no earlier rule's condition does; the default action is satisfied only when no rule's
   condition does. Exactly one policy of the set is satisfied for any request, and its effect is
   the decision. The set therefore carries the full semantics on its own and can be exported
   (`toCedarText`) and read without this code.
4. **Numbers are exact or refused.** `value > max` is decided as `ceil4(value) > max` and
   `value < min` as `floor4(value) < min` on the shortest decimal text of the double, which keeps
   the order of the doubles. That is exact when the bound has at most four decimal places and is
   within +-9e14; a policy with any other bound is refused at load. Request values beyond the
   decimal range are clamped, which preserves the comparison. `allowedValues` compares the JSON
   text of the value, as the native engine does.
5. **Facts in, decision out.** The request context (client, user, role, tool, argument values) and
   the value-provenance lookups (ADR 0047) are gathered in TypeScript and handed to Cedar as
   context. Argument gates are two further policy sets (which gates apply, which are violated);
   Cedar decides both. Cedar takes every decision; TypeScript does not second-guess it.
6. **Fail-closed.** Cedar that cannot be loaded or fails its start-up self-test stops the runtime
   from starting. A policy Cedar cannot express exactly is handled like a malformed policy
   (deny-all, `policy_stale`, or the last good policy). An evaluation error or an unexpected
   answer at run time denies the call (`ruleId: cedar-error`); for argument rules it raises an
   error, which fails the tool call rather than allowing it.
7. **Parity is a test, not a claim.** `tool-authz-cedar-parity.test.ts` compares both engines on
   hand-written cases and on 40,000 generated policy/call pairs, and the mutation checks of the
   translation are caught.
8. **No analysis claim.** Because the SMT analysis is not available, T9.2 builds the bounded,
   enumerating checker. A later move to Cedar's own analysis would change the checker, not the
   CLI.

## Consequences

- One new runtime dependency, pinned exactly; loaded only when `cedar` is selected.
- Policy size grows with the square of the rule count because of the ordering exclusion; the
  translation stops at 200 rules.
- Cedar policies cannot yet be authored by hand and loaded; the JSON format remains the input.
  Hand-written Cedar is a possible later step once the translation has run in practice.
- Prepared policy sets are keyed by content in the WASM module and are not freed on reload; a
  long-lived process that reloads many different policies keeps the old ones in memory.
- `THIRD_PARTY_NOTICES.md` and `sbom.cdx.json` were extended by the Cedar entry by hand because
  the generator output depends on the platform it runs on. The next run of
  `bun run supply-chain` on the release platform replaces that.
