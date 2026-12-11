<!-- SPDX-License-Identifier: Elastic-2.0 -->
<!-- SPDX-FileCopyrightText: 2026 Abillify Technology GmbH -->

# 50. Visual multi-vector retrieval as an opt-in, experimental search surface

Date: 2026-12-09

## Status

Accepted (2026-12-09). Experimental: implemented behind `VISUAL_EMBED_URL`, off by default, no
production deployment path.

## Context

Late-interaction visual retrievers (ColPali-style) embed a page image into many patch vectors and
a query into token vectors; relevance is MaxSim, the sum over query tokens of the best matching
patch. They find tables, charts and layouts that OCR-then-embed loses. The Search app has no
multi-vector index: pgvector stores one vector per row, and ranking is single-vector cosine plus
lexical fusion.

No embedding service for such a model exists in any deployment (plan decision D3). Hosting one
needs a GPU model, which is an operations decision and not this repository's.

## Decision

1. **The model is an external service behind a small HTTP contract.** `POST {url}/embed/page`
   takes `{image_base64, mime_type}` and returns `{patches: number[][]}`; `POST {url}/embed/query`
   takes `{text}` and returns `{tokens: number[][]}`. Every row has `VISUAL_EMBED_DIM` entries
   (default 128). The client validates rows, dimension and a row cap, and rejects anything else.
2. **Off unless configured.** Without `VISUAL_EMBED_URL` no route is mounted and no table is
   created. Tables are created lazily on first use.
3. **Two-stage retrieval without a multi-vector index.** Each page stores its mean-pooled vector
   in a pgvector column with an HNSW cosine index; the candidate search runs on that. The patch
   vectors are stored as float16 bytes in a second table and read only for the
   `VISUAL_CANDIDATES` best candidates, which the application re-scores with exact MaxSim. Recall
   is bounded by the candidate stage; pooling is lossy by design.
4. **Own routes, own tables.** `POST /v2/visual/pages`, `POST /v2/visual/search` and
   `DELETE /v2/visual/documents/:ref` sit behind the same authentication, scope, tenant and
   collection-ACL chain as `/ingest`. Visual pages do not enter the text collections and the
   existing search and retrieve paths are unchanged.
5. **Scores are not mixed.** MaxSim scores are on their own scale and are returned as such,
   together with the pooled cosine that selected the candidate. Fusion with text results is left
   to the caller until it is evaluated.

## Consequences

- No new dependency; the feature is dormant for every existing deployment.
- A page carries a row ACL, written and checked by the rules of a text row: it decides who finds,
  overwrites and deletes the page. Deleting a document, `/v1/erasure` in all three scopes, and
  dropping or renaming a collection cover the pages. A page has no metadata, so an erasure by the
  subject metadata field reaches it only through the document of the same reference.
- Pages indexed before the row ACL existed have an empty one, which `DOCUMENT_ACL_DEFAULT` decides
  about. Index them again to give them one.
- Known limits: the tenant, collection and ACL filters apply after the vector index, so a caller
  who may read only a small part of the pages can get fewer hits than exist; patch storage grows
  with patches per page (about 1,000 x 128 x 2 bytes, 256 KB, per page).
- No quality claim is made: there is no evaluation set and no reference model run. Moving it out
  of experimental needs both.
- The tests run against a stub that speaks the contract. A conformance run against a real ColPali-class service is outstanding.
