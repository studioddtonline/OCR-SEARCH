# 回帰テスト構成と受け入れ基準

この文書は **現在の OCR-SEARCH 実装** のテスト責務・fixture・CI 構成を説明する。抽出元の固定テスト inventory は [regression-baseline.md](./regression-baseline.md) を参照。

## 1. テスト構成

| 領域 | 検証対象 |
|---|---|
| Query parser/compiler | AST shape、term trimming、depth/node/child limits、NOT-only、cycle/shared-node rejection、parameterized SQL |
| Standard search | short literal / trigram、Boolean SQL semantics、filters、relevance / reviewed / ID ordering、offset pagination、legacy ID filter、Unicode-safe snippets |
| Database contract | caller-owned `DatabaseSync` の `source_images` / `images_fts` compatibility |
| Japanese phrase search | ordered adjacent FTS5 phrase、token order、punctuation/whitespace/line-break behavior、no standard fallback |
| Japanese Worker lifecycle | FIFO queue、capacity、cancellation、deadlines、startup retry/backoff、terminal failure、close |
| Japanese index builder | schema-v2 generation、source read-only behavior、staging validation and replacement |
| Unified API | source DB ownership、optional/required Japanese behavior、status/readiness、live source hydration |
| Diagnostics | request-local isolation、off-by-default behavior、summary safety、detail redaction、error preservation |
| Baseline equivalence | fixed-source standard-search result equivalence and Worker implementation equivalence |
| Distribution | build output, runtime Worker assets, packed-tarball installation, package import and CLI smoke checks |

The fixed extraction source is OCR-MCP-SERVER commit `d9f23b0a7870ea267670bcf27208942172e27563`. It is a historical comparison source, not the current API specification.

## 2. Current contracts covered

### Query and standard search

- String query is one ordinary term; there is no query-string Boolean or quote parser.
- AST nodes: `term`, `and`, `or`, `not`; terms may specify `match: "phrase"`.
- Maximum depth 8, maximum 32 nodes, AND/OR children 2–16, term length 500 Unicode code points.
- Empty terms, cyclic/shared node objects, and NOT-only queries are rejected.
- 1–2 code-point terms use literal substring matching; terms of 3+ use FTS5 trigram.
- Ordinary Japanese token alternatives are OR-ed with the standard predicate per term. Phrase terms use Japanese FTS5 only and require Japanese availability.

### Request validation and pagination

- Default limit 20; default maxLimit 50; configurable maxLimit up to 100.
- Configured defaultLimit is 1–50 and cannot exceed maxLimit.
- Snippet length 40–1000 (default 160).
- Request limit is a positive safe integer no greater than maxLimit.
- Offset is 0–1,000,000. afterId is a positive safe integer and cannot be combined with a non-zero offset.
- Results are ordered by relevance, reviewed preference, and ID; offset pagination reports `hasMore`.

### Japanese availability and Worker

- Japanese search is opt-in; optional mode is the default.
- `required: true` prohibits standard-only fallback on initialization and runtime Japanese failures.
- Phrase terms require Japanese search even when the instance is optional.
- `japaneseEnabled` indicates attached index + created Worker, not readiness.
- `ready()` waits for readiness; `getJapaneseStatus()` returns a state/code/retryable snapshot.
- Worker defaults: startup deadline 180s; queue wait 180s; tokenization execution 20s; FIFO single dispatch; active + queued capacity 4 (configurable 1–64); up to five consecutive pre-ready failures with 250ms backoff base and 8s cap.

### Diagnostics

- Disabled by omission; enabled per call with the third `search()` argument.
- Request ID: 1–128 visible ASCII characters.
- Summary includes stage outcomes/timings, safe counts, mode, and stable codes; excludes query/OCR/path/SQL/bind values.
- Detail adds parameterized SQL template and bind index/type/length metadata only; values remain redacted.
- Collector is request-local. Diagnostics are best-effort and do not replace the original error.
- No automatic `EXPLAIN QUERY PLAN`.

### Source DB and snapshot freshness

- Consumer owns the source `DatabaseSync`. OCR-SEARCH does not create schema, migrations, or synchronization triggers.
- Only `reviewed=0` is unreviewed; NULL and non-zero values are treated as reviewed.
- Japanese candidate membership reflects the OCR text snapshot used when the index was built.
- Current source rows supply returned fields and filter values. OCR text changes require rebuilding the Japanese index before candidate membership reflects those changes.
- Restart the consumer after replacing the Japanese index.

## 3. CI and distribution verification

CI runs on Node.js 24.x and 26.x. Each matrix job installs locked dependencies, installs and verifies the pinned sqlite-vaporetto extension, runs typecheck and the complete test suite, builds the package, and verifies the packed tarball through a temporary installation, package import, and CLI smoke test.

The latest successful main-branch CI recorded during this documentation update is run **#152** for commit `d91f1b42b0aeab72f585d654efba918e26ba33b5`. Both Node.js 24.x and 26.x jobs completed successfully, including native extension verification, typecheck, tests, build, and package smoke tests. This records that CI run; it does not claim that this documentation-only change has already passed CI.

The tag-triggered release workflow additionally verifies tag ancestry and package-version/CHANGELOG agreement, builds and packs twice to check reproducibility, then creates a GitHub Release with the tarball and `SHA256SUMS`.

## 4. Responsibility boundary

OCR-SEARCH tests do not cover consumer-specific behavior:

- MCP Zod/JSON Schema, tool envelopes, authentication, authorization, and transport.
- Web API routes, HTTP status mapping, and UI behavior.
- OCR DB migrations, trigger creation/synchronization, OCR writes, and review history.
- Consumer DB-open helpers and their connection cleanup.
- Consumer authorization and retention policy for diagnostics.

Those contracts remain in their respective consumer repositories.
