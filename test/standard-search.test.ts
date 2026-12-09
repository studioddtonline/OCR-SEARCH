import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { StandardSearchRepository } from "../src/standard-search.js";
import {
  SearchCancelledError,
  SearchQueryError,
  SearchQueryValidationError,
} from "../src/index.js";

interface FixtureRow {
  id: number;
  label: string;
  fileName: string;
  text: string;
  reviewed: number | null;
}
interface FixtureQuery {
  query: unknown;
  label?: string;
  reviewed?: boolean;
  limit?: number;
  offset?: number;
  afterId?: number;
  snippetLength?: number;
  expectedIds: number[];
  nextAfterId?: number | null;
  snippetMustContain?: string;
  snippetMustNotEqual?: string;
}
interface FixtureCase {
  id: string;
  rows: FixtureRow[];
  queries: FixtureQuery[];
  schemaFile?: string;
}
const root = resolve(import.meta.dirname, "..");
const baseline = JSON.parse(
  readFileSync(
    resolve(root, "test/fixtures/standard-search-baseline.json"),
    "utf8",
  ),
) as { cases: FixtureCase[] };

function createDb(scenario: FixtureCase): DatabaseSync {
  const schemaName = scenario.schemaFile ?? "ocr-search-schema.sql";
  const schema = readFileSync(
    resolve(root, "test/fixtures", schemaName),
    "utf8",
  );
  const db = new DatabaseSync(":memory:");
  db.exec(schema);
  const insert = db.prepare(
    "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
  );
  for (const row of scenario.rows)
    insert.run(row.id, row.label, row.fileName, row.text, row.reviewed);
  if (scenario.rows.length)
    db.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");
  return db;
}

for (const scenario of baseline.cases) {
  test(`standard search baseline: ${scenario.id}`, async () => {
    const db = createDb(scenario);
    try {
      for (const query of scenario.queries) {
        const repository = new StandardSearchRepository(db, {
          defaultLimit: 20,
          maxLimit: 50,
          snippetLength: query.snippetLength ?? 160,
        });
        const result = await repository.search({
          query: query.query,
          ...(query.label !== undefined ? { label: query.label } : {}),
          ...(query.reviewed !== undefined ? { reviewed: query.reviewed } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
          ...(query.offset !== undefined ? { offset: query.offset } : {}),
          ...(query.afterId !== undefined ? { afterId: query.afterId } : {}),
        });
        assert.deepEqual(
          result.results.map((row) => row.id),
          query.expectedIds,
        );
        if (Object.hasOwn(query, "nextAfterId"))
          assert.equal(result.nextAfterId, query.nextAfterId);
        if (query.snippetMustContain)
          assert.ok(
            result.results[0]?.snippet.includes(query.snippetMustContain),
          );
        if (query.snippetMustNotEqual)
          assert.notEqual(
            result.results[0]?.snippet,
            query.snippetMustNotEqual,
          );
        repository.close();
      }
      if (scenario.id === "surrogate-pair-boundaries") {
        const repository = new StandardSearchRepository(db, {
          snippetLength: 160,
        });
        assert.ok(
          (
            await repository.search({ query: "a", limit: 5 })
          ).results[0]?.snippet.includes("𠮷"),
        );
        repository.close();
      }
    } finally {
      // The package must not close the caller-owned DatabaseSync.
      assert.equal(db.prepare("SELECT 1 AS ok").get()?.ok, 1);
      db.close();
    }
  });
}

test("standard search package boundary applies defaults and validates pagination", async () => {
  const scenario = baseline.cases.find(
    (item) => item.id === "keyset-pagination",
  )!;
  const db = createDb(scenario);
  const repository = new StandardSearchRepository(db);
  try {
    const defaults = await repository.search({ query: "sample" });
    assert.equal(defaults.limit, 20);
    assert.equal(defaults.offset, 0);
    const constrained = new StandardSearchRepository(db, { maxLimit: 10 });
    assert.equal((await constrained.search({ query: "sample" })).limit, 10);
    constrained.close();
    assert.throws(
      () =>
        new StandardSearchRepository(db, { defaultLimit: 20, maxLimit: 10 }),
      SearchQueryValidationError,
    );
    assert.throws(
      () => new StandardSearchRepository(db, { snippetLength: 39 }),
      SearchQueryValidationError,
    );
    assert.throws(
      () => new StandardSearchRepository(db, { snippetLength: 1001 }),
      SearchQueryValidationError,
    );
    for (const request of [
      { query: "sample", limit: 0 },
      { query: "sample", limit: -1 },
      { query: "sample", limit: 1.5 },
      { query: "sample", limit: 51 },
      { query: "sample", offset: -1 },
      { query: "sample", offset: 1.5 },
      { query: "sample", offset: 1_000_001 },
      { query: "sample", afterId: 0 },
      { query: "sample", afterId: Number.MAX_SAFE_INTEGER + 1 },
      { query: "sample", afterId: 1, offset: 1 },
    ]) {
      await assert.rejects(
        repository.search(request),
        SearchQueryValidationError,
      );
    }
    assert.equal(
      (await repository.search({ query: "sample", afterId: 1, offset: 0 }))
        .returned,
      2,
    );
  } finally {
    repository.close();
    db.close();
  }
});

test("standard search checks AbortSignal before running the synchronous query", async () => {
  const scenario = baseline.cases.find(
    (item) => item.id === "keyset-pagination",
  )!;
  const db = createDb(scenario);
  const repository = new StandardSearchRepository(db);
  const controller = new AbortController();
  controller.abort();
  try {
    await assert.rejects(
      repository.search({ query: "sample" }, controller.signal),
      SearchCancelledError,
    );
  } finally {
    repository.close();
    db.close();
  }
});

test("standard search excludes NULL OCR text from negative branches", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(
    readFileSync(resolve(root, "test/fixtures/ocr-search-schema.sql"), "utf8"),
  );
  const insert = db.prepare(
    "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run(1, "Book", "001.webp", "alpha appears here", 0);
  insert.run(2, "Book", "002.webp", null, 0);
  insert.run(3, "Book", "003.webp", "beta appears here", 0);
  db.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");
  const repository = new StandardSearchRepository(db);
  try {
    const result = await repository.search({
      query: {
        type: "or",
        nodes: [
          { type: "term", value: "alpha" },
          { type: "not", node: { type: "term", value: "beta" } },
        ],
      },
    });
    assert.deepEqual(
      result.results.map((row) => row.id),
      [1],
    );
  } finally {
    repository.close();
    db.close();
  }
});

test("standard search retries without Japanese index only when fallback is allowed", async () => {
  const scenario = baseline.cases.find(
    (item) => item.id === "keyset-pagination",
  )!;
  const db = createDb(scenario);
  const repository = new StandardSearchRepository(db);
  const japaneseMatches = new Map([["sample", ["sample"]]]);
  try {
    // The query references an unattached Japanese index. Optional mode may
    // retry the same AST against the standard index.
    const fallback = await repository.search(
      { query: "sample", includeTotalCount: true },
      undefined,
      japaneseMatches,
    );
    assert.ok(fallback.returned > 0);
    assert.ok(fallback.totalCount !== undefined && fallback.totalCount > 0);

    // Required mode must preserve the SQL failure instead of hiding it with
    // a standard-only retry.
    await assert.rejects(
      repository.search(
        { query: "sample" },
        undefined,
        japaneseMatches,
        undefined,
        false,
      ),
      SearchQueryError,
    );
  } finally {
    repository.close();
    db.close();
  }
});

test("phrase search does not retry without the Japanese index after SQL failure", async () => {
  const scenario = baseline.cases.find(
    (item) => item.id === "keyset-pagination",
  )!;
  const db = createDb(scenario);
  const repository = new StandardSearchRepository(db);

  try {
    await assert.rejects(
      repository.search(
        {
          query: { type: "term", value: "猫 犬", match: "phrase" },
        },
        undefined,
        new Map([["猫 犬", ["猫", "犬"]]]),
        undefined,
        false,
      ),
      SearchQueryError,
    );
  } finally {
    repository.close();
    db.close();
  }
});


test("relevance ranking prefers exact matches, then reviewed rows, with stable offset pages", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(resolve(root, "test/fixtures/ocr-search-schema-nullable-reviewed.sql"), "utf8"));
  const insert = db.prepare(
    "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run(1, "Book", "001.webp", "押井守健在", 0);
  insert.run(2, "Book", "002.webp", "押井守健在", 1);
  insert.run(3, "Book", "003.webp", "押井守健在", null);
  insert.run(4, "Book", "004.webp", "押井守", 1);
  db.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");
  const repository = new StandardSearchRepository(db);
  try {
    const first = await repository.search({ query: "押井守健在", limit: 1, offset: 0 });
    const second = await repository.search({ query: "押井守健在", limit: 1, offset: 1 });
    const third = await repository.search({ query: "押井守健在", limit: 1, offset: 2 });
    assert.deepEqual(first.results.map(row => row.id), [2]);
    assert.deepEqual(second.results.map(row => row.id), [3]);
    assert.deepEqual(third.results.map(row => row.id), [1]);
    assert.equal(first.hasMore, true);
    assert.equal(second.hasMore, true);
    assert.equal(third.hasMore, false);
    assert.equal(first.nextAfterId, 2);
    assert.equal(second.nextAfterId, 3);
    assert.equal(third.nextAfterId, null);
  } finally {
    repository.close();
    db.close();
  }
});


test("Japanese ordinary terms include partial-token candidates below stronger matches", async () => {
  const db = new DatabaseSync(":memory:");
  db.exec(readFileSync(resolve(root, "test/fixtures/ocr-search-schema.sql"), "utf8"));
  const insert = db.prepare(
    "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
  );
  insert.run(1, "Book", "001.webp", "押井守健在", 0);
  insert.run(2, "Book", "002.webp", "押井守、健在", 0);
  insert.run(3, "Book", "003.webp", "押井守の別記事で健在", 0);
  insert.run(4, "Book", "004.webp", "押井守について", 1);
  insert.run(5, "Book", "005.webp", "健在と記されている", 1);
  insert.run(6, "Book", "006.webp", "無関係な文章", 1);
  db.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");
  db.exec("ATTACH DATABASE ':memory:' AS ocr_search_japanese");
  db.exec("CREATE VIRTUAL TABLE ocr_search_japanese.japanese_fts USING fts5(tokens, tokenize='unicode61')");
  const insertTokens = db.prepare(
    "INSERT INTO ocr_search_japanese.japanese_fts (rowid, tokens) VALUES (?, ?)",
  );
  insertTokens.run(1, "押井守 健在");
  insertTokens.run(2, "押井守 健在");
  insertTokens.run(3, "押井守 別記事 健在");
  insertTokens.run(4, "押井守");
  insertTokens.run(5, "健在");
  insertTokens.run(6, "無関係");
  const repository = new StandardSearchRepository(db);
  try {
    const result = await repository.search(
      { query: "押井守健在", limit: 10, includeTotalCount: true },
      undefined,
      new Map([["押井守健在", ["押井守", "健在"]]]),
    );
    assert.deepEqual(result.results.map(row => row.id), [1, 2, 3, 4, 5]);
    assert.equal(result.returned, 5);
    assert.equal(result.totalCount, 5);
    assert.equal(result.hasMore, false);
  } finally {
    repository.close();
    db.close();
  }
});


test("optional total count is exact and excludes pagination while retaining search filters", async () => {
  const scenario: FixtureCase = {
    id: "optional-total-count",
    rows: [
      { id: 1, label: "Book A", fileName: "001.webp", text: "alpha beta", reviewed: 0 },
      { id: 2, label: "Book A", fileName: "002.webp", text: "alpha gamma", reviewed: 1 },
      { id: 3, label: "Book B", fileName: "003.webp", text: "alpha delta", reviewed: 0 },
      { id: 4, label: "Book B", fileName: "004.webp", text: "beta gamma", reviewed: 1 },
      { id: 5, label: "Book B", fileName: "005.webp", text: "alpha beta epsilon", reviewed: 0 },
    ],
    queries: [],
  };
  const db = createDb(scenario);
  const repository = new StandardSearchRepository(db);
  try {
    const firstPage = await repository.search({
      query: "alpha",
      limit: 2,
      offset: 2,
      includeTotalCount: true,
    });
    assert.deepEqual(firstPage.results.map(row => row.id), [3, 5]);
    assert.equal(firstPage.totalCount, 4);

    const beyondEnd = await repository.search({
      query: "alpha",
      limit: 2,
      offset: 100,
      includeTotalCount: true,
    });
    assert.deepEqual(beyondEnd.results, []);
    assert.equal(beyondEnd.totalCount, 4);

    const filtered = await repository.search({
      query: "alpha",
      label: "Book A",
      reviewed: true,
      includeTotalCount: true,
    });
    assert.deepEqual(filtered.results.map(row => row.id), [2]);
    assert.equal(filtered.totalCount, 1);

    const afterId = await repository.search({
      query: "alpha",
      afterId: 2,
      includeTotalCount: true,
    });
    assert.deepEqual(afterId.results.map(row => row.id), [3, 5]);
    assert.equal(afterId.totalCount, 4);

    const booleanQuery = await repository.search({
      query: {
        type: "and",
        nodes: [
          { type: "term", value: "alpha" },
          { type: "not", node: { type: "term", value: "beta" } },
        ],
      },
      includeTotalCount: true,
    });
    assert.deepEqual(booleanQuery.results.map(row => row.id), [2, 3]);
    assert.equal(booleanQuery.totalCount, 2);

    const noMatches = await repository.search({
      query: "missing",
      includeTotalCount: true,
    });
    assert.deepEqual(noMatches.results, []);
    assert.equal(noMatches.totalCount, 0);

    const defaultResult = await repository.search({ query: "alpha" });
    assert.equal(Object.hasOwn(defaultResult, "totalCount"), false);

    await assert.rejects(
      repository.search({ query: "alpha", includeTotalCount: "true" as unknown as boolean }),
      SearchQueryValidationError,
    );

    // A nested savepoint must not commit or roll back a caller-owned transaction.
    db.exec("BEGIN");
    db.prepare("INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)").run(
      6, "Book C", "006.webp", "alpha zeta", 0,
    );
    db.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");
    const inTransaction = await repository.search({
      query: "alpha",
      includeTotalCount: true,
    });
    assert.equal(inTransaction.totalCount, 5);
    db.exec("ROLLBACK");
    assert.equal(
      (db.prepare("SELECT COUNT(*) AS count FROM source_images WHERE id = 6").get() as { count: number }).count,
      0,
    );
  } finally {
    repository.close();
    db.close();
  }
});
