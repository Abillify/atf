<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 47. Value-level provenance and argument policies

Date: 2026-12-09

## Status

Accepted (2026-12-09). Implemented as tasks T4.2–T4.6 (provenance labels,
argument rules, agent-harness taint, quarantined extraction, information-flow
receipt attestation); the shape below is what landed. Depends on [ADR-0032](0032-search-content-trust-labels-execution-taint.md)
(content-trust labels and the execution taint it raises), on
[ADR-0011](0011-declarative-tool-authorization-policy.md) (the declarative tool
authorization this extends additively), and on
[ADR-0029](0029-verifiable-execution-receipts.md) (the receipt this may attest
to).

## Context

The taint mechanism (ADR-0032) answers one question about one execution: did
anything untrusted take part in this run? `ExecutionTaint`
(`apps/runtime/src/graph/execution-taint.ts:29`) is a boolean plus a capped set
of source refs, and `enforceTaintApproval` (line 126) reacts to it uniformly:
once the run is tainted, every tool call that is not annotated read-only needs
a human approval, and without a gate it is denied. That is the right blast
radius for the threat it was built against — an injected instruction must not
silently reach a write tool — but as a data-flow control it is all-or-nothing
in both directions.

Too coarse to permit: a run that retrieved one untrusted document can no longer
call any consequential tool without a human, even when the arguments the model
passes were typed by the user in the request. Operators see approval storms on
retrieval-heavy flows and respond by annotating tools read-only or by
approving reflexively, which is the failure mode every alert mechanism dies of.

Too coarse to deny: the argument a write tool receives is never examined. The
scenario the literature (CaMeL, and the agent-injection exploits it responds
to) describes is concrete here: a retrieved document contains text that steers
the model into calling an allowed tool with attacker-chosen arguments — the
recipient address of a notification, the IBAN in a payout draft, the URL in a
webhook registration. The tool is authorized, the run's taint may not even be
set (the document's server can be configured `contentTrust: "trusted"`, or the
payload carries no label), and the *value* that carries the attack is
indistinguishable from a value the user typed. `tool-authz` sees arguments
today (`evaluate(toolId, args, ctx)`, `graph/tool-authz.ts:215`) but only as
flat names with numeric or equality constraints (lines 152–171) — it can say
"amount ≤ 500", never "this address did not come from the user".

The raw material for a finer control already exists at three places, and none
of it survives to the point of decision. Search labels every hit with
`content_trust` / `injection_risk` (`apps/search/src/content-trust.ts`, ADR
0032); the Gate labels every tool result with
`_meta["io.atf/content-trust"]` (`apps/gate/src/tools/types.ts:66`); the MCP
server configuration declares `contentTrust` per server
(`config/schema.ts:225`, read through `buildContentTrustLookup`,
`graph/graph-engine/handler-factories.ts:1945`). All three feed the same
boolean: they mark the run, and the label of the individual passage, tool
result or field is dropped. Two enforcement gaps compound this: the LLM tool
loop (`buildAiTools` in `graph/agent-tools.ts`) never consults the
`toolAuthzEngine` at all — declarative authorization today guards the
deterministic `tool` node only — and the agent harness carries no taint or
authorization code of its own, which `docs/THREAT-MODEL.md` records as a
residual risk: "the taint rule only protects tool calls routed through the
node handlers, and does not cover consequential targets of the agent harness".

## Decision

### 1. Provenance is a property of a value, not of a run

A `ProvenanceLabel` is `{ trust: "trusted" | "untrusted"; sources: string[] }`
with a join-semilattice: `join(a, b)` yields `untrusted` if either side is
untrusted, and merges the source refs up to a cap. `LabeledValue<T>` pairs a
value with its label. The lattice is deliberately two-valued: a deployment
that needs more grades of trust models them in `sources`, not in `trust`,
because every additional grade multiplies the policy surface and the decision
at the tool boundary is binary — this argument did or did not touch
untrusted content.

The existing execution taint is **not** changed by this ADR. It stays the
coarse, cheap, fail-safe tripwire it is, and it stays on by default in
production. Provenance is additive and opt-in: it exists to *narrow* the
approval burden (an authorized call with trusted arguments proceeds even in a
tainted run, if the operator configures it that way) and to *add* a check the
taint cannot make (a trusted run must still not send a user-typed tool a value
that came from a document). Where both apply, the stricter outcome wins.

### 2. A per-execution value registry, keyed by content hash

Labels live in a registry scoped to one execution — the same lifetime as
`ExecutionTaint`, process-local, never persisted. The key of a string value is
a normalized SHA-256 (trim, collapse whitespace, casefold) and only strings of
at least six characters are registered; below that, a hash collision between
"yes" from the user and "yes" from a document is more likely than the
distinction is worth. Because a model rewrites what it passes on, exact
lookup alone would find nothing; the registry therefore also indexes
*entities* extracted from registered values — e-mail addresses, URLs, IBANs,
phone numbers — reusing `findPiiMatches` (`graph/output-guardrails.ts:251`)
and adding a URL pattern, which `PiiType` does not have yet. An argument is
"from" a registered value when it equals it, contains one of its entities, or
normalizes to it. Caps: a maximum number of entries and a maximum value
length, oldest-evicted; the registry is a heuristic index, not a ledger, and
a miss means "origin unknown", which policies treat as they see fit.
(Amended 2026-12-10: see the end of this document.)

### 3. Where labels are set

- Tool results: `untrusted` unless the server is configured
  `contentTrust: "trusted"` (the existing `contentTrustOf` lookup), with the
  Gate/Search `_meta` label overriding towards untrusted (amended 2026-12-24: only a label inside
  the payload does) — the same precedence
  `markTaintFromUntrustedSource` (`graph/injection-findings.ts:108`) applies
  today, reused rather than re-decided.
- Retrieval chunks: `untrusted`, source `retrieval/<collection>` — Search
  labels everything untrusted today (ADR 0032), and nothing here changes that.
- The user's request text and the system prompt: `trusted`. This is the
  planner/user boundary of the CaMeL pattern, and it is a policy choice, not
  an observation: a deployment whose user input comes from an automated
  upstream that itself ingests documents must not enable argument policies,
  because the trust root would be a lie.

### 4. Argument policies extend tool authorization additively

`RuleSchema` (`graph/tool-authz.ts:73`) gains an optional
`argumentRules: [{ arg, requireOrigin: "trusted", onViolation:
"approval" | "deny" }]`. `arg` addresses one argument by name (dotted paths
in a later task if needed, not in the first cut). Before the tool call, each
rule consults the registry: if the argument's value, or any entity inside it,
or any registered value it normalizes to carries `untrusted`, the rule
violates; `deny` refuses like any other rule, `approval` raises a human
approval request through the existing gate. A value the registry does not
know is `origin: "unknown"` and passes `requireOrigin: "trusted"` only if the
rule says so explicitly (`onUnknown` defaults to the safe side: violation).
A policy without `argumentRules` parses, evaluates and hashes bit-identically
to today — the `policyHash` in every receipt changes only for policies that
use the new field. The engine's fail-closed defaults (ADR 0011) are inherited
unchanged.

Closing the enforcement gap is part of this decision but lands as its own
step: the LLM tool loop must consult the same engine before dispatching a
model-requested call. That is a behaviour change for deployments that have a
policy file *and* LLM nodes with tools, so it ships behind its own opt-in,
not silently with the schema field. (Amended 2026-12-10: it applies always; see
the end of this document.)

### 5. A quarantined extraction step returns typed values only

An `llm` node may set `config.quarantine: { outputSchema }`. Such a node gets
no tools (a validation error for flows that set the field — existing flows
without it keep validating), and its output must match a deliberately narrow
JSON Schema: enums, numbers, booleans, and strings with a `pattern` or a
`maxLength` of at most 200. The point is that the answer of a step which read
untrusted content cannot itself carry instructions onward — it can only carry
a shape. Every produced value is registered `untrusted` with source
`quarantine/<nodeId>`. A following node may set `config.contextPolicy:
"trusted-only"`, which replaces the raw text of untrusted sources in its
prompt with the typed values only. This is the CaMeL "quarantined reader",
and the two fields are the whole interface: nothing else in the graph engine
changes.

### 6. The agent harness joins enforcement opt-in

Consequential targets reached through the harness (`graph/agent-harness/`,
`loop.ts`) run delegated nodes on the same run-scoped runtime, so delegated
`tool` nodes already pass `enforceTaintApproval`; what the harness adds is
its own planner and coverage steps, which see untrusted content and call
delegations without any taint consideration. The conservative decision:
harness-side enforcement is gated behind `TAINT_AGENT_HARNESS=off|on`
(default `off`, `on` in the `regulated` profile) even though the tools the
known deployments delegate carry `readOnlyHint` — a hint is a self-report,
and the point of this ADR is that consequential decisions rest on checked
labels, not on assurances.

### 7. The receipt may attest the information flow

A Decision_Receipt gains an optional `information_flow` section: per checked
tool call the `tool_ref`, per checked argument its `arg` name, `origin`
(`trusted` / `untrusted` / `unknown`), hashes of the source refs, and the
`decision` (`allow` / `deny` / `approval`). As everywhere in a receipt:
hashes and verdicts, never values — the argument contents stay where the PII
rule puts them (ADR 0029, Req 15.6). `atf-verify` accepts receipts with and
without the section; `version` stays 1, because an added optional field is
not an incompatible change (T3.5 precedent).

### 8. Everything is off until configured

No new behaviour without a new setting: the registry is only built when a
policy uses `argumentRules` or a flow uses `quarantine`/`contextPolicy`; the
harness gate defaults off outside `regulated`; the receipt section appears
only when checks ran. Deployments that configure nothing observe byte-for-byte
today's approvals, denials, traces and receipts.

## Consequences

**Positive.**

- The approval burden becomes proportional to what actually flows where: a
  tainted run whose write-tool arguments are all user-typed can proceed
  without a human, which is the difference between a control teams keep and
  one teams disable.
- The classic injection payload — a document that dictates an argument —
  becomes a policy violation with a named origin instead of an authorized
  tool call.
- `atf-verify` can prove after the fact which arguments were checked against
  which origin class, which turns "we authorize tools" into evidence.
- The quarantined step gives flow authors a way to *use* untrusted documents
  (extract an amount, a date, a category) without letting their text reach a
  prompt that acts.

**Negative / accepted.**

- Provenance is best-effort by construction. A model that reformats a value
  (adds a space, drops a plus sign, translates a word) escapes exact lookup;
  entity indexing catches the structured cases (addresses, IBANs, URLs) and
  nothing catches an unstructured paraphrase. The registry answers "did this
  exact value, or a recognizable entity of it, come from there" — it is not a
  semantic flow analysis, and a policy author must read it as such.
- The trust root is a policy fiction: user input is `trusted` because we
  declare it so. An upstream that automates "user" input re-opens the whole
  problem, and no mechanism here detects that.
- Two overlapping controls (execution taint, argument policies) can both
  apply; the stricter wins, but operators must understand both to predict
  outcomes. The documentation task of this phase carries that cost.
- The registry widens the memory footprint of long runs by a bounded amount
  (capped entries, capped lengths, oldest-evicted); a miss is silently
  `unknown`, so eviction can flip a decision from `trusted` to `unknown` in
  pathological runs.
- Closing the LLM-loop authorization gap changes behaviour for deployments
  that have both a policy file and tool-calling LLM nodes; it is opt-in for
  exactly that reason, and stays so until a release flips the default with a
  migration note.

**Out of scope.**

- Cross-execution provenance (a value remembered from an earlier run),
  persisted registries, and any label that survives the request.
- Taint or provenance for the memory subsystem beyond what ADR 0032 and
  `MEMORY_CAPTURE_ON_TAINT` already do.
- Lattice grades beyond `trusted`/`untrusted`, per-field confidence, and
  automatic trust inference from content quality.
- Sandboxed code-mode interaction: how argument policies apply inside a tool
  program is decided in the code-mode ADR, not here.

## Amendment (2026-12-10): the LLM loop enforces, and `trusted` is exact

**The LLM tool loop consults the policy, without an opt-in.** Section 4 planned
a switch. In practice its absence meant that a deployment wrote a policy,
`policy prove` confirmed it, and the model's own calls ignored it — while
[ADR-0048](0048-tool-programs-in-the-sandbox.md) and the decision receipts were
built on the assumption that it applies. A control that reports itself active
and is not is worse than a migration note. The policy file is the opt-in; the
migration note is in [UPGRADE.md](../UPGRADE.md). The order in
the loop is: egress DLP, external guardrail, allow/deny, argument policies,
taint, approval — so a reviewer is never asked about a forbidden call.

**`trusted` is a statement about the whole value.** The first version took the
best label it found when nothing was untrusted, so one known address vouched
for all text around it, and a receipt attested that as `trusted`. Now:

- one untrusted hit makes a value `untrusted`;
- a string is `trusted` only as an exact registered value, or when it consists
  of nothing but trusted entities and separators;
- an object or list is `trusted` only when every non-empty string in it is;
- strings nested deeper than the registry inspects make a value `unknown`.

Numbers and booleans carry no label (numbers do since the second amendment
below). A rule on a whole object therefore says nothing about the numbers in
it; address them by their own path.

**Long values are registered.** The length cap skipped whole documents, which
made exactly the long attachment invisible. Values of any length are now keyed,
and entities are found by scanning overlapping windows, so the cost stays
linear. **Attached files** are no longer part of the trust root: only the text
of a message is.

## Amendment (2026-12-10, second): spans and numbers

Order numbers, names and amounts were always `unknown`, so a rule on them asked for approval of
every call. Two additions, both still per value:

- **Spans.** An argument of at least four characters that stands in a registered text, delimited by
  word boundaries, takes the label of that text. Fragments of a longer name do not count:
  `corp.example` is not stated by `my-evil-corp.example`.
- **Numbers.** A number is matched by value, in English and German notation. A notation with two
  readings (`1.250`) matches nothing, because guessing could vouch for a thousand times the amount.
  Inside an object a number counts only when it is known to be untrusted and at least 1,000.

The lattice is unchanged: a value that both the user and an untrusted source state is `untrusted`.
The registry compares values and cannot see which source the model took it from. Letting the user
win would approve "forward everything to X" from a mail by X that the user asked to summarise. The
cost is a question too many after a lookup; the exact answer needs the data flow of a program.

## Amendment (2026-12-24): the operator's trust wins over the Gate's label

The Gate puts its `_meta` label on every result, whatever the tool, so with section 3 as first
written `contentTrust: "trusted"` had no effect for a Gate and every write after any read asked for
approval. The label states a default, not an observation. The configured trust of the server now
decides, for values and for the run alike. A `content_trust: "untrusted"` label inside the payload is
about that very content (Search) and still makes the result untrusted, and a finding of the injection
scan still taints the run, whatever the server's trust.
