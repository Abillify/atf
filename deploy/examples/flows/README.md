# Example flows

Flows are YAML graphs loaded from `FLOWS_DIR` and reloaded without a restart. They are
validated on load against `apps/runtime/schemas/flow.schema.json` plus cross-field checks that
the schema cannot express — edge reference integrity, node type and config compatibility, and
provider references resolved against the registry.

Validate offline, before deploying anything:

```bash
cd apps/runtime
bun run scripts/cli.ts validate ../../deploy/examples/flows/
```

Twelve flows, one directory, loadable as they are — ten written directly and
two generated from a template (see [`templates/`](templates/) below). This is
the default `FLOWS_DIR` for the Runtime in `compose.yaml`, so a fresh quickstart
has all twelve without any further setup. They are ordered by what they add.
Each is safe to run; none contains credentials or customer data.

| Flow | Demonstrates | Requires beyond the quickstart |
| --- | --- | --- |
| [`quickstart.yaml`](quickstart.yaml) | The smallest useful flow: one `llm` node | Nothing |
| [`02-routed-support.yaml`](02-routed-support.yaml) | Structured classification and deterministic conditional routing | Nothing |
| [`03-grounded-retrieval.yaml`](03-grounded-retrieval.yaml) | Declarative retrieval with hybrid search, reranking, and citations | Nothing - the seed service loads `demo/handbook.md` into the `handbook` collection this flow reads |
| [`04-tool-use-with-approval.yaml`](04-tool-use-with-approval.yaml) | Two tool paths: a lookup the model may take by itself, and a write declared as a `tool` node that waits for a person | Nothing - the quickstart starts Gate with `ticket_lookup` and `ticket_create` over a demo table and sets the approval rule |
| [`05-support-assistant.yaml`](05-support-assistant.yaml) | The complete flow shown in the root README: classification, conditional retrieval, and an action branch | Nothing - the seeded `handbook` collection serves its question branch and its Gate provides `ticket_create` for actions |
| [`06-request-pipeline.yaml`](06-request-pipeline.yaml) | A multi-stage graph: transform, classifier, router, parallel fan-out with a conditional child, and a second classifier on the change branch. The flow in the root README's Studio recording | Nothing; the quickstart mock returns no parseable triage, so runs take the classifier fallback to the clarification branch. A real model exercises every branch |
| [`07-model-echo.yaml`](07-model-echo.yaml) | What a model is actually given once reversible tokenisation has run: the mock's `echo` model replies with the messages it received, so the placeholders are visible in the answer | Nothing - the quickstart's mock serves the `echo` model and `TOUR.md` step 1 walks through it |
| [`08-first-assistant.yaml`](08-first-assistant.yaml) | The walkthrough flow of [docs/tutorials/first-assistant.md](../../../docs/tutorials/first-assistant.md): a `retrieval` node against the Runtime's own store, a conditional edge into a write tool, then the trace and signed receipt for that same run | The `compose.rag.yaml` overlay (it sets `RAG_ENABLED` and `EMBEDDING_MODEL`) plus one ingest call - `retrieval` reads the Runtime's in-memory store, which the quickstart keeps switched off because every flow above retrieves through Search |
| [`09-topic-guard.yaml`](09-topic-guard.yaml) | The flow-level `topicGuard` block: allow/deny example sentences decide by embedding similarity whether the flow answers at all - a refusal never reaches the model | `EMBEDDING_MODEL` (the `compose.rag.yaml` overlay sets it); without it the flow logs a warning and runs unguarded rather than failing |
| [`10-payment-quorum.yaml`](10-payment-quorum.yaml) | A per-tool approver rule the flow declares itself: `requiresApproval: [{ tool, approval: { approvers: { min: 2 } } }]` - two distinct verified people must approve the write, deny-wins (ADR 0060) | Nothing to set up - the quickstart Gate ships `gate/payment_settle` over a second demo table. The open reviewer plane refuses the approve with 403 `sign_in_required` by design; two verified operator identities complete the quorum |
| [`acme-research.yaml`](acme-research.yaml) | A template instance: the whole file is the per-customer difference - `extends: { template: "research-assistant@^1.0", params: { collection: acme_handbook } }` (ADR 0075) | Nothing - expands to the two-node retrieve-and-answer flow at load time |
| [`globex-research.yaml`](globex-research.yaml) | The same template with a second parameter set plus a `patches` block that reaches into an expanded node the template does not expose (`retrieve.config.minScore`) | Nothing - same expansion, patched |

The quickstart starts Search and Gate, and Gate arrives with the tools above over
preloaded demo tables - `04` and `10` run against them as is. A `seed` service posts
`demo/handbook.md` into Search's `handbook` collection while the stack starts, so `03` and the
question branch of `05` retrieve and cite right away. What that proves is the retrieval and
citation path, not relevance: the handbook is an invented document and the test embedding maps
every text to the same vector, so scores say nothing - relevance needs a real embedding model.
`quickstart.yaml`, `02-routed-support.yaml` and `06-request-pipeline.yaml` need neither.

[`compliance-policy.example.yaml`](compliance-policy.example.yaml) is a synthetic policy starting
point and is intentionally ignored by both the flow validator and policy loader. Review and adapt
its provider/model names, regions, tool patterns, retention periods, and approval prerequisites,
then copy it to `FLOWS_DIR/compliance-policy.yaml` to activate it. A missing or invalid active
policy currently disables policy enforcement, so verify Runtime's loaded-policy status rather
than assuming the filename alone establishes a control.

## Things worth noticing

**No `llm` block.** None of these flows pins a provider or model - `07-model-echo` is the single
exception, and only because its purpose is to report on one specific model. The rest inherit
`DEFAULT_LLM`, so
the same file works against the mock model, a local server, and a hosted provider. Pin a model
per node only when the node genuinely needs a different one — the router's job is normally to
pick.

**Routing reads validated fields, not prose.** A `classifier` node writes structured JSON to
`state.classification` under its `classKey`. Edge conditions read that field. Routing therefore
does not depend on parsing an LLM's free text, which is what makes it reproducible.

**Retrieval is declared, not coded.** `config.ragProfiles` describes the sources, their limits,
whether to use hybrid search and reranking, and optionally a condition per source. Changing
retrieval strategy is a configuration change with a reviewable diff.

**Source priority is the flow's decision, not the engine's.** Set
`ragProfiles.authoritativeTagField` to the name of a `classification` field, and chunks tagged
with that field's value are marked authoritative in the fused context while differently tagged
chunks are offered only as a cross-reference. Which tag wins is domain policy, so the field name
belongs in the flow. Omit it and no source is privileged.

**Approvals are not flow configuration.** Which tools require a human decision is set by
deployment configuration (`APPROVAL_REQUIRE_TOOLS`) or centrally in `compliance-policy.yaml`, not
inside the flow. That is deliberate: a reviewer requirement that a flow author could delete by
editing a flow file would not be a control. On timeout the action is rejected, never executed.
The rule binds a `tool` node, an agent-harness delegation and a tool the model picks inside an
`llm` node alike. An approval rule on the Gate tool or an injection-taint finding can pause a call
as well; `04` shows both shapes side by side.

**Data classes are declared.** `dataClasses` states what a flow processes, which is what data
residency rules in `compliance-policy.yaml` match against. Classification is declarative rather
than inferred from request content, because a wrong guess would either leak or block real
traffic.

## Writing your own

```yaml
id: my-flow            # required, unique; this is the "model" name clients request
name: My Flow          # required
metadata:
  version: 0.1.0       # bump on every change; surfaces as flow_version in debug traces
dataClasses: [internal]
nodes:                 # required, at least one
  - id: step
    type: llm
edges: []              # required, may be empty
```

**Variables** keep values you would otherwise repeat in one place. Nodes and edges reference
them as `{{vars.<name>}}`; a request can override them. Variable values can themselves reference
other variables, shared constants from `FLOWS_DIR/constants.yaml`, allowlisted environment
values, and calculations:

```yaml
variables:
  model_main: fast-pool                                  # a shortcut from model-shortcuts.yaml
  max_tokens: "{{const.answer_max_tokens}}"              # constants.yaml → constants: { … }
  max_tokens_draft: "{{= round(vars.max_tokens / 4) }}"  # calculation
  region: "{{env.FLOW_PUBLIC_REGION}}"                   # only FLOW_PUBLIC_* env is readable
nodes:
  - id: step
    type: llm
    llm:
      shortcut: "{{vars.model_main}}"
      parameters: { maxTokens: "{{vars.max_tokens}}" }
```

Cycles, unknown references, and calculation errors fail validation. Variables supplied with a
request are taken literally and never evaluated.

The twelve built-in node types: `llm`, `tool`, `router`, `classifier`, `parallel`, `retrieval`,
`memory`, `agent-harness`, `transform`, `trigger`, `assistant-context`, `assistant-learn`. Any
other string resolves through the plugin node-handler registry.

**Templates** carry the flow you would otherwise copy per customer. A template file
lives in [`templates/`](templates/) and declares typed parameters; an instance file
in this directory names nothing but the difference:

```yaml
id: acme-research          # required, unique - the id clients request
name: ACME Research Assistant
metadata:
  version: 1.0.0
extends:
  template: research-assistant@^1.0   # highest version satisfying the range
  params:
    collection: acme_handbook         # every other param keeps its default
patches:                              # optional: reach into an expanded node
  retrieve:
    config: { minScore: 0.45 }
```

Expansion happens at load time: the template body is copied, `{{params.*}}` is
substituted (a whole-value placeholder keeps its type, so `topK: "{{params.top_k}}"`
stays an integer), the instance's own fields are overlaid, and `patches` are
deep-merged node by node. An unknown parameter, an unsatisfied version range or a
patch for a node the expansion did not produce fails the instance's load - a flow
never registers half-expanded. `templates/` itself is never scanned for flows, and
the template a flow came from is recorded in its debug trace and AI-BOM.

## Two subdirectories: `templates/` and `cookbook/`

[`templates/`](templates/) holds the `*.template.yaml` files the instances above
extend. They are expansion sources rather than flows, so they carry no `id` - the
id belongs to the instance - and are validated through the instances that use them
plus [`apps/runtime/schemas/flow-template.schema.json`](../../../apps/runtime/schemas/flow-template.schema.json).

[`cookbook/`](cookbook/) holds fifteen single-pattern flows — the files behind
[`docs/FLOW-COOKBOOK.md`](../../../docs/FLOW-COOKBOOK.md). They are **not** loaded by this
stack: the flow collector scans `FLOWS_DIR` one level deep and does not recurse, so the
directory is invisible to a running Runtime while CI validates all of it as its own flow root.
Copying a recipe into production means copying the file up and giving it an `id` that does not
collide (`cb-` prefixes keep that unlikely). Its `model-shortcuts.yaml` exists so the recipes
resolve their shortcuts against themselves rather than against the file above.

```bash
cd apps/runtime
bun run scripts/cli.ts validate ../../deploy/examples/flows/cookbook/ --require-version
```

Complete reference of every field, node type setting, placeholder, condition operator and
calculation function: [`docs/FLOWS.md`](../../../docs/FLOWS.md) (generated from the engine's own
schema and node type catalog). Overview: [`docs/CAPABILITIES.md`](../../../docs/CAPABILITIES.md) and
[`apps/runtime/README.md`](../../../apps/runtime/README.md).
