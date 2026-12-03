# OCR-SEARCH

`ocr-search` は、OCR データベース向けの共通検索 package です。標準 trigram FTS5 と任意の Vaporetto 日本語 index を、同じ Boolean AST と検索 API で扱います。

- 設計書: [DESIGN.md](./DESIGN.md)
- 日本語 index の構築・運用: [docs/japanese-search.md](./docs/japanese-search.md)
- 回帰テスト基準: [docs/regression-baseline.md](https://github.com/studioddtonline/OCR-SEARCH/blob/main/docs/regression-baseline.md)
- 回帰テスト実装マトリクス: [docs/regression-test-matrix.md](https://github.com/studioddtonline/OCR-SEARCH/blob/main/docs/regression-test-matrix.md)

## 主な仕様

- ひとつの `OcrSearch.search()` が標準検索と日本語検索を統合する。
- 検索条件は `term` / `and` / `or` / `not` の AST。term は通常検索が既定で、`match: "phrase"` は日本語 token sequence の順序付き隣接 phrase 検索になる。
- 通常の `term` は標準 OCR index と、利用可能なら日本語 FTS index の両方を検索する。`match: "phrase"` の term は日本語 FTS index のみを検索する。
- AND / OR / NOT は同じ SQL 式で評価する。NOT は候補ページだけでなく、全 eligible source row に対して適用する。
- 日本語 index は既定で任意。通常は未設定・初期化失敗時に標準検索へフォールバックするが、`japanese.required: true` を指定すると日本語検索を必須にし、fallback を禁止する。
- 結果は live source DB から取得し、ID 昇順。日本語 BM25 score と標準検索 score を混ぜない。
- `reviewed=0` のみ未レビューとする共有 semantics。
- caller-owned `DatabaseSync` の open / close は consumer が所有する。
- Browser-safe subpath exports: `ocr-search/query`、`ocr-search/reviewed`、`ocr-search/types`。

## 開発環境

Node.js `>=24.0.0`。CI は Node.js 24.x / 26.x を検証します。

```sh
npm ci
npm run typecheck
npm test
npm run build
```

`npm run build` は TypeScript build に加え、Worker と Worker が利用する runtime helper を `dist` にコピーします。consumer install 時に実行する `prepare` script は置きません。

## API

呼び出し側が開いた `node:sqlite` の `DatabaseSync` を渡します。DB connection の open / close は consumer が所有します。

```ts
import { DatabaseSync } from "node:sqlite";
import { OcrSearch, type QueryNode } from "ocr-search";

const database = new DatabaseSync("/absolute/path/ocr.sqlite", { readOnly: true });
const search = new OcrSearch({ database });

const query: QueryNode = {
  type: "and",
  nodes: [
    { type: "term", value: "猫" },
    {
      type: "or",
      nodes: [
        { type: "term", value: "東京" },
        { type: "term", value: "京都" },
      ],
    },
  ],
};

try {
  const result = await search.search({ query, limit: 20 });
  console.log(result);
} finally {
  search.close();
  database.close();
}
```

文字列 query は単一 `term` として扱われます。Boolean 演算子は AST で明示します。AST の最大深度は8、最大 node 数は32、term は最大500 Unicode code points です。NOT-only query は許可しません。 phrase term は `{ type: "term", value: "猫 犬", match: "phrase" }` のように AST で指定します。phrase term は日本語 index を必須とし、未設定・利用不能時は standard-only fallback せず `SearchUnavailableError` を返します。文字列 query の引用符構文は提供せず、UI 側で raw text を独自 parser に通す必要もありません。

`OcrSearch.search()` は Promise を返しますが、SQLite query 自体は呼び出し元 thread 上で同期実行されます。Promise 化は non-blocking 化を意味しません。AbortSignal は処理開始前または日本語 tokenization 待機中の cancel を扱います。実行中の同期 SQLite query は中断しません。

## 検索 diagnostics

検索ごとの診断情報は既定で無効です。server 側で運用者権限を確認したうえで、`search(request, signal?, execution?)` の第3引数に `SearchExecutionOptions` を渡します。既存の2引数呼び出しはそのまま利用できます。request ID は呼び出し側（通常は Web UI server）が発行し、1〜128文字の可視 ASCII 文字である必要があります。

```ts
const result = await search.search(
  { query: "猫", limit: 20 },
  signal,
  { diagnostics: { level: "summary", requestId: "req-01H..." } },
);
// result.diagnostics は optional。level: "detail" は operator-only に制限する。
```

- `summary`: mode、parse / tokenize / compile / database の outcome と所要時間、安全な件数、stable error code を返します。query、term、token、OCR 本文、snippet、path、SQL、bind value は含みません。
- `detail`: summary に加え、placeholder を保持した SQL template と bind parameter の index / SQLite 型 / 必要な文字列・byte 長を返します。値は含みません。内部 SQL/schema を開示するため operator-only としてください。
- 成功時は結果に optional な `diagnostics` を付加します。失敗時は元の error type / code / retryable / cause を維持し、可能な場合に error object の `diagnostics` を付加します。
- collector は request ごとに生成され、並列検索間で共有しません。diagnostics 無効時は診断計測・追加 DB query を行いません。
- `EXPLAIN QUERY PLAN` は自動実行しません。query plan の調査は別途、運用者が明示的に opt-in する設計とします。

diagnostics level の認可、HTTP request ID header、外部公開可否、ログ保持は consumer server の責務です。ブラウザーからの flag をそのまま level 昇格に使用しないでください。

## 日本語検索を有効にする

日本語検索は index と native extension の両方を設定した場合だけ有効化されます。Vaporetto model は Worker 内で初期化されます。

```sh
npm run japanese-extension:install
npm run japanese-extension:check
npm run japanese-index -- --database=/absolute/path/ocr.sqlite --index=/absolute/path/japanese.sqlite --extension=/absolute/path/libsqlite_vaporetto.so
```

```ts
const search = new OcrSearch({
  database,
  japanese: {
    indexPath: "/absolute/path/japanese.sqlite",
    extensionPath: "/absolute/path/libsqlite_vaporetto.so",
    busyTimeoutMs: 500,
    maxPendingRequests: 4,
    required: true,
  },
});

try {
  await search.ready(AbortSignal.timeout(180_000));
  const status = search.getJapaneseStatus(); // { state: "ready", code, retryable }
  // 同じ AST の各 term が標準 index と日本語 index の双方で評価される。
  const result = await search.search({
    query: {
      type: "and",
      nodes: [
        { type: "term", value: "吾輩は猫である" },
        { type: "not", node: { type: "term", value: "翻訳" } },
      ],
    },
    limit: 20,
  });
  console.log(result);
} finally {
  search.close();
}
```

日本語検索を無効にする場合は `japanese` option を省略します。`required` は既定で `false` です。既定の optional mode では index／extension が見つからない、Worker 起動に失敗する、tokenizer が利用できない場合に標準検索だけで継続します。`required: true` の場合、初期化失敗は constructor が `SearchUnavailableError` を投げ、ready 後の Worker／tokenizer 障害も search() がそのままエラーにします。標準検索への fallback は行いません。`getJapaneseStatus()` は `starting` / `ready` / `recovering` / `unavailable` / `closed` と安定 code、retryable を含む snapshot を返します。日本語検索を設定していない場合は `null` です。status 取得後に Worker が停止する race はあり得るため、search() 自体のエラー処理も必要です。日本語 index は read-only で source DB に attach され、検索処理は source DB 上の同一 SQL 式で実行されます。

日本語 index の再構築・置換後は、利用側アプリケーションを再起動してください。index は構築時点の snapshot なので、OCR 本文の追加・変更は index 再構築まで日本語検索候補に反映されません。結果の label、fileName、reviewed、snippet は live source DB から取得します。

## CLI

```sh
ocr-search search --database=/absolute/path/ocr.sqlite --query='{"type":"and","nodes":[{"type":"term","value":"猫"},{"type":"not","node":{"type":"term","value":"翻訳"}}]}'
```

日本語 index を使う場合は同じ command に `--index` と `--extension` を追加します。片方だけの指定はエラーです。

## npm / GitHub Release

consumer application からは GitHub Release の tarball を依存として直接追加します。配布 tarball には build 済み `dist` を含め、consumer install 時に build する `prepare` script は置きません。npm registry への publish は行いません。

Release workflow は `v<package.json version>` tag push 時に、tag が `main` の祖先であること、CHANGELOG の version heading、typecheck、tests、build、再現可能な tarball、package verifier を検証して GitHub Release asset を作成します。詳細な release 手順は PR merge 後に確定した version に合わせて案内します。
