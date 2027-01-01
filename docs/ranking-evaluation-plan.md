# ランキング評価計画

- 文書種別: 継続中の設計検討・評価計画
- 状態: 評価設計中。ランキング仕様の変更は未決定
- 対象: OCR-SEARCH の標準検索 + 必須日本語検索を組み合わせた relevance ranking
- 最終更新: 2027-01-01
- 関連実装: `src/standard-search.ts`、`src/query-compiler.ts`、`src/query.ts`
- 関連テスト: `test/standard-search.test.ts`、`test/ocr-search-api.test.ts`
- 既存回帰基準: [regression-baseline.md](./regression-baseline.md)
- 現行テスト構成: [regression-test-matrix.md](./regression-test-matrix.md)

> この文書は、会話や作業コンテキストが切り替わっても検討経緯・確認済み事項・未決事項を追跡できるようにするための継続記録である。ここに記載した改善案は、明示的に「確定」と記載されない限り仕様ではない。

## 1. 目的と進め方

現行ランキングの妥当性を実データに近い制御可能な評価セットで検証し、必要性が確認できた場合に限ってランキング仕様を変更する。

進め方:

1. 現行実装と既存テストの意味論を固定する。
2. 候補抽出と順位付けを分けて評価できる小さな評価データセットを設計する。
3. 各ケースに期待する順位関係と、その理由を記録する。
4. 現行方式の結果を取得し、期待順位との差を分析する。
5. 代替方式を同じデータに適用して比較する。
6. 結果を踏まえて仕様を決め、実装・回帰テストに進む。

最初から重みを変更しない。評価結果が現行方式を支持する場合は、変更しないことも正しい結論とする。

## 2. 現行実装の確認事項

以下は現在の `main` の実装から確認した事実である。

### 2.1 候補抽出

- AST は `term` / `and` / `or` / `not`。
- 通常 term は標準 OCR predicate と、日本語 index が利用可能な場合の Vaporetto token OR 検索を組み合わせる。
- 日本語 token の部分一致候補も通常 term の候補集合に残る。
- phrase term は Vaporetto token の順序付き・隣接した FTS5 phrase による検索であり、標準検索へ fallback しない。
- Boolean AST 全体は SQL predicate として評価される。

### 2.2 現行スコア

`src/standard-search.ts` は、AST の正の term を重複除去したうえで、各 term について以下を加算する。

| 条件 | 加点 |
|---|---:|
| OCR 本文に term の連続部分文字列が存在 | 400 |
| 日本語 index で token の順序付き隣接 phrase が一致 | 200 |
| 日本語 index で全 unique token が一致（隣接性は問わない） | 100 |
| 一部 token のみ一致 | 最大 99。unique token 数で按分 |
| 全 token 一致時の部分一致加点 | 0 |

一致条件は累積する。したがって、例えば同一 term が本文に連続して存在し、かつ token phrase も一致する場合は 400 + 200 + 100 = 700 点になる。

全 term の点数を合算し、次の順序で並べる。

1. relevance score 降順
2. `reviewed IS NOT 0` を優先（NULL と 0 以外も reviewed 扱い）
3. `id ASC`

`reviewed` は関連度点数に加算されず、同じ relevance score の場合の tie-break として適用される。

### 2.3 重要な観察・検証仮説

**観察 A — term 数に依存した加算**

400 / 200 / 100 の段階は term 単位で定義されるが、最終スコアは複数 term の合計である。そのため、複数 term の弱い一致が、別の term の強い一致を上回る可能性がある。これはコード上の帰結であり、実際の検索品質への影響は評価が必要。

**観察 B — OR 分岐と加点対象の不一致**

候補抽出は Boolean AST を評価する一方、ランキング用 term 集合は `extractPositiveTerms(ast)` で抽出される。これは正の term を平坦化した集合であり、どの OR 分岐が成立したかを表現しない。

したがって OR 検索では、結果レコードが実際には成立していない OR 分岐側の term にも、独立に一致すればスコアが加算され得る。順位付けが Boolean 条件の成立根拠と整合しているかを評価する。

**観察 C — AND と OR のランキング意味論が未定義**

AND では全条件が候補成立に必要だが、OR では一部条件で候補が成立する。現在の合算は両者で同じ term 集合を加点する。複数語 OR において「最も強い一致を重視する」「成立した検索語数を重視する」「両方を考慮する」のどれが適切かは未決定。

**観察 D — phrase AST と通常 term のスコア**

phrase term は候補抽出時に順序付き隣接 phrase を要求するが、ランキング側は正の term の値を利用して通常 term と同じ score expression を構築する。phrase の厳しい候補条件と順位指標の関係が期待どおりか、独立ケースで確認する。

## 3. 評価データセットの方針

既存 fixture を書き換えず、新しいランキング専用 fixture を追加する。

候補ファイル案: `test/fixtures/ranking-evaluation.json`

### 3.1 設計原則

- 小規模・人工データで、token sequence と OCR 本文を明示的に制御する。
- 実際の Vaporetto tokenization を利用する場合、期待 token は pinned native extension から生成・確認する。推測した tokenization を固定値として書かない。
- 候補抽出の期待集合と、順位の期待関係を別々に記録する。
- 期待順位は必ずしも全件の完全な順序にせず、意味上必要な pairwise constraints を優先する。
- 完全同点のときだけ reviewed と ID の tie-break を検証するケースを用意する。
- fixture は検索語・本文・token sequence・reviewed 状態・期待順位理由を含む。
- 実 OCR データ、個人情報、ローカル DB の内容は Git に追加しない。実データ評価は利用者の管理下のローカル複製で行い、Git には集計結果と匿名化したケース記述のみを残す。

### 3.2 必須シナリオ

| ID | シナリオ | 検証する性質 |
|---|---|---|
| R01 | OCR 本文の連続一致 vs token 隣接一致 | 連続一致が上位になるか |
| R02 | token 隣接一致 vs 全 token 非隣接一致 | 語順・隣接性の寄与 |
| R03 | 全 token 一致 vs 一部 token 一致 | 部分一致候補が過剰に上位へ来ないか |
| R04 | 一部 token の一致数・比率違い | 部分一致の順位が妥当か |
| R05 | 複数 term の OR | 最良一致と成立 term 数のどちらを優先するか |
| R06 | 複数 term の AND | 各条件の一致強度をどう合成するか |
| R07 | nested AND/OR/NOT | 成立した Boolean branch と加点根拠が整合するか |
| R08 | phrase term | phrase の候補条件と score の関係 |
| R09 | reviewed 状態のみ異なる同点候補 | reviewed tie-break |
| R10 | 全指標同点 | ID 昇順で安定するか |
| R11 | 重複 term / NOT 内 term | 重複排除と負条件の除外が正しいか |
| R12 | 検索語数が異なるクエリ | term 数によるスコア膨張が問題になるか |

### 3.3 既知の実データ確認例

過去の実データ検証では、クエリ `押井守健在` に対して ID `3695`、`3697`、`3698` が先頭候補となることを確認した。

これは回帰確認の参考例として扱う。ただし、ローカル DB の内容・日本語 index の状態・tokenizer version に依存するため、この ID を人工 fixture の唯一の正解や公開 package の portability contract としない。利用者管理のローカル DB で同じ環境条件を確認する際の参考に留める。


### 3.4 日本語 fixture の実装方法に関する確認

既存の `test/support/japanese-search-fixture.mjs` は、native extension を fixture builder 側でロードし、`vaporetto_split(?, ' ')` から実際の query token を得ている。その後、pre-tokenized FTS5 index に token 列を空白区切りで直接挿入し、検索 Worker は完成済み index を read-only で開く。

ランキング評価 fixture もこの方式を拡張できる。

- query text の tokenization は pinned native extension から取得する。
- OCR source DB の row と Japanese FTS index の row を同じ ID で別々に作る。
- Japanese FTS index には、テスト対象に応じて query token の完全列、隣接列、順序を崩した列、一部 token のみの列などを直接投入する。
- OCR text は Japanese token sequence とは独立に設定し、連続 substring の有無を制御する。
- これにより「OCR substring の一致」と「Japanese token sequence の一致」を混同せずにテストできる。
- 実 tokenization を fixture 生成時に取得するため、Vaporetto の辞書・モデル更新に対して推測した token を固定する危険を避けられる。

注意: FTS5 の contentless index に直接投入する token 列は、検索側が期待する tokenizer contract（space-separated pre-tokenized content）に合わせる。fixture builder は既存 helper と同じ extension / schema version を使い、実 Worker integration を通す。

### 3.5 OR branch の具体的な反例候補

次の AST を評価ケースに含める。

```text
(A AND NOT X) OR B
```

候補レコードが `A`、`X`、`B` のすべてに一致する場合、左 branch は `NOT X` によって不成立だが、右 branch `B` が成立するため候補には残る。現在の positive-term flattening は `A` と `B` を採点対象に含め、`X` は負条件なので除外する。このため、左 branch が不成立であるにもかかわらず `A` の relevance points が加算される。

評価では少なくとも以下の候補を比較する。

- row 1: `A` と `X` と `B` に一致（右 branch で候補成立。A の加点は不成立 branch 由来）
- row 2: `B` のみに一致（右 branch で候補成立）
- row 3: `A` と `B` に一致し、`X` には一致しない（左・右両 branch が成立）

このケースは候補集合を変えず、branch-aware ranking が row 1 の余分な加点をどう扱うかを評価する。現行実装が必ず row 1 を row 2 より上位にするとは限らないため、実際の token sequence / score の組み合わせを使って期待順位を確定する。


### 3.6 R01–R07 の具体的な順位モデル（第一版）

以下は実 tokenization を使う fixture の**論理仕様**である。A / B / X は検索 term、各 term の q0, q1, ... はその term を native Vaporetto で tokenization した結果を表す。fixture は token 文字列を固定せず、実行時に得た token を用いて行を構築する。

#### 単一 term の一致クラス

token 数が 2 の通常 term を例にする。OCR 本文と Japanese FTS の token 列は独立に設定する。

| ケース | OCR 本文に term 連続一致 | Japanese token 列 | 現行 score | 候補 |
|---|---:|---|---:|---|
| R01-a | yes | q0 q1 | 700 | yes |
| R01-b | yes | q0 filler q1 | 500 | yes |
| R01-c | no | q0 q1 | 300 | yes |
| R02 | no | q0 filler q1 | 100 | yes |
| R03-a | no | q0 | 49.5 | yes |
| R03-b | no | q1 | 49.5 | yes |
| R03-c | no | unrelated | 0 | no |

- R01-a は OCR substring 400 + token phrase 200 + all-token 100。
- R01-b は OCR substring 400 + all-token 100。token は隣接していないため phrase 200 は付かない。
- R01-c は token phrase 200 + all-token 100。
- R02 は全 token が存在するが非隣接なので 100。
- R03 は 2 unique token 中 1 token のみ一致するため、現行式 99.0 / 2 × 1 = 49.5。部分一致の候補集合には残る。

この表は score expression の算術を明示するものであり、公開 API が score 数値を返すという意味ではない。テストでは score 自体を公開契約にせず、該当する pairwise order を検証する。

R01-b と R01-c は、OCR substring と token phrase の相対優先度を比較する。現行重みでは 500 > 300 だが、これは 400 と 200 の加算結果であり、独立した「一致クラス」の優先順位ではない。

#### R04 — 部分 token 一致率

同じ 3-token term を使い、OCR substring と phrase を不成立にする。

| 行 | 一致 token 数 | 現行 partial score |
|---|---:|---:|
| R04-a | 1 / 3 | 33 |
| R04-b | 2 / 3 | 66 |
| R04-c | 0 / 3 | 0（候補外）|

現行式は token 数で按分し、小数部を含む。SQLite の REAL score として比較されるため、fixture の期待値は整数への丸めを前提にしない。

#### R05 — OR の加点根拠

AST: (A AND NOT X) OR B

A / B / X はそれぞれ独立した通常 term とし、各行の OCR text と Japanese token index を制御する。

| 行 | A | X | B | 候補成立理由 | 現行 score の特徴 |
|---|---:|---:|---:|---|---|
| R05-a | yes | yes | yes | 右の B | A と B の両方を採点 |
| R05-b | no | no | yes | 右の B | B のみ採点 |
| R05-c | yes | no | yes | 左右両方 | A と B の両方を採点 |

R05-a と R05-b は候補成立 branch が同じ B である。R05-a の A は左 branch が X によって不成立なのに、現行実装では positive-term flattening により A の score に寄与する。これを branch-aware 方式でどう扱うべきかは未決定であり、現行順位がどちらになるかだけで正誤を決めない。まず候補集合が [a,b,c] であること、現行方式の順位と各 term score の寄与を記録する。

#### R06 — AND の集約

AST: A AND B

| 行 | A の一致 | B の一致 | 候補成立 | 評価上の問い |
|---|---|---|---:|---|
| R06-a | OCR + phrase + all tokens | all tokens only | yes | 強い A が弱い B をどこまで補うべきか |
| R06-b | all tokens only | all tokens only | yes | 均衡した一致をどう扱うか |
| R06-c | partial | phrase + all tokens | yes | term 間の強弱を合算してよいか |
| R06-d | OCR + phrase + all tokens | no match | no | AND 候補条件が維持されるか |

AND では全 term が候補成立に必要である。現行方式は各 term score を合算するため、R06-a と R06-b のような差を総和で表す。最弱 term を重視する方式との比較対象とする。

#### R07 — NOT と nested Boolean

R05 の OR 例に加え、括弧の異なる次の AST を独立ケースにする。

- A AND (B OR C)
- (A AND B) OR C
- (A OR B) AND NOT X

候補 ID は AST の真偽値から先に確定し、ranking expectation は別欄で管理する。NOT 配下の term は relevance 加点対象に含めない現行仕様を確認する。NULL OCR text の扱いも既存の negative-branch 回帰テストと整合させる。

#### R08–R12 の具体化に関する保留

- R08 phrase AST: phrase 候補は token phrase のみで成立し、通常 term の候補条件と異なる。phrase AST の relevance term 抽出が現行 score builder にどう渡るかを確認した上で、専用ケースを確定する。
- R09 / R10: OCR text と token index が完全同一の行を作り、reviewed と ID だけを変える。
- R11: 重複 positive term と NOT 内 term を混在させ、重複加点と負条件の加点除外を確認する。
- R12: term 数が異なるクエリ間の score は同一検索内でしか比較できないため、単一 query 内の OR 候補で多数の弱い term が一つの強い term を超えるケースを作る。2-token term の partial 1/2 は 49.5 点なので、15 個の独立した partial term は合計 742.5 点となり、1 term の 700 点を超え得る。15 term OR の候補行と 1 strong-term 行が同じ query の候補集合に含まれるようにし、実際の候補条件を確認する。


### 3.9 R09–R12 の具体的な評価条件

#### R09 — reviewed tie-break

同一 term に対して OCR text と Japanese token 列を完全に同じにした行を用意し、relevance score を同一にする。reviewed のみを変える。

- row A: reviewed = 0
- row B: reviewed = 1
- row C: reviewed = NULL（nullable reviewed schema を使う追加確認）

期待する順序は B、C、A（B と C の相互順序は ID による）。現行 SQL の reviewed IS NOT 0 は NULL と 0 以外を reviewed 扱いにするため、NULL は reviewed = 1 と同じ tie-break class になる。既存テストの nullable reviewed 契約と整合させる。

#### R10 — ID tie-break

同一 term、同一 OCR text、同一 Japanese token 列、同一 reviewed 状態の行を、ID を異ならせて複数作る。期待順序は relevance と reviewed が同点の場合の ID 昇順。pagination を併用し、ページ境界で順序が変わらないことも確認する。

#### R11 — 重複 term と NOT term

次の AST を使う。

- A AND A: 別々の term node として同じ value を2回指定する。候補 predicate は両方評価されるが、現行 score term list は Set により A を一度だけ加点する。
- A AND NOT X: A のみが positive score term で、X は候補除外に使われる。X が一致する行は候補外であり、X の score が加算されることはない。
- (A OR A) AND NOT X: 重複 OR branch が候補数や relevance を二重化しないことを確認する。

AST parser は同一 object reference の再利用を拒否するため、重複 term のテストでは同値の node object を個別に生成する。

#### R12 — term 数による加算膨張

一つの OR AST に16 term（parser の OR child 上限）を置く。各 term は native tokenizer で2 unique tokenに分割され、term 間の token が重複しない fixture 入力を選ぶ。

- strong row: 1 term の OCR substring と全 Japanese token が一致し、他15 term は不一致。score = 400 + 200 + 100 = 700。
- weak row: 残り15 term の各々について token 1個だけ一致し、strong term は不一致。各 partial score は49.5、合計742.5。
- 両行とも OR の候補条件を満たすため、同一 query 内で比較できる。

現行方式では weak row が strong row より上位になる計算である。これは「多数の部分一致が単一の完全一致を上回ってよいか」という評価上の問いを、具体的な順位逆転として再現する。tokenizer の実出力が2 unique token / term、かつ term 間で token 非重複という条件を満たさない場合は fixture の setup error とし、暗黙に別条件へ変えない。


### 3.7 Fixture 実装に関する設計上の修正

当初の JSON fixture 案だけでは、native tokenizer の実出力を利用しつつ Japanese FTS の token sequence を個別に制御する処理を表現しにくい。現時点では次の構成を第一候補とする。

- scenario metadata と期待値: JSON または test code 内の宣言的な object。
- fixture DB 構築: test/support/ranking-evaluation-fixture.mjs の builder。
- builder は既存の native extension をロードし、各 term の実 tokenization を取得する。
- source DB と Japanese FTS index を同一 ID で構築し、OCR text と token sequence を別々に設定する。
- Worker / repository integration test は本番と同じ検索経路を通す。テスト都合で score SQL を別実装しない。
- score の数値は説明用に builder の期待値として持ってもよいが、テストの主契約は候補集合と pairwise order にする。

ただし、現在の test helper は一文書用であり、複数行・複数 query token set・同一 DB 内の複数 scenario を扱う builder はまだ存在しない。実装前に Worker の Japanese index attachment と native extension path の受け渡しを既存 integration test から確認する。fixture helper を独立した低レベル DB utility とし、検索処理を複製しない。



### 3.8 Worker integration 経路の確認結果

既存の test/ocr-search-api.test.ts と src/ocr-search.ts を確認し、ランキング fixture は次の実経路を利用できる。

1. builder が一時ファイルとして Japanese FTS index を作成する。native extension をロードするのは builder のみで、tokenization に vaporetto_split を使う。
2. source DB は別に作成し、同一 row ID の source_images と images_fts を用意する。
3. Japanese index に japanese_search_meta / japanese_documents / japanese_fts を作成し、source DB 側の row ID と Japanese FTS rowid を対応させる。
4. OcrSearch に source DatabaseSync と japanese.indexPath / extensionPath / busyTimeoutMs を渡す。
5. OcrSearch が Japanese index を read-only で attach し、JapaneseSearchRepository の Worker が extension をロードして tokenize する。
6. search() は AST の全 term（NOT 配下を含む）を tokenize し、StandardSearchRepository に AST と japaneseMatches を渡す。relevance score は source DB に attach 済みの Japanese FTS index を照会する。

したがって、ランキング専用 builder は既存の一文書用 helper を無理に拡張せず、次の責務で独立させるのが妥当。

- temporary Japanese index の schema / metadata 作成と Vaporetto tokenization
- 複数 source row と Japanese FTS row の同期した ID 採番
- scenario ごとの OCR text / token sequence / reviewed の投入
- fixture handle と cleanup 情報の返却

テストは OcrSearch API を通し、Worker ready を待ってから検索する。Worker の内部を fake に置き換えたり、score SQL を fixture 側で再実装したりしない。

#### R08 — phrase AST のスコア確認

phrase term は候補抽出で token phrase が必須となる。一方、現行の relevance builder は extractPositiveTerms() によって phrase / ordinary の区別を失った term value を採点対象にする。そのため、phrase 候補として成立した row は Japanese token phrase + all-token の両方が成立し、原則として 300 点を得る。OCR 本文にも phrase value の連続 substring があれば 400 点が加算される。

R08 では以下を別々に確認する。

- phrase AST の候補集合は token phrase が成立する行だけである（標準 OCR substring だけの行は候補にならない）。
- phrase AST の順位は現行 score の 300 / 700 に従う。
- 同じ value の ordinary term と phrase term を同じ AST に重複して置いた場合、positive terms の Set により score term は一度だけになる。ただし candidate predicate は AST の各 node として評価される。

この仕様が望ましいかは未決定。まず現行挙動をテストで固定し、phrase 専用 ranking class が必要かは評価後に判断する。


## 4. 比較するランキング方式

評価セットでは、少なくとも次の方式を比較する。

### A. 現行方式

term ごとの 400 / 200 / 100 / 最大99 を合算し、reviewed、ID で tie-break する。基準方式として変更せず測定する。

### B. 最良一致クラスを先に比較する辞書式方式

候補ごとに一致クラス別の指標を作り、単一の加算値ではなく tuple の辞書式順序で比較する案。

暫定的な指標候補:

1. 成立した Boolean branch に対応する最良一致クラス
2. 強い一致クラスに属する term 数
3. 次の一致クラスに属する term 数
4. 部分一致率・一致 token 数
5. reviewed
6. ID

これは検討用の案であり、クラスの定義・複数 branch の扱い・term 数の優先度は未決定。

### C. Boolean branch-aware 方式

各候補について、候補成立に寄与した AST branch と term を評価する案。特に OR / nested AST で、成立していない branch の term が加点に寄与しないようにする。

AND / OR / NOT の論理意味を保ちながら、どの条件が成立したかをどう説明可能にするかが設計課題。

## 5. 評価方法と受け入れ基準

### 5.1 二段階で測定する

1. **候補集合評価**: 期待候補 ID と実際の候補 ID が一致すること。ランキング改善によって候補再現率を落とさない。
2. **順位評価**: 期待する pairwise ordering を満たすか。必要に応じて NDCG 等の指標を補助的に使うが、小規模な意味論テストでは pairwise assertion を主とする。

### 5.2 必須 assertion

- 候補抽出の結果集合をランキング順とは独立して検証する。
- 期待する優先関係を pairwise assertion として明示する。
- reviewed は relevance の異なる候補の順位を逆転させない。
- 同じ relevance 指標の候補では reviewed が優先される。
- すべて同じ場合は ID 昇順になる。
- AST の Boolean semantics（特に OR / NOT）を変更しない。
- pagination はランキング順を保ち、offset pagination の結果が全件取得時の先頭部分と整合する。
- diagnostics を有効にしても順位・候補集合が変わらない。

### 5.3 実データ評価

人工 fixture で意味論を固定した後、利用者がローカルに保持する OCR DB の複製で代表クエリを評価する。実データは Git にコミットしない。

実データ評価では、少なくとも以下を記録する。

- クエリ（公開して問題ない範囲。機微な検索語は匿名化）
- tokenizer / index metadata
- 現行方式の上位 ID と score class の説明
- 代替方式の上位 ID と順位差
- 人手で見た関連性の評価
- 期待と異なる場合の具体的な理由

実データの順位が人工 fixture の期待と異なる場合、ただちに実装不具合とみなさず、検索意図・OCR ノイズ・tokenization・index freshness を切り分ける。


### 5.4 R01–R05 の fixture / integration test 初版

2026-12-28 に、以下の test-only 実装を追加した。

- test/support/ranking-evaluation-fixture.mjs
  - native extension の vaporetto_split で指定 query term を実 tokenization する。
  - OCR source DB と Japanese index を別々に構築し、同じ source ID を同期する。
  - OCR 本文と Japanese token sequence を独立に指定できる。
  - source DB schema を選択可能にし、nullable reviewed schema も後続ケースで利用できる。
  - 一時 index / source DB の cleanup を fixture handle に集約する。
- test/ocr-search-api.test.ts
  - R01–R04: OCR substring、Japanese token phrase、全 token 非隣接、partial token の一致クラスを実 Worker 経由で比較する。
  - R05: (A AND NOT X) OR B の branch counterexample を実 Worker 経由で再現する。
  - Japanese search は required: true とし、standard-only fallback を許可しない。

R01–R04 は現行順位の期待 ID を [1, 2, 3, 4, 5] とする。これは 700 / 500 / 300 / 100 / partial の順序を表す。score 数値は public result に露出させず、順位と候補数を assertion する。

R05 は既知の日本語 query 候補を native tokenizer に通し、そこから得た token のうち、単独で再 tokenization しても同じ1 tokenとなる相異なる3語を選ぶ。固定した推測 token や ASCII tokenization の仮定は置かない。以下の3行を使う。

- row 1: A, X, B が存在。左 branch は NOT X により失敗し、右 branch B で候補になる。
- row 2: B のみ存在。右 branch B で候補になる。
- row 3: A, B が存在し X は不在。左右両 branch で候補になる。

現行方式では A と B が positive term list に平坦化されるため、row 1 と row 3 は同じ relevance score になる。ID tie-break により期待順位は [1, 3, 2]。row 1 が row 2 より上位になることが、成立していない A branch の加点を検出する観測点である。

**検証境界:** 変更は GitHub 上の branch に追加した。利用者のローカル build / test は実行していない。したがって、これらのテストが pass したとはまだ判断しない。native extension が存在しない環境では既存 Japanese integration test と同様に skip する。

## 6. 未決事項

以下は評価結果を得てから決める。現時点では変更しない。

1. 連続 OCR substring を token phrase より常に優先するか。
2. OR 検索では最良一致を重視するか、成立した term 数を重視するか。
3. AND 検索では最弱 term の一致クラスを重視するか、全 term の合成を重視するか。
4. 部分一致は一致 token 数、割合、token rarity 等のどれで評価するか。
5. 同じ term の OCR substring と token score の累積を維持するか。
6. phrase term に専用の ranking class を設けるか。
7. BM25 等の統計的スコアを将来導入するか。現段階では標準検索と日本語検索の独立 BM25 score を混ぜない既存方針を維持する。
8. reviewed tie-break を維持するか。現時点の暫定方針は relevance と分離して維持する。

## 7. 現時点の判断

- 現行ランキングの重みを直ちに変更しない。
- まず評価 fixture と pairwise expectations を設計・追加する。
- 候補抽出と順位付けを別々に検証する。
- OR / nested AST の加点根拠を重点的に調べる。
- 実 OCR データはコミットせず、ローカル複製で補助評価する。
- 評価結果が現行方式を支持すれば、ランキング実装は変更しない。

## 8. 作業ログ / コンテキスト引き継ぎ

### 2026-12-27

- OCR-SEARCH の現行 `README.md`、`docs/regression-test-matrix.md`、`docs/regression-baseline.md`、`src/query.ts`、`src/query-compiler.ts`、`src/standard-search.ts`、関連 fixture / test を確認。
- 現行スコアは term ごとの 400 / 200 / 100 / 最大99を合算することを確認。
- reviewed は score に混ぜず、同点時の tie-break としていることを確認。
- positive term を平坦化して加点するため、OR branch の成立状況と加点対象が一致しない可能性を確認。
- 既存 baseline fixture は歴史的回帰基準として保持し、ランキング専用 fixture を別に設計する方針を決定。
- この時点では実装・重み変更・評価 fixture 追加は行っていない。次の作業は R01–R12 の具体的な token/text/expected constraints を定義し、Vaporetto の実 tokenization を用いた fixture に落とし込むこと。


### 2026-12-28

- src/standard-search.ts の score SQL を再確認。部分一致は 99.0 / uniqueTokenCount × matchedTokenCount であり、REAL 値を取り得ることを確認（2 token 中 1 token = 49.5、3 token 中 2 token = 66）。
- R01–R04 の一致状態と現行 score 算術を表にした。OCR substring と Japanese token sequence を独立に制御する前提を明記。
- R05 の OR branch 反例を具体化し、候補成立 branch と正の term 全体の加点がずれる行を定義。
- R06–R07 の AND / nested Boolean の候補・順位評価の分離を明記。
- R12 では 2-token term の partial 1/2 が 49.5 点であることから、15 個の弱い term の合計 742.5 点が単一 term の 700 点を上回り得る例を追加。これは現行式からの算術上の可能性であり、fixture で候補集合を実証する必要がある。
- JSON のみの fixture より、宣言的 scenario と native tokenizer を利用する builder の併用が適切と判断。既存 helper は一文書用のため、そのまま流用できるとはみなさない。
- この更新は設計文書のみ。ソース、fixture、テスト、ランキング仕様は変更していない。次は Worker integration test の index attachment / extension path を調べ、builder の責務と呼び出し経路を確定する。



- Worker integration 経路を test/ocr-search-api.test.ts と src/ocr-search.ts で確認。source DB と Japanese index を別々に構築し、OcrSearch が index を attach、Worker が tokenizer extension をロードする既存経路をランキング fixture でも使える。
- R08 phrase AST の現行 score を確認。phrase 候補では token phrase + all-token の300点が基本で、OCR substring も一致すれば700点。score builder は phrase / ordinary の区別を positive-term 抽出後に保持しない。
- ランキング fixture は既存の一文書 helper を拡張せず、複数 source row / Japanese FTS row を同期して作る専用 builder を用意する方向を記録。


- R09–R12 の期待条件を具体化。reviewed NULL の同点 class、ID tie-break、重複 term の Set による一度だけの加点、NOT term の除外、16-child OR による 742.5 対 700 の順位逆転を記録。
- R12 は parser の OR child 上限が16であることを src/query.ts で確認した上で設計。fixture setup 時に native tokenizer の2 unique token / term と term 間 token 非重複を検証し、条件を満たさない場合は明示的に失敗させる。

- R01–R12 の具体的な論理条件と数値例が揃ったため、次回手順を「fixture builder と public API integration test の実装」に更新。次の実装単位は R01–R05 とし、結果を確認してから残りのケースを追加する。


- R01–R04 の一致クラスを制御できる複数行 fixture builder を追加。native extension で query term を tokenization し、OCR source DB と Japanese FTS index を同期 ID で構築する。
- R01–R04 の public OcrSearch API integration test を追加。OCR substring / token phrase / all-token non-adjacent / partial-token の候補と順位を検証する。
- R05 の (A AND NOT X) OR B counterexample integration test を追加。成立しなかった A branch の term が現行 positive-term flattening により加点され、row 1 が B のみの row 2 より上位になることを期待値として記録。
- fixture builder は nullable reviewed schema を指定できるようにした。NULL を既定値 0 に潰さず、そのまま source / Japanese metadata に投入する。
- ソース変更ではなく test-only helper と tests。ランキング実装・重みは変更していない。ローカル test/build は未実行であり、利用者による検証が必要。
- R05 の A / X / B は固定文字列ではなく、複数の日本語 seed query から native tokenizer が返した token を候補にし、単独で再 tokenization しても同じ1 tokenになる異なる3語を動的に選ぶ。tokenizer の辞書変更で fixture が不成立なら setup assertion で明示的に失敗する。
### 次回再開時の手順

1. この文書と PR #18 の差分を確認し、今回追加した fixture builder と R01–R05 integration test の内容を再読する。
2. 利用者がローカルで `npm test` を実行し、R01–R05 の成否と既存回帰テストへの影響を確認する。こちらではローカル build / test を実行しない。
3. 失敗があれば実行結果とローカル native extension / Node 環境を基に原因を切り分け、テスト設計か fixture の誤りを修正する。
4. R01–R05 が通った後、R06–R12 の integration test を追加する。R12 は tokenizer の2 unique token / term・term間非重複の setup assertion を必須とする。
5. 候補集合 assertion と pairwise ranking assertion を分離し、score 数値を public API 契約にしない。
6. 期待順位と現行結果の差を記録し、ランキング方式の変更が必要かを判断する。結果を見ずに重みや仕様を変更しない。


### 2026-12-28 — GitHub Actions CI の初回失敗と修正

- PR #18 の head commit `a8ca913ece67089b82c9e2245566cf1cce7192f9` に対する GitHub Actions run #172（`pull_request`）を調査。
- CI workflow は `.github/workflows/ci.yml`、GitHub API 上の workflow state は `active`。PR イベントで CI は正常に起動しており、「Actions が無効」「workflow trigger が PR を拾わない」という問題ではなかった。
- Node.js 24.x / 26.x の両 matrix job で `npm ci`、sqlite-vaporetto v0.4.0 の install、native extension check は成功。
- 両 job とも `npm run typecheck` で同一の TypeScript エラーにより失敗し、`npm test`、build、package smoke test は未実行（skipped）。
  - `test/ocr-search-api.test.ts(154,14)`: destructured `termTokens` implicitly has type `any`。
  - `test/ocr-search-api.test.ts(213,14)`: destructured `termTokens` implicitly has type `any`。
  - `test/ocr-search-api.test.ts(213,26)`: destructured `tokenizeTerm` implicitly has type `any`。
- 原因: `createRankingEvaluationFixture` は JavaScript module（.mjs）であり、TypeScript test から import した `rows` callback の引数型が推論されず、destructuring parameter が implicit any になった。
- 修正: `test/ocr-search-api.test.ts` に `RankingFixtureRowsContext` を定義し、R01–R04 と R05 の callback parameter に明示的に適用する。型は `termTokens: Map<string, string[]>`、`tokenizeTerm: (term: string) => string[]`。
- この修正は test-only の型注釈であり、fixture の実行時挙動・ランキング実装・重み・期待順位は変更しない。
- この更新時点では修正後 CI の結果は未確認。push 後に GitHub Actions が新 head SHA で typecheck を通過するか確認し、typecheck が通って初めて test 実行結果を評価する。ローカル npm test はまだ依頼しない。

#### CI 調査の再開手順

1. PR #18 の最新 head SHA と workflow run を取得する。
2. 最新 run の Node.js 24.x / 26.x 両方で Typecheck が成功していることを確認する。
3. Typecheck 成功後、Regression and integration tests の結果を確認する。失敗時は該当 job log を読み、fixture/test の問題か既存回帰かを分離する。
4. CI の test が成功するまでは R01–R05 を「CI 未検証」とし、R06–R12 の追加および利用者のローカル検証依頼を保留する。
5. CI が通過した後に、利用者へローカル環境での確認を依頼する。


### 2026-12-28 — package smoke test の Markdown link failure

- 修正後 CI run #173 は両 Node.js matrix で Typecheck、Regression and integration tests、Build まで成功した。
- `npm test`: Node.js 24.x / 26.x ともに 90 passed、0 failed、0 skipped。
- 最終の package verification で、公開 README の相対リンク `./docs/ranking-evaluation-plan.md` が npm tarball 内に存在しないため失敗した。ランキングのテストや実装の失敗ではない。
- 原因: `package.json` の `files` allowlist は `docs/japanese-search.md` だけを公開し、ランキング評価計画はリポジトリ内の開発・検討ドキュメントとして tarball に含めていない。一方 README は npm tarball に含まれるため、その相対リンクは package 内で解決できなかった。
- 方針: 内部のランキング評価計画を npm package に追加せず、README のリンクを GitHub の `main` 上の絶対 URL に変更する。これは既存の regression baseline / test matrix の README リンクと同じ構成であり、npm package の内容・公開範囲を増やさない。
- この更新時点で README 修正後の CI は未実行。新しい run で package verification を含む全 job が成功するまで、CI 完了とは扱わない。
- R01–R05 は run #173 のテスト工程で両 Node.js matrix とも実行され、全体 90 passed / 0 failed / 0 skipped。package verification の失敗とは独立している。ただし PR 全体の CI は failure のまま。

#### 再開条件

1. README のリンク変更後に PR #18 の CI が再実行されることを確認する。
2. Node.js 24.x / 26.x の両方で Typecheck、全テスト、Build、package verification が成功することを確認する。
3. 全 CI 成功後に、利用者へローカル `npm test` の確認を依頼する。
4. その結果を確認してから R06–R12 に進む。


### 2026-12-28 — R01–R05 の CI / ローカル検証完了

- README の package link 修正後の GitHub Actions run #174（head: `b16552169ff7ebb2f06514f5aef0d4412ed996e6`）は success。
- Node.js 24.x / 26.x の両 matrix job で、native extension install / verification、Typecheck、Regression and integration tests、Build、Pack / install / package smoke test の全 step が success。
- 両 CI job の test step は R01–R05 を含む全 90 tests を実行し、pass。skip は 0。
- 利用者のローカル環境でも同一 head SHA にて `npm test` を実行し、90 passed、0 failed、0 skipped を確認した（2026-12-28 に利用者が実行結果を共有）。
- これにより R01–R05 の test-only fixture / public API integration test は CI と利用者ローカルの両方で確認済み。
- ランキング実装・score weights・production behavior は変更していない。
- 次工程は R06–R12 の fixture / integration test 追加。各ケースで candidate-set assertions と pairwise ranking assertions を分離し、実装変更は評価結果を見てから判断する。


### 2026-12-28 — R06–R11 integration test 追加（CI / local 未検証）

R01–R05 の CI と利用者ローカル検証完了を受け、test-only の追加として R06–R11 を test/ocr-search-api.test.ts に実装した。ranking production code / score weights は変更していない。

- **R06 AND 集約:** native tokenizer から2つの multi-token / disjoint term を選ぶ。強い A + 全 token B、両 term の非隣接 all-token、partial A + phrase B、B を欠く行を構成する。AND の候補集合と現行合算順位を別々に assertion する。tokenizer が条件を満たさない場合は setup failure。
- **R07 nested Boolean:** (A AND B) OR C を実 Worker 経由で評価。4つの候補 row を作り、候補集合を ID sort して [1,2,3,4] と確認したうえで、現行 term-sum / ID tie-break の順位 [4,1,3,2] を確認する。成立 branch の寄与をどう評価するかという仕様判断は保留。
- **R08 phrase AST:** phrase token が隣接・順序一致する row のみ候補となり、非隣接 row は候補外。OCR substring も一致する row が phrase-only row より上位になる現行 700 / 300 の関係を確認。
- **R09 reviewed tie-break:** nullable schema を使用。OCR text と token sequence が同一の reviewed=0, 1, NULL を比較し、NULL と 1 が同じ reviewed class となることを ID tie-break で確認。
- **R10 ID tie-break / pagination:** relevance と reviewed が同一の3 row を異なる ID で作り、offset page を連結した順序が [10,30,40] となることを確認。
- **R11 duplicate / NOT:** A AND A と単独 A の結果順が同じであり、重複 positive term が score term list で一度だけ扱われることを確認。A AND NOT X では X を持つ row が候補外となることを確認。

これらは現行挙動の characterization test であり、期待順位を望ましい最終仕様と確定したものではない。特に R06 / R07 は現行合算方式を観測するためのもので、代替方式の優劣は別途評価する。

**未検証:** GitHub Actions の新 head run と利用者ローカル npm test は未確認。ここでは pass と記載しない。次に最新 PR head の CI matrix（Node 24.x / 26.x）で typecheck / tests / build / package smoke を確認し、CI が全 pass した後に利用者ローカル検証を依頼する。

### R12 の設計再点検

R12 の算術例（15 個の partial 49.5 点 = 742.5 点が単一 700 点を超える）は score expression から導ける。しかし、現在の fixture builder は query term の実 tokenization を利用するため、次の両条件を同時に満たす16 term を動的に確保できるとはまだ証明されていない。

1. 各 term が2 unique tokenへ分割される。
2. 16 term 間で token が重複しない。

seed term の組み合わせだけで条件を満たすと仮定してはならない。無理に fixture を固定すると、tokenizer の実挙動を反映しないテストになる。R12 は現時点では未実装とし、native tokenizer による候補探索（候補語生成・検査・条件を満たす16 termの選定）を独立した設計タスクとして扱う。条件を満たす候補が得られない場合は、term 数上限や token overlap を含む別の評価方法を検討し、算術例そのものを実証済みと表現しない。

#### 次の再開手順（更新）

1. PR #18 の最新 head SHA と Actions run を取得し、Node.js 24.x / 26.x の全 step を確認する。
2. 失敗した場合は job log を確認し、fixture setup assumptions / TypeScript / actual ranking behavior を区別して修正する。
3. CI が全 pass した後、利用者が同じ head SHA で npm test を実行する。assistant は利用者のローカル npm コマンドを実行しない。
4. R06–R11 の CI / local 結果を本節に記録する。
5. R12 の native-tokenizer candidate discovery を設計し、実行可能な fixture 条件を証明する。
6. その後、現行方式と代替方式の評価結果を比較する。ランキング本体・weights は評価完了前に変更しない。


### 2026-12-28 — R06–R11 CI typecheck failure and correction

- GitHub Actions run #178 (head: `6526d97bfcaea6e271e720dd6420f3650fbe8bfa`) completed with failure on both Node.js 24.x and 26.x.
- Both jobs successfully installed and verified the pinned native extension. Both then failed at the Typecheck step, before the regression/integration test step; test, build, and package smoke steps were consequently skipped.
- Exact TypeScript diagnostic: `test/ocr-search-api.test.ts(436,8)` and `(436,11)`: `string | undefined` was not assignable to `string`. The R11 fixture assigned a dynamically filtered array's first two entries through destructuring. The preceding `assert.ok(candidates.length >= 2)` does not narrow indexed array elements under the active TypeScript settings.
- Correction: replace the destructuring assignment with explicit indexed assignments using non-null assertions after the length assertion (`a = candidates[0]!`, `x = candidates[1]!`). This preserves the runtime fixture selection and adds no ranking behavior change.
- Correction commit: `f995e7088961287343c4378336a6b4a6149dfdfe`.
- **Current status:** the correction has been pushed to the PR branch. CI for the corrected head has not yet been verified. Do not request local `npm test` until both Node.js matrix jobs pass typecheck, tests, build, and package smoke.


### 2026-12-28 — R06–R11 CI / local verification completed

- Corrected head SHA: `1669eea79f8b5773963d799cce04dbb8901aae4e`.
- GitHub Actions run #179: https://github.com/studioddtonline/OCR-SEARCH/actions/runs/52318816257 — overall success.
- Both Node.js 24.x and 26.x matrix jobs passed every step: locked dependency install, pinned native extension install and verification, Typecheck, regression/integration tests, package build, and pack/install/package smoke test.
- The user ran `npm test` locally at the same head SHA and reported: 96 passed, 0 failed, 0 cancelled, 0 skipped. R06–R11 all passed in that run.
- This completes CI and user-local verification for R06–R11. R01–R05 had already passed CI and local validation at the earlier baseline; the current full local suite includes those tests as well.
- The earlier run #178 failure was limited to a TypeScript indexed-array narrowing issue in the R11 test fixture. The correction did not alter fixture selection semantics or production ranking code.
- No production ranking implementation or score weights have been changed.

#### Next work

1. R06–R11 are closed as verified characterization tests.
2. Proceed with the deferred R12 tokenizer candidate-discovery investigation. Do not assume a suitable set of 16 disjoint two-token terms exists; prove feasibility using the actual native tokenizer or document an alternative evaluation method.
3. Keep the current OR-branch scoring mismatch as an explicit design question. R07 records current behavior; it does not endorse flattened positive-term scoring as the final ranking specification.
4. Do not change production ranking logic or weights until the evaluation evidence and intended semantics are reviewed.
## 4. R12 の tokenizer 実測による fixture feasibility 探索

### 4.1 探索条件の再確認

R12 の比較には、同一 OR query 内に16個の通常 term を置き、次の2行を成立させる必要がある。

- strong row: ある1 term の OCR substring + Japanese phrase + 全 token 一致（700点）。他の15 term は不一致。
- weak row: 残り15 term の各々で2 unique token 中1 tokenだけ一致（各49.5点、合計742.5点）。strong term は不一致。

したがって、fixture term set は少なくとも次を満たす必要がある。

1. 各 term の native Vaporetto tokenization が **ちょうど2 unique token**。
2. 16 term 間で token が一切重複しない。
3. その token 列を pre-tokenized FTS5 index に独立して配置できる。
4. 16 term を一つの OR AST に収められる（現行 parser の OR child 上限）。

文字列の見た目から2 token と推測してはいけない。Vaporetto の実出力を判定基準とする。

### 4.2 探索 utility

scripts/discover-r12-terms.mjs を追加した。この utility は候補語を1行1語の UTF-8 ファイルから読み、指定された native extension で vaporetto_split(?, ' ') を実行する。ちょうど2 unique token となった語だけを残し、token 集合が pairwise disjoint となる16語の組み合わせを決定的な深さ優先探索で探す。

実行例:

```sh
node scripts/discover-r12-terms.mjs \
  native/sqlite-vaporetto/libsqlite_vaporetto.so \
  /path/to/r12-candidate-terms.txt
```

候補ファイルには、検索候補として妥当な日本語語句を1行ずつ置く。空行と # で始まるコメント行は無視される。utility は次を JSON で出力する。

- 入力候補数
- 2 unique token 条件を満たした候補数
- 16語の disjoint set が発見できたか
- 発見した場合の term / token 対応
- 条件を満たさなかった候補と tokenization 結果

16語を発見できなければ exit code 1 とする。これは「日本語 tokenizer で実現不可能」という証明ではなく、与えた候補集合では発見できなかったことだけを意味する。候補集合を広げるか、tokenization の条件を再検討する必要がある。

### 4.3 現時点の状態と次の確認

- utility は追加済みだが、実際の native extension と候補語ファイルを使った実行結果はまだない。
- この実行環境には利用者のローカル native extension と候補語 corpus がないため、tokenizer feasibility の結果を推測で記録しない。
- 次の段階では、利用者環境で utility を実行し、JSON output を確認する。16語が見つかった場合は、その term/token 対応を使って R12 fixture を構築する。見つからなかった場合は候補語 corpus を拡張して再探索する。
- R12 の fixture が成立するまでは、742.5 > 700 という算術上の可能性を、実 tokenizer で再現済みの結果として扱わない。
- production ranking、score weight、Boolean branch semantics は変更しない。
### 4.4 実装レビューで見つかった問題

- 初版 utility の文字列エスケープに誤りがあり、改行分割・token 分割・JSON 出力末尾の改行が意図どおりでなかった。実行前のソースレビューで検出し、commit `4ed651004dbb0d6c8664f972724e3179154d0b30` で修正した。
- 修正後の utility はまだ native extension を使った実行確認を通していない。CI run #181 は後続 push によって cancelled となり、検証結果として扱わない。
- 利用者の OCR DB や個人データを提供する必要はない。R12 の目的は tokenizer の分割特性と score arithmetic を制御 fixture で調べることなので、公開語彙・合成語・既存テスト用語から作った候補リストで十分である。ローカル OCR corpus は候補語の現実性を高めたい場合の任意入力に限る。
- 次の改善では、個人データに依存しない候補語リストを用意し、CI 上で discovery utility を実行して native tokenizer の実測結果を得る。候補集合で16語が見つからなければ、その事実と eligible token set を記録し、語彙集合を増やす。
### 4.5 個人データ不要の候補生成と CI 実測

- `test/fixtures/r12-vocabulary.txt` に、一般的な日本語語彙を synthetic candidate atom として追加した。実 OCR 由来の語句は含めない。
- discovery utility に `--pairs` を追加した。この mode は vocabulary atom の全ての異なる組み合わせを連結し、生成された候補語を native tokenizer に通す。tokenization 結果がちょうど2 unique token の候補から、token-disjoint な16語を探索する。
- CI workflow に native extension の検証後、上記 corpus を使って utility を実行する step を追加した。16語が見つからない場合（exit 1）は探索結果をログに残して CI を継続し、utility / extension の実行エラー（exit 2）は CI failure とする。
- これにより、ローカル OCR DB やローカル由来の候補語ファイルを提供しなくても、CI の pinned native extension で R12 の tokenizer feasibility を測定できる。
- 初回 CI の出力で16語が見つからない場合は、一般語彙 atom を増やす。見つかった場合は選択された term/token の組み合わせを fixture に固定せず、既存 fixture builder で native tokenizer から再取得して R12 の Worker integration test を作る。

### 2026-12-30 — R12 native-tokenizer discovery succeeded; Worker integration test added

- CI run #52425556419 for head `bbff98c0085c65bc476b796035ca2339073498ea` completed successfully on Node.js 24.x and 26.x. Both jobs passed the native extension verification, R12 discovery, Typecheck, regression/integration tests, package build, and package smoke test.
- The discovery step used 74 synthetic vocabulary atoms and generated 2,701 concatenated pair candidates. The pinned native tokenizer produced 1,789 candidates with exactly two unique tokens and found 16 terms whose token sets are pairwise disjoint. This proves the R12 fixture precondition for the pinned CI tokenizer; no local OCR database or user data was needed.
- Added an R12 integration test to `test/ocr-search-api.test.ts`. It independently discovers 16 pairwise-disjoint two-token terms through the existing fixture builder's actual native tokenizer, then creates:
  - a strong row with one term's OCR substring, ordered adjacent Japanese tokens, and all tokens (current score class: 700);
  - a weak row matching exactly one token from each of the other 15 terms (15 × 49.5 = 742.5).
- The test asserts the complete candidate count and the resulting order `[2, 1]`, directly checking whether additive partial-term contributions outrank the single strong match. It does not expose internal scores through the public API and does not modify production ranking logic or weights.
- The test addition is commit `8ade70d28bec575a4ad68c80fcc02de4724fa9dd`. Its CI run and local execution have not yet been verified at the time of this entry. Do not mark R12 complete until the new head passes both Node.js CI matrix jobs; then request the user's local `npm test` result at the exact tested SHA.
- The successful discovery output included examples such as `猫湖` → [`猫`, `湖`] and `犬林` → [`犬`, `林`]. The test intentionally rediscovers terms rather than hard-coding the CI-selected list, so it validates the tokenizer shipped in each test environment.

### 2026-12-30 — R12 first integration-test CI failure and correction

- CI run #190 (`52669265548`) reached the Typecheck step on both Node.js 24.x and 26.x, after the native extension verification and R12 tokenizer discovery had succeeded.
- Typecheck failed because the new R12 test used `readFileSync` without importing it from `node:fs`. The resulting implicit-any diagnostics were downstream effects of the unresolved function name, not independent typing defects.
- Corrected the import in commit `e55176a6f2e2a700e50196555b3edf61911f78fd`. No production code or test assertions were changed in this correction.
- Run #190 is a failed run, not a stalled run. The next CI run must verify the corrected head; Typecheck, integration execution, package build, and package smoke test remain unverified for R12.


### 2026-12-30 — R12 CI / user-local verification completed

- Corrected PR head: `eea09df747409b2c07dc9e74cf015c8f4d27441b`.
- GitHub Actions run #192: https://github.com/studioddtonline/OCR-SEARCH/actions/runs/52672755238 — overall success on the corrected head. Node.js 24.x and 26.x both completed the full workflow successfully, including native extension verification, R12 tokenizer discovery, Typecheck, regression/integration tests, build, and package smoke test.
- The user pulled this exact head (`31f4cfa..eea09df`) and ran `npm test` locally. Result: 97 passed, 0 failed, 0 cancelled, 0 skipped. The new R12 Worker integration test passed in the local run.
- R12 now has both CI and user-local test verification. The test demonstrates that, under the current additive score, 15 partial-token contributions (15 × 49.5 = 742.5) can outrank one strong 700-point match. This is a characterization of current behavior, not an endorsement of the current weights or final ranking semantics.
- The prior run #190 Typecheck failure was limited to the missing `readFileSync` import; the correction was validated by run #192 and the user's local suite. No production ranking code or score weights were changed.
- R01–R12 test-only characterization coverage is now verified in CI and locally. Remaining work is specification review: decide how OR-branch scoring should behave, whether additive partial evidence is desirable, and what ranking policy should replace or retain the current behavior. Do not change production ranking logic or weights until those semantics are explicitly decided.


## 5. ランキング意味論の代替案比較（2026-12-30）

R01–R12 の characterization test が CI と利用者ローカルで通過したため、次は production score の重み調整ではなく、Boolean AST と ranking の意味論を先に決める。現行実装の問題は独立した二つの軸に分ける。

- **branch attribution:** 候補を成立させた Boolean branch と、加点された term が一致しているか。
- **evidence aggregation:** 同じ候補成立範囲内で、複数 term / token の証拠をどのように合成するか。

この二つを同時に変更すると、順位差の原因を特定できない。比較ではまず branch attribution を直し、その後に AND / OR の集約関数と各 evidence weight を評価する。

### 5.1 現行方式の問題を分離した例

#### OR の不成立 branch 由来の加点

AST:

    (A AND NOT X) OR B

| row | A | X | B | 候補成立 | 現行の加点対象 |
|---|---:|---:|---:|---|---|
| 1 | yes | yes | yes | B branch | A + B |
| 2 | no | no | yes | B branch | B |
| 3 | yes | no | yes | 両 branch | A + B |

row 1 と row 2 は同じ B branch だけで候補成立している。row 1 の A は X によって失敗した branch に属するため、その A の relevance evidence を加算する根拠はない。現行方式は AST を平坦化するため、この区別を失う。

#### OR の多数部分一致による順位逆転

R12 では、同一 OR query において strong row の一つの term が 700 点、weak row の15 term が各49.5点となり、weak row が742.5点で上回る。これは branch attribution とは別の aggregation 問題である。各 partial match がそれぞれ別の OR alternative に属するなら、単純合計が検索語数に応じて増えることを正当化できるかを決める必要がある。

### 5.2 比較する scoring model

#### Model A — 現行の平坦化合計（baseline）

- extractPositiveTerms(ast) で positive term を平坦化・重複除去する。
- 候補になった全 row に対し、各 positive term の score を加算する。
- 実装が単純で、複数 term の証拠を合計できる。
- ただし OR の不成立 branch 由来の加点を除外できず、OR child 数に比例した score inflation が起こり得る。
- R05 / R07 / R12 がこの方式の弱点を characterization する。

#### Model B — AST-aware branch scoring（第一比較候補）

score を AST の再帰評価として定義する。各 node は候補 predicate と score expression の両方を持ち、score はその node が成立したときだけ寄与する。

- **term:** その term の evidence score。
- **NOT:** 子 node の真偽だけを反転し、score は常に 0。NOT 配下の positive-looking term も加点しない。
- **AND:** 全 child が成立した場合に限り、成立した全 child score を合計する。
- **OR:** 成立した child の score の最大値を採用する。成立 child がなければ候補外。
- **duplicate term:** AST 上の重複 child は Boolean 条件として評価するが、同じ query 内の同一 evidence identity は AND branch を合成する際に一度だけ加点する。暫定 identity は `(match mode, exact term value)` とする。phrase と ordinary は別 identity。大文字小文字を含む value は完全一致で比較し、case-folding による deduplication は行わない。

例:

    (A AND NOT X) OR B

- row 1 は左 branch が不成立、右 branch B が成立するため score は B のみ。
- row 2 も B のみで score は同じ。完全同点なら reviewed / ID tie-break に進む。
- row 3 は左 branchと右 branchの両方が成立する。OR は max を採るため、A と B を無条件に合算せず、強い成立 branch の score を採る。

例:

    A AND (B OR C)

- A は必須なので A の score は加算される。
- B / C のうち成立した child の最大 score を加算する。
- したがって式は score(A) + max(score(B), score(C))（ただし各 predicate が成立している場合）となる。

利点:
- 候補成立の根拠と score attribution が一致する。
- R12 の OR では最大の一つの成立 alternative が支配し、OR child 数だけ partial evidence が積み上がる問題を抑制する。
- AND は全条件が必須なので、各必須条件の evidence を合算するという意味を維持できる。
- AST の括弧構造が ranking に反映される。

注意点:
- OR の max は「最も強い成立 alternative を代表スコアとする」という仕様判断であり、唯一の正解ではない。
- 複数の OR alternative が独立した有用情報を持つ場合、max はその追加情報を評価しない。
- 同一 row が複数 branch を満たすとき、max だけでは branch 数や網羅性を評価しない。これを加点するなら、上限付き bonus など別の仕様として検証する。
- SQL expression が AST 構造に比例して大きくなる。現在の MAX_QUERY_NODES=32 / MAX_QUERY_CHILDREN=16 の範囲で、bind parameter 数・SQL 長・prepared statement cache を評価する必要がある。

#### Model C — AST-aware capped sum（比較用）

Model B と同じ branch gating を行うが、OR は成立 child score の合計を一定上限で cap する。

- OR の複数成立 branch による追加 evidence をある程度認める。
- cap の値・単位・term 数依存性を新たに決める必要があり、現時点で自然な上限値は確認できていない。
- cap を導入すると新たな tuning parameter が増えるため、Model B より先に採用する理由はまだない。

このモデルは、Model B の max が実データで再現率や順位品質を損なう場合に比較する。現時点では実装候補の優先順位を Model B より上げない。

### 5.3 暫定推奨と未確定事項

**次に実装・比較する基準候補は Model B（AST-aware branch scoring）とする。** これは最終仕様の確定ではない。まず R05 / R07 / R12 の同一 fixture で Model A と Model B の順位差を測定し、候補集合が完全一致することを必須 assertion とする。

ただし Model B を実装する前に、次の意味論を別々に決める必要がある。

1. **OR aggregation:** max を採るか、cap 付き sum を採るか。第一比較は max。
2. **AND aggregation:** 全必須 child の score sum を基準とする。最弱 child（min）や幾何平均は、AND 条件の弱い項目を十分に評価できない可能性があるため、比較対象にする場合も根拠を要する。
3. **phrase term score:** phrase node は候補成立時に phrase evidence を持つ。OCR substring の一致を追加 evidence として加算するかは別問題であり、phrase AST が OCR score を受け取る現行挙動を無条件に踏襲しない。phrase の意味は「順序・隣接 token が必須」であり、OCR substring はその成立条件ではない。
4. **term identity / deduplication:** 暫定的に identity を `(match mode, exact term value)` とし、AND で成立 child の evidence map を結合するとき同一 identity を一度だけ加点する。OR は成立 child ごとに deduplicate 済み score を計算して最大 child を選ぶ。NOT は evidence を返さない。異なる OR alternative の evidence を合算しない。これは test-only 比較モデルの定義であり、production 仕様の承認ではない。
5. **reviewed tie-break:** 現行の reviewed IS NOT 0 DESC, id ASC を維持するか。現時点では relevance score の後段 tie-break として維持する baseline とする。

### 5.4 比較実験の順序

production ranking は変更せず、test-only / evaluation-only の score model を使う。

1. **R05:** 失敗 branch の A が score に混入しないことを確認。Model B では row 1 と row 2 が同じ B score になる。
2. **R07:** (A AND B) OR C の候補集合は従来どおり維持し、score は成立した branch score の max とする。現行順位 [4,1,3,2] との違いを記録する。
3. **R12:** OR の15 partial terms と1 strong term の比較で、Model B が最強の成立 alternative を採ることを確認する。期待される方向は strong row が上位となるが、これは「OR alternative は独立加算しない」という Model B の定義から導かれる。
4. **AND control:** R06 で全 child score の合計が維持されることを確認し、OR の max が AND に誤適用されないことを確認する。
5. **phrase control:** R08 において phrase match の候補条件と score evidence を独立して検証する。
6. **candidate-set invariance:** 全モデルで同じ AST / filters に対する候補集合が同一であることを確認する。score model が候補抽出 SQL を変えてはならない。
7. **determinism:** 同じ score / reviewed class では ID 昇順と pagination の安定性を維持する。

### 5.5 実装・評価時の制約

- 既存の R01–R12 は現行実装の characterization として保持する。新しい期待値で上書きしない。
- Model B の比較は別の evaluation-only helper / SQL expression として追加し、現行 production score と同じ query に対して並行計測できるようにする。
- 新モデルの candidate set が baseline と異なる場合は scoring comparison を中止し、AST predicate の変更として原因を調べる。
- 既存の公開 API は relevance score を返さないため、score の数値を public result contract に追加しない。テスト用の internal helper でのみ score components を観測する。
- まず synthetic fixtures で差を確認し、その後に利用者が管理するローカル OCR DB の anonymized aggregate evaluation を行う。実 OCR text や個人データは GitHub に保存しない。
- Model B の結果が妥当と判断されるまで production ranking、weights、API behavior は変更しない。

### 5.6 次の作業項目

- [ ] Model B の AST-aware score evaluator を production code から独立した test support として設計する。
- [ ] R05 / R07 / R12 fixture に対し Model A / Model B の score components と順位を比較する。
- [ ] R06 / R08 control cases で AND / phrase semantics を検証する。
- [x] test-only Model B に exact-value + match-mode identity の deduplication を追加し、重複 AST の比較ケースを追加する。
- [x] phrase-only score alternative（phrase match = 200 のみ）を追加し、OCR / all-token bonus を除いた順位差を比較する。
- [ ] ローカル専用 query case / qrels 入力形式を確定する（検索語・文書 ID は Git に含めない）。
- [ ] read-only source DB / Japanese index を使う evaluation runner の tokenization・snapshot 整合性・候補集合取得方式を設計し、合成 fixture で検証する。
- [ ] query class ごとに少数の代表 query を選び、利用者が relevance judgment を付ける。
- [ ] duplicate identity と phrase scoring の意味論を実データの匿名集計評価も含めてレビューし、production 仕様を確定する。
- [ ] 比較結果を記録し、Model B 採用可否を判断する。


### 2026-12-30 — Evaluation-only Model A / Model B comparison harness added (CI pending)

- Added test support module test/support/ranking-model-evaluator.mjs. It is independent of production ranking code and evaluates the fixture's controlled OCR text and Japanese token sequences.
- Model A mirrors the current flattened positive-term sum. Model B recursively applies AST semantics: AND sums scores only when all children match; OR takes the maximum score among satisfied children; NOT gates matching and contributes zero.
- Extended the existing R05, R06, R07, R08, and R12 Worker integration tests to compare Model A / Model B against the actual production candidate set and current result order.
- Intended characterization:
  - R05: row 1's A evidence from the failed left branch must not lift it above the B-only row under Model B.
  - R06: AND continues to sum evidence from all required children.
  - R07: Model A retains [4,1,3,2], while Model B is expected to produce [1,4,2,3] with the same four candidates.
  - R08: phrase candidate membership remains unchanged; Model B is expected to preserve the current pairwise phrase ordering.
  - R12: Model A retains [2,1], while Model B is expected to produce [1,2] with the same two candidates.
- These are expected outcomes from the evaluation helper, not verified CI results yet. The helper is deliberately test-only; production ranking code, weights, and API behavior remain unchanged.
- Review caveat: phrase evidence currently mirrors the existing term score (OCR substring + phrase + all-token evidence) when a phrase node matches. Whether OCR substring should contribute to a phrase node remains an explicit open semantic question; the comparison does not settle it.
- Duplicate-term scoring across nested branches is also not finalized. The first Model B evaluator does not yet claim a production-ready deduplication contract; no duplicate-term case is used to infer that decision.
- Next: inspect CI typecheck and test logs. If the harness passes, review the model outputs and add any missing controls before considering a production implementation. Do not treat a successful test-only model as approval to change production scoring.


### 2026-12-30 — Evaluation harness TypeScript declaration correction

- Actions run #198 (52772111890) reached Typecheck on Node.js 24.x and 26.x after native extension verification and R12 discovery succeeded.
- Typecheck failed because the new JavaScript evaluator module had no TypeScript declaration. Its return values were inferred as any, causing implicit-any errors in the new row callbacks.
- Added test/support/ranking-model-evaluator.d.mts with explicit AST, document, result, and function types. This is a test-only typing correction; evaluator behavior and production code are unchanged.
- Run #198 is a Typecheck failure, not a test failure. The corrected head requires a fresh full CI run; do not request local test execution until that run passes.


### 2026-12-30 — Evaluation harness runtime failure and correction

- Actions run #200 (52772319541) passed native extension verification, R12 discovery, and Typecheck on both Node.js 24.x and 26.x, then failed in the integration-test step.
- The five new Model B comparisons failed because the evaluator passed a term node object to a helper that expected a string. The failure was a test-helper implementation defect (term.toLowerCase is not a function), not a production search regression.
- Corrected termEvidence to accept the AST term node and read its value while retaining its match mode. No expected rankings, production code, or weights were changed.
- Run #200 is a test failure; the corrected head needs a fresh full CI run. Do not request local npm test until both matrix jobs pass.


### 2026-12-30 — Model A / Model B comparison harness CI passed

- Corrected head SHA: f0fb3fcbd32dbb951a7fafe9d6cb7d05252eff36.
- GitHub Actions run #202: https://github.com/studioddtonline/OCR-SEARCH/actions/runs/52772663085 — overall success on Node.js 24.x and 26.x.
- Both matrix jobs passed native extension verification, R12 tokenizer discovery, Typecheck, all 97 tests, package build, and package smoke test. Each matrix job reported 97 passed, 0 failed, 0 skipped.
- The new evaluator comparisons in R05, R06, R07, R08, and R12 passed on both Node.js versions. The test-only model produced the expected distinctions:
  - R05: failed-branch A evidence no longer boosts the row; Model B puts the B-only row at the same score class.
  - R06: AND continues to sum all required child evidence.
  - R07: Model A order [4,1,3,2]; Model B order [1,4,2,3]; candidate set unchanged.
  - R08: phrase candidate set and pairwise ordering preserved in this fixture.
  - R12: Model A order [2,1]; Model B order [1,2]; candidate set unchanged.
- The earlier failures are recorded above: missing TypeScript declaration for the evaluator, then passing a term node object to a string-based helper. Both were test harness defects and are corrected. No production source, weights, or public API were changed.
- **User-local validation completed:** the user checked out commit c3440f0d0d7822b4e703ef1d6aebe92296cda0db (docs-only descendant of the CI-tested code head) and ran `npm test`. Result: 97 passed, 0 failed, 0 cancelled, 0 skipped. The R05 / R06 / R07 / R08 / R12 model comparisons all passed locally. This validates the test-only harness on the user's environment; it does not approve a production ranking change.
- The user-local run is on c3440f0d0d7822b4e703ef1d6aebe92296cda0db, while CI run #202 tested code head f0fb3fcbd32dbb951a7fafe9d6cb7d05252eff36. The intervening commit only changed this document; the code tested by CI and locally is identical.
- A source review after the local run identified two semantic gaps that must be resolved before the evaluator can be treated as a complete Model B specification:
  1. **Duplicate-term handling:** the evaluator recursively sums every satisfied AND child and takes the maximum satisfied OR child, but it does not implement the deduplication statement in section 5.2. For example, `A AND A` currently doubles A's evidence in Model B, whereas the section says the same term evidence should not be counted twice within a branch. The identity key and deduplication scope must be defined and tested; do not silently assume Model B already satisfies the documented rule.
  2. **Phrase evidence:** `termEvidence` currently computes the same evidence components for phrase and ordinary terms. A phrase node is eligible only when the ordered adjacent token sequence matches, but its score can additionally include OCR substring (+400) and all-token (+100) evidence. This is a candidate model choice, not a settled phrase policy. A phrase-specific score should be compared separately before production implementation.
- No production source, weights, or public API were changed. The next work is to define and test duplicate-term identity/deduplication and phrase evidence independently, then revisit whether Model B remains the preferred specification.


### 5.7 Duplicate-term and phrase-score comparison (test-only; CI and local validation passed)

#### Duplicate evidence identity

The evaluation helper now treats an evidence identity as the pair of match mode and exact term value:

- ordinary term `A` and another ordinary term `A` share one identity;
- phrase term `A` and ordinary term `A` have different identities;
- `A` and `a` remain distinct identities, matching the existing exact-string deduplication behavior in the flattened baseline. Search matching may be case-insensitive, but this evaluation does not silently introduce case-folded deduplication.

Boolean truth is still evaluated at every AST node. Evidence is handled separately:

- a matching term contributes one evidence-map entry;
- NOT inverts the child's match result and contributes an empty evidence map;
- AND requires every child to match, then merges child evidence maps, retaining the first occurrence of each identity;
- OR selects the satisfied child with the highest deduplicated score. Ties retain the first AST child, which is score-neutral when the scores are equal; the existing final result tie-break remains ID order.

This makes `A AND A` score exactly like `A`, and makes both `A AND (A OR B)` and `(A OR B) AND A` avoid counting A twice when the selected OR child is A. If B has stronger evidence, its distinct identity can still contribute in the selected OR child. This is an evaluation policy, not yet a production contract.

#### Phrase scoring alternatives

Two AST-aware models are now compared:

- `ast-aware` retains the current composite evidence formula for a phrase node: OCR substring +400, adjacent ordered phrase +200, and all-token evidence +100 (or partial-token evidence where applicable). Phrase candidate eligibility still requires the adjacent ordered phrase.
- `ast-aware-phrase-only` gives a matching phrase node exactly +200. OCR substring and all-token/partial-token bonuses do not contribute to phrase-node score. Ordinary term scoring is unchanged.

A controlled fixture places two phrase candidates with identical adjacent token evidence, but only one also contains the OCR substring. The current composite model ranks the OCR-substring row first; phrase-only scoring makes them tie and falls through to ID order. Candidate membership is identical. This exposes the trade-off without deciding which policy is correct.

The comparison does not imply that OCR text is irrelevant to phrase search. It asks whether OCR substring evidence should affect ranking after the strict phrase candidate predicate has already established ordered token adjacency. A future decision may retain the composite score, use phrase-only evidence, or define another phrase-specific calibration, but it must be supported by retrieval-quality evidence.

#### New test coverage

Added `test/ranking-model-evaluator.test.ts` with four unit tests:

1. `A AND A` contributes the same score and one evidence item as `A`.
2. `A AND (A OR B)` and `(A OR B) AND A` deduplicate A across nested Boolean nodes.
3. Phrase-only scoring removes OCR/all-token bonuses, changes the controlled ranking as expected, and preserves the candidate set.
4. Phrase-only model selection does not change ordinary-term evidence.

The tests exercise only evaluation helpers. Production source, ranking weights, candidate SQL, and public API remain unchanged.

#### Validation completed for this comparison

- **GitHub Actions run #211** at `f14920adc395cb596c4fdc4c6926a9bcf754a881`: success on Node.js 24.x and 26.x. Both jobs passed native extension verification, R12 tokenizer discovery, Typecheck, regression/integration tests, package build, and package install/smoke test.
- **User-local validation** at the same head: `npm test` completed with 101 passed, 0 failed, 0 cancelled, 0 skipped. This includes the four new duplicate-evidence and phrase-only tests.
- Run #210 failed Typecheck on both Node.js versions because the declaration for `rankEvaluationRows` omitted `ast-aware-phrase-only`. The declaration union was corrected for both exported evaluator functions; run #211 then passed. This was a test-helper type declaration defect, not a production issue.
- The comparison harness is now validated in CI and locally. The semantic choices remain provisional: duplicate identity is exact `(match mode, term value)`, and phrase-only scoring remains an alternative model rather than an approved production policy.

### 5.8 ローカル実データ評価プロトコル（設計案）

#### 目的と評価単位

synthetic fixture は AST の意味論・候補集合不変性・スコア計算の正しさを検証する。一方、実データでは「上位に出る文書が検索意図に合うか」を確認する必要がある。両者を混同しない。

実データ評価の単位は **query case** とする。各 case はローカル専用の検索 AST、適用 filter、評価対象の候補集合、利用者による relevance judgment を持つ。query text と文書識別子はローカルに留め、GitHub には保存しない。

最初の実験はランキングモデルの比較に限定する。candidate extraction、検索 AST、filter、対象 DB snapshot は全モデルで同一とし、候補集合が一致しない場合はその case の順位比較を無効にする。

#### ローカル専用入力

評価用入力はリポジトリ外のローカルファイルとして管理する。リポジトリ内に置く場合でも .gitignore 対象の専用ディレクトリを使い、誤 commit を防ぐ。入力形式は実装前に次の論理フィールドを満たすものとする。

- caseId: Q01 などの匿名識別子。検索語やファイル名を含めない。
- query: OCR-SEARCH が受け付ける文字列または structured AST。
- filters: label / reviewed 等、検索に実際に適用する filter。未指定と明示的 false を区別する。
- judgments: 利用者が実際に確認した文書に対する relevance grade。初期案は 0（非関連）/ 1（部分的に関連）/ 2（明確に関連）の3段階。
- judgmentScope: どの候補を確認したかを明示する。未確認候補を grade 0 と扱ってはならない。

検索語の選定は、単語数・phrase 使用・AND/OR/NOT の構成・部分一致が発生する可能性などの query class を偏りなく含める。検索語の内容自体は公開記録に残さず、公開時は query class と件数だけを示す。最初から検索履歴全体を自動収集せず、少数の代表 query を利用者が選び、意図を説明できるものに限定する。

#### Judgment 手順

1. 利用者が query case を選び、現在の production ranking の上位候補を通常の検索 UI で確認する。
2. 結果を見てから順位モデルを比較するのではなく、各文書の内容を確認し、query に対する relevance grade を付ける。順位による先入観を減らすため、可能なら ID / file name ではなくランダム化した一時的なローカル表示番号で判断する。
3. judgment は一度に全候補を確認できない場合がある。確認範囲と未確認範囲を区別し、未確認を非関連と見なさない。
4. judgment を確定した後に Model A / Model B / phrase-only の順位を比較する。判断を後から変えた場合は理由を記録する。

#### 比較指標

候補集合が一致した case について、以下を分けて算出する。

- Candidate count: 共通候補数。モデル間で異なれば順位指標を算出しない。
- Top-K overlap: 各モデルの上位 K 件の集合一致率。順位品質そのものではなく、モデル変更の影響範囲を示す。
- Pairwise inversions / Kendall tau-b: 共通候補内の順位変動を測る。完全同点・tie-break を考慮し、同順位を単純な誤りとして扱わない。
- Precision@K: judgment 済み候補のうち grade 1 以上の割合。ただし top K 全件が judgment 済みの場合のみ確定値として扱う。
- nDCG@K: grade 0/1/2 の段階評価を使う。top K と比較対象範囲が judgment 済みの場合に限り算出し、未確認候補を grade 0 に置換しない。
- Reviewed / ID tie-break: relevance score が同じ候補の最終順序を別途検査する。reviewed の値を relevance judgment に混ぜない。

初期評価では全 query をまとめた単一平均だけで判断しない。query class ごとの結果、case ごとの順位差、上位に新規浮上・下降した judgment 済み文書を確認する。少数 query の平均値は統計的な一般化を保証しない。

#### 実装時のデータ境界・安全要件

ローカル評価 runner を実装する場合、以下を必須要件とする。

- source DB と Japanese index は read-only で開き、既存ファイルを書き換えない。
- index metadata の schema version、source record count、source max ID を検査し、source DB と index の不整合を検出する。検査不能または不一致なら実行を中止する。
- OCR 本文、file path、file name、検索語、文書 ID、snippet、token sequence、judgment ごとの識別情報を stdout / stderr / report に出さない。
- 通常出力は case 数、候補数、集計指標、実行環境・index metadata の非識別情報に限定する。エラー時も SQL bind 値や OCR 内容を出力しない。
- 生の順位表・qrels・case 入力はローカルにのみ保存する。共有する report は case ID をさらに一般化した aggregate とし、少数グループから個別文書が推測されないよう件数を確認する。
- 外部送信・自動アップロード・telemetry は実装しない。
- baseline と candidate の比較は同一 DB snapshot / index snapshot / query AST / filter / candidate set で行う。異なる snapshot の数値を直接比較しない。
- production search の候補 predicate と各 model の ranking implementation を分離する。ranking model の違いが candidate extraction に混入した場合は実験を無効とする。

#### 実装前に確定すべきこと

1. 最初に評価する query case 数と query class の構成。
2. relevance grade 0/1/2 の運用定義。特に grade 1 と grade 2 の境界。
3. judgment 対象を top 20 / top 50 / 全候補のどこまでにするか。全候補が大きい場合は top-K の完全 judgment と、残りの未確認を分離する。
4. phrase-only を適用する対象を phrase AST のみとする現行比較定義でよいか。
5. 実データの token sequence を再生成する方式とコスト。Japanese index の japanese_documents.ocr_text と source DB の snapshot 整合性を確認したうえで、pinned native extension による再 tokenization または既存 index の token 列取得方式を決める。contentless FTS5 の row content が通常の SELECT で復元できるとは仮定しない。

このプロトコルは評価手順の設計案であり、ランキング仕様・重み・production implementation の変更を承認するものではない。

### 2027-01-01 — CI #212 and local-corpus evaluation protocol

- GitHub Actions run #212 (`53102819748`) passed on Node.js 24.x and 26.x for documentation head `99eae04d6e58640e0ef40d4041512a8247de03e2`. Both jobs completed native extension verification, R12 discovery, Typecheck, regression/integration tests, package build, and package install/smoke test.
- Added section 5.8 to define a local-only corpus evaluation protocol. It separates synthetic semantic tests from human relevance judgments on real OCR records.
- The proposed protocol uses query cases with explicit AST/filter, a declared judgment scope, and 0/1/2 relevance grades. Unjudged records must remain unjudged, not be treated as irrelevant.
- Candidate-set invariance is a hard precondition. Candidate count, top-K overlap, rank correlation / pairwise inversions, and judged Precision@K / nDCG@K are reported separately.
- The runner's safety boundary is explicit: read-only DB/index access; snapshot consistency checks; no OCR text, paths, filenames, query strings, IDs, snippets, token sequences, or per-document judgments in logs/reports; no telemetry or automatic upload.
- No runner or production code was added in this step. The index uses a contentless FTS5 table, so its token sequence cannot be assumed to be recoverable by ordinary content reads. The implementation must choose and validate a local tokenization strategy before real-corpus scoring.
- Next implementation work is to finalize the local input format and design a read-only evaluation runner, first validated against synthetic fixtures. No production ranking change is authorized by this protocol.
#### Evaluation runner の実装境界（具体化）

実装時は query predicate を evaluator 内で再実装せず、production と同じ query parser / compiler を利用する。

1. source DB を read-only で開き、pinned sqlite-vaporetto extension を connection にロードする。Japanese index も read-only URI で attach する。
2. japanese_search_meta の schema version / record count / max ID を確認する。さらに source_images と japanese_documents を source_id で照合し、行の欠落・余剰、および file_path / file_name / reviewed / ocr_text の不一致を検出する。metadata が一致するだけで snapshot 一致と見なさない。
3. parseSearchQuery で AST を検証し、全 unique term value を vaporetto_split で token 化する。空 token の phrase term は production と同じく candidate predicate が false になることを確認する。
4. compileQuery(ast, japaneseMatches) の SQL を使って candidate IDs を一度だけ確定する。label / reviewed filter と production と同じ NULL OCR exclusion を適用する。全 model はこの candidate ID 集合を共有する。
5. AST 内の各 unique term identity（ordinary / phrase と exact value）について、compileQuery(termNode, japaneseMatches) を使って row ID membership を取得する。evaluator の Boolean truth はこの membership を使い、OCR substring や token overlap から candidate predicate を推測しない。これにより trigram / short-term / phrase の SQL semantics と evaluator の branch gating を一致させる。
6. 候補 row の OCR text をローカルメモリ上だけで読み、pinned extension で vaporetto_split して row token sequence を再構成する。index build script と同じ searchable-token filter を使う。source/index の完全照合を先に済ませるため、古い index の OCR text を誤って使わない。
7. 同一 candidate rows / AST / term membership / row tokens に対し flattened / ast-aware / ast-aware-phrase-only の score を計算する。Model A の正の term value deduplication は production の extractPositiveTerms と同じ exact value semantics とする。
8. 順位は score DESC、reviewed IS NOT 0 DESC、id ASC とする。reviewed を score に加算しない。各 model の candidate IDs は同一であることを必ず assertion する。

この方式は FTS5 contentless table から row token sequence を読み戻すことに依存しない。row token sequence は一致確認済み source OCR text からローカルで再生成する。query term membership は production compiler の SQL predicate を使うため、evaluator 内で trigram matching の近似を実装しない。

#### Runner のテスト要件

- temp source DB / Japanese index を使い、既存 ranking fixture と real Vaporetto extension で end-to-end に実行する。
- ordinary short term、ordinary long term、phrase、NOT、nested AND/OR、NULL OCR、reviewed NULL/0/nonzero を含める。
- production search の candidate IDs と runner の candidate IDs が完全一致することを検証する。
- Model A の score / order が production search の order と一致することを検証する。reviewed tie-break を含める。
- Model B / phrase-only は同じ candidate set を維持し、スコア・順位だけを変えることを検証する。
- index mismatch、missing index、wrong schema version、extension load failure は fail-closed とし、標準検索だけで続行しない。
- stdout / stderr の capture test で query、OCR、path、filename、ID、snippet、token が漏れないことを検証する。
- report serializer の unit test で per-document field が出力されないことを検証する。

これらの要件を満たすまで、実データ評価を開始しない。