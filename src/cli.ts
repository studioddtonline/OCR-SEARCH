#!/usr/bin/env node
import { DatabaseSync } from "node:sqlite";
import { parseArgs } from "node:util";
import { OcrSearch } from "./index.js";

const CLI_OPTIONS = {
  help: { type: "boolean" },
  database: { type: "string" },
  query: { type: "string" },
  label: { type: "string" },
  reviewed: { type: "string" },
  limit: { type: "string" },
  offset: { type: "string" },
  "after-id": { type: "string" },
  index: { type: "string" },
  extension: { type: "string" },
  "busy-timeout-ms": { type: "string" },
} as const;

function readArguments(argv: string[]) {
  const parsed = parseArgs({
    args: argv,
    options: CLI_OPTIONS,
    allowPositionals: true,
    strict: true,
  });
  const [command, ...extraPositionals] = parsed.positionals;
  if (extraPositionals.length > 0) throw new Error(`Unexpected argument: ${extraPositionals[0]}`);
  return { command, options: parsed.values };
}

function required(options: Record<string, string | boolean | undefined>, name: string): string {
  const value = options[name];
  if (typeof value !== "string" || !value) throw new Error(`Missing required --${name} option.`);
  return value;
}
function integerOption(options: Record<string, string | boolean | undefined>, name: string, fallback: number): number {
  const raw = options[name];
  if (raw === undefined) return fallback;
  if (typeof raw !== "string") throw new Error(`--${name} must be an integer.`);
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) throw new Error(`--${name} must be an integer.`);
  return value;
}
function booleanOption(options: Record<string, string | boolean | undefined>, name: string): boolean | undefined {
  const raw = options[name];
  if (raw === undefined) return undefined;
  if (raw === "true") return true;
  if (raw === "false") return false;
  throw new Error(`--${name} must be true or false.`);
}
function parseQuery(value: string): unknown {
  const trimmed = value.trim();
  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try { return JSON.parse(trimmed); }
    catch (cause) { throw new Error("--query JSON is invalid.", { cause }); }
  }
  return value;
}
function usage(): string {
  return `OCR-SEARCH CLI
  ocr-search search --database=/absolute/path/ocr.sqlite --query="term"
    [--index=/absolute/path/japanese.sqlite --extension=/absolute/path/libsqlite_vaporetto.so]
    [--label=LABEL] [--reviewed=true|false] [--limit=20] [--offset=0] [--after-id=ID]

Search queries accept a term or a structured JSON AST with term, and, or, and not nodes.
Japanese search is optional. When --index and --extension are supplied, each AST term
also matches the Japanese FTS index; when unavailable, standard search continues.
`;
}
async function main() {
  const { command, options } = readArguments(process.argv.slice(2));
  if (options.help === true || command === "help") {
    process.stdout.write(usage());
    return;
  }
  if (!command) {
    process.stderr.write(usage());
    process.exitCode = 2;
    return;
  }
  if (command !== "search") throw new Error(`Unknown command: ${command}`);
  const databasePath = required(options, "database");
  const query = required(options, "query");
  const hasIndex = typeof options.index === "string";
  const hasExtension = typeof options.extension === "string";
  if (hasIndex !== hasExtension) throw new Error("--index and --extension must be supplied together.");
  const busyTimeoutMs = integerOption(options, "busy-timeout-ms", 500);
  const database = new DatabaseSync(databasePath, { readOnly: true, timeout: busyTimeoutMs });
  let search: OcrSearch | undefined;
  try {
    const japanese = hasIndex ? {
      indexPath: required(options, "index"),
      extensionPath: required(options, "extension"),
      busyTimeoutMs,
    } : undefined;
    search = new OcrSearch({
      database,
      ...(japanese ? { japanese } : {}),
      standard: { defaultLimit: 20, maxLimit: 50, snippetLength: 160 },
    });
    const reviewed = booleanOption(options, "reviewed");
    const limit = integerOption(options, "limit", 20);
    const offset = integerOption(options, "offset", 0);
    const result = await search.search({
      query: parseQuery(query),
      ...(options.label === undefined ? {} : { label: String(options.label) }),
      ...(reviewed === undefined ? {} : { reviewed }),
      limit,
      offset,
      ...(options["after-id"] === undefined ? {} : { afterId: integerOption(options, "after-id", 0) }),
    });
    process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
  } finally {
    search?.close();
    database.close();
  }
}
main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
