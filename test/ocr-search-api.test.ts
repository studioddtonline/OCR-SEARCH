import type { SearchExecutionOptions, SearchOptions, SearchRequest, SearchResult } from "../src/index.js";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { createStandardSearchFixture } from "./support/standard-search-fixture.mjs";
import { createJapaneseSearchFixtureIndex } from "./support/japanese-search-fixture.mjs";
import { createRankingEvaluationFixture } from "./support/ranking-evaluation-fixture.mjs";
import { rankEvaluationRows } from "./support/ranking-model-evaluator.mjs";
type RankingFixtureRowsContext = {
  termTokens: Map<string, string[]>;
  tokenizeTerm: (term: string) => string[];
};

import { OcrSearch } from "../src/ocr-search.js";
import { OcrSearchError, SearchUnavailableError } from "../src/errors.js";
import { isReviewed } from "../src/reviewed.js";

test("isReviewed follows the shared nullable reviewed contract", () => {
  assert.equal(isReviewed(0), false);
  assert.equal(isReviewed(1), true);
  assert.equal(isReviewed(-1), true);
  assert.equal(isReviewed(null), true);
  assert.equal(isReviewed(undefined), true);
});

test("OcrSearch.close does not close the caller-owned source database", async () => {
  const database = createStandardSearchFixture("short-literal-substring");
  const search = new OcrSearch({ database });
  try {
    const result = await search.search({ query: "川", limit: 10 });
    assert.equal(result.returned, result.results.length);
    assert.equal(result.results[0]?.label, "Book A");
    assert.equal(result.results[0]?.fileName, "002.webp");
    assert.equal("file_path" in (result.results[0] ?? {}), false);
    search.close();
    assert.doesNotThrow(() => database.prepare("SELECT 1").get());
    await assert.rejects(search.search({ query: "東京" }), /closed/);
  } finally {
    search.close();
    database.close();
  }
});

const extensionPath = resolve(process.env.SQLITE_VAPORETTO_EXTENSION ?? "native/sqlite-vaporetto/libsqlite_vaporetto.so");
test("one AST term matches the Japanese FTS index and returns the live source row", {
  skip: !existsSync(extensionPath),
}, async () => {
  const directory = mkdtempSync(join(tmpdir(), "ocr-search-unified-japanese-"));
  const indexPath = join(directory, "japanese.sqlite");
  const fixture = createJapaneseSearchFixtureIndex(indexPath, extensionPath);
  const database = createStandardSearchFixture("keyset-pagination");
  // Deliberately do not put the Japanese query in the live OCR text. A hit can
  // therefore only come from the optional Japanese FTS index.
  const insert = database.prepare(
    "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run(7, "テスト書籍", "001.webp", fixture.query, 0);
  insert.run(8, "テスト書籍", "002.webp", "forbidden", 1);
  insert.run(9, "テスト書籍", "003.webp", "standard-only phrase", 1);
  insert.run(10, "テスト書籍", "004.webp", "partial-token-only", 1);
  insert.run(11, "テスト書籍", "005.webp", "non-adjacent-token-only", 1);
  insert.run(12, "テスト書籍", "006.webp", fixture.query, 1);
  database.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");
  const indexDb = new DatabaseSync(indexPath);
  try {
    const insertDocument = indexDb.prepare(
      "INSERT INTO japanese_documents (source_id, file_path, file_name, reviewed, ocr_text) VALUES (?, ?, ?, ?, ?)",
    );
    const insertJapanese = indexDb.prepare("INSERT INTO japanese_fts(rowid, search_text) VALUES (?, ?)");
    insertDocument.run(8, "テスト書籍", "002.webp", 1, "index-only Japanese document");
    insertJapanese.run(8, fixture.queryTokens.join(" "));
    insertDocument.run(10, "テスト書籍", "004.webp", 1, "partial-token-only");
    insertJapanese.run(10, fixture.queryTokens[0]!);
    insertDocument.run(11, "テスト書籍", "005.webp", 1, "non-adjacent-token-only");
    insertJapanese.run(11, [...fixture.queryTokens].reverse().join(" "));
    insertDocument.run(12, "テスト書籍", "006.webp", 1, fixture.query);
    insertJapanese.run(12, fixture.queryTokens.join(" "));
    assert.ok(fixture.queryTokens.length > 1, "fixture query must tokenize into multiple terms");
  } finally {
    indexDb.close();
  }
  const search = new OcrSearch({
    database,
    japanese: { indexPath, extensionPath, busyTimeoutMs: 500 },
  });
  try {
    assert.equal(search.japaneseEnabled, true);
    await search.ready();
    assert.equal(search.getJapaneseStatus()?.state, "ready");
    const result = await search.search({
      query: { type: "term", value: fixture.query },
      label: "テスト書籍",
      limit: 10,
    });
    assert.equal(result.returned, 5);
    // Exact OCR text ranks above token-only matches. Within exact matches,
    // reviewed rows rank above unreviewed rows.
    assert.deepEqual(result.results.map(row => row.id), [12, 7, 8, 11, 10]);
    assert.equal(result.results.some(row => row.id === 10), true);
    assert.equal(result.results[0]?.label, "テスト書籍");
    assert.equal(result.results[0]?.fileName, "006.webp");
    assert.equal(result.results[0]?.reviewed, 1);
    assert.equal("score" in (result.results[0] ?? {}), false);

    // Boolean operators combine both sources in one AST. The Japanese term
    // under NOT is tokenized too, so row 9 is excluded by the index match.
    const andNot = await search.search({
      query: {
        type: "and",
        nodes: [
          { type: "term", value: fixture.query },
          { type: "not", node: { type: "term", value: "forbidden" } },
        ],
      },
      limit: 10,
    });
    assert.deepEqual(andNot.results.map(row => row.id), [12, 7, 11, 10]);

    const mixedOr = await search.search({
      query: {
        type: "or",
        nodes: [
          { type: "term", value: fixture.query },
          { type: "term", value: "standard-only phrase" },
        ],
      },
      limit: 10,
    });
    assert.deepEqual(mixedOr.results.map(row => row.id), [12, 7, 9, 8, 11, 10]);

    const notJapanese = await search.search({
      query: {
        type: "and",
        nodes: [
          { type: "term", value: "standard-only phrase" },
          { type: "not", node: { type: "term", value: fixture.query } },
        ],
      },
      limit: 10,
    });
    assert.deepEqual(notJapanese.results.map(row => row.id), [9]);
  } finally {
    search.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});


test("ranking evaluation fixture isolates OCR substring and Japanese token match classes", {
  skip: !existsSync(extensionPath),
}, async () => {
  const query = "東京特許許可局";
  const fixture = createRankingEvaluationFixture({
    extensionPath,
    terms: [query],
    rows: ({ termTokens }: RankingFixtureRowsContext) => {
      const tokens = termTokens.get(query)!;
      const uniqueTokens = [...new Set(tokens)];
      assert.ok(uniqueTokens.length > 1, "ranking query must have multiple unique Vaporetto tokens");
      assert.equal(uniqueTokens.length, tokens.length, "ranking query tokens must be unique for this controlled fixture");
      const separated = uniqueTokens.flatMap(token => [token, "rankfixturefiller"]);
      return [
        { id: 1, ocrText: "OCR exact: " + query, japaneseTokens: tokens },
        { id: 2, ocrText: "OCR exact: " + query, japaneseTokens: separated },
        { id: 3, ocrText: "No OCR substring match", japaneseTokens: tokens },
        { id: 4, ocrText: "No OCR substring match", japaneseTokens: separated },
        { id: 5, ocrText: "No OCR substring match", japaneseTokens: [uniqueTokens[0]!] },
        { id: 6, ocrText: "Unrelated OCR", japaneseTokens: ["rankfixtureunrelated"] },
      ];
    },
  });
  const search = new OcrSearch({
    database: fixture.database,
    japanese: {
      indexPath: fixture.indexPath,
      extensionPath: fixture.extensionPath,
      busyTimeoutMs: 500,
      required: true,
    },
  });
  try {
    await search.ready();
    const result = await search.search({
      query: { type: "term", value: query },
      limit: 10,
      includeTotalCount: true,
    });
    // The score classes are 700 (OCR + phrase + all tokens), 500 (OCR +
    // all tokens), 300 (phrase + all tokens), 100 (all tokens), then a
    // fractional partial-token score. Scores are intentionally not exposed.
    assert.deepEqual(result.results.map(row => row.id), [1, 2, 3, 4, 5]);
    assert.equal(result.totalCount, 5);
    assert.equal(result.returned, 5);
    assert.equal(result.results.some(row => row.id === 6), false);
    assert.equal("score" in (result.results[0] ?? {}), false);
  } finally {
    search.close();
    fixture.close();
  }
});

test("ranking evaluation exposes positive-term scoring from an unsuccessful OR branch", {
  skip: !existsSync(extensionPath),
}, async () => {
  const seedTerms = [
    "東京特許許可局",
    "機動警察パトレイバー",
    "攻殻機動隊",
    "押井守健在",
  ];
  let branchTerms: string[] = [];
  const fixture = createRankingEvaluationFixture({
    extensionPath,
    terms: seedTerms,
    rows: ({ termTokens, tokenizeTerm }: RankingFixtureRowsContext) => {
      const candidates = [...new Set(seedTerms.flatMap(term => termTokens.get(term)!))];
      branchTerms = candidates.filter(token => {
        const standalone = tokenizeTerm(token);
        return standalone.length === 1 && standalone[0] === token;
      }).slice(0, 3);
      assert.equal(branchTerms.length, 3, "fixture needs three distinct standalone Vaporetto tokens");
      const [a, x, b] = branchTerms;
      return [
        // A AND NOT X is false, but B makes this row a candidate.
        { id: 1, ocrText: "Boolean branch fixture", japaneseTokens: [a!, x!, b!] },
        // This row qualifies through B only and has no A token.
        { id: 2, ocrText: "Boolean branch fixture", japaneseTokens: [b!] },
        // This row qualifies through both the left and right branches.
        { id: 3, ocrText: "Boolean branch fixture", japaneseTokens: [a!, b!] },
      ];
    },
  });
  const a = branchTerms[0]!;
  const x = branchTerms[1]!;
  const b = branchTerms[2]!;
  const search = new OcrSearch({
    database: fixture.database,
    japanese: {
      indexPath: fixture.indexPath,
      extensionPath: fixture.extensionPath,
      busyTimeoutMs: 500,
      required: true,
    },
  });
  try {
    await search.ready();
    const result = await search.search({
      query: {
        type: "or",
        nodes: [
          {
            type: "and",
            nodes: [
              { type: "term", value: a },
              { type: "not", node: { type: "term", value: x } },
            ],
          },
          { type: "term", value: b },
        ],
      },
      limit: 10,
    });
    // Rows 1 and 3 receive the same current relevance contribution: A and B
    // are both flattened into positive terms, even though A's branch fails
    // for row 1. ID is the subsequent deterministic tie-break.
    assert.deepEqual(result.results.map(row => row.id), [1, 3, 2]);
    const ast = { type: "or" as const, nodes: [
      { type: "and" as const, nodes: [
        { type: "term" as const, value: a },
        { type: "not" as const, node: { type: "term" as const, value: x } },
      ] },
      { type: "term" as const, value: b },
    ] };
    const modelTokens = new Map(fixture.termTokens);
    for (const token of [a, x, b]) modelTokens.set(token, [token]);
    const modelB = rankEvaluationRows("ast-aware", ast, fixture.rows, modelTokens);
    assert.deepEqual(modelB.map(row => row.id), [1, 2, 3]);
    assert.equal(modelB[0]!.score, modelB[1]!.score,
      "A from the failed branch must not increase row 1 above the B-only row");
  } finally {
    search.close();
    fixture.close();
  }
});


test("R06 AND ranking sums per-term evidence while preserving the full candidate set", {
  skip: !existsSync(extensionPath),
}, async () => {
  const seeds = ["東京特許許可局", "機動警察パトレイバー", "攻殻機動隊", "押井守健在"];
  let a = ""; let b = "";
  const fixture = createRankingEvaluationFixture({
    extensionPath, terms: seeds,
    rows: ({ termTokens }: RankingFixtureRowsContext) => {
      const pairs = seeds.flatMap((left, i) => seeds.slice(i + 1).map(right => ({
        left, right, lt: [...new Set(termTokens.get(left)!)], rt: [...new Set(termTokens.get(right)!)]
      })));
      const pair = pairs.find(p => p.lt.length > 1 && p.rt.length > 1 && p.lt.every(t => !p.rt.includes(t)));
      assert.ok(pair, "R06 requires two multi-token terms with disjoint token sets");
      a = pair.left; b = pair.right;
      const at = pair.lt; const bt = pair.rt;
      const separated = (tokens: string[]) => tokens.flatMap(token => [token, "rankfixturefiller"]);
      return [
        { id: 1, ocrText: "strong " + a, japaneseTokens: [...at, ...bt] },
        { id: 2, ocrText: "no OCR exact match", japaneseTokens: [...separated(at), ...separated(bt)] },
        { id: 3, ocrText: "no OCR exact match", japaneseTokens: [at[0]!, ...bt] },
        { id: 4, ocrText: "strong " + a, japaneseTokens: [...at] },
      ];
    },
  });
  const search = new OcrSearch({ database: fixture.database, japanese: {
    indexPath: fixture.indexPath, extensionPath: fixture.extensionPath, busyTimeoutMs: 500, required: true,
  }});
  try {
    await search.ready();
    const result = await search.search({ query: { type: "and", nodes: [
      { type: "term", value: a }, { type: "term", value: b },
    ]}, limit: 10 });
    assert.deepEqual(result.results.map(row => row.id), [1, 3, 2]);
    assert.equal(result.results.some(row => row.id === 4), false);
    assert.equal(result.returned, 3);
    const ast = { type: "and" as const, nodes: [
      { type: "term" as const, value: a }, { type: "term" as const, value: b },
    ] };
    const modelB = rankEvaluationRows("ast-aware", ast, fixture.rows, fixture.termTokens);
    assert.deepEqual(modelB.map(row => row.id), [1, 3, 2]);
    assert.deepEqual(modelB.map(row => row.id).sort(), result.results.map(row => row.id).sort(),
      "AST-aware scoring must preserve the candidate set");
  } finally { search.close(); fixture.close(); }
});

test("R07 nested Boolean AST preserves candidate semantics independently of flattened scoring", {
  skip: !existsSync(extensionPath),
}, async () => {
  const seeds = ["東京特許許可局", "機動警察パトレイバー", "攻殻機動隊", "押井守健在"];
  let terms: string[] = [];
  const fixture = createRankingEvaluationFixture({
    extensionPath, terms: seeds,
    rows: ({ termTokens, tokenizeTerm }: RankingFixtureRowsContext) => {
      const tokens = [...new Set(seeds.flatMap(term => termTokens.get(term)!))]
        .filter(token => { const parts = tokenizeTerm(token); return parts.length === 1 && parts[0] === token; });
      terms = tokens.slice(0, 3);
      assert.equal(terms.length, 3, "R07 needs three distinct standalone tokens");
      const [a, b, c] = terms;
      return [
        { id: 1, ocrText: "nested fixture", japaneseTokens: [a!, b!] },
        { id: 2, ocrText: "nested fixture", japaneseTokens: [c!] },
        { id: 3, ocrText: "nested fixture", japaneseTokens: [a!, c!] },
        { id: 4, ocrText: "nested fixture", japaneseTokens: [a!, b!, c!] },
      ];
    },
  });
  const [a, b, c] = terms;
  const search = new OcrSearch({ database: fixture.database, japanese: {
    indexPath: fixture.indexPath, extensionPath: fixture.extensionPath, busyTimeoutMs: 500, required: true,
  }});
  try {
    await search.ready();
    const result = await search.search({ query: { type: "or", nodes: [
      { type: "and", nodes: [{ type: "term", value: a! }, { type: "term", value: b! }] },
      { type: "term", value: c! },
    ]}, limit: 10 });
    assert.deepEqual([...result.results.map(row => row.id)].sort((x,y) => x-y), [1,2,3,4]);
    assert.deepEqual(result.results.map(row => row.id), [4,1,3,2]);
    const ast = { type: "or" as const, nodes: [
      { type: "and" as const, nodes: [
        { type: "term" as const, value: a! }, { type: "term" as const, value: b! },
      ] },
      { type: "term" as const, value: c! },
    ] };
    const modelTokens = new Map(fixture.termTokens);
    for (const token of [a!, b!, c!]) modelTokens.set(token, [token]);
    const modelA = rankEvaluationRows("flattened", ast, fixture.rows, modelTokens);
    const modelB = rankEvaluationRows("ast-aware", ast, fixture.rows, modelTokens);
    assert.deepEqual(modelA.map(row => row.id), [4,1,3,2]);
    assert.deepEqual(modelB.map(row => row.id), [1,4,2,3]);
    assert.deepEqual(modelB.map(row => row.id).sort(), result.results.map(row => row.id).sort(),
      "AST-aware scoring must preserve the candidate set");
  } finally { search.close(); fixture.close(); }
});

test("R08 phrase AST requires adjacent ordered tokens and uses its current phrase score", {
  skip: !existsSync(extensionPath),
}, async () => {
  const query = "東京特許許可局";
  const fixture = createRankingEvaluationFixture({
    extensionPath, terms: [query],
    rows: ({ termTokens }: RankingFixtureRowsContext) => {
      const tokens = [...new Set(termTokens.get(query)!)];
      assert.ok(tokens.length > 1, "R08 requires multiple unique phrase tokens");
      return [
        { id: 1, ocrText: "phrase absent", japaneseTokens: tokens },
        { id: 2, ocrText: "OCR " + query, japaneseTokens: tokens },
        { id: 3, ocrText: "phrase absent", japaneseTokens: tokens.flatMap(t => [t, "rankfixturefiller"]) },
      ];
    },
  });
  const search = new OcrSearch({ database: fixture.database, japanese: {
    indexPath: fixture.indexPath, extensionPath: fixture.extensionPath, busyTimeoutMs: 500, required: true,
  }});
  try {
    await search.ready();
    const result = await search.search({ query: { type: "term", value: query, match: "phrase" }, limit: 10 });
    assert.deepEqual(result.results.map(row => row.id), [2,1]);
    assert.equal(result.returned, 2);
    const ast = { type: "term" as const, value: query, match: "phrase" as const };
    const modelB = rankEvaluationRows("ast-aware", ast, fixture.rows, fixture.termTokens);
    assert.deepEqual(modelB.map(row => row.id), [2,1]);
    assert.equal(modelB.length, result.returned, "phrase scoring must retain the phrase candidate set");
  } finally { search.close(); fixture.close(); }
});

test("R09 reviewed and NULL reviewed rows share the reviewed tie-break class", {
  skip: !existsSync(extensionPath),
}, async () => {
  const query = "東京特許許可局";
  const fixture = createRankingEvaluationFixture({
    extensionPath, terms: [query], schemaFile: "ocr-search-schema-nullable-reviewed.sql",
    rows: ({ termTokens }: RankingFixtureRowsContext) => [
      { id: 30, ocrText: query, japaneseTokens: termTokens.get(query)!, reviewed: 0 },
      { id: 20, ocrText: query, japaneseTokens: termTokens.get(query)!, reviewed: 1 },
      { id: 10, ocrText: query, japaneseTokens: termTokens.get(query)!, reviewed: null },
    ],
  });
  const search = new OcrSearch({ database: fixture.database, japanese: {
    indexPath: fixture.indexPath, extensionPath: fixture.extensionPath, busyTimeoutMs: 500, required: true,
  }});
  try {
    await search.ready();
    const result = await search.search({ query, limit: 10 });
    assert.deepEqual(result.results.map(row => row.id), [10,20,30]);
  } finally { search.close(); fixture.close(); }
});

test("R10 identical relevance and reviewed state use stable ID order across offset pages", {
  skip: !existsSync(extensionPath),
}, async () => {
  const query = "東京特許許可局";
  const fixture = createRankingEvaluationFixture({
    extensionPath, terms: [query],
    rows: ({ termTokens }: RankingFixtureRowsContext) => [
      { id: 40, ocrText: query, japaneseTokens: termTokens.get(query)!, reviewed: 1 },
      { id: 10, ocrText: query, japaneseTokens: termTokens.get(query)!, reviewed: 1 },
      { id: 30, ocrText: query, japaneseTokens: termTokens.get(query)!, reviewed: 1 },
    ],
  });
  const search = new OcrSearch({ database: fixture.database, japanese: {
    indexPath: fixture.indexPath, extensionPath: fixture.extensionPath, busyTimeoutMs: 500, required: true,
  }});
  try {
    await search.ready();
    const first = await search.search({ query, limit: 2 });
    const second = await search.search({ query, limit: 2, offset: 2 });
    assert.deepEqual(first.results.map(row => row.id), [10,30]);
    assert.deepEqual(second.results.map(row => row.id), [40]);
    assert.deepEqual([...first.results, ...second.results].map(row => row.id), [10,30,40]);
  } finally { search.close(); fixture.close(); }
});

test("R11 duplicate positive terms are scored once and NOT terms remain exclusion-only", {
  skip: !existsSync(extensionPath),
}, async () => {
  const seeds = ["東京特許許可局", "機動警察パトレイバー", "攻殻機動隊", "押井守健在"];
  let a = ""; let x = "";
  const fixture = createRankingEvaluationFixture({
    extensionPath, terms: seeds,
    rows: ({ termTokens, tokenizeTerm }: RankingFixtureRowsContext) => {
      const candidates = [...new Set(seeds.flatMap(term => termTokens.get(term)!))]
        .filter(token => { const parts = tokenizeTerm(token); return parts.length === 1 && parts[0] === token; });
      assert.ok(candidates.length >= 2, "R11 needs two standalone tokens");
      a = candidates[0]!;
      x = candidates[1]!;
      return [
        { id: 1, ocrText: "duplicate fixture", japaneseTokens: [a] },
        { id: 2, ocrText: "excluded fixture", japaneseTokens: [a, x] },
        { id: 3, ocrText: "duplicate fixture", japaneseTokens: [a] },
      ];
    },
  });
  const search = new OcrSearch({ database: fixture.database, japanese: {
    indexPath: fixture.indexPath, extensionPath: fixture.extensionPath, busyTimeoutMs: 500, required: true,
  }});
  try {
    await search.ready();
    const single = await search.search({ query: { type: "term", value: a }, limit: 10 });
    const duplicate = await search.search({ query: { type: "and", nodes: [
      { type: "term", value: a }, { type: "term", value: a },
    ]}, limit: 10 });
    const negative = await search.search({ query: { type: "and", nodes: [
      { type: "term", value: a }, { type: "not", node: { type: "term", value: x } },
    ]}, limit: 10 });
    assert.deepEqual(duplicate.results.map(row => row.id), single.results.map(row => row.id));
    assert.deepEqual(negative.results.map(row => row.id), [1,3]);
    assert.equal(negative.results.some(row => row.id === 2), false);
  } finally { search.close(); fixture.close(); }
});



test("R12 fifteen partial terms can outrank one strong term under the current additive score", {
  skip: !existsSync(extensionPath),
}, async () => {
  const vocabulary = readFileSync(resolve("test/fixtures/r12-vocabulary.txt"), "utf8")
    .split(/\r?\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith("#"));
  const candidates = vocabulary.flatMap((left, i) =>
    vocabulary.slice(i + 1).map(right => left + right));
  let selectedTerms: string[] = [];
  const fixture = createRankingEvaluationFixture({
    extensionPath,
    terms: candidates,
    rows: ({ termTokens }: RankingFixtureRowsContext) => {
      const eligible = candidates
        .map(term => ({ term, tokens: [...new Set(termTokens.get(term)!)] }))
        .filter(item => item.tokens.length === 2);
      const selected: Array<{ term: string; tokens: string[] }> = [];
      const used = new Set<string>();
      function find(start: number): boolean {
        if (selected.length === 16) return true;
        for (let i = start; i < eligible.length; i++) {
          const item = eligible[i]!;
          if (item.tokens.some(token => used.has(token))) continue;
          selected.push(item);
          for (const token of item.tokens) used.add(token);
          if (find(i + 1)) return true;
          selected.pop();
          for (const token of item.tokens) used.delete(token);
        }
        return false;
      }
      assert.equal(find(0), true, "R12 requires 16 pairwise-disjoint two-token terms");
      selectedTerms = selected.map(item => item.term);
      const strongTokens = [...new Set(termTokens.get(selectedTerms[0]!)!)];
      const partialTokens = selected.slice(1).map(item => item.tokens[0]!);
      return [
        // One term earns 400 OCR + 200 phrase + 100 all-token points.
        { id: 1, ocrText: "strong match " + selectedTerms[0], japaneseTokens: strongTokens },
        // Each of 15 terms matches exactly one of its two unique tokens:
        // 15 * 49.5 = 742.5, exceeding the strong row's 700.
        { id: 2, ocrText: "partial matches only", japaneseTokens: partialTokens },
      ];
    },
  });
  const search = new OcrSearch({ database: fixture.database, japanese: {
    indexPath: fixture.indexPath, extensionPath: fixture.extensionPath, busyTimeoutMs: 500, required: true,
  }});
  try {
    await search.ready();
    const result = await search.search({
      query: { type: "or", nodes: selectedTerms.map(value => ({ type: "term" as const, value })) },
      limit: 10,
      includeTotalCount: true,
    });
    assert.deepEqual(result.results.map(row => row.id), [2, 1]);
    assert.equal(result.totalCount, 2);
    assert.equal(result.returned, 2);
    const ast = { type: "or" as const, nodes: selectedTerms.map(value => ({ type: "term" as const, value })) };
    const modelA = rankEvaluationRows("flattened", ast, fixture.rows, fixture.termTokens);
    const modelB = rankEvaluationRows("ast-aware", ast, fixture.rows, fixture.termTokens);
    assert.deepEqual(modelA.map(row => row.id), [2,1]);
    assert.deepEqual(modelB.map(row => row.id), [1,2],
      "OR max aggregation must prevent 15 partial alternatives from outranking the strong alternative");
    assert.deepEqual(modelB.map(row => row.id).sort(), result.results.map(row => row.id).sort(),
      "AST-aware scoring must preserve the candidate set");
  } finally { search.close(); fixture.close(); }
});

test("Japanese index is optional and standard search remains available when it is disabled", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    assert.equal(search.japaneseEnabled, false);
    assert.equal(search.getJapaneseStatus(), null);
    await assert.rejects(search.ready(), SearchUnavailableError);
    const result = await search.search({ query: "sample", limit: 10 });
    assert.equal(result.returned, result.results.length);
  } finally {
    search.close();
    database.close();
  }
});

test("required Japanese mode rejects missing index and extension during construction", () => {
  const database = createStandardSearchFixture("keyset-pagination");
  try {
    assert.throws(
      () => new OcrSearch({
        database,
        japanese: {
          indexPath: "/path/that/does/not/exist/japanese.sqlite",
          extensionPath: "/path/that/does/not/exist/libsqlite_vaporetto.so",
          busyTimeoutMs: 500,
          required: true,
        },
      }),
      SearchUnavailableError,
    );
  } finally {
    database.close();
  }
});

test("required Japanese mode never falls back after Worker startup failure", async () => {
  const directory = mkdtempSync(join(tmpdir(), "ocr-search-required-japanese-"));
  const indexPath = join(directory, "japanese.sqlite");
  const extensionPath = join(directory, "invalid-extension.so");
  const indexDb = new DatabaseSync(indexPath);
  indexDb.exec(`
    CREATE TABLE japanese_search_meta (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      schema_version INTEGER NOT NULL,
      tokenizer TEXT NOT NULL,
      indexed_at TEXT NOT NULL,
      source_record_count INTEGER NOT NULL,
      source_max_id INTEGER NOT NULL
    );
    INSERT INTO japanese_search_meta VALUES (1, 2, 'vaporetto-pretokenized-unicode61', '2026-01-01T00:00:00.000Z', 1, 1);
    CREATE TABLE japanese_documents (
      source_id INTEGER PRIMARY KEY, file_path TEXT, file_name TEXT, reviewed INTEGER, ocr_text TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE japanese_fts USING fts5(search_text, content='', tokenize='unicode61');
  `);
  indexDb.close();
  writeFileSync(extensionPath, "not a native SQLite extension");
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({
    database,
    japanese: { indexPath, extensionPath, busyTimeoutMs: 500, required: true },
  });
  try {
    await assert.rejects(search.ready(), SearchUnavailableError);
    assert.deepEqual(search.getJapaneseStatus(), {
      state: "unavailable",
      code: "JAPANESE_WORKER_STARTUP_FAILED",
      retryable: false,
    });
    // "sample" is present in the standard fixture. The diagnostics must show
    // the failed required-Japanese path rather than misreporting standard-only.
    await assert.rejects(
      search.search({ query: "sample", limit: 10 }, undefined, {
        diagnostics: { level: "summary", requestId: "required-worker-failure" },
      }),
      error => {
        assert.ok(error instanceof OcrSearchError);
        assert.ok(
          error instanceof SearchUnavailableError ||
          error.code === "SEARCH_WORKER_FAILED",
        );
        assert.equal(error.diagnostics?.outcome, "error");
        assert.equal(error.diagnostics?.mode, "unknown");
        assert.equal(error.diagnostics?.stages.tokenize.outcome, "error");
        return true;
      },
    );
  } finally {
    search.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unavailable optional Japanese files fall back to standard search", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({
    database,
    japanese: {
      indexPath: "/path/that/does/not/exist/japanese.sqlite",
      extensionPath: "/path/that/does/not/exist/libsqlite_vaporetto.so",
      busyTimeoutMs: 500,
    },
  });
  try {
    assert.equal(search.japaneseEnabled, false);
    assert.deepEqual(search.getJapaneseStatus(), {
      state: "unavailable",
      code: "JAPANESE_INDEX_INITIALIZATION_FAILED",
      retryable: false,
    });
    const result = await search.search({ query: "sample", limit: 10 });
    assert.equal(result.returned, result.results.length);
  } finally {
    search.close();
    database.close();
  }
});

test("root API exposes one search request/result contract and shared errors", async () => {
  const api = await import("../src/index.js");
  assert.equal(typeof api.createOcrSearch, "function");
  assert.equal(typeof api.extractPhraseTerms, "function");
  assert.equal(typeof api.OcrSearchError, "function");
  assert.equal("compileQuery" in api, false);
  assert.equal("StandardSearchRepository" in api, false);
  assert.equal("JapaneseSearchInput" in api, false);
  assert.equal("JapaneseSearchResult" in api, false);
});

test("package root exports the unified search types", () => {
  const request: SearchRequest = { query: "東京" };
  const options: SearchOptions = { database: createStandardSearchFixture("keyset-pagination") };
  const result: SearchResult = { results: [], returned: 0, offset: 0, limit: 10, hasMore: false, nextAfterId: null };
  assert.equal(request.query, "東京");
  assert.ok(options.database);
  options.database.close();
  assert.equal(result.returned, 0);
  const execution: SearchExecutionOptions = { diagnostics: { level: "detail", requestId: "type-check-1" } };
  assert.equal(execution.diagnostics?.level, "detail");
});


test("diagnostics are opt-in and do not change search result semantics", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    const ordinary = await search.search({ query: "sample", limit: 10 });
    assert.equal("diagnostics" in ordinary, false);
    const traced = await search.search({ query: "sample", limit: 10 }, undefined, {
      diagnostics: { level: "summary", requestId: "semantics-1" },
    });
    const { diagnostics, ...plain } = traced;
    assert.deepEqual(plain, ordinary);
    assert.equal(diagnostics?.requestId, "semantics-1");
    assert.equal(diagnostics?.outcome, "success");
    assert.equal(diagnostics?.mode, "standard-only");
    assert.equal(diagnostics?.stages.parse.outcome, "success");
    assert.equal(diagnostics?.stages.tokenize.outcome, "skipped");
    assert.equal(diagnostics?.counts.returned, ordinary.returned);
  } finally {
    search.close();
    database.close();
  }
});

test("concurrent diagnostics remain isolated by request", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    const [left, right] = await Promise.all([
      search.search({ query: "alpha", label: "private-label-a", limit: 5 }, undefined, {
        diagnostics: { level: "detail", requestId: "concurrent-A" },
      }),
      search.search({ query: "beta", limit: 7 }, undefined, {
        diagnostics: { level: "detail", requestId: "concurrent-B" },
      }),
    ]);
    assert.equal(left.diagnostics?.requestId, "concurrent-A");
    assert.equal(right.diagnostics?.requestId, "concurrent-B");
    assert.equal(left.diagnostics?.counts.returned, left.returned);
    assert.equal(right.diagnostics?.counts.returned, right.returned);
    assert.match(left.diagnostics?.detail?.sqlTemplate ?? "", /si\.file_path = \?/);
    assert.doesNotMatch(right.diagnostics?.detail?.sqlTemplate ?? "", /si\.file_path = \?/);
  } finally {
    search.close();
    database.close();
  }
});

test("summary and detail diagnostics redact search values, OCR text, and bind values", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  const secretQuery = "unique-private-search-term";
  const secretLabel = "private-local-path-label";
  try {
    const summary = await search.search({ query: secretQuery, label: secretLabel }, undefined, {
      diagnostics: { level: "summary", requestId: "redaction-summary" },
    });
    const detail = await search.search({ query: secretQuery, label: secretLabel }, undefined, {
      diagnostics: { level: "detail", requestId: "redaction-detail" },
    });
    const summaryJson = JSON.stringify(summary.diagnostics);
    const detailJson = JSON.stringify(detail.diagnostics);
    for (const secret of [secretQuery, secretLabel, "OCR", "snippet"]) {
      assert.equal(summaryJson.includes(secret), false);
      assert.equal(detailJson.includes(secret), false);
    }
    assert.equal(summary.diagnostics?.detail, undefined);
    assert.ok(detail.diagnostics?.detail?.sqlTemplate?.includes("?"));
    assert.ok(detail.diagnostics?.detail?.bindParameters?.length);
    assert.equal(detailJson.includes(secretQuery), false);
    assert.equal(detailJson.includes(secretLabel), false);
    assert.equal(detail.diagnostics?.detail?.bindParameters?.some(parameter => "value" in parameter), false);
  } finally {
    search.close();
    database.close();
  }
});

test("diagnostics on errors preserve the original error type and code", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    await assert.rejects(
      search.search({ query: "" }, undefined, {
        diagnostics: { level: "summary", requestId: "error-preservation" },
      }),
      error => {
        assert.ok(error instanceof OcrSearchError);
        assert.equal(error.code, "SEARCH_QUERY_VALIDATION");
        assert.equal(error.retryable, false);
        assert.equal(error.diagnostics?.requestId, "error-preservation");
        assert.equal(error.diagnostics?.outcome, "error");
        assert.equal(error.diagnostics?.stages.parse.outcome, "error");
        return true;
      },
    );
  } finally {
    search.close();
    database.close();
  }
});

test("phrase-required Japanese failure is reported without standard-only misclassification", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    await assert.rejects(
      search.search({ query: { type: "term", value: "猫 犬", match: "phrase" } }, undefined, {
        diagnostics: { level: "summary", requestId: "required-japanese-failure" },
      }),
      error => {
        assert.ok(error instanceof OcrSearchError);
        assert.equal(error.code, "SEARCH_UNAVAILABLE");
        assert.equal(error.diagnostics?.outcome, "error");
        assert.equal(error.diagnostics?.mode, "unknown");
        assert.equal(error.diagnostics?.stages.tokenize.outcome, "error");
        return true;
      },
    );
  } finally {
    search.close();
    database.close();
  }
});


test("diagnostics attachment failure never replaces the original error", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  const original = Object.freeze(new Error("original failure"));
  try {
    const internals = search as unknown as { standard: { search: (...args: any[]) => Promise<never> } };
    internals.standard.search = async () => { throw original; };
    await assert.rejects(
      search.search({ query: "sample" }, undefined, {
        diagnostics: { level: "summary", requestId: "frozen-error" },
      }),
      error => error === original,
    );
  } finally {
    search.close();
    database.close();
  }
});

test("diagnostics request IDs reject empty, oversized, and non-visible identifiers", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    for (const requestId of ["", "bad id", "line\nbreak", "x".repeat(129)]) {
      await assert.rejects(
        search.search({ query: "sample" }, undefined, {
          diagnostics: { level: "summary", requestId },
        }),
        TypeError,
      );
    }
  } finally {
    search.close();
    database.close();
  }
});


test("diagnostics count each Boolean AST node exactly once", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    const result = await search.search({
      query: {
        type: "and",
        nodes: [
          { type: "term", value: "sample" },
          {
            type: "or",
            nodes: [
              { type: "term", value: "alpha" },
              { type: "not", node: { type: "term", value: "beta" } },
            ],
          },
        ],
      },
      limit: 10,
    }, undefined, {
      diagnostics: { level: "summary", requestId: "ast-node-counts" },
    });
    assert.equal(result.diagnostics?.counts.astNodes, 6);
    assert.equal(result.diagnostics?.counts.terms, 3);
    assert.equal(result.diagnostics?.counts.phraseTerms, 0);
  } finally {
    search.close();
    database.close();
  }
});
