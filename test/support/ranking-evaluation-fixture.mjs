import { readFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";

const INDEXED_AT = "2026-01-01T00:00:00.000Z";
const SEARCHABLE_TOKEN = /[\p{L}\p{N}]/u;
const supportDir = dirname(fileURLToPath(import.meta.url));
const projectRoot = resolve(supportDir, "../..");

function searchableTokens(value) {
  return String(value ?? "")
    .split(/\s+/u)
    .filter((token) => token.length > 0 && SEARCHABLE_TOKEN.test(token));
}

/**
 * Build a multi-row source database and a matching pre-tokenized Japanese
 * index for ranking evaluation. Query terms are tokenized by the real native
 * extension; each row's Japanese token sequence is independently controlled.
 *
 * rows receives { termTokens }, a Map from each requested term to its actual
 * Vaporetto token sequence. The returned source database is caller-owned.
 */
export function createRankingEvaluationFixture({ extensionPath, terms, rows, schemaFile = "ocr-search-schema.sql" }) {
  if (!Array.isArray(terms) || terms.length === 0) {
    throw new TypeError("Ranking fixture requires at least one query term");
  }
  if (typeof rows !== "function") {
    throw new TypeError("Ranking fixture rows must be a function");
  }

  const directory = mkdtempSync(resolve(tmpdir(), "ocr-search-ranking-"));
  const indexPath = resolve(directory, "japanese.sqlite");
  let database;
  let indexDb;

  try {
    indexDb = new DatabaseSync(indexPath, { allowExtension: true });
    indexDb.loadExtension(extensionPath, "sqlite3_vaporetto_init");
    indexDb.enableLoadExtension(false);

    const tokenize = indexDb.prepare(
      "SELECT vaporetto_split(?, ' ') AS tokens",
    );
    const tokenizeTerm = (term) => searchableTokens(tokenize.get(term)?.tokens);
    const termTokens = new Map();
    for (const term of new Set(terms)) {
      const tokens = tokenizeTerm(term);
      if (tokens.length === 0) {
        throw new Error("Vaporetto returned no searchable tokens for ranking term: " + term);
      }
      termTokens.set(term, tokens);
    }

    const fixtureRows = rows({ termTokens, tokenizeTerm });
    if (!Array.isArray(fixtureRows)) {
      throw new TypeError("Ranking fixture rows callback must return an array");
    }

    indexDb.exec(
      "CREATE TABLE japanese_search_meta (" +
      "singleton INTEGER PRIMARY KEY CHECK (singleton = 1), " +
      "schema_version INTEGER NOT NULL, tokenizer TEXT NOT NULL, " +
      "indexed_at TEXT NOT NULL, source_record_count INTEGER NOT NULL, " +
      "source_max_id INTEGER NOT NULL); " +
      "CREATE TABLE japanese_documents (" +
      "source_id INTEGER PRIMARY KEY, file_path TEXT, file_name TEXT, " +
      "reviewed INTEGER, ocr_text TEXT NOT NULL); " +
      "CREATE VIRTUAL TABLE japanese_fts " +
      "USING fts5(search_text, content='', tokenize='unicode61');"
    );

    database = new DatabaseSync(":memory:");
    database.exec(readFileSync(
      resolve(projectRoot, "test/fixtures", schemaFile),
      "utf8",
    ));

    const insertSource = database.prepare(
      "INSERT INTO source_images (id, file_path, file_name, ocr_text, reviewed) VALUES (?, ?, ?, ?, ?)",
    );
    const insertDocument = indexDb.prepare(
      "INSERT INTO japanese_documents (source_id, file_path, file_name, reviewed, ocr_text) VALUES (?, ?, ?, ?, ?)",
    );
    const insertJapanese = indexDb.prepare(
      "INSERT INTO japanese_fts(rowid, search_text) VALUES (?, ?)",
    );

    const ids = new Set();
    for (const row of fixtureRows) {
      if (!Number.isSafeInteger(row.id) || row.id < 1 || ids.has(row.id)) {
        throw new Error("Ranking fixture row IDs must be unique positive safe integers");
      }
      ids.add(row.id);
      if (!Array.isArray(row.japaneseTokens) ||
          row.japaneseTokens.some(token => typeof token !== "string" || token.length === 0)) {
        throw new TypeError("Ranking fixture row " + row.id + " requires a Japanese token string array");
      }
      const label = row.label ?? "ranking-fixture";
      const fileName = row.fileName ?? (String(row.id).padStart(3, "0") + ".webp");
      const ocrText = row.ocrText ?? "";
      const reviewed = row.reviewed === undefined ? 0 : row.reviewed;
      insertSource.run(row.id, label, fileName, ocrText, reviewed);
      insertDocument.run(row.id, label, fileName, reviewed, ocrText);
      insertJapanese.run(row.id, row.japaneseTokens.join(" "));
    }

    if (fixtureRows.length > 0) {
      database.exec("INSERT INTO images_fts(images_fts) VALUES ('rebuild')");
    }
    indexDb.prepare(
      "INSERT INTO japanese_search_meta VALUES (1, 2, 'vaporetto-pretokenized-unicode61', ?, ?, ?)",
    ).run(
      INDEXED_AT,
      fixtureRows.length,
      fixtureRows.reduce((maximum, row) => Math.max(maximum, row.id), 0),
    );

    indexDb.close();
    indexDb = undefined;

    return {
      database,
      indexPath,
      extensionPath,
      termTokens,
      rows: fixtureRows,
      close() {
        try { database.close(); } finally {
          rmSync(directory, { recursive: true, force: true });
        }
      },
    };
  } catch (error) {
    try { indexDb?.close(); } catch { /* Preserve the fixture error. */ }
    try { database?.close(); } catch { /* Preserve the fixture error. */ }
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
