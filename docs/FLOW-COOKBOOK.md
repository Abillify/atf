<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# Flow cookbook

Fifteen patterns, one per recipe, each with the failure mode it prevents. [FLOWS.md](FLOWS.md)
is the reference — every field, bound and operator. This document is the other half: which
settings belong together, what a field does when the thing it depends on is missing, and why a
recipe is wired the way it is.

Every excerpt below is taken from a complete flow under
[`../deploy/examples/flows/cookbook/`](../deploy/examples/flows/cookbook/) and every recipe
passes the flow validator in CI:

```bash
cd apps/runtime
bun run scripts/cli.ts validate ../../deploy/examples/flows/cookbook/ --require-version
# 15 file(s) checked — 15 valid, 0 invalid, 0 warning(s)
```

`validate --lint` adds hints that never change the exit code: the same long tool list on several
nodes, the same argument pinned on several exact `toolArgs` entries, the same literal repeated
through the node configurations, `rerank: true` while `RERANK_TIME_BUDGET_MS` is unset, a missing
`metadata.version`, `nodeDefaults` for a type no node has, and — with `--tools <inventory.json>`
(and `--tool-authz`, default `<flows-dir>/tool-authz.json`) — a write tool next to a retrieval
node that no `argumentRules` entry covers. Across files it also reports two flows that are ≥80%
similar once node ids and literals are normalised away as candidates for a shared template
([Recipe 15](#recipe-15-from-copied-flows-to-a-template)). Without `--lint` the output is exactly
as before.

So a snippet here is not a fragment that merely looks right. If a field changes, the recipe
stops validating, and CI says so — which is the reason the recipes exist as files rather than
as prose.

## Before the recipes

**These flows are not served by the quickstart stack.** The Runtime scans `FLOWS_DIR` one level
deep and does not recurse, so a subdirectory of the flows directory is invisible to it. The
cookbook therefore gets validated without ever appearing in `GET /v1/models` of a running
deployment. To use a recipe, copy the file up into your own flows directory and give it an `id`
that does not collide — the ids here are prefixed `cb-` for exactly that reason.

**Each recipe has its own shortcuts file.** A flow directory needs `model-shortcuts.yaml` to be
a flow root, and `llm.shortcut` resolves against it. The CLI walks *up* from a flow file until
it finds one, so
[`cookbook/model-shortcuts.yaml`](../deploy/examples/flows/cookbook/model-shortcuts.yaml) makes
the cookbook independent of the examples above it: a recipe cannot silently start depending on a
shortcut that someone else adds. The engines there name a *protocol* (`openai`) rather than a
`PROVIDERS` instance, which is why the cookbook validates with no registry configured at all.
A real deployment points those engines at its own entries, and switching inference stays a
one-file change.

**Nothing here uses `{{const.*}}`.** `constants.yaml` is deployment-wide and read by the
Runtime's loader; the CLI validator does not read it. A recipe built on a constant would pass
in production and fail offline — the worst property an example can have.
[Recipe 07](#recipe-07-variables-constants-and-calculations) covers where a constant would go,
and `constants.example.yaml` shows the file's shape without a flow depending on it.

---

## Recipe 01 — routing per classifier

📄 [`01-classifier-routing.yaml`](../deploy/examples/flows/cookbook/01-classifier-routing.yaml)

**Problem.** A graph that branches on the *meaning* of a message has to test that branch
somewhere. If the decision is made by a prompt ("if the user seems angry, …"), nothing checks
it, and the branches are untestable.

```yaml
nodes:
  - id: triage
    type: classifier
    label: Triage
    classifierSchema:
      classKey: intent
      schema:
        type: object
        properties:
          intent: { type: string, enum: [incident, question, action, other] }
        required: [intent]
    config:
      fallback: { intent: other }

  - id: route
    type: router
    label: Route

edges:
  - { source: triage, target: route }
  - { source: route, target: answer, conditions: "classification.intent == 'question'" }
  - { source: route, target: act, conditions: "classification.intent == 'action'" }
  - { source: route, target: clarify, conditions: "classification.intent != 'question' && classification.intent != 'action'" }
```

**How it works.** A `classifier` writes validated JSON to `state.classification` under its
`classKey`. Because the schema has an `enum`, the field is guaranteed to be one of four strings,
so an edge condition compares against a closed set. A `router` does nothing itself: its
outgoing edges *are* the routing table, which keeps the decision visible on the canvas instead
of inside a prompt.

**Pitfalls.**

- **There is no `else`.** Conditional edges leaving a node are evaluated in file order and the
  first true one wins; if none is true, the run ends at that node and no step executes. So
  `== 'other'` on the last edge would silently drop every `incident` — the catch-all has to be a
  negation of everything before it. This is the single most common way a routing flow loses
  requests.
- `config.fallback` is what keeps an unparseable model reply from failing the turn. Without it
  the node throws, and the default `errorStrategy` is `fail-fast`.
- A `transform` node before the classifier can copy an identifier out of the message into
  `classification`, so a condition can test something the model was not asked about. See
  [FLOWS.md § `transform`](FLOWS.md#transform-transform).

**Reference.** [Classifier](FLOWS.md#classifier-classifier) ·
[Router](FLOWS.md#router-router) · [Edges and conditions](FLOWS.md#edges-and-conditions)

---

## Recipe 02 — fallback chain and sticky model pool

📄 [`02-model-pool-sticky.yaml`](../deploy/examples/flows/cookbook/02-model-pool-sticky.yaml) ·
shortcuts in [`model-shortcuts.yaml`](../deploy/examples/flows/cookbook/model-shortcuts.yaml)

**Problem.** One node, several models: one that answers, others for when it is down, and a way
to spend a cheap model's budget first — without any flow file naming a model id.

```yaml
# model-shortcuts.yaml — the pool lives here, not in the flow
shortcuts:
  chat:
    pool:
      strategy: fallback
      members:
        - { engine: local, model: small-chat }
        - { engine: local, model: strong-chat }
        - { engine: hosted, model: strong-chat }
  balanced:
    pool:
      strategy: round-robin
      sticky: conversation
      members:
        - { engine: local, model: small-chat, weight: 3 }
        - { engine: local, model: strong-chat, weight: 1 }
```

```yaml
nodes:
  - id: summarise
    type: llm
    llm: { shortcut: balanced }
    config:
      routing:
        strategy: quality-aware
        minQualityScore: 0.8
        candidates:
          - { shortcut: structured }
          - { shortcut: chat }
```

**How it works.** A node asks for a *shortcut*, and the shortcut decides. `fallback` walks the
members in order — the next one is tried when a model is unreachable, overloaded, or returns
output a structured node cannot parse. `round-robin` spreads load by `weight`, and
`sticky: conversation` is the part worth configuring deliberately: without it the second message
of a thread lands on a different model, which changes tone and tool behaviour and invalidates
the provider's prompt cache for that conversation.

**Pitfalls.**

- `config.routing` and `config.objective` are *per-request* decisions over measured cost and
  quality — a third mechanism on top of the pool's static order. `objective` generalises
  `routing` and wins when both are set. A model with fewer samples than `minQualitySamples`
  counts as unproven and stays eligible, so a newly added model still gets traffic instead of
  starving.
- Generation parameters ( `maxTokens`, `temperature`) belong in `llm.parameters`, not in
  `config`: they are settings of the call, while `config` steers the node around the call.
  Precedence is node → pool member → preset.

**Reference.** [The `llm` block](FLOWS.md#the-llm-block) ·
[Flow fields — `pricing`](FLOWS.md#flow-fields)

---

## Recipe 03 — cascade from a cheap to a strong model

📄 [`03-cascade-cheap-to-strong.yaml`](../deploy/examples/flows/cookbook/03-cascade-cheap-to-strong.yaml)

**Problem.** "Use the big model for hard questions" is not implementable — nobody can say which
questions are hard beforehand. What *is* implementable is a measurable property of the *answer*.

```yaml
budgets:
  maxTokens: 40000
  maxWallMs: 120000

nodes:
  - id: answer
    type: llm
    llm: { shortcut: structured }
    config:
      sourcesCheck:
        completeSection: true
        heading: "## Quellen"
        rejectOutOfRangeMarkers: true
      cascade:
        escalateTo: { shortcut: chat }
        when:
          minCitations: 2
          sourcesCheckFailed: true
          maxTopScore: 0.45
          finishReasonLength: true
```

**How it works.** The cheap model answers first. `when` is a disjunction over signals the
runtime already computes — number of distinct `[n]` citations, whether the source check failed,
the best grounding score of the run, whether the answer was cut off at the output limit. If any
of them fires, the same node re-runs once against a stronger shortcut, tool loop included, and
the second answer replaces the first completely.

**Pitfalls.**

- Both attempts count toward the flow's `budgets`. A cascading flow whose ceiling only covers
  one pass will trip its own budget exactly on the requests that needed the cascade.
- `maxTopScore` has no default: many runs have no grounding score at all, so omitting it is the
  way to skip that check rather than inherit a threshold that silently fires.
- Pair the cascade with `sourcesCheck`. Without it, an invented `[12]` reaches the client on the
  first pass and the escalation signal is a lie.

**Reference.** [`llm` settings — `cascade`, `sourcesCheck`](FLOWS.md#llm-llm) ·
[Flow fields — `budgets`](FLOWS.md#flow-fields)

---

## Recipe 04 — RAG with citations and a source check

📄 [`04-rag-citations.yaml`](../deploy/examples/flows/cookbook/04-rag-citations.yaml)

**Problem.** Retrieval that depends on the request, citations the runtime verifies rather than
hopes for, and a sources section that matches what was actually retrieved.

```yaml
nodes:
  - id: gather
    type: parallel
    config:
      ragProfiles:
        default: general
        select:
          - when: "classification.topic == 'policy'"
            use: policy
        profiles:
          policy:
            - collection: policies
              limit: 8
              hybrid: true
              minScore: 0.25
              tags: ["{{context.clientId}}"]
              rerank: true
        shared:
          - collection: legal
            limit: 3
        rerank: { topN: 6 }
        maxDocuments: 10
      ragCompression:
        enabled: true
        llm: { shortcut: structured }
        minChars: 600

  - id: answer
    type: llm
    systemPrompt: "#[[file:prompts/cb-cited-answer.md]]"
    config:
      sourcesCheck:
        completeSection: true
        heading: "## Quellen"
        rejectOutOfRangeMarkers: true
```

**How it works.** A `parallel` node with `ragProfiles` is a context assembler: every source
becomes a search call, the hits are fused, deduplicated per document and injected as numbered
chunks. `select` is evaluated top-down, first match wins, `default` otherwise, and `shared`
sources run in every profile — legal text is relevant whatever the topic turned out to be.
`tags` accepts a template, which is what makes a tenant-scoped plan per-request instead of
per-flow. `sourcesCheck` then appends the citations the answer used but the sources section
lacks, from the sources *registered in this execution* — the runtime never invents a document —
and retries the attempt when the answer cites outside `1..n`.

**Pitfalls.**

- `limit` is a number. A whole-value `{{vars.*}}` reference keeps the referenced value's type,
  so a variable holding `6` works; quoting `"6"` directly puts a string into a numeric field.
- `ragCompression` is fail-open by design: when the summarising call fails, the original chunks
  are used. A weak compression model therefore costs quality, never the answer.
- Retrieval as a `retrieval` node takes `topK`, not `limit` — the two spellings belong to the
  two shapes and are not interchangeable.
  ([`retrieval`](FLOWS.md#retrieval-retrieval))

**Reference.** [`parallel` — `ragProfiles`](FLOWS.md#parallel-parallel) ·
[`llm` — `sourcesCheck*`](FLOWS.md#llm-llm)

---

## Recipe 05 — bounding an agent tool loop

📄 [`05-tool-loop-budget.yaml`](../deploy/examples/flows/cookbook/05-tool-loop-budget.yaml)

**Problem.** A model with tools can consume an inference server: repeated identical calls,
varying arguments on the same tool, huge results, and round trips nobody counted. Each of those
needs its own ceiling, because each fails differently.

```yaml
budgets:
  maxTokens: 30000
  maxToolCalls: 12
  maxWallMs: 90000

nodes:
  - id: research
    type: llm
    tools: [vectorsearch/search, vectorsearch/get_documents]
    config:
      maxToolSteps: 8
      toolArgs:
        vectorsearch/search: { collection: "{{vars.search_collection}}", limit: 5 }
      toolResultBudget:
        perResultChars: 4000
        perTurnChars: 12000
      toolLoopGuard:
        identicalWarnAt: 2
        identicalBlockAt: 3
        churnWarnAt: 3
        churnBlockAt: 5
        churnWindowMs: 60000
      suppressToolPreamble: true
```

**How it works.** Four independent bounds: `maxToolSteps` caps round trips; `toolArgs` merges
*over* what the model supplies, so the model still writes `query` but cannot change the
collection; `toolResultBudget` caps the character volume returning into the window;
`toolLoopGuard` watches four shapes — identical calls, same-tool churn with varying arguments,
mutating calls with no observable effect, and A→B→A→B cycles — and each detector warns first
(injecting a steering notice) and blocks the repeated call second. `budgets` is the outer
ceiling over the whole execution: once one limit is reached the run stops *before* the next
model or tool call with `finishReason: budget_exceeded`.

**Pitfalls.**

- Failed calls count toward churn, so a retry storm is caught; time spent waiting for an
  approval is excluded, so a slow reviewer does not trip the guard.
- **Guard subkeys are not validated.** Unknown *top-level* config keys produce a warning; a typo
  *inside* `toolLoopGuard` produces nothing at all and silently falls back to the default.
  `maxRepeats` does not exist. The names are `identicalWarnAt`/`identicalBlockAt`,
  `churnWarnAt`/`churnBlockAt`/`churnWindowMs`, `noProgressWarnAt`/`noProgressBlockAt`,
  `cycleWarnAt`/`cycleBlockAt`.
- `recovery.retry: true` is only safe here because every tool reads. A flow whose tools write
  must not replay from the start — see [recipe 09](#recipe-09-human-approval-for-a-write-tool).

**Reference.** [`llm` — `maxToolSteps`, `toolArgs`, `toolLoopGuard*`](FLOWS.md#llm-llm) ·
[Flow fields — `budgets`](FLOWS.md#flow-fields)

---

## Recipe 06 — sub-flows and prompt files

📄 [`06-subflows-prompt-files.yaml`](../deploy/examples/flows/cookbook/06-subflows-prompt-files.yaml)
with [`subflows/cb-research.yaml`](../deploy/examples/flows/cookbook/subflows/cb-research.yaml)

**Problem.** The same research loop in six flows and a 40-line system prompt pasted into each.
Both want to be one file with one owner, and both want to stay readable in a diff.

```yaml
metadata:
  version: 1.0.0
  $include:
    subflows:
      - subflows/cb-research.yaml
    patches:
      research:
        config:
          maxToolSteps: 4

nodes:
  - id: greet
    type: llm
    systemPrompt: "#[[file:prompts/cb-greet.md]]"
  - id: answer
    type: llm
    systemPrompt: "#[[file:prompts/cb-final.md]]\nAnswer {{vars.answer_style}}."

edges:
  - { source: greet, target: research }
  - { source: findings, target: answer }
```

**How it works.** Two different mechanisms. `#[[file:…]]` is resolved when the flow loads,
relative to the flow root, so instructions are versioned with the flow and openable by anyone
who can read it — and a prompt file may contain runtime placeholders and `{{vars.*}}` too, which
resolve per run. `$include.subflows` merges a fragment's nodes and edges into the graph as if
they had been written here; `$include.patches` then adjusts one setting of an included node by
id instead of forking the fragment.

**One setting for every node of a type.** `$include.patches` names single nodes, so it cannot say
"every `llm` node". `nodeDefaults` does (this excerpt is not part of a recipe file; its behaviour is
covered by `apps/runtime/src/graph/__tests__/flow-node-defaults.test.ts`):

```yaml
nodeDefaults:
  llm:
    llm: { shortcut: fast }
    tools: [vectorsearch/search, vectorsearch/get]
    config: { maxToolSteps: 3 }

nodes:
  - id: triage
    type: llm                      # gets all three defaults
  - id: answer
    type: llm
    tools: [vectorsearch/search]   # replaces the default list
    config: { maxToolSteps: null } # drops the default key
```

Each node starts from the defaults of its type and its own fields win: objects merge, arrays and
scalars replace, `null` drops the key. The defaults cannot set `id` or `type`, and they apply to
nodes merged in from sub-flows as well. A shortcut, a `{{vars.*}}` placeholder or a prompt include
inside the defaults resolves on each node, exactly as if it had been written there. The editor
form keeps `nodeDefaults` as written; the loaded flow carries the effective nodes.

**Pitfalls.**

- **An include brings nodes in, it does not place them.** Every node must be reachable from the
  first node or validation fails, so the including flow has to wire the fragment in — the two
  edges above exist only for that. A merged-but-unreachable fragment is dead code, and the
  validator treats it as such.
- A patch addresses objects by id: a patch that names an unknown node id is a *load* error, so
  renaming a node inside a fragment cannot silently leave a stale patch behind. A patch replaces
  the whole value of the key it sets — objects merge, arrays replace, `null` deletes.
- A sub-flow is merged before resolution, so it reads the *including* flow's `variables`. The
  fragment stays generic by declaring what it needs (`search_collection` here) rather than by
  hard-coding it.
- A change to a fragment must bump the including flow's `metadata.version` — the version check
  follows includes. Use a fragment for a shape that genuinely repeats, not for every group of
  nodes: the canvas shows the merged result, and a reader opens two files to learn why a node is
  there.

**Reference.** [Flow fields — `metadata.$include`](FLOWS.md#flow-fields) ·
[Runtime placeholders](FLOWS.md#runtime-placeholders)

---

## Recipe 07 — variables, constants and calculations

📄 [`07-variables-calculations.yaml`](../deploy/examples/flows/cookbook/07-variables-calculations.yaml)

**Problem.** Values a reviewer needs to change per tenant, scattered through prompts and node
configs, with numbers that must be kept in sync by hand.

```yaml
variables:
  tenant_group: finance
  context_length: 8192
  retrieval_limit: 8
  # Derived at load time, in dependency order — the order written here does not matter.
  answer_max_tokens: "{{= min(2048, floor(vars.context_length / 4)) }}"
  answer_style: "{{= coalesce(vars.tenant_style, 'briefly, in three sentences') }}"
  history_turns: "{{= vars.tenant_group == 'finance' ? 12 : 6 }}"

nodes:
  - id: answer
    type: llm
    llm:
      shortcut: structured
      parameters:
        maxTokens: "{{vars.answer_max_tokens}}"
    config:
      maxHistoryTurns: "{{vars.history_turns}}"
      turnContext: "{{= vars.label_prefix }} group={{vars.tenant_group}} date={{now.date}}"
```

**How it works.** Flow variables sit at the top of the file and a request may override any of
them; the derived values are then recomputed, which is what makes an override safe rather than a
partial edit. `{{= …}}` is a load-time calculation over `vars.*`, other flow values and the
[function list](FLOWS.md#variables-constants-and-calculations); a bare `{{vars.x}}` is a
reference that keeps the referenced value's **type**, so `limit` above receives the number 8, not
the string `"8"`. Text interpolation inside a longer string is always text.

**Pitfalls.**

- An undeclared `{{vars.*}}` is a *warning* inside a node (a request may supply it) but an
  *error* inside `variables`, because another derivation depends on it existing. Declare the
  empty default (`tenant_style: ""`) when a caller may set it.
- A cycle between variables is a validation error; the written order is irrelevant.
- Deployment-wide values belong in `constants.yaml` and are referenced as `{{const.*}}` — but
  the CLI validator does not read that file, so an example cannot demonstrate it (see
  [Before the recipes](#before-the-recipes)). `FLOW_PUBLIC_*` environment variables are the
  other shared source and are readable from `variables`.

**Reference.** [Variables, constants and calculations](FLOWS.md#variables-constants-and-calculations)

---

## Recipe 08 — parallel fan-out

📄 [`08-parallel-fanout.yaml`](../deploy/examples/flows/cookbook/08-parallel-fanout.yaml)

**Problem.** Memory recall, a risk list, an image description and a context plan are
independent — running them in series costs the sum of their latency and buys nothing.

```yaml
nodes:
  - id: fanout
    type: parallel
    parallelNodes:
      - recall
      - risks
      - { node: describe_image, condition: "classification.hasAttachment == true" }
    config:
      maxFanoutConcurrency: 2
      followupDownweight: { enabled: true, factor: 0.4, cap: 50 }

  - id: describe_image
    type: llm
    config:
      inputFilter: current-turn-attachments
```

**How it works.** A `parallel` node does two independent things at once: it runs the children
in `parallelNodes`, and it compiles its `ragProfiles` into search calls. Both results are merged
into the context the next node sees. A child is a bare id or `{ node, condition }`, and children
addressed only here need no edges — the Studio draws them as dashed reference links, not as flow
steps. `inputFilter` is a second guard on the conditional child: even when the classification
said there is an attachment, no model call happens unless the latest message really carries one,
so a misclassification costs nothing.

**Pitfalls.**

- **A parallel child must never be an edge's source or target.** It is not a flow step; wiring
  it makes it one, and the same work runs twice.
- `maxFanoutConcurrency` is the setting that matters on one GPU: with three children making two
  model calls each, an unbounded fan-out queues against the node that has to answer. Two at a
  time keeps the first token fast.
- `followupDownweight` reduces the weight of documents the user already saw in the thread, so a
  follow-up question prefers fresh material instead of re-reading the same three chunks.

**Reference.** [`parallel`](FLOWS.md#parallel-parallel)

---

## Recipe 09 — human approval for a write tool

📄 [`09-approval-write-tool.yaml`](../deploy/examples/flows/cookbook/09-approval-write-tool.yaml)

**Problem.** A model must not be the last authority on a write, and a reviewer must not be able
to be removed by a flow edit.

```yaml
nodes:
  - id: look_up
    type: llm
    tools: [gate/ticket_lookup]
    config:
      toolSequenceContract:
        when: { pattern: "status|stand|offen", flags: i }
        sequence: [gate/ticket_lookup]

  - id: file_ticket
    type: tool
    tools: [gate/ticket_create]
    config:
      toolArgs:
        gate/ticket_create:
          subject: "{{vars.ticket_prefix}} {{query}}"
      toolContext:
        server: vectorsearch
        tool: retrieve_evidence
        pre: { match: ["gate/ticket_create"], queryTemplate: "{{query}}", required: true }
      requiresApproval: [gate/ticket_create]
```

**How it works.** Read and write are separate nodes. The read is the model's business; the write
is a `tool` node, so no model decides anything and `toolArgs` is the complete argument set. The
platform consults the approval rule before it executes the tool, which is what makes the pause
real. `toolContext` attaches evidence to the request — a reviewer looking at a
bare parameter set approves reflexively. `toolSequenceContract` is a contract, not a hint: when
the message matches `when`, the tools in `sequence` must all have succeeded before the answer is
accepted.

**Pitfalls.**

- **Which tools need approval is deployment configuration, not flow configuration**
  (`APPROVAL_REQUIRE_TOOLS`, or centrally in `compliance-policy.yaml`). That is deliberate: a
  reviewer requirement an author could delete by editing a flow file would not be a control.
  `config.requiresApproval` is the flow's own additional claim, never the only gate.
- The approval rules also hold a tool the model picks inside an `llm` node. A `tool` node is still
  the better place for a write: its arguments are fixed by the flow, so the reviewer judges what
  the flow author wrote and not what a model made up.
- On timeout the call is **rejected**, never executed. Keep `EXECUTION_TIMEOUT_MS` larger than
  `APPROVAL_TIMEOUT_MS`, or the execution dies while the request is still open and a reviewer
  approves a call nobody waits for.
- `recovery.retry` is off in this recipe on purpose: replaying a run that already wrote files the
  ticket twice.

**Reference.** [`tool` node](FLOWS.md#tool-tool) ·
[Settings on every node — `requiresApproval`](FLOWS.md#settings-on-every-node)

---

## Recipe 10 — image analysis without a vision answering model

📄 [`10-image-inspection.yaml`](../deploy/examples/flows/cookbook/10-image-inspection.yaml)

**Problem.** Screenshots arrive in a chat served by a text-only local model. Making every node
multimodal is the expensive answer; the cheap one is to let the answering model *ask* about the
image.

```yaml
nodes:
  - id: describe
    type: llm
    llm: { shortcut: chat }
    config:
      inputFilter: current-turn-attachments
      imageInspection:
        llm:
          provider: openai
          model: a-vision-model
          parameters:
            visionInput: true
        maxAnswerChars: 4000
        assetSource: { server: vectorsearch, collection: docs, variant: preview }
```

**How it works.** The images are parked as `img-1`, `img-2`, … and never enter the answering
node's prompt. `imageInspection` gives that node a tool which asks a *vision* model about a
reference and returns text. `assetSource` adds `asset:<id>[#bbox]` references, fetched through
the MCP `get_asset` tool of the named server; `#bbox` crops, which is how a model points at one
table cell instead of a whole page. `figureEmbedding` is the inverse direction: the model passes
an `asset:` reference from a search hit, the bytes are fetched with the caller's own ACL
(fail-closed) and handed back as a short-lived media link the model pastes into its answer.

**Pitfalls.**

- The vision model is mandatory and must actually accept images. A model the capability registry
  does not know **fails closed**; a self-hosted one is attested with
  `parameters.visionInput: true`. That is the intended failure direction — not sending images
  somewhere that would ignore them.
- `imageInspection` does not make the answering node multimodal. A node that must see the image
  itself needs a vision model and *no* inspection block.
- `figureEmbedding` needs `EMBED_SEARCH_FIGURES=true` **and** `MEDIA_BASE_URL`; without either,
  the tool does not exist. Because the link is a capability URL (knowledge = access), its
  lifetime is the media store's TTL.
- Both blocks name an MCP server as a *string*: a server missing from `mcp.yaml` validates and
  fails at runtime.
- `inputFilter` on a `classifier` is honoured only when `config.fallback` is declared —
  otherwise it is ignored with a trace warning and the classifier runs on every text-only turn.

**Reference.** [`llm` — `imageInspection*`, `figureEmbedding*`, `mediaTools`](FLOWS.md#llm-llm)

---

## Recipe 11 — making a small local model behave

📄 [`11-small-local-model.yaml`](../deploy/examples/flows/cookbook/11-small-local-model.yaml)

**Problem.** A 4B–9B self-hosted model has a short, specific list of failure modes, and each one
has exactly one switch. This recipe is the list.

```yaml
nodes:
  - id: look_up
    type: llm
    llm:
      shortcut: structured
      parameters:
        temperature: 0.1
        maxTokens: 800
        chatTemplateKwargs: { enable_thinking: false }
    config:
      requireToolUse: true
      suppressToolPreamble: true
      maxToolSteps: 5

  - id: summarise
    type: llm
    config:
      finalAnswerContract:
        startMarker: "FINAL ANSWER:"
        endMarker: "END OF ANSWER"
        streamAfterStartMarker: true
      reasoningSalvage: true
      emptyResponseFallback: true
      emptyResponseFallbackText: Diese Anfrage konnte nicht beantwortet werden. …
      maxOutputChars: 8000
      historyCompression:
        enabled: true
        thresholdRatio: 0.7
        llm: { shortcut: structured }
```

**How it works.** Each switch answers one failure:

| Failure | Switch |
| --- | --- |
| Answers from its weights instead of calling a tool | `requireToolUse` |
| "Let me check…" streams, then the real answer arrives underneath | `suppressToolPreamble` |
| Plan, then answer, then summary — and the plan is the reply | `finalAnswerContract` |
| Whole answer inside a reasoning block, empty content | `reasoningSalvage` |
| Every attempt returns an empty completion | `emptyResponseFallback` |
| Generates until its own limit in a repetition loop | `maxOutputChars` |
| Window fills with old turns and the question is lost | `historyCompression` |
| Thinks out loud and spends the output budget | `chatTemplateKwargs: { enable_thinking: false }` |

**Pitfalls.**

- `requireToolUse` makes the node **fail** when the model refuses — deliberately: a loud failure
  is cheaper than a confident invention about someone's tickets. Where relevance varies per
  message, use `requireToolUseWhenSelected` (+ `…MinScore`) so the call is forced only when
  semantic tool selection found a plausible tool.
- `finalAnswerContract` markers are 8–128 characters and must be strings the model writes
  verbatim — ask for them in the prompt exactly as declared, colon included. It needs a tool-less
  node (a loop's output is not one final answer) and cannot be combined with `outputSchema`.
- `emptyResponseFallback` hides a real problem. It belongs together with the trace: an answer
  that is frequently the fallback text is a window, quantisation or template problem, not a copy
  problem.
- There is no `requireToolUseText`. And as in recipe 05: the guard subkeys are not validated, so
  their names have to be right.

**Reference.** [`llm` settings](FLOWS.md#llm-llm)

---

## Recipe 12 — what happens when a node fails

📄 [`12-error-fallback.yaml`](../deploy/examples/flows/cookbook/12-error-fallback.yaml)

**Problem.** A retrieval failure should make an answer worse, not lose the conversation — and
the recovery path should be visible in the graph instead of being a silent default.

```yaml
nodes:
  - id: retrieve
    type: retrieval
    config:
      collection: handbook
      errorStrategy: continue

  - id: draft
    type: llm
    config:
      errorStrategy: continue

  - id: check
    type: router

edges:
  - { source: check, target: degraded, conditions: "hasErrors == true" }
  - { source: check, target: answer, conditions: "hasErrors != true" }
```

**How it works.** `config.errorStrategy` is per node: `fail-fast` (default) aborts the run,
`continue` records the error and carries on, `fallback` runs `fallbackNodeId` *in place*. Edges
can then branch on the recorded state — `hasErrors` and `errorCount` are condition variables, so
a branch can depend on a failure without any model having to notice one. A recovered run is
degraded, not successful: the error stays in the run's errors and is visible in the trace either
way.

**Pitfalls.**

- **Both keys belong in `config`.** The engine reads `config.errorStrategy` and
  `config.fallbackNodeId`. At node level they are ignored in silence — the node keeps
  `fail-fast`, the recovery branch below stops being taken, and the failure looks handled.
  (Nothing warns about it either; a stray node-level key is accepted.)
- **Why `fallback` is awkward to declare.** It executes the substitute in place rather than
  rerouting the graph — that is what keeps the monitoring graph honest. Two consequences: a node
  that only ever runs as a fallback has no incoming edge, and the validator requires every node
  to be reachable, so a pure fallback node is rejected as unreachable although the engine would
  have run it; and wiring an edge to it satisfies the validator but makes the `hasErrors` branch
  run the same node a *second* time — a duplicate action for anything with a side effect. Hence
  the pattern above: `continue` plus a router, same visible outcome, single execution. If the
  fallback node itself fails, the run fails with **both** errors.
- Flow-level `recovery.retry` re-executes the failed step *before* any node policy applies. It
  suits a transient gateway failure; it is wrong for anything with a side effect and wrong for
  deterministic errors, which fail identically every time.

**Reference.** [Settings on every node](FLOWS.md#settings-on-every-node) ·
[Edges and conditions](FLOWS.md#edges-and-conditions) ·
[Flow fields — `recovery`](FLOWS.md#flow-fields)

---

## Recipe 13 — extracting typed facts from untrusted text

📄 [`13-quarantined-extraction.yaml`](../deploy/examples/flows/cookbook/13-quarantined-extraction.yaml)

**Problem.** A retrieved document is attacker-controlled text. When an answering
model reads it directly, a prompt hidden inside the document travels into the
answer — and into any tool call the answer triggers. The pattern: an isolated
extraction node reads the untrusted text but may only hand on a narrow typed
object, and the answering node never sees the raw words.

```yaml
nodes:
  - id: retrieve
    type: retrieval
    config: { collection: intake, topK: 5 }

  - id: extract_facts
    type: llm
    config:
      quarantine:
        outputSchema:
          type: object
          properties:
            urgency: { enum: [unknown, low, normal, high] }
            item_count: { type: "integer", minimum: 0, maximum: 100000 }
            ticket_ref: { type: string, pattern: "^[A-Z]{3}-[0-9]{4}$" }
          required: [urgency]

  - id: answer
    type: llm
    config:
      contextPolicy: trusted-only
```

**How it works.** `config.quarantine` reuses the structured-output machinery —
the node emits ONE JSON object — and adds two guarantees around it. First, the
output must satisfy a narrow dialect: enums, numbers, booleans, and strings that
carry a `pattern` or a `maxLength` of at most 200. There is no unbounded string
in the dialect, so nothing that reads like a sentence can cross the boundary; a
non-conforming output fails the node instead of being emitted. Second, every
produced value is registered `untrusted` with source `quarantine/<nodeId>`, so
an argument policy on a later tool call can require its arguments to come from
the user rather than from extracted text.

`config.contextPolicy: "trusted-only"` on the answering node closes the other
half: the injected retrieval context and every tool result whose serving MCP
server is not `contentTrust: "trusted"` are dropped from its prompt. What
remains is the request's own text and the typed values earlier nodes produced —
the quarantined JSON object is an assistant message, and the model acts on the
extracted shape rather than on whatever the documents said.

**Pitfalls.**

- **The node must be tool-less.** A node that may only hand on a shape must not
  be able to act at all; flow validation rejects `quarantine` together with
  `tools`, and rejects the combination with `outputSchema` (the quarantine
  schema *is* its output schema).
- **Fail closed means fail.** A quarantined node never emits raw text, not even
  on its last attempt — unlike a plain `outputSchema` node, which emits the raw
  response when parsing never succeeded. That is the point: the fallback that
  "keeps the answer alive" is exactly the leak this field exists to prevent.
  Give the flow a `router` on `hasErrors` if a degraded path is wanted.
- **`contextPolicy` is per node.** It filters the prompt of the node that sets
  it; other nodes still see the raw context. And it drops whole tool rounds —
  an assistant tool call and its result go together, because a dangling tool
  call is rejected by the provider APIs.
- **The dialect is validated at load.** A schema outside the dialect (a free
  string, a nested object, an enum member longer than 200 characters) is a flow
  validation error, not a runtime surprise.

**Reference.** [`llm` settings](FLOWS.md#llm-llm) ·
[CAPABILITIES.md](CAPABILITIES.md) — provenance and argument policies

---

## Recipe 14 — research through a tool program (code mode)

📄 [`14-code-mode-research.yaml`](../deploy/examples/flows/cookbook/14-code-mode-research.yaml)

**Problem.** Recipe 05 bounds an agent loop, but the loop still pays one model turn per
tool call, and every tool result travels through the model window a second time when the
answer is written. A researcher that reads six documents spends fourteen turns and carries
six full documents in context — on a small local model that alone can fill the window.
Code mode inverts the control: the model writes *one* JavaScript program, the program
calls the tools in a loop inside the sandbox, and only the value it `emit`s returns as the
tool result.

```yaml
  - id: research
    type: llm
    llm: { shortcut: chat }
    tools: [vectorsearch/search, vectorsearch/get_documents]
    config:
      codeMode:
        enabled: true
        tools: [vectorsearch/search, vectorsearch/get_documents]
```

**How it works.** `config.codeMode` adds a single tool, `run_tool_program`, whose
allow-list is `config.codeMode.tools`. The model's program runs in the assistant's pinned
sandbox container with no network; each `await tools.search.search_documents({...})` in
the program is an RPC call back into the Runtime, where it passes the *same* approval,
authorization, argument-merging, egress and budget chain as a call the model had to make
one turn at a time. The program's intermediate results live in its own memory and in the
trace — never in the model window. The program ends with one `emit(value)`; that value,
size-capped, is the tool result the conversation sees.

The flow stays valid and runnable everywhere: without `SANDBOX_ENABLED`, without an
assistant binding on the request, or without a connected MCP tool, the tool is simply not
offered and the node behaves exactly like recipe 05. That is also why this recipe is a
copy of recipe 05 plus one config key — the ceilings (`maxToolSteps`, `toolArgs`,
`toolResultBudget`) are not replaced by code mode, they apply to the bridged calls too.

**Measured.** The eval harness
[`../scripts/eval/code-mode-token-compare.ts`](../scripts/eval/code-mode-token-compare.ts)
replays the same six-search task through the real bridge — real child process, real RPC
frames, real tool-call plumbing — against a deterministic mock MCP server, and counts
tokens with the Runtime's own estimator (`estimateTokensFromText`). The direct side models
the loop the engine actually produces (one call per turn, full history re-sent each turn,
~3,000-character results). It is a deterministic replay for documentation, **not** a
published benchmark — no live model participates, and [BENCHMARKS.md](BENCHMARKS.md)
deliberately does not carry these numbers:

| Mode | Model turns | Model tool calls | Bridged calls | Prompt tok | Completion tok | Total tok | Tool chars in window |
| --- | --- | --- | --- | --- | --- | --- | --- |
| Direct loop (one call per turn) | 7 | 6 | 0 | 19,329 | 227 | 19,556 | 20,163 |
| Code mode (one program) | 2 | 1 | 6 | 1,171 | 214 | 1,385 | 1,280 |

Same task, same six searches, same digest at the end: **14.1× fewer tokens**, because five
round trips of document text never enter the window. The harness runs in CI
(`bun run eval:test`) so the ratio cannot silently rot.

**Pitfalls.**

- **The allow-list is the security boundary.** A program can only call refs listed in
  `codeMode.tools`, exactly as written — anything else is refused at the bridge before the
  chain runs. Keep write tools out of it unless the program is meant to write; approval
  prompts inside a program are per bridged call and a human answers each one.
- **`emit` is the only output channel.** A program that computes without emitting returns
  an empty digest; a program that logs instead of emitting gets at most 200 log lines back
  and still needs an `emit`. One program, one value.
- **The digest must be enough for the answer.** The answering node no longer sees the raw
  documents, so the system prompt has to tell the program which fields to keep. A model
  that writes a program returning whole documents defeats the purpose — the size cap
  truncates it, and the answer degrades visibly rather than silently.
- **Programs are capped**: 32 bridged calls, a wall-clock limit from the node timeout, and
  a bounded emitted value. A research job that genuinely needs 200 searches is a
  `transform`-plus-`tool` pipeline, not a program.

**When the program may write.** Add `engine: dataflow` (experimental) and `argumentRules` for the
write tool. The program then runs in the Runtime's own interpreter, without a sandbox or an
assistant, and each argument is judged by where its value came from: an address from the user's
message passes, one read from a document needs an approval. Only part of JavaScript is available;
loops, conditions, functions and the usual string, array and object methods are. See
[ADR-0054](adr/0054-dataflow-tool-programs.md).

**Reference.** [`llm` — `codeMode`](FLOWS.md#llm-llm) ·
[ADR-0048](adr/0048-tool-programs-in-the-sandbox.md) ·
[SECURITY.md](../SECURITY.md) — sandbox threat model

---

## Recipe 15 — from copied flows to a template

📄 [`15-handbook-template.yaml`](../deploy/examples/flows/cookbook/15-handbook-template.yaml)
with [`templates/handbook-answer.template.yaml`](../deploy/examples/flows/cookbook/templates/handbook-answer.template.yaml)

**Problem.** The third customer asks for "the same assistant, but our handbook". The third copy
of the flow exists, the shared parts have already drifted by one `topK`, and every future fix has
three files. [Recipe 06](#recipe-06-sub-flows-and-prompt-files) merges fragments *into* a flow;
this is the other direction — one flow body, many thin instances, with the per-customer parts
declared and *typed* ([ADR-0075](adr/0075-flow-templates-with-typed-parameters.md)).

**Before.** Two flows that differ only in their id, name and collection:

```yaml
id: acme-handbook
name: ACME Handbook Assistant
metadata:
  version: 1.0.0
nodes:
  - id: retrieve
    type: retrieval
    config:
      collection: acme_handbook
      topK: 6
  - id: answer
    type: llm
    llm: { provider: openai, model: gpt-4o }
    systemPrompt: "Answer using only the retrieved sources. … Tone: neutral."
edges:
  - { source: retrieve, target: answer }
```

`globex-handbook.yaml` is the same file with `globex_handbook` in it. `validate --lint` says so
across files — the pair is compared after normalising node ids and literals away (this output is
verbatim, paths shortened):

```text
⚠ WARN   [flows[acme-handbook.yaml,globex-handbook.yaml]] [lint template-candidate]
  acme-handbook.yaml and globex-handbook.yaml are 100% similar after normalising node IDs
  and literals — consider extracting a shared template under flows/templates/ with typed
  params (ADR 0075)
```

**After, step 1 — the template.** The shared body moves to
`<flows-dir>/templates/handbook-answer.template.yaml`; the parts that differ become declared
parameters. A `*.template.yaml` under `templates/` is never registered as a flow — it is a source
the loader expands instances against.

```yaml
template:
  id: cb-handbook-answer
  version: 1.0.0
  params:
    # No default on purpose: an instance that forgot its collection would otherwise
    # read some other customer's store. Required means the load fails instead.
    collection: { type: string, required: true }
    top_k: { type: integer, default: 6, minimum: 1, maximum: 20 }
    tone: { type: string, default: neutral, enum: [neutral, concise, formal] }
flow:
  # No `id` here — the id belongs to the instance.
  name: Handbook Answer Assistant
  nodeDefaults:
    llm: { llm: { shortcut: structured } }
  nodes:
    - id: retrieve
      type: retrieval
      config:
        collection: "{{params.collection}}"
        # Whole-value placeholder: topK receives the integer 6, not the string "6".
        topK: "{{params.top_k}}"
    - id: answer
      type: llm
      tools: [vectorsearch/search, vectorsearch/get]
      config:
        toolArgs:
          # Wildcard key, parameterised value: ONE entry pins `collection` for every
          # vectorsearch tool the node calls — and substitution reaches this deep.
          "vectorsearch/*": { collection: "{{params.collection}}" }
      systemPrompt: >-
        Answer using only the retrieved sources. … Tone: {{params.tone}}.
  edges:
    - { source: retrieve, target: answer }
```

**After, step 2 — the instance.** The whole customer file is the difference:

```yaml
id: acme-handbook
name: ACME Handbook Assistant
metadata:
  version: 1.0.0
extends:
  # "<template-id>@<version-range>": the highest satisfying template version wins,
  # so a patch release arrives with the next reload and a breaking one does not.
  template: cb-handbook-answer@^1.0
  params:
    collection: acme_handbook
    top_k: 8
patches:
  retrieve:
    config:
      # Reaches into an expanded node the template does not expose as a parameter —
      # deliberately not a param, because no other customer needs it.
      minScore: 0.45
```

The loader expands the template, overlays the instance's own top-level keys (`id`, `metadata`,
`variables`, `nodeDefaults` — the instance wins), applies `patches` (objects deep-merge, arrays
replace, `null` deletes), and registers the result. The checked file is this same instance under
the `cb-` id the cookbook uses for every recipe, with `tone: concise`. `validate` mirrors the
expansion exactly: validating the instance file validates the expansion, which is why CI catches
a broken template edit even though the template file itself is not a flow.

**How the pieces are meant to divide.** A *param* is a knob the template author expects every
customer to set — declared, typed, validated at load (`top_k: 0` fails with the instance's name
in the error). A *patch* is one customer's exception the author refuses to generalise into a
param. `nodeDefaults` lives in the shared body and applies to the expanded nodes, so a tool list
or shortcut every instance shares is written once; `{{params.*}}` resolves inside it like
anywhere else. The wildcard `toolArgs` key `vectorsearch/*` belongs in the template for the same
reason as anywhere else: pinning the collection per exact ref repeats the pin per tool, and
`validate --lint` (`repeated-tool-args`) says so — unlike exact entries a wildcard argument
applies only to tools whose input schema declares the argument.

**Pitfalls.**

- **A whole-value placeholder keeps its type; an embedded one must be a string or a number.**
  `topK: "{{params.top_k}}"` stays an integer. `"Tone: {{params.tone}}"` works because `tone` is
  a string; embedding a boolean or a `string[]` in a longer string is a load error, not
  `[object Object]` in a prompt.
- **An instance needs its own `metadata.version`.** It is the instance's release, not the
  template's — adopting a new template version is a change to the instance and bumps it.
- **A patch naming a node the expansion did not produce is a load error.** Renaming a node in
  the template cannot silently leave stale patches behind — the instance fails loudly.
- **One level only.** A template never extends another template, and `params` resolve at load
  time: the request path never sees them (unlike `{{vars.*}}`, which stays request-overridable).
- **`template-candidate` skips instances on purpose.** Two thin instances of one template are
  near-identical by construction; the rule compares the copied *sources*, so the hint disappears
  once the family exists.
- **Provenance is recorded, not inlined.** The loaded flow carries the template's id, version
  and content hash under `metadata.$templateProvenance`; it is excluded from the flow digest, so
  re-expanding an unchanged template never looks like a flow change.

**Reference.** [Flow fields — `extends` / `patches`](FLOWS.md#flow-fields) ·
[`flow-template.schema.json`](../apps/runtime/schemas/flow-template.schema.json) ·
[ADR-0075](adr/0075-flow-templates-with-typed-parameters.md) ·
[`deploy/examples/flows/templates/`](../deploy/examples/flows/templates/) — the shipped
two-node family the quickstart examples expand to

---

## Field coverage

Every field a recipe uses appears in [FLOWS.md](FLOWS.md) or, for the three keys below, in the
document named there. Worth keeping as a check when a recipe changes:

| Key | Where it is documented |
| --- | --- |
| `budgets.maxTokens` / `maxToolCalls` / `maxWallMs` | Parent `budgets` in [Flow fields](FLOWS.md#flow-fields); subkeys in [CAPABILITIES.md](CAPABILITIES.md) |
| `engines`, `modelPresets`, `shortcuts` (in `model-shortcuts.yaml`) | [Flows directory](FLOWS.md#flows-directory) describes the file; model pools in [CAPABILITIES.md](CAPABILITIES.md) |
| `pricing` (in `model-shortcuts.yaml`) | [Flow fields — `pricing`](FLOWS.md#flow-fields) names it as the central prices the flow-level block overrides |
| `variables.*`, `config.fallback.<field>`, `config.toolArgs.<server>/<tool>` | User-defined by design; the mechanism is in [Variables, constants and calculations](FLOWS.md#variables-constants-and-calculations) and [`llm` — `toolArgs`](FLOWS.md#llm-llm) |
| `template` (in `*.template.yaml`) | The generated [`flow-template.schema.json`](../apps/runtime/schemas/flow-template.schema.json); the semantics in [ADR-0075](adr/0075-flow-templates-with-typed-parameters.md) |

The remaining 150-odd keys are matched against the generated reference by name, which is what
`bun run flow-reference:check` protects: change a field in the catalog or the schema and the
docs move with it, or CI fails.

## What the cookbook does not cover

- **`agent-harness`** — a delegation with its own verification loop and budget. It needs a
  second model configured to be meaningful, so it is documented in
  [FLOWS.md](FLOWS.md#agent-harness-agent-harness) rather than as a copyable recipe.
- **Triggers and webhooks** — scheduling and inbound webhooks are deployment surface (secrets,
  retry semantics, an allow-list) before they are flow configuration.
  See [FLOWS.md § `trigger`](FLOWS.md#trigger-trigger) and
  [CONFIGURATION.md](CONFIGURATION.md).
- **`assistant-context` / `assistant-learn`** — they write to shared state, which needs an
  owner and a retention decision before it needs a YAML example.
- **`overrides`** (per-request and per-group node overrides) — powerful enough that the review
  story has to be written first.

## See also

- [FLOWS.md](FLOWS.md) — the generated reference: every field, bound, node type, placeholder and
  operator.
- [tutorials/first-assistant.md](tutorials/first-assistant.md) — one assistant end to end against
  a running stack: retrieval, an approval, a signed receipt.
- [`../deploy/examples/flows/`](../deploy/examples/flows/) — the loadable examples the quickstart
  stack actually serves.
- [CAPABILITIES.md](CAPABILITIES.md) — whether ATF does a thing, and which settings govern it.
