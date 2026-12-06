# Public evaluation interfaces

This directory contains storage-agnostic, in-memory-safe evaluation contracts. ATF does not include production flows, internal evaluation datasets, or retained evaluation results. Supply only reviewed example or locally generated cases through the documented interfaces.

## LLM judge modes

`createLlmJudge` (`llm-judge.ts`) supports three grading modes. The classic holistic mode is the default and unchanged; the others are opt-in.

| Mode | Trigger | Score |
| --- | --- | --- |
| **Classic** | default | one holistic 0–1 score parsed from the reply |
| **Rubric** | judge input / `llmJudge` assertion carries `rubric: [{ id, description, weight }]` | weighted mean of per-criterion grades (structured `generateObject` reply); a missing or duplicate grade is a judge error, never a partial score |
| **Pairwise** | `createPairwiseJudge` (optimizer runs with `judgeMode: "pairwise"`) | winner `a`/`b`/`tie` between two answers, judged in **both** presentation orders (A/B and B/A); contradictory orders yield `tie` — position bias can never invent a winner |

Every verdict carries provenance metadata: `judge_version` (currently `judge-v2`), `judge_model` and `prompt_hash` (SHA-256 over the exact prompt; pairwise verdicts carry one hash per order plus the per-order winners).

## Judge calibration

`judge-calibration.ts` compares judge verdicts against human labels — Cohen's κ (categorical, chance-corrected) and Spearman's ρ (rank correlation over the numeric rows). The CLI wraps it:

```
bun run scripts/cli.ts judge calibrate --labels labels.json [--json]
```

`labels.json` is a JSON array of `{ "id": string, "human": string|number, "judge": string|number }`. κ is computed over every row (labels compared as strings), ρ over the subset where both labels are numeric. Values near 1 mean the judge tracks the humans; near 0 means it is no better than chance.
