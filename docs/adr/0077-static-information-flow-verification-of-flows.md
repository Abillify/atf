<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 77. Static information-flow verification of flows

Date: 2026-12-18

## Status

Accepted. Implemented as WS-23 of the current plan. The feature is purely
additive (docs/STABILITY.md): nothing is analysed or enforced until a proof is
explicitly requested, and no existing behaviour changes. The only new
environment variable in the whole workstream is `EVIDENCE_PQ_SIGNING_KEY`
(+ `_FILE`), which belongs to ADR 0077's sibling signing story, not to the
analysis itself.

## Context

Runtime taint tracking (ADR 0047, `graph/execution-taint.ts`) and provenance
(`graph/provenance/*`) tell us **after the fact** where data went during one
execution. What is missing is a statement **before deployment**: given a flow
definition, its compliance policy and its tool inventory, can data of the
classes that must never leave the controlled boundary (D-17: everything
except `public` and `internal` — i.e. `confidential`, `personal`, `sensitive`,
`financial`, `legal`, `health`) reach a sink without an effective approval?

The building blocks all exist and were verified in WS23-T01:

- Data classes: `types/flow.ts` (`DATA_CLASSES`, `DataClass`), flow field
  `dataClasses` (`graph/flow-parser/validate.ts`).
- Data class → provider residency: `compliance/data-flow-map.ts` (pure;
  `dataRules` in the compliance policy declare which providers/regions may
  process each class).
- Compliance policy: `compliance/policy-schema.ts`, `policy-loader.ts`,
  `policy-evaluator.ts`.
- Tool annotations: `mcp/wrapper/schema.ts` (`readOnlyHint`, `openWorldHint`,
  `destructiveHint`; the read-only rule lives in the same module).
- Effective approver rule per tool: `graph/approver-rule.ts`; static scan of
  approver rules: `graph/approval-rule-scan.ts` (today coarse: "flow has a
  retrieval node").
- Tool authorization: `graph/tool-authz.ts`, Cedar policies in
  `graph/cedar/*` (symbolic verification per ADR 0067 exists for *tool
  reachability*, not for *data-class flow*).
- Signing: `observability/evidence-key.ts` (Ed25519); AI-BOM:
  `compliance/aibom.ts` (ADR 0069); flow digest: `computeFlowDigest`
  (`graph/flow-revision.ts`).
- Node types: `docs/FLOWS.md` → "Node types" (`llm`, `tool`, `router`,
  `classifier`, `parallel`, `retrieval`, `memory`, `agent-harness`, `plan`,
  `transform`, `trigger`, `assistant-context`, `assistant-learn`), sub-flows
  via `graph/sub-flow.ts`.

Verified while writing this ADR: the `trigger` node is **inbound** — a
pass-through whose config registers the flow with the webhook endpoint or the
scheduler (docs/FLOWS.md, `graph/handlers/trigger.ts`). There is no
`callbackUrl`-style outbound field on flows today (grep over
`apps/runtime/src` finds none). Sink kind `callback` therefore exists in the
proof format for forward-compatibility but is currently never produced.

## Decision

**1. Lattice and analysis direction.** The abstract domain is the powerset of
`DataClass` ordered by inclusion, with union as the join. `unknown` (a value
whose class is not declared anywhere) maps to the top element — *all* classes
— so every unlabelled piece of data is treated as forbidden by default (fail
safe). The analysis is a **may-analysis**: it over-approximates, conservatively,
the set of data classes that *can* reach each program point.

**2. Sources.**

- User input carries `flow.dataClasses` (the classes the flow declares it
  handles).
- A `retrieval` node carries the classes of its collection from the compliance
  policy (a new optional field, WS23-T04); without that annotation it falls
  back to `flow.dataClasses`.
- A tool result carries `flow.dataClasses` ∪ the classes of the node's inputs
  (a tool call may echo anything it was given).
- A `memory` read carries everything this flow can ever write to memory (the
  join over all `memory` writes reachable in the flow).

**3. Propagation.** Everything present in a node's context flows into each of
its LLM calls, each of its tool calls, and its output. Outputs flow along
**all** edges — router conditions are *not* evaluated — into `parallel`
branches and through sub-flows in both directions. The analysis iterates to a
fixpoint over the (finite) graph; because the lattice has finite height
(`2^|DATA_CLASSES|`) and the join is union, the iteration terminates with an
exact fixpoint of the transfer functions.

**4. Sinks.**

- (a) the LLM provider of a node → checked against the residency rules in
  `compliance/data-flow-map.ts`;
- (b) an egress tool per D-17: a tool without `readOnlyHint: true`, or with
  `openWorldHint: true`, or with `destructiveHint: true`; a tool with **no
  annotations at all** counts as egress (fail safe);
- (c) `memory` writes;
- (d) external agents and A2A dispatch;
- (e) `callbackUrl`/trigger outbound calls — verified: flows have no such
  field today, so this sink kind is declared but never produced (see Context).

The answer to the user is **not** a sink.

**5. Declassification.** A reaching forbidden class is permitted at a sink
only when (i) an effective approver rule covers that tool (`approver-rule.ts`,
D-17: an effective rule counts as the release), or (ii) PII-vault
tokenization applies — and then only for class `personal`, and only if the
tool is not listed in `PII_VAULT_DETOKENIZE_TOOLS`. Since 0.40.2 the vault
counts only with `PII_DETECTOR_FAIL_MODE=closed`, and only at a node no
untokenized text can reach: tool results and retrieved text need
`PII_VAULT_SCOPE=messages+context`, and recalled memory, the RAG profiles of a
`parallel` node and tools called by other node types are never covered.
Quarantine nodes and
`contextPolicy: trusted-only` are **not** declassification: they govern trust
in content, not data classes.

**6. Runtime preconditions.** The proof is conditional, and the conditions are
recorded in the document and re-checked at flow start: the per-node tool
allowlist is enforced, the approval gate is active whenever a proof relies on
an approval-based declassification, and the live tool inventory matches the
digest used at proof time. If a precondition fails at runtime, the proof does
not apply — the runtime refuses the flow rather than downgrading the claim
(fail closed).

**7. Output format `atf.ifc-proof/1`.** A signed, machine-checkable document
bound to the flow digest; the AI-BOM (ADR 0069) references it. The TypeScript
type (created in WS23-T02):

```ts
interface IfcProof {
  schema: "atf.ifc-proof/1";
  flowId: string;
  flowDigest: string;          // computeFlowDigest
  policyDigest: string;        // compliance policy
  toolInventoryDigest: string; // sha256 over the canonical tools/list snapshot
  forbiddenClasses: DataClass[];
  verdict: "holds" | "violated";
  sinks: Array<{
    nodeId: string;
    sink: {
      kind: "tool" | "provider" | "memory" | "external-agent" | "callback";
      ref: string;
    };
    reachingClasses: DataClass[];
    status: "allowed" | "declassified" | "violated";
    declassifiedBy?: { kind: "approval" | "pii-vault" | "user-memory"; ref: string };
    witness?: string[]; // e.g. ["input", "node:retrieve",
                        // "edge:retrieve->answer", "node:answer",
                        // "tool:crm/update"]
  }>;
  assumptions: string[]; // e.g. "tool crm/update has no annotations: treated as egress"
  runtimePreconditions: string[];
  createdAt: string;
  signature?: { alg: "EdDSA"; kid: string; sig: string };
}
```

`verdict: "violated"` is a legitimate, signed result — the proof documents
what the analysis found; suppressing violations would defeat the purpose. The
signature uses the existing evidence key (`observability/evidence-key.ts`);
hybrid PQ signatures for evidence artefacts are ADR 0077's consumer story in
WS-27, not a prerequisite.

**8. Why no SMT solver for Etappe 1.** The graph is finite and the lattice has
finite height, so Kleene iteration reaches an *exact* fixpoint of the transfer
functions — a solver could not prove more about this domain. SMT earns its
keep only when conditions are evaluated symbolically (router predicates, Cedar
constraints across branches). Because we deliberately do not evaluate router
conditions (see Consequences), the problem stays a monotone dataflow analysis.
`tools/cedar-verify` (ADR 0067) remains the place where symbolic reasoning is
used, for tool reachability; the two analyses stay separate and each keeps its
own trust story.

**9. Facts only the operator knows (amendment, 2026-12-26).** With servers that
are called with the caller's token (`forwardAuthToken`) the inventory at startup
is empty, so every tool counted as egress; approvals a tool's own server asks for
were invisible; and a memory write had no release at all. Three fields of the
policy section `informationFlow` supply these facts. They are part of
`policyDigest`, and a proof that relies on one names it in `assumptions` or in
`declassifiedBy`.

- `toolAnnotations`: annotations per exact `server/tool` id. A tool the runtime
  listed itself keeps its listed annotations. When a tool declared read-only is
  called and its server does not report it as read-only, the call is refused
  under `enforce` and logged under `warn`.
- `externalApprovals`: exact ids of tools whose own server asks a human. The
  runtime cannot verify this; the proof says that the operator vouches for it.
  Calls the runtime makes itself (`ungated`) are not released.
- `userMemory`: data classes that may be written to the memory of the user the
  flow runs for. This applies only to `assistant-learn`, which writes nothing
  without a resolved user. The proof covers one flow: what one flow stores,
  another flow of the same user can recall.

Wildcards are rejected: a pattern would also cover a tool added later.

## Consequences

- **No false negatives, false positives possible.** Because edges are followed
  unconditionally, a class reported at a sink *can* genuinely reach it (every
  abstraction is may-over-approximate); a class reported as absent truly never
  reaches the sink under the model. A `violated` verdict may therefore be a
  false alarm caused by an infeasible router path — the `witness` path makes
  each finding reviewable. We accept this trade: for a pre-deployment
  compliance proof, soundness (no missed flows) beats precision.
- Router-condition evaluation, if ever added, must come with its own ADR —
  it changes the soundness argument, not just the implementation.
- The proof is digest-bound (`flowDigest`, `policyDigest`,
  `toolInventoryDigest`): any change to flow, policy, or tool inventory
  invalidates it. Callers must re-verify digests before trusting a proof.
- `assumptions` is a first-class field: every fail-safe default (unannotated
  tool ⇒ egress, undeclared collection ⇒ `flow.dataClasses`) is listed there,
  so a reviewer sees exactly what the analysis assumed without reading code.
- Relationship to existing mechanisms: runtime taint (ADR 0047) observes one
  execution; provenance answers "where did *this value* come from"; this ADR
  proves a property of *all* executions of a flow revision before it is
  deployed. They share the data-class vocabulary and complement, not replace,
  each other.
- The posture check `information_flow` (WS23-T13) is scored `medium`, not
  `high`: under `enforce` a violating flow is refused at load, which already
  fails the *critical* `flow_load` check — a higher weight here would
  double-count one incident and shift every existing deployment's score for a
  state the critical check reports louder. `off`/`warn` modes are operator
  choice reported as `warn`, consistent with how ADR 0068 treats optional
  controls.
- New module(s) live under `apps/runtime/src/compliance/` (analysis, proof
  builder) per the ≤600-line module rule; the loader/registration work is
  WS23-T03+.
- Experimental until the reference deployment (WS-20) carries a proof: a row
  under Experimental in `docs/STABILITY.md` and a `## [Unreleased]` CHANGELOG
  entry accompany the implementation tasks, not this ADR.

## Amendment 2026-12-20: what the graph has to contain

A review found flows for which the proof said `holds` although a forbidden
class reached a sink. The lattice and the fixpoint were right; the graph they
ran on was incomplete. The claim "no false negatives" therefore depends on
these rules, which the implementation now follows
(`compliance/ifc/node-facts.ts`, `compliance/ifc/graph.ts`; every rule has a
case in `ifc-soundness.test.ts`):

1. **Every model a node can call is a provider sink**, not only `node.llm` of
   an `llm` node: classifier, plan and agent-harness models, pool candidates,
   cascade, summariser, compression and media models, and models of node types
   registered by a plugin. Model configurations are recognised by shape, so a
   new model field is covered without touching the analysis.
2. **Models the flow file does not name** come from the deployment:
   `DEFAULT_LLM` for a node without a model, `FALLBACK_LLM` and
   `FALLBACK_CHAIN` for nodes that can fall back. If the model cannot be
   determined, the sink is `unresolved-model` and a forbidden class reaching it
   is a violation. A proof computed with these values names them in
   `runtimePreconditions`.
3. **Edges nobody drew are still edges**: a `parallel` node passes its own
   retrieval results on next to its children; an agent harness receives every
   result back and can hand it to any other target, including the verifier; a
   `fallbackNodeId` runs with the input of the failed node; a loop without a
   free entry still receives the user request.
4. **Collections read through tools are sources**, like those of a `retrieval`
   node. A collection that is only chosen at run time may be any annotated one.
5. **A call that does not pass the approval gate cannot be released by it.**
   `config.toolContext` lookups and asset fetches run without asking anybody,
   so neither an approver rule nor the PII vault declassifies them.

**Enforcement covers every way a definition becomes runnable.** The load gate
only sees flow files. Under `enforce`, online flows are refused at publish,
rollback and simulation (400 `information_flow_violation`), and execution
admission refuses every remaining case (403 `compliance`): online flows, canary
and A/B versions, Studio test runs and optimizer variants. A violating online
flow appears in the load-failure ledger as `online:<id>`. It stays registered,
because dropping it would silently serve an older file flow with the same id.

**Outside the model.** Models the deployment runs next to a flow — input
guardrail, groundedness judge, memory extraction, image description, the canary
and optimizer judges — are not nodes of the flow graph. The proof says nothing
about them; their providers have to be approved for the same data classes
separately.
