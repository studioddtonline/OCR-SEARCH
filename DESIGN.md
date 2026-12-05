# OCR-SEARCH architecture (v0.7.0 development)

This document describes the current implementation. The fixed extraction source and its historical test inventory are documented in the [regression baseline](https://github.com/studioddtonline/OCR-SEARCH/blob/main/docs/regression-baseline.md).

## 1. Responsibility boundaries

OCR-SEARCH owns query semantics, validation, SQL compilation, standard and Japanese search execution, Japanese index construction, Vaporetto tokenization orchestration, and the CLI.

Consumers own source `DatabaseSync` creation/configuration/closure, OCR schema and migrations, OCR writes and FTS synchronization triggers, application configuration, HTTP/MCP transport, authentication/authorization, request ID generation, diagnostics exposure policy, and UI query construction.

OCR-SEARCH validates the source DB contract but does not create or migrate the source schema. `OcrSearch.close()` closes internal resources and detaches the Japanese index; it does not close the caller-owned source connection.

## 2. Query and execution model

The public entry point is `OcrSearch.search(request, signal?, execution?)`.

```ts
type QueryNode =
  | { type: "term"; value: string; match?: "phrase" }
  | { type: "and" | "or"; nodes: QueryNode[] }
  | { type: "not"; node: QueryNode };
```

The parser trims terms and rejects empty terms, invalid shapes, cyclic/shared object references, NOT-only expressions, depth over 8, more than 32 nodes, AND/OR child counts outside 2–16, and terms over 500 Unicode code points.

### Ordinary terms

- 1–2 Unicode code points use literal `instr()` substring matching.
- Terms of 3 or more code points use the source database's FTS5 trigram index.
- When Japanese search is available, the standard predicate is combined with the Japanese predicate for each ordinary term.
- The standard predicate is ORed with a Japanese FTS5 predicate matching any distinct Vaporetto token, retaining partial-token candidates.
- Per positive term, ranking awards 400 points for a contiguous OCR substring, 200 for an ordered adjacent Vaporetto token phrase, and 100 when all distinct Vaporetto tokens match without adjacency. A partial match receives a proportional score up to 99; this component is suppressed when all tokens match. Term scores are summed. Reviewed rows (`reviewed IS NOT 0`, including NULL) then rank ahead of unreviewed rows, with ID ascending as the stable final tie-breaker. Only reviewed=0 is unreviewed; NULL and non-zero values receive the reviewed preference.
- Offset pagination operates on this deterministic relevance order. The legacy afterId keyset remains ID-based and should not be used to page relevance-ranked results; use offset pagination instead.
- AST-level AND/OR/NOT is compiled into one SQL expression and evaluated against eligible source rows. NOT is not a candidate-only post-filter.
- User input is parameter-bound; it is not concatenated into SQL or FTS syntax.

### Phrase terms

`match: "phrase"` is available only through structured AST. Vaporetto tokenizes the term; the sequence is compiled as an ordered adjacent Japanese FTS5 phrase. Phrase terms use no standard substring/trigram predicate and require Japanese search even when the instance is otherwise optional. Missing Japanese search or tokenization failure is surfaced rather than falling back. Phrase matching is not proximity matching or an AND of independent terms. There is no quote-based string parser.

## 3. Source database contract and results

The source connection must contain `source_images` and an external-content FTS5 table `images_fts` mapped to `source_images` with `content_rowid='id'`. OCR-SEARCH validates compatibility but does not create or maintain this schema.

Public hits expose `id`, `label`, `fileName`, `reviewed`, and `snippet`; label maps to `file_path`, and fileName maps to `file_name`. Results are hydrated from the live source connection and ordered by relevance score, reviewed preference, and ID ascending.

Reviewed semantics are fail-closed: only numeric zero is unreviewed; NULL and non-zero values are treated as reviewed. The optional reviewed filter applies to the complete query expression.

Default options are `defaultLimit=20`, `maxLimit=50`, and `snippetLength=160`. Maximum maxLimit is 100; defaultLimit must be 1–50 and no greater than maxLimit; snippetLength is 40–1000. Request limit is a positive safe integer no greater than maxLimit; offset is 0–1,000,000; afterId is a positive safe integer. A non-zero offset and afterId cannot be combined. Results include `returned`, `offset`, `limit`, `hasMore`, and deprecated `nextAfterId`. Ranked pagination uses offset; the ID-based `afterId` filter is not a ranked cursor.

## 4. Japanese index and Worker

Japanese search is opt-in through `OcrSearchOptions.japanese`. The separate schema-v2 index stores pre-tokenized snapshot content. The Vaporetto model runs in a Node Worker; the Worker tokenizes, while SQLite on the source connection evaluates the unified AST and Japanese FTS5 predicates. The Japanese index is attached read-only.

Candidate membership reflects OCR text at index-build time. Current source rows supply result fields and filter values; OCR text edits require rebuilding the index before Japanese candidate membership reflects them. Restart consumers after replacing the index so new connections open the replacement.

Optional mode is the default. Unavailable optional Japanese components or ordinary-term tokenization may fall back to standard-only search. `required: true` prohibits fallback and surfaces initialization/runtime failures. Phrase terms independently require Japanese availability.

Public lifecycle API:

- `japaneseEnabled`: index attached and Worker created; not a readiness guarantee.
- `ready(signal?)`: waits for Worker readiness. Cancelling a waiter does not stop the Worker. If Japanese search is disabled, it rejects with `SearchUnavailableError`.
- `getJapaneseStatus()`: side-effect-free snapshot with state, stable code, and retryability; returns null when Japanese search was not configured.

Worker dispatch is FIFO, one request at a time. Active-plus-queued capacity defaults to 4 (configurable 1–64). Startup and queue-wait deadlines are 180 seconds; tokenization execution deadline is 20 seconds. Startup retry uses exponential backoff from 250 ms to 8 seconds, with at most five consecutive pre-ready failures.

## 5. Request-scoped diagnostics

Diagnostics are opt-in through the third `search()` argument; existing `search(request, signal?)` calls remain compatible. Request IDs contain 1–128 visible ASCII characters.

A request-local collector records parse, tokenize, compile, and database stage outcomes/timings, plus AST, term, phrase, token, and returned-row counts.

- `summary` excludes query/AST contents, tokens, OCR text, snippets, paths, SQL, and bind values.
- `detail` adds the parameterized SQL template and bind index/type/length metadata, never bind values.
- Diagnostics attach to successful results when available and best-effort to the original error on failure.
- Collectors are not shared across concurrent requests. When omitted, diagnostic measurement and extra diagnostic queries are not performed.
- No automatic `EXPLAIN QUERY PLAN` is run.

The consumer controls authorization and external exposure. The detail level should be operator-only because its SQL template reveals internal query structure.

## 6. Package and release

The package is ESM and requires Node.js 24 or later; CI covers 24.x and 26.x. The pinned Vaporetto native extension is installed separately and is not bundled into the package tarball. OCR-SEARCH is distributed as a GitHub Release tarball, not published to the npm registry. Built output and Worker assets are included; consumer installation does not run a build.
