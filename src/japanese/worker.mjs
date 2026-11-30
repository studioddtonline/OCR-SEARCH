import { parentPort, workerData } from "node:worker_threads";
import { DatabaseSync } from "node:sqlite";

if (!parentPort) throw new Error("Japanese search worker requires a parent port");

let db;
let metadata;

const SEARCHABLE_TOKEN = /[\p{L}\p{N}]/u;
function searchableTokens(value) {
  return String(value ?? "")
    .split(/\s+/u)
    .filter((token) => token.length > 0 && SEARCHABLE_TOKEN.test(token));
}

function quoteFts5Token(token) {
  return `"${token.replace(/"/gu, '""')}"`;
}

function openIndex() {
  db = new DatabaseSync(workerData.indexPath, {
    readOnly: true,
    timeout: workerData.busyTimeoutMs,
    allowExtension: true,
  });
  try {
    db.loadExtension(workerData.extensionPath, "sqlite3_vaporetto_init");
    db.enableLoadExtension(false);

    const tableRows = db.prepare(
      "SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name IN ('japanese_documents', 'japanese_fts', 'japanese_search_meta')",
    ).all();
    const byName = new Map(tableRows.map((row) => [row.name, row.sql ?? ""]));
    if (!byName.has("japanese_documents") || !byName.has("japanese_fts") || !byName.has("japanese_search_meta")) {
      throw new Error("Japanese search index is missing required tables");
    }
    const ftsSql = byName.get("japanese_fts");
    if (!/\bUSING\s+fts5\b/i.test(ftsSql)) {
      throw new Error("japanese_fts is not an FTS5 virtual table");
    }
    if (!/\bcontent\s*=\s*(['"])\1/i.test(ftsSql) || !/\btokenize\s*=\s*(['"])unicode61\1/i.test(ftsSql)) {
      throw new Error("japanese_fts must be a contentless FTS5 table using the unicode61 tokenizer; rebuild it with npm run japanese-search:index");
    }

    metadata = db.prepare(
      "SELECT schema_version, tokenizer, indexed_at, source_record_count, source_max_id FROM japanese_search_meta WHERE singleton = 1",
    ).get();
    if (!metadata || metadata.schema_version !== 2 || metadata.tokenizer !== "vaporetto-pretokenized-unicode61") {
      throw new Error("Japanese search index metadata is missing or incompatible; rebuild it with npm run japanese-search:index");
    }

    // Only the query-side Vaporetto helper loads the language model. The indexed FTS5
    // table uses unicode61 over pre-tokenized terms, avoiding a second Predictor load.
    const probe = db.prepare("SELECT vaporetto_split('検索', ' ') AS tokens").get();
    const probeTokens = searchableTokens(probe?.tokens);
    if (probeTokens.length === 0) throw new Error("Vaporetto query tokenizer returned no searchable tokens");

    db.prepare("SELECT rowid FROM japanese_fts WHERE japanese_fts MATCH ? LIMIT 1").get(quoteFts5Token(probeTokens[0]));
  } catch (error) {
    try { db.close(); } catch { /* Preserve the validation failure. */ }
    throw error;
  }
}

function tokenize(message) {
  parentPort.postMessage({ type: "started", id: message.id });
  const query = message.query.trim();
  const tokenText = db.prepare("SELECT vaporetto_split(?, ' ') AS tokens").get(query)?.tokens ?? "";
  const queryTokens = searchableTokens(tokenText);
  parentPort.postMessage({
    type: "result",
    id: message.id,
    ok: true,
    value: { query, queryTokens },
  });
}

try {
  openIndex();
  parentPort.postMessage({ type: "ready", metadata });
} catch (error) {
  parentPort.postMessage({
    type: "startup-error",
    message: error instanceof Error ? error.message : String(error),
  });
  process.exitCode = 1;
  parentPort.close();
}

parentPort.on("message", (message) => {
  if (!message || message.type !== "search" || message.tokenizeOnly !== true) return;
  try {
    tokenize(message);
  } catch (error) {
    parentPort.postMessage({
      type: "result",
      id: message.id,
      ok: false,
      code: "search_failed",
      operatorMessage: error instanceof Error ? error.message : String(error),
    });
  }
});

parentPort.on("close", () => {
  try { db?.close(); } catch { /* Worker is shutting down. */ }
});
