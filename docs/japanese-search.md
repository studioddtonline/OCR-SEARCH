# Unified Japanese full-text search

OCR-SEARCH の日本語検索は、標準検索とは別 API ではありません。ひとつの Boolean AST を SQLite 上で評価し、各 `term` を標準 OCR index と日本語 FTS5 index の両方に照合します。

日本語検索は既定で optional です。`japanese` option を省略すれば Worker／native model は初期化されません。設定した index や extension、Worker が利用できない場合も標準検索は継続します。Web UI など日本語検索を必須とする consumer は `japanese.required: true` を指定し、標準検索への fallback を禁止できます。

## 1. Install the native extension

```bash
npm run japanese-extension:install
npm run japanese-extension:check
```

Installer は upstream release `v0.4.0` に pin され、archive SHA-256 を検証します。Linux `x86_64` と `aarch64` をサポートします。extension は次の場所に配置されます。

```text
native/sqlite-vaporetto/libsqlite_vaporetto.so
```

## 2. Build the dedicated index

```bash
npm run japanese-index -- \
  --database=/absolute/path/ocr.sqlite \
  --index=/absolute/path/ocr-japanese-search.sqlite \
  --extension=/absolute/path/native/sqlite-vaporetto/libsqlite_vaporetto.so
```

Optional: `--busy-timeout-ms=500`（integer 0–120000）。

Builder は source OCR DB を read-only で開き、`source_images` の現在 snapshot を staging SQLite DB にコピーします。Vaporetto で OCR text を分かち書きし、境界を明示した文字列を FTS5 `unicode61` index に登録します。schema v2 は `japanese_documents` に snapshot fields を保持します。source database は変更しません。

Build は offline maintenance operation です。大量の OCR collection では CPU と時間を消費します。rollback-journal mode では source read snapshot が concurrent write を遅延させる場合があるため、OCR writer が idle のときに実行してください。builder は staging file を検証してから target と置換するため、build／validation failure 時には既存 index が残ります。

## 3. Use the unified search API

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
    {
      type: "not",
      node: { type: "term", value: "翻訳" },
    },
  ],
};

try {
  await search.ready(AbortSignal.timeout(180_000));
  const result = await search.search({ query, limit: 20 });
  console.log(result);
} finally {
  search.close();
  database.close();
}
```

String query は単一 term として扱われます。Boolean conditions は AST で指定します。

### Phrase term

AST term に `match: "phrase"` を指定すると、Vaporetto が生成した token sequence を順序付き・隣接の FTS5 phrase として検索します。

```ts
{ type: "term", value: "猫 犬", match: "phrase" }
```

- query term を Vaporetto で token 化し、検索可能 token の順序を維持して FTS5 phrase query にします。
- 通常 term と異なり、phrase predicate は日本語 FTS5 のみを使います。標準 trigram / substring predicate を OR で混ぜません。
- 句読点・空白の扱いは index builder と query tokenizer の searchable-token filter、および FTS5 unicode61 tokenizer の結果で決まります。句読点だけの token は除外されますが、文字・数字と句読点を含む token の扱いは fixture で固定します。
- lexical token（助詞など）を飛び越えず、token order も維持します。近接検索や AND 検索ではありません。
- phrase term は日本語 index が必須です。Japanese search が未設定・利用不能の場合、optional mode であっても標準検索へ fallback せず `SearchUnavailableError` を返します。
- phrase term が検索可能 token を生成しない場合は `SearchQueryValidationError` を返します。
- 文字列 query は引き続き単一の通常 term です。引用符による phrase parser は追加せず、consumer は構造化 AST を送ります。



- 通常 `term`: 標準検索 predicate OR 日本語 FTS match
- phrase `term` (`match: "phrase"`): 日本語 FTS5 のみで順序付き隣接 token sequence を照合
- `and`: すべての child condition が一致
- `or`: いずれかの child condition が一致
- `not`: child condition の否定

日本語 term 内で複数の Vaporetto token が生成された場合は token 間を OR で結びます。AST の AND／OR／NOT が Boolean search semantics を定義します。NOT の評価は候補ページに対する後処理ではなく、source DB の eligible rows 全体に対する SQL predicate として実行されます。

AST は最大深度8、最大32 nodes、term は最大500 Unicode code points。NOT-only query は拒否されます。

## 4. Runtime and fallback behavior

- `japanese` option を省略した場合、Worker を起動しません。
- `japanese.required` は既定で false。optional mode では index／extension／Worker／tokenizer が利用できない場合に standard-only search に fallback します。
- `japanese.required: true` では、index attach／validation／Worker 作成に失敗した場合は constructor が `SearchUnavailableError` を投げます。Worker の非同期 startup failure は `ready()` が reject します。検索中の tokenizer／Worker failure も search() が reject し、standard-only fallback はしません。tokenizer が検索可能 token を返さない term は `SearchQueryValidationError` とします。
- `ready(signal)` は日本語 tokenizer Worker の準備完了を待ちます。AbortSignal はその caller の待機を解除します。起動中 Worker 自体は停止しません。
- `japaneseEnabled` は日本語 index が attach され Worker が作成されたかを示します。Worker が現在 ready かどうかは `ready()` または `getJapaneseStatus()` で確認します。
- `getJapaneseStatus()` は副作用のない snapshot を返します。state は `starting` / `ready` / `recovering` / `unavailable` / `closed`、加えて stable `code` と `retryable` を返します。Japanese search を設定していない場合は null です。status の取得と次の検索の間に Worker が停止する race はあり得るため、search() 自体も失敗を処理する必要があります。
- 日本語 index は source DB connection に read-only で attach されます。SQL compiler は同じ SQLite statement 内で標準 FTS5 と日本語 FTS5 を照合します。
- Worker は Vaporetto tokenization を担当します。日本語 index の検索、AST Boolean evaluation、filtering、pagination は source DB connection 上で実行されます。
- 検索結果は source DB の live fields を返し、`id ASC` で並びます。標準検索と日本語 BM25 score を混ぜないため、score は返しません。
- Snippet は live OCR text から生成します。label、fileName、reviewed も live source DB の値です。

Worker の runtime defaults:

- Startup deadline: 180 seconds.
- Requests are dispatched one at a time in FIFO order.
- Active + queued requests: 4 by default; configurable 1–64.
- Queue-wait deadline: 180 seconds.
- Tokenization execution deadline: 20 seconds.
- Startup retry uses exponential backoff (250 ms base, capped at 8 seconds), up to five consecutive pre-ready failures.

## 5. CLI

Standard-only search:

```bash
ocr-search search --database=/absolute/path/ocr.sqlite --query="猫"
```

Unified search with Japanese index:

```bash
ocr-search search \
  --database=/absolute/path/ocr.sqlite \
  --index=/absolute/path/ocr-japanese-search.sqlite \
  --extension=/absolute/path/libsqlite_vaporetto.so \
  --query='{"type":"and","nodes":[{"type":"term","value":"吾輩は猫である"},{"type":"not","node":{"type":"term","value":"翻訳"}}]}'
```

`--index` and `--extension` must be supplied together. The removed `search-japanese` command is not supported.

## 6. Rebuild and source changes

Index replacement is atomic at the file level. After rebuilding or replacing the index, restart the consuming application so it opens the new read-only index. The Japanese index is a snapshot: OCR text additions and changes are not reflected in Japanese matches until the index is rebuilt. Live source filters and result fields are still read from the source DB at search time.
