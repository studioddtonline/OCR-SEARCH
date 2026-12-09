# Changelog

## 0.8.0

### Added

- Added opt-in exact total match counts through `includeTotalCount: true`. Counts share the compiled Boolean/filter predicates with page retrieval, exclude pagination, and use a savepoint to keep both reads on one SQLite snapshot.


## 0.7.0

### Changed

- Ordinary Japanese terms retain candidates matching any distinct Vaporetto token; partial-token matches are ranked below all-token and phrase matches rather than excluded.
- Per positive term, ranking awards 400 points for a contiguous OCR substring, 200 for an ordered adjacent Vaporetto token phrase, and 100 when all distinct Vaporetto tokens match without adjacency. Partial-token matches receive a proportional score up to 99, suppressed when all tokens match. Term scores are summed; reviewed rows (including NULL) then rank ahead of unreviewed rows, followed by ID ascending.
- Ranked result pages use offset pagination and the new `hasMore` result flag. The legacy ID-based `afterId` filter and `nextAfterId` field remain for compatibility but are not ranked keyset pagination.


Notable changes to OCR-SEARCH are recorded here. Versions are released from the matching `v<version>` Git tag.

## 0.6.0

### Added

- Added `japanese.required: true` to make Japanese search mandatory and prohibit standard-only fallback. Required initialization and runtime tokenizer/Worker failures are surfaced to the caller.
- Added `getJapaneseStatus()`, a side-effect-free Japanese Worker status snapshot with state, stable code, and retryability.
- Added structured phrase terms with `match: "phrase"`. Vaporetto token sequences are matched as ordered adjacent phrases in the Japanese FTS5 index only. Phrase terms require Japanese search even when the instance otherwise uses optional mode.
- Added opt-in request-scoped diagnostics through the third `search()` argument. `summary` reports safe stage outcomes, timings, counts, and stable codes; `detail` additionally reports parameterized SQL and bind metadata without bind values.

### Changed

- Preserved optional Japanese search as the default. Ordinary terms may fall back to standard-only search when optional Japanese components are unavailable; required mode and phrase terms do not.
- Preserved the existing `search(request, signal?)` call shape; diagnostics are an optional third argument.
- Updated the public Japanese-search lifecycle contract and documentation for required mode, phrase behavior, and diagnostics.

## 0.5.0

### Breaking changes

- Replaced separate `search()` and `searchJapanese()` entry points with one `search({ query: QueryNode, ... })` API.
- Removed Japanese-only result fields (`score`, `queryTokens`, index metadata, and offset pagination) from the public unified result. Results use deterministic ID ordering and the standard keyset/offset pagination contract.
- Replaced the separate standard/Japanese root type names with `SearchOptions`, `SearchRequest`, and `SearchResult`.
- Removed the `search-japanese` CLI command. The single `search` command accepts optional `--index` and `--extension` arguments.

### Added

- Added AST Boolean operators (`and`, `or`, `not`) evaluated in one SQL expression across standard and Japanese term matches.
- Changed the Japanese Worker to perform Vaporetto tokenization only. The source database attaches the optional Japanese FTS index read-only and evaluates terms and Boolean operators in SQLite.
- Added standard-only fallback when optional Japanese index or Worker components are unavailable.
- Updated the release workflow to use Node.js 24.x, matching the package engine and CI support matrix.

### Changed

- Combined Japanese token alternatives within each AST term using OR; AST-level AND/OR/NOT defines the Boolean semantics.
- Returned snippets, filters, and result fields from the live source database. Japanese BM25 ranking is not exposed or mixed with standard search ordering.

## 0.4.0

### Breaking changes

- Queue saturation now throws `SearchBusyError` (`SEARCH_BUSY`) instead of `SearchWorkerError`; `SearchBusyError` is not a subclass of `SearchWorkerError`.
- Requests made after the Japanese Worker reaches the terminal `dead` state now throw `SearchUnavailableError` instead of `SearchWorkerError`.
- Punctuation-only Japanese queries now throw `SearchQueryValidationError` instead of `SearchWorkerError`.

### Added

- `OcrSearch.ready(signal?)` supports per-caller cancellation. Cancelling one waiter removes only that waiter; an already-starting Worker continues.
- Retry backoff uses an absolute monotonic deadline that survives cancellation of the timer when demand temporarily disappears.
- Added `japaneseEnabled` and configurable `maxPendingRequests` (1–64, default 4).
- Added retryable `SearchBusyError` (`SEARCH_BUSY`) to distinguish queue saturation from Worker failures.
- Preserved the originating AbortSignal reason in `SearchCancelledError.cause`.
- Synchronous transient Worker factory failures enter the bounded retry path. The packaged Worker script is checked during construction so a missing runtime asset remains a deterministic construction error.

### Changed

- `ready()` rejects with `SearchUnavailableError` when Japanese search is disabled; use `japaneseEnabled` to inspect configuration.
- Japanese search queue capacity is a low-resource concurrency guard, not a throughput control.

## 0.3.1

### Fixed

- `OcrSearch.ready()` waits for an available Japanese Worker rather than permanently reflecting only the first Worker generation. Startup errors, unexpected exits, and startup-timeout failures trigger bounded recovery when there is readiness or queued-search demand.
- The production FTS5 compatibility validator accepts valid quoted, unquoted, and mixed quoted/unquoted forms of `content=source_images` and `content_rowid=id`.
- Restored the public root type exports `StandardSearchOptions`, `StandardSearchRequest`, and `StandardSearchResult`.

### Documentation and packaging

- Added migration notes for the 0.3.0 API changes.
- Limited packaged documentation to `docs/japanese-search.md`; development regression baselines and test matrices are not included in the package tarball.

## 0.3.0

### Breaking changes

- Removed internal SQL implementation details from package-root exports. The database compatibility assertion is available from the `ocr-search/testing` subpath.
- Japanese cancellation reports `SearchCancelledError` (`SEARCH_CANCELLED`) rather than a generic Worker failure.
- Startup validates that `images_fts` is an FTS5 external-content table mapped to `source_images` with `content_rowid='id'`.
- Standard search excludes rows whose `ocr_text` is NULL, including under nested Boolean expressions.

### Added

- Added the stable `OcrSearchError` base class with `code` and `retryable` properties.
- Added `OcrSearch.ready()` for waiting on optional Japanese Worker initialization.
- Added Japanese query length validation based on Unicode code points (maximum 500).
