# Japanese full-text search

OCR-SEARCH exposes Japanese search through the same Boolean AST and `OcrSearch.search()` API as standard OCR search. Japanese search is opt-in; it uses a separate snapshot index and a Vaporetto tokenizer running in a Node.js Worker.

## 1. Install the native extension

```sh
npm run japanese-extension:install
npm run japanese-extension:check
```

The installer pins upstream sqlite-vaporetto release `v0.4.0` and verifies the archive SHA-256. Supported Linux architectures are x86_64 and aarch64. The default installed path is `native/sqlite-vaporetto/libsqlite_vaporetto.so`. The native binary is installed separately and is not included in the OCR-SEARCH tarball.

## 2. Build the Japanese index

```sh
npm run japanese-index -- \
  --database=/absolute/path/ocr.sqlite \
  --index=/absolute/path/ocr-japanese-search.sqlite \
  --extension=/absolute/path/native/sqlite-vaporetto/libsqlite_vaporetto.so
```

Optional: `--busy-timeout-ms=500` (integer 0–120000).

The builder opens the source DB read-only, copies the current `source_images` snapshot to a staging SQLite DB, tokenizes OCR text with Vaporetto, and creates the schema-v2 FTS5 index using `unicode61`. It validates the staging index before replacing the target. The source DB is not modified. Large collections may require substantial CPU and time. With rollback-journal mode, the read snapshot may delay concurrent writers; schedule builds while OCR writers are idle. A failed build or validation leaves the previous target index in place.

## 3. Configure the unified API

```ts
import { DatabaseSync } from "node:sqlite";
import { OcrSearch, type QueryNode } from "ocr-search";

const database = new DatabaseSync("/absolute/path/ocr.sqlite", { readOnly: true });
const search = new OcrSearch({
  database,
  japanese: {
    indexPath: "/absolute/path/ocr-japanese-search.sqlite",
    extensionPath: "/absolute/path/libsqlite_vaporetto.so",
    busyTimeoutMs: 500,
    maxPendingRequests: 4,
    required: true,
  },
});

const query: QueryNode = {
  type: "and",
  nodes: [
    { type: "term", value: "吾輩は猫である" },
    { type: "not", node: { type: "term", value: "翻訳" } },
  ],
};

try {
  await search.ready(AbortSignal.timeout(180_000));
  const status = search.getJapaneseStatus();
  const result = await search.search({ query, limit: 20 });
  console.log(status, result.results);
} finally {
  search.close();
  database.close();
}
```

The consumer owns and closes the source `DatabaseSync`. `OcrSearch.close()` closes internal resources and detaches the read-only Japanese index; it does not close the source connection.

## 4. Query semantics

A string query is one ordinary term. Boolean conditions and phrase matching use an AST:

```ts
type QueryNode =
  | { type: "term"; value: string; match?: "phrase" }
  | { type: "and" | "or"; nodes: QueryNode[] }
  | { type: "not"; node: QueryNode };
```

- Ordinary term: standard substring/trigram predicate OR a Japanese FTS5 match for any Vaporetto token. Partial-token candidates are included rather than discarded; AST-level AND/OR/NOT still controls Boolean composition.
- Phrase term (`match: "phrase"`): Japanese FTS5 only; Vaporetto tokens are matched as an ordered adjacent phrase.
- AND: every child condition must match.
- OR: at least one child condition must match.
- NOT: negates its child condition in the same SQL expression over eligible source rows.

A phrase term requires an available Japanese index and tokenizer even if the instance is in optional mode. It never falls back to standard-only search. It is not proximity matching and does not skip intervening lexical tokens. Token order is significant. A phrase term that produces no searchable tokens is rejected. There is no quote-based phrase parser for string queries. Per positive term, contiguous OCR text scores 400, an ordered adjacent Vaporetto token phrase scores 200, and all tokens matching without adjacency scores 100. If only some distinct tokens match, their proportional score ranges from 1 to 99; this partial score is suppressed when all tokens match. Scores are summed; reviewed rows (including NULL) rank ahead of unreviewed rows within the same score, followed by ID ascending. Offset pagination follows this stable ranked order.

AST limits: depth 8, 32 nodes, 2–16 children for AND/OR, and 500 Unicode code points per term. Empty terms, cyclic/shared node objects, and NOT-only expressions are rejected.

## 5. Optional and required Japanese search

`japanese.required` defaults to `false`.

- Optional mode: if the index, extension, Worker, or ordinary-term tokenization is unavailable, OCR-SEARCH may continue with standard-only search.
- Required mode: `required: true` prohibits standard-only fallback. Failure to attach/validate the index or create the Worker makes construction fail with `SearchUnavailableError`. Asynchronous Worker startup failure rejects `ready()`. Tokenizer/Worker failures during search are surfaced. A required term that yields no searchable tokens is rejected with `SearchQueryValidationError`.
- Phrase terms: require Japanese search regardless of the instance's optional/required setting.

Public lifecycle API:

- `japaneseEnabled` is true only when the index is attached and its Worker was created. It does not mean the Worker is ready.
- `ready(signal?)` waits for readiness. An AbortSignal cancels only that caller's wait; it does not stop the Worker. Calling `ready()` when Japanese search is disabled rejects with `SearchUnavailableError`.
- `getJapaneseStatus()` returns a side-effect-free snapshot with state `starting`, `ready`, `recovering`, `unavailable`, or `closed`, plus stable `code` and `retryable`. It returns `null` if Japanese search was not configured. State may change immediately after the snapshot is read.

## 6. Worker limits and recovery

- Startup deadline: 180 seconds.
- Queue-wait deadline: 180 seconds.
- Tokenization execution deadline: 20 seconds, starting after the Worker acknowledges dispatch.
- Dispatch: one request at a time, FIFO.
- Active plus queued capacity: 4 by default; configurable from 1 to 64.
- Startup retry: exponential backoff, 250 ms base and 8 seconds maximum, up to five consecutive pre-ready failures.

Queue saturation is reported as retryable `SearchBusyError` (`SEARCH_BUSY`). Cancellation is reported as `SearchCancelledError` (`SEARCH_CANCELLED`). Worker failures are reported as `SearchWorkerError` unless the Worker is in a terminal unavailable state.

## 7. CLI

```sh
ocr-search search --database=/absolute/path/ocr.sqlite --query="猫"
```

For Japanese matching, pass both `--index` and `--extension` to the same `search` command. The former `search-japanese` command is not supported. The CLI uses optional Japanese mode; a phrase query still requires Japanese availability.

## 8. Snapshot freshness and replacement

The Japanese index is a snapshot of OCR text at build time. New or edited OCR text does not affect Japanese candidate matching until the index is rebuilt. Result hydration and filters use the live source DB, so current label, file name, reviewed state, and snippet text are returned for surviving candidate rows. A source OCR text edit can therefore change the displayed snippet while candidate membership remains based on the older snapshot.

After rebuilding or replacing the index, restart the consuming application. Existing SQLite connections may continue reading the index file they already opened; automatic hot replacement is not provided.
