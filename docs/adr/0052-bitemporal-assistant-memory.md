<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 52. Bitemporal assistant memory as an opt-in consolidation mode

Date: 2026-12-09

## Status

Accepted (2026-12-09). Implemented behind `MEMORY_CONSOLIDATION=on`; the default stays the
current behaviour. Experimental until it has run in a deployment.

## Context

Long-term memory (`graph/memory-store.ts`) keeps durable facts per (tenant, user[, assistant]) in
the generic vector store: an in-memory store or the Postgres `agent_memories` table, both holding
`{id, text, embedding, metadata}`. Auto-capture extracts facts from each turn and writes them
under a content hash. Two things follow:

- A corrected fact does not replace the old one. "Kürzel ALPHA-1", later corrected to "BETA-2",
  leaves both in the store; recall returns both and the node handler orders them by `createdAt`
  to limit the damage.
- Nothing records where a fact came from. After T1.1 a tainted run can be kept out of memory
  entirely, but a fact that was stored cannot be traced to the run or judged for trust.

Both vector stores keep `metadata` as a free-form JSON object (JSONB in Postgres), so extra
attributes need no table change.

## Decision

1. **`MEMORY_CONSOLIDATION=off|on`, default `off`.** The config key is `undefined` unless `on` is
   chosen, so existing effective defaults do not change. With `off`, capture, recall and the
   stored shape are exactly as before; nothing reads or writes the new attributes.
2. **The new attributes live in metadata, not in new columns.** `validFrom`, `validTo`,
   `recordedAt`, `supersededBy`, `sourceExecutionId`, `sourceTrust`, `confidence`. Both
   `MemoryStore` backends (in-memory and Postgres) already persist metadata, so the change is
   additive and needs no migration. An entry without them is valid without limit, so every
   existing entry stays valid. The plan's column names are kept as the attribute names.
3. **Bitemporal meaning.** `validFrom`/`validTo` say when the fact held in the world;
   `recordedAt` says when ATF learned it. A superseded fact is not deleted: it gets `validTo` and
   `supersededBy`, so the history stays inspectable.
4. **Consolidation on write.** With `on`, capture first retrieves the scope's similar facts, then
   asks the extraction model for operations `add`, `update` or `invalidate` instead of a plain
   list. `update` writes a new version and closes the old one; `invalidate` closes a fact that
   the user contradicted without replacement. An operation may only name an id that was in the
   retrieved set, so a model cannot touch an arbitrary or foreign entry. The model call is bounded
   by a timeout and fails open: on failure nothing is captured, which is the safe default the
   current extractor already has.
5. **Recall returns only what is valid now.** With `on`, recall drops entries whose `validTo` has
   passed or whose `validFrom` is still ahead. Superseded versions stay retrievable through the
   user's own listing (decision 7), not through recall.
6. **Provenance.** `sourceExecutionId` is the run that produced the fact. `sourceTrust` is
   `untrusted` when the run's execution taint (T1.1) had fired and `trusted` when a taint record
   existed and had not; without a taint record it is left unset rather than guessed.
   Client-supplied metadata on `POST /v1/memory` cannot set these attributes while the mode is
   on: they are reserved.
7. **User access.** `GET /v1/me/memory` lists the caller's facts with provenance and validity,
   including closed versions, and `DELETE /v1/me/memory/:id` removes one. Authentication and
   identity are those of `/v1/me/data`: a verified token with `iss` and `sub`.
8. **Erasure covers every version.** All versions of a fact live in the scope's collection, so
   the existing subject erasure (`DELETE /v1/me/data`), which clears the collection, removes them
   all. A test pins this.

## Consequences

- No schema migration; the in-memory and Postgres stores behave the same.
- Consolidation adds one model call and one retrieval per captured turn when `on`.
- Closing an old version re-embeds its text, because the stores replace a document as a whole.
- The model decides what contradicts what. A wrong `invalidate` hides a fact from recall but not
  from the user's listing, where it can be seen and removed.
- Facts written before the mode was switched on carry no `recordedAt`; they remain valid and can
  be superseded like any other.
- Existing limit, unchanged: subject erasure addresses the scope derived from the token's `sub`
  and tenant, as it does today.
