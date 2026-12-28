# OCR-SEARCH

OCR-SEARCH は、OCR データベース向けの Node.js 検索 package です。標準 SQLite FTS5 trigram 検索と、任意の Vaporetto 日本語 index を、共通の Boolean AST と検索 API で提供します。

- 設計・責務: [DESIGN.md](./DESIGN.md)
- 日本語 index の構築・運用: [docs/japanese-search.md](./docs/japanese-search.md)
- 固定された抽出元の回帰基準: [regression-baseline.md](https://github.com/studioddtonline/OCR-SEARCH/blob/main/docs/regression-baseline.md)
- 現行テスト構成と CI: [regression-test-matrix.md](https://github.com/studioddtonline/OCR-SEARCH/blob/main/docs/regression-test-matrix.md)
- ランキング評価の継続検討: [ranking-evaluation-plan.md](https://github.com/studioddtonline/OCR-SEARCH/blob/main/docs/ranking-evaluation-plan.md)

## v0.8.0 の主な仕様

- `OcrSearch.search()` が標準検索と日本語検索を統合する。
- `term` / `and` / `or` / `not` の AST で Boolean 条件を表現する。
- 通常 term は標準 OCR index と、利用可能な場合は日本語 FTS index の両方に照合する。
- `match: "phrase"` は日本語 token sequence の順序付き・隣接 phrase 検索。日本語 FTS5 のみを使い、標準検索へ fallback しない。
- `japanese.required: true` は日本語検索を必須にし、初期化・tokenizer・Worker 障害時の fallback を禁止する。
- `ready()` と `getJapaneseStatus()` で日本語 Worker の readiness/status を確認できる。
- request-scoped diagnostics は既定で無効。呼び出し単位で `summary` / `detail` を opt-in できる。
- `includeTotalCount: true` を指定すると、ページングとは独立した正確な総件数を `totalCount` で取得できる。
- 結果は live source DB から取得し、relevance score、Reviewed 優先、ID 昇順で並べる。標準検索と日本語検索で独立した BM25 score は混在させない。
- `reviewed=0` のみ未レビュー。NULL と 0 以外はレビュー済み扱い。
- caller-owned `DatabaseSync` の open / close は consumer が所有する。

## Requirements and installation

- Node.js `>=24.0.0`。CI は 24.x / 26.x。Node.js 22 は非対応。
- SQLite build with FTS5 support.
- Japanese search additionally requires the pinned native extension on Linux x86_64 or aarch64.

OCR-SEARCH is distributed as a GitHub Release tarball, not through the npm registry:

```sh
npm install --save https://github.com/studioddtonline/OCR-SEARCH/releases/download/v0.8.0/ocr-search-0.8.0.tgz
```

npm 12 may reject remote tarballs under its default `allow-remote=none` policy. If required, add this project-level setting to the consumer's `.npmrc`:

```ini
allow-remote=root
```

Commit the consuming application's lockfile integrity entry. Do not replace a tarball without updating and reviewing the lockfile.

## Basic API

The consumer opens and closes the source database connection.

```ts
import { DatabaseSync } from "node:sqlite";
import { OcrSearch, type QueryNode } from "ocr-search";

const database = new DatabaseSync("/absolute/path/ocr.sqlite", { readOnly: true });
const search = new OcrSearch({ database });
const query: QueryNode = {
  type: "and",
  nodes: [
    { type: "term", value: "猫" },
    { type: "or", nodes: [
      { type: "term", value: "東京" },
      { type: "term", value: "京都" },
    ] },
  ],
};

try {
  const result = await search.search({ query, limit: 20 });
  console.log(result.results);
} finally {
  search.close();
  database.close();
}
```

A string query is one ordinary term. Boolean operators and phrase matching require a structured AST; there is no quote-based query-string parser.

### Query AST and validation

```ts
type QueryNode =
  | { type: "term"; value: string; match?: "phrase" }
  | { type: "and" | "or"; nodes: QueryNode[] }
  | { type: "not"; node: QueryNode };
```

- Maximum depth 8; maximum nodes 32.
- AND / OR children: 2–16.
- Term length: 500 Unicode code points after trimming.
- Empty terms, cyclic/shared node objects, and NOT-only expressions are rejected.

Ordinary terms of 1–2 code points use literal substring matching; terms of 3 or more use the trigram FTS5 index. When Japanese search is active, an ordinary term matches the standard OCR predicate or any Vaporetto token in the Japanese index, so partial-token candidates are retained. Ranking distinguishes match strength: 400 for a contiguous OCR substring, 200 for an ordered adjacent token phrase, 100 for all tokens matching without adjacency, and a proportional partial-token score up to 99. Partial-token points are suppressed when all tokens match. Reviewed rows rank ahead of unreviewed rows within the same relevance score, followed by ID ascending. AST Boolean operators are evaluated together in SQL.

A phrase term is expressed as `{ type: "term", value: "猫 犬", match: "phrase" }`. Vaporetto tokenizes it and FTS5 matches the ordered adjacent sequence. It is not proximity search, an AND of independent terms, or a query-string quoting convention.

## Search request and result

`search(request, signal?, execution?)` accepts:

- `query`: string or structured AST.
- `label`: optional exact match against `source_images.file_path`.
- `reviewed`: optional boolean filter using fail-closed reviewed semantics.
- `limit`: positive safe integer, no greater than configured `maxLimit`.
- `offset`: integer 0–1,000,000.
- `afterId`: positive safe integer for keyset pagination; cannot be combined with a non-zero offset.
- `includeTotalCount`: optional boolean. When `true`, returns `totalCount`, the exact number of matches after the query, label, and reviewed filters but before offset/afterId pagination. The default is `false`; no count query is run unless explicitly requested.

When total count is requested, OCR-SEARCH executes a separate `COUNT(*)` using the same compiled match predicates and filters as page retrieval. Both statements run inside a savepoint so they observe the same SQLite read snapshot, including when the caller already has an open transaction. The count query does not calculate relevance scores or sort result rows.

Defaults: `defaultLimit=20`, `maxLimit=50`, `snippetLength=160`. `maxLimit` may be up to 100; `defaultLimit` must be 1–50 and no greater than maxLimit; snippet length must be 40–1000.

The result contains `results`, `returned`, `offset`, `limit`, `hasMore`, and the deprecated `nextAfterId` field. Each hit contains `id`, `label`, `fileName`, `reviewed`, and `snippet`. Results are ordered by relevance, reviewed status, then `id ASC`. Use `offset` for pages in ranked order and `hasMore` to determine whether another page exists. `afterId` and `nextAfterId` remain for compatibility but are not suitable for relevance-ranked pagination.

`OcrSearch.close()` does not close the supplied `DatabaseSync`; the consumer must close it.

## Japanese search

```sh
npm run japanese-extension:install
npm run japanese-extension:check
npm run japanese-index -- \
  --database=/absolute/path/ocr.sqlite \
  --index=/absolute/path/ocr-japanese-search.sqlite \
  --extension=/absolute/path/libsqlite_vaporetto.so
```

```ts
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
try {
  await search.ready(AbortSignal.timeout(180_000));
  const status = search.getJapaneseStatus();
  const result = await search.search({ query: "吾輩は猫である", limit: 20 });
} finally {
  search.close();
}
```

`required` defaults to `false`. Optional mode may fall back to standard-only search when Japanese components or ordinary-term tokenization are unavailable. Required mode surfaces initialization and runtime failures. Phrase terms always require Japanese search, even when required is false.

`japaneseEnabled` means the index is attached and the Worker was created; it does not guarantee readiness. Use `ready()` or `getJapaneseStatus()`. Status states are `starting`, `ready`, `recovering`, `unavailable`, and `closed`; the snapshot can change immediately after it is read. Calling `ready()` when Japanese search is disabled rejects with `SearchUnavailableError`.

The Japanese index is a snapshot for candidate matching. OCR text changes affect Japanese candidate membership only after rebuilding the index. Result fields and filters are evaluated against the live source database. Restart the consumer after replacing the index. See [the Japanese search guide](./docs/japanese-search.md).

## Request-scoped diagnostics

Diagnostics are disabled unless the third argument is supplied. The consumer must authorize diagnostic levels; do not trust a browser-supplied level directly.

```ts
const result = await search.search(
  { query: "猫", limit: 20 },
  undefined,
  { diagnostics: { level: "summary", requestId: "req-01H..." } },
);
```

- `requestId`: 1–128 visible ASCII characters.
- `summary`: mode, parse/tokenize/compile/database outcomes and timings, safe counts, and stable error codes. Excludes query, AST terms, tokens, OCR text, snippets, paths, SQL, and bind values.
- `detail`: additionally reports the parameterized SQL template and bind index/type/length metadata. Bind values are never included; restrict this level to operators.
- Successful results may contain `diagnostics`. On failure, diagnostics are attached best-effort without replacing the original error.
- Collectors are request-local. Diagnostics-off requests perform no diagnostic measurements or extra diagnostic queries.
- No automatic `EXPLAIN QUERY PLAN` is run.

Authorization, request ID generation, HTTP propagation, external exposure, and log retention belong to the consumer server.

## Errors

Expected operational errors inherit from `OcrSearchError`, which exposes stable `code` and `retryable` properties.

| Error | Code | Meaning |
|---|---|---|
| `SearchQueryValidationError` | `SEARCH_QUERY_VALIDATION` | Invalid AST, options, or request values |
| `SearchUnavailableError` | `SEARCH_UNAVAILABLE` | Required component or search instance unavailable |
| `SearchCancelledError` | `SEARCH_CANCELLED` | Caller cancelled asynchronous work |
| `SearchBusyError` | `SEARCH_BUSY` | Japanese Worker queue capacity reached; retryable |
| `SearchWorkerError` | `SEARCH_WORKER_FAILED` | Japanese Worker failure; retryable by default |
| `SearchQueryError` | `SEARCH_QUERY_FAILED` | SQLite search execution failure |

## CLI

```sh
ocr-search search --database=/absolute/path/ocr.sqlite --query="猫"
```

For Japanese matching, pass both `--index` and `--extension` to the same `search` command. Supplying only one is an error. Queries may be plain terms or JSON AST strings. The CLI uses optional Japanese mode; phrase terms still fail rather than silently falling back.

## Build and release

`npm run build` creates the package output and copies Worker runtime assets into `dist`. The tarball contains built files; consumers do not build during installation. The tag-triggered Release workflow verifies tag ancestry, package version and CHANGELOG heading, native extension installation, typecheck/tests/build, reproducible tarballs, and package smoke tests before uploading the tarball and `SHA256SUMS`.
