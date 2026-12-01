import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { OcrSearch } from "../src/ocr-search.js";
import { SearchUnavailableError } from "../src/errors.js";
import { createStandardSearchFixture } from "./support/standard-search-fixture.mjs";
import { loadVaporettoExtension } from "./support/sqlite-vaporetto-extension.js";

const extensionPath = resolve(process.env.SQLITE_VAPORETTO_EXTENSION ?? "native/sqlite-vaporetto/libsqlite_vaporetto.so");
const searchableToken = /[\\p{L}\\p{N}]/u;

function searchableTokens(value: unknown): string[] {
  return String(value ?? "").split(/\\s+/u).filter(token => token.length > 0 && searchableToken.test(token));
}

test("phrase terms match ordered adjacent Vaporetto tokens and require Japanese search", {
  skip: !existsSync(extensionPath),
}, async () => {
  const documents = [
    { id: 100, text: "猫 犬" },
    { id: 101, text: "猫、犬" },
    { id: 102, text: "猫。犬" },
    { id: 103, text: "猫\\n犬" },
    { id: 104, text: "猫と犬" },
    { id: 105, text: "犬と猫" },
    { id: 106, text: "猫犬" },
  ];
  const database = createStandardSearchFixture("keyset-pagination");
  const sourceInsert = database.prepare(
    "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
  );
  for (const document of documents) {
    sourceInsert.run(document.id, "Phrase fixture", `${document.id}.webp`, document.text, 1);
  }
  database.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");

  const directory = await import("node:fs/promises").then(fs => fs.mkdtemp("/tmp/ocr-search-phrase-"));
  const indexPath = resolve(directory, "japanese.sqlite");
  const indexDb = new DatabaseSync(indexPath, { allowExtension: true });
  let queryTokens: string[] = [];
  const tokensById = new Map<number, string[]>();
  try {
    loadVaporettoExtension(indexDb, extensionPath);
    indexDb.enableLoadExtension(false);
    indexDb.exec(`
      CREATE TABLE japanese_search_meta (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        schema_version INTEGER NOT NULL,
        tokenizer TEXT NOT NULL,
        indexed_at TEXT NOT NULL,
        source_record_count INTEGER NOT NULL,
        source_max_id INTEGER NOT NULL
      );
      CREATE TABLE japanese_documents (
        source_id INTEGER PRIMARY KEY,
        file_path TEXT,
        file_name TEXT,
        reviewed INTEGER,
        ocr_text TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE japanese_fts USING fts5(search_text, content='', tokenize='unicode61');
    `);
    const tokenize = indexDb.prepare("SELECT vaporetto_split(?, ' ') AS tokens");
    const insertDocument = indexDb.prepare(
      "INSERT INTO japanese_documents(source_id, file_path, file_name, reviewed, ocr_text) VALUES (?, ?, ?, ?, ?)",
    );
    const insertFts = indexDb.prepare("INSERT INTO japanese_fts(rowid, search_text) VALUES (?, ?)");
    for (const document of documents) {
      const tokens = searchableTokens(tokenize.get(document.text)?.tokens);
      tokensById.set(document.id, tokens);
      insertDocument.run(document.id, "Phrase fixture", `${document.id}.webp`, 1, document.text);
      insertFts.run(document.id, tokens.join(" "));
    }
    queryTokens = searchableTokens(tokenize.get("猫 犬")?.tokens);
    assert.deepEqual(queryTokens, ["猫", "犬"]);
    indexDb.prepare("INSERT INTO japanese_search_meta VALUES (1, 2, 'vaporetto-pretokenized-unicode61', ?, ?, ?)").run(
      new Date().toISOString(),
      documents.length,
      documents.at(-1)!.id,
    );
  } finally {
    indexDb.close();
  }

  const search = new OcrSearch({
    database,
    japanese: { indexPath, extensionPath, busyTimeoutMs: 500, required: true },
  });
  try {
    await search.ready();
    const result = await search.search({
      query: { type: "term", value: "猫 犬", match: "phrase" },
      limit: 20,
    });
    const expectedIds = documents
      .filter(document => {
        const tokens = tokensById.get(document.id)!;
        return tokens.some((_, index) =>
          queryTokens.every((token, offset) => tokens[index + offset] === token),
        );
      })
      .map(document => document.id);
    assert.deepEqual(result.results.map(row => row.id), expectedIds);
    assert.ok(result.results.some(row => row.id === 100), "literal whitespace phrase must match");
    assert.ok(result.results.some(row => row.id === 101), "Japanese comma separator must normalize away");
    assert.ok(result.results.some(row => row.id === 102), "Japanese full stop separator must normalize away");
    assert.ok(result.results.some(row => row.id === 103), "line break separator must normalize away");
    assert.ok(tokensById.get(104)!.includes("と"), "the particle must remain a searchable token");
    assert.ok(tokensById.get(105)!.includes("と"), "the particle must remain a searchable token");
    assert.ok(!result.results.some(row => row.id === 104), "phrase matching must not skip a particle");
    assert.ok(!result.results.some(row => row.id === 105), "reverse token order must not match");
  } finally {
    search.close();
    database.close();
    const fs = await import("node:fs/promises");
    await fs.rm(directory, { recursive: true, force: true });
  }
});

test("phrase terms are unavailable without a Japanese index", async () => {
  const database = createStandardSearchFixture("keyset-pagination");
  const search = new OcrSearch({ database });
  try {
    await assert.rejects(
      search.search({ query: { type: "term", value: "猫 犬", match: "phrase" } }),
      SearchUnavailableError,
    );
  } finally {
    search.close();
    database.close();
  }
});
