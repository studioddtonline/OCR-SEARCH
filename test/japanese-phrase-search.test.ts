import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { OcrSearch } from "../src/ocr-search.js";
import { SearchUnavailableError } from "../src/errors.js";
import { createStandardSearchFixture } from "./support/standard-search-fixture.mjs";
import { loadVaporettoExtension } from "./support/sqlite-vaporetto-extension.js";

const extensionPath = resolve(process.env.SQLITE_VAPORETTO_EXTENSION ?? "native/sqlite-vaporetto/libsqlite_vaporetto.so");
const searchableToken = /[\p{L}\p{N}]/u;

function searchableTokens(value: unknown): string[] {
  return String(value ?? "").split(/\s+/u).filter(token => token.length > 0 && searchableToken.test(token));
}

test("phrase terms match ordered adjacent Vaporetto tokens and require Japanese search", {
  skip: !existsSync(extensionPath),
}, async () => {
  const documents = [
    { id: 100, text: "猫 犬" },
    { id: 101, text: "猫、犬" },
    { id: 102, text: "猫。犬" },
    { id: 103, text: "猫\n犬" },
    { id: 104, text: "猫と犬" },
    { id: 105, text: "犬と猫" },
    { id: 106, text: "猫犬" },
  ];
  const directory = mkdtempSync(join(tmpdir(), "ocr-search-phrase-"));
  const indexPath = resolve(directory, "japanese.sqlite");
  const indexDb = new DatabaseSync(indexPath, { allowExtension: true });
  let queryTokens: string[] = [];
  const tokensById = new Map<number, string[]>();
  const ftsTokensById = new Map<number, string[]>();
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
      CREATE VIRTUAL TABLE japanese_vocab USING fts5vocab(japanese_fts, 'instance');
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
    for (const row of indexDb.prepare("SELECT doc, term FROM japanese_vocab ORDER BY doc, offset").all() as Array<{ doc: number; term: string }>) {
      const existing = ftsTokensById.get(row.doc) ?? [];
      existing.push(row.term);
      ftsTokensById.set(row.doc, existing);
    }
    indexDb.prepare("INSERT INTO japanese_search_meta VALUES (1, 2, 'vaporetto-pretokenized-unicode61', ?, ?, ?)").run(
      new Date().toISOString(),
      documents.length,
      documents.at(-1)!.id,
    );
  } finally {
    indexDb.close();
  }

  const database = createStandardSearchFixture("keyset-pagination");
  const sourceInsert = database.prepare(
    "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
  );
  for (const document of documents) {
    sourceInsert.run(document.id, "Phrase fixture", `${document.id}.webp`, document.text, 1);
  }
  database.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");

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
        const tokens = ftsTokensById.get(document.id) ?? [];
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
    assert.ok(ftsTokensById.get(104)!.some(token => token.includes("と")), "the particle must remain in the searchable token sequence");
    assert.ok(ftsTokensById.get(105)!.some(token => token.includes("と")), "the particle must remain in the searchable token sequence");
    assert.ok(!result.results.some(row => row.id === 104), "phrase matching must not skip a particle");
    assert.ok(!result.results.some(row => row.id === 105), "reverse token order must not match");
  } finally {
    search.close();
    database.close();
    rmSync(directory, { recursive: true, force: true });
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
