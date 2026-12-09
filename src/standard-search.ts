import type { DatabaseSync } from "node:sqlite";
import { SearchCancelledError, SearchQueryError, SearchUnavailableError } from "./errors.js";
import { extractPositiveTerms, parseSearchQuery, SearchQueryValidationError, type QueryNode } from "./query.js";
import { compileQuery } from "./query-compiler.js";
import { reviewedSqlPredicate } from "./reviewed.js";
import type { OcrSearchHit } from "./types.js";
import { safeDiagnosticCode, type SearchDiagnosticsCollector } from "./diagnostics.js";

export interface StandardSearchRequest {
  query: unknown;
  label?: string;
  reviewed?: boolean;
  limit?: number;
  offset?: number;
  afterId?: number;
  /** Include an exact count of all matches, excluding pagination. */
  includeTotalCount?: boolean;
}
export interface StandardSearchOptions {
  defaultLimit?: number;
  maxLimit?: number;
  snippetLength?: number;
}
/** @deprecated Use OcrSearchHit from ocr-search/types. */
export type StandardSearchHit = OcrSearchHit;
export interface StandardSearchResult {
  diagnostics?: import("./diagnostics.js").SearchDiagnostics;
  results: StandardSearchHit[];
  returned: number;
  offset: number;
  limit: number;
  hasMore: boolean;
  /** @deprecated Use offset pagination; relevance-ranked results are not ID-keyset ordered. */
  nextAfterId: number | null;
  /** Exact number of matches before offset/afterId pagination, when requested. */
  totalCount?: number;
}
const MAX_PREPARED_STATEMENTS = 64;

function positiveSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}
function nonNegativeSafeInteger(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) >= 0;
}
function validateOptions(options: StandardSearchOptions): Required<StandardSearchOptions> {
  const maxLimit = options.maxLimit ?? 50;
  const defaultLimit = options.defaultLimit ?? Math.min(20, maxLimit);
  const snippetLength = options.snippetLength ?? 160;
  if (!positiveSafeInteger(maxLimit) || maxLimit > 100 ||
      !positiveSafeInteger(defaultLimit) || defaultLimit > 50 || defaultLimit > maxLimit) {
    throw new SearchQueryValidationError("Search limit configuration is invalid.");
  }
  if (!positiveSafeInteger(snippetLength) || snippetLength < 40 || snippetLength > 1000) {
    throw new SearchQueryValidationError("Snippet length configuration must be between 40 and 1000.");
  }
  return { defaultLimit, maxLimit, snippetLength };
}
function validateRequest(request: StandardSearchRequest, config: Required<StandardSearchOptions>) {
  if (!request || typeof request !== "object" || Array.isArray(request)) {
    throw new SearchQueryValidationError("Search request must be an object.");
  }
  const limit = request.limit ?? config.defaultLimit;
  const offset = request.offset ?? 0;
  if (!positiveSafeInteger(limit) || limit > config.maxLimit) {
    throw new SearchQueryValidationError(`Search limit must be a positive integer no greater than ${config.maxLimit}.`);
  }
  if (!nonNegativeSafeInteger(offset) || offset > 1_000_000) {
    throw new SearchQueryValidationError("Search offset must be an integer between 0 and 1000000.");
  }
  if (request.afterId !== undefined && !positiveSafeInteger(request.afterId)) {
    throw new SearchQueryValidationError("afterId must be a positive safe integer.");
  }
  if (request.afterId !== undefined && offset !== 0) {
    throw new SearchQueryValidationError("Use afterId or offset for search pagination, not both.");
  }
  if (request.label !== undefined && typeof request.label !== "string") {
    throw new SearchQueryValidationError("Search label must be a string.");
  }
  if (request.reviewed !== undefined && typeof request.reviewed !== "boolean") {
    throw new SearchQueryValidationError("reviewed must be a boolean.");
  }
  if (request.includeTotalCount !== undefined && typeof request.includeTotalCount !== "boolean") {
    throw new SearchQueryValidationError("includeTotalCount must be a boolean.");
  }
  return { limit, offset, includeTotalCount: request.includeTotalCount ?? false };
}

function isHighSurrogate(value: number) { return value >= 0xd800 && value <= 0xdbff; }
function isLowSurrogate(value: number) { return value >= 0xdc00 && value <= 0xdfff; }
function safeSliceBounds(text: string, requestedStart: number, requestedEnd: number, expandEnd: boolean): [number, number] {
  let start = Math.max(0, Math.min(text.length, requestedStart));
  let end = Math.max(start, Math.min(text.length, requestedEnd));
  const splitsStart = start > 0 && start < text.length && isHighSurrogate(text.charCodeAt(start - 1)) && isLowSurrogate(text.charCodeAt(start));
  const splitsEnd = end > 0 && end < text.length && isHighSurrogate(text.charCodeAt(end - 1)) && isLowSurrogate(text.charCodeAt(end));
  if (splitsStart) start -= 1;
  if (splitsEnd) end += expandEnd ? 1 : -1;
  return [start, end];
}
function safeSlice(text: string, start: number, end: number, expandEnd = false): string {
  const [safeStart, safeEnd] = safeSliceBounds(text, start, end, expandEnd);
  return text.slice(safeStart, safeEnd);
}
function caseInsensitiveLookup(text: string): (term: string) => number {
  const folded = text.toLowerCase();
  if (folded.length === text.length) return term => folded.indexOf(term.toLowerCase());
  const sourceOffsets: number[] = [];
  let sourceOffset = 0;
  for (const character of text) {
    const lower = character.toLowerCase();
    for (let i = 0; i < lower.length; i++) sourceOffsets.push(sourceOffset);
    sourceOffset += character.length;
  }
  return term => {
    const index = folded.indexOf(term.toLowerCase());
    return index < 0 ? -1 : (sourceOffsets[index] ?? -1);
  };
}
function makeSnippet(text: string | null, terms: string[], maxLength: number): string {
  if (!text) return "";
  const matches = terms.map(term => ({ term, index: text.indexOf(term) }))
    .filter(match => match.index >= 0)
    .sort((a, b) => a.index - b.index || b.term.length - a.term.length);
  let index = matches[0]?.index ?? -1;
  if (index < 0 && terms.length) {
    const find = caseInsensitiveLookup(text);
    for (const term of terms) {
      const candidate = find(term);
      if (candidate >= 0 && (index < 0 || candidate < index)) index = candidate;
    }
  }
  if (index < 0) return safeSlice(text, 0, maxLength, true);
  const start = Math.max(0, index - Math.floor(maxLength / 3));
  const end = Math.min(text.length, start + maxLength);
  const [safeStart, safeEnd] = safeSliceBounds(text, start, end, true);
  return `${safeStart > 0 ? "…" : ""}${text.slice(safeStart, safeEnd)}${safeEnd < text.length ? "…" : ""}`;
}

export class StandardSearchRepository {
  private readonly prepared = new Map<string, ReturnType<DatabaseSync["prepare"]>>();
  private readonly config: Required<StandardSearchOptions>;
  private snapshotSequence = 0;
  private closed = false;

  constructor(private readonly db: DatabaseSync, options: StandardSearchOptions = {}) {
    this.config = validateOptions(options);
  }

  async search(
    request: StandardSearchRequest,
    signal?: AbortSignal,
    japaneseMatches: ReadonlyMap<string, readonly string[]> = new Map(),
    execution?: { ast?: QueryNode; diagnostics?: SearchDiagnosticsCollector },
    allowJapaneseFallback = true,
  ): Promise<StandardSearchResult> {
    if (this.closed) throw new SearchUnavailableError("Search instance is closed.");
    if (signal?.aborted) throw new SearchCancelledError();
    const { limit, offset, includeTotalCount } = validateRequest(request, this.config);
    let ast: QueryNode;
    if (execution?.ast) {
      ast = execution.ast;
    } else {
      try { ast = parseSearchQuery(request.query); }
      catch (cause) {
        if (cause instanceof SearchQueryValidationError) throw cause;
        throw new SearchQueryValidationError("Search query is invalid.", { cause });
      }
    }
    const compileStarted = execution?.diagnostics ? performance.now() : 0;
    let compiled: ReturnType<typeof compileQuery>;
    try {
      compiled = compileQuery(ast, japaneseMatches);
      execution?.diagnostics?.stage("compile", "success", compileStarted);
    } catch (error) {
      execution?.diagnostics?.failStage("compile", safeDiagnosticCode(error), compileStarted);
      throw error;
    }
    const terms = [...new Set(extractPositiveTerms(ast))];
    // NULL OCR text must not satisfy negative-only branches of an OR expression.
    // Keep match predicates separate from pagination so COUNT and page retrieval
    // share exactly the same Boolean and filter semantics.
    const filterClauses = [compiled.sql, "si.ocr_text IS NOT NULL"];
    const filterParams: Array<string | number> = [...compiled.params];
    const relevanceParts: string[] = [];
    const relevanceParams: string[] = [];
    for (const term of terms) {
      const scoreParts = [
        "(CASE WHEN instr(lower(COALESCE(si.ocr_text, '')), lower(?)) > 0 THEN 400 ELSE 0 END)",
      ];
      relevanceParams.push(term);
      const tokens = japaneseMatches.get(term) ?? [];
      if (tokens.length > 0) {
        const uniqueTokens = [...new Set(tokens)];
        const phrase = `"${tokens.join(" ").replaceAll('"', '""')}"`;
        const allTokens = uniqueTokens.map(token => `"${token.replaceAll('"', '""')}"`).join(" AND ");
        scoreParts.push("(CASE WHEN si.id IN (SELECT rowid FROM ocr_search_japanese.japanese_fts WHERE japanese_fts MATCH ?) THEN 200 ELSE 0 END)");
        relevanceParams.push(phrase);
        scoreParts.push("(CASE WHEN si.id IN (SELECT rowid FROM ocr_search_japanese.japanese_fts WHERE japanese_fts MATCH ?) THEN 100 ELSE 0 END)");
        relevanceParams.push(allTokens);

        // Partial token matches remain candidates, but their combined score is
        // capped below the all-token score and is zero when every token matches.
        const partialChecks = uniqueTokens.map(() =>
          "CASE WHEN si.id IN (SELECT rowid FROM ocr_search_japanese.japanese_fts WHERE japanese_fts MATCH ?) THEN 1 ELSE 0 END"
        );
        scoreParts.push(`(CASE WHEN NOT (si.id IN (SELECT rowid FROM ocr_search_japanese.japanese_fts WHERE japanese_fts MATCH ?)) THEN (99.0 / ${uniqueTokens.length}) * (${partialChecks.join(" + ")}) ELSE 0 END)`);
        relevanceParams.push(
          allTokens,
          ...uniqueTokens.map(token => `"${token.replaceAll('"', '""')}"`),
        );
      }
      relevanceParts.push(`(${scoreParts.join(" + ")})`);
    }
    const relevanceSql = relevanceParts.length ? relevanceParts.join(" + ") : "0";
    if (request.label !== undefined) { filterClauses.push("si.file_path = ?"); filterParams.push(request.label); }
    if (request.reviewed !== undefined) filterClauses.push(reviewedSqlPredicate("si.reviewed", request.reviewed));

    const pageClauses = [...filterClauses];
    const pageFilterParams = [...filterParams];
    if (request.afterId !== undefined) { pageClauses.push("si.id > ?"); pageFilterParams.push(request.afterId); }
    // Bind order follows SQL lexical order: SELECT score, WHERE predicates, LIMIT/OFFSET.
    const params: Array<string | number> = [
      ...relevanceParams,
      ...pageFilterParams,
      limit + 1,
    ];
    const offsetClause = request.afterId === undefined ? "OFFSET ?" : "";
    if (request.afterId === undefined) params.push(offset);

    const sql = `
        SELECT si.id, si.file_path, si.file_name, si.reviewed, si.ocr_text,
          (${relevanceSql}) AS relevance_score,
          CASE WHEN si.reviewed IS NOT 0 THEN 1 ELSE 0 END AS reviewed_rank
        FROM source_images AS si
        WHERE ${pageClauses.join(" AND ")}
        ORDER BY relevance_score DESC, reviewed_rank DESC, si.id ASC
        LIMIT ? ${offsetClause}
      `;
    const countSql = `
        SELECT COUNT(*) AS total_count
        FROM source_images AS si
        WHERE ${filterClauses.join(" AND ")}
      `;
    const databaseStarted = execution?.diagnostics ? performance.now() : 0;
    execution?.diagnostics?.setSql(sql, params);
    let rows: Array<{
      id: number; file_path: string | null; file_name: string | null;
      reviewed: number | null; ocr_text: string | null;
    }>;
    let totalCount: number | undefined;
    let savepoint: string | undefined;
    try {
      if (includeTotalCount) {
        // DatabaseSync calls below are synchronous and contiguous. The first
        // SELECT establishes the read snapshot used by both statements.
        savepoint = `ocr_search_count_${++this.snapshotSequence}`;
        this.db.exec(`SAVEPOINT ${savepoint}`);
        const countRow = this.statement(countSql).get(...filterParams) as { total_count: number };
        totalCount = countRow.total_count;
      }
      rows = this.statement(sql).all(...params) as typeof rows;
      if (savepoint) {
        this.db.exec(`RELEASE SAVEPOINT ${savepoint}`);
        savepoint = undefined;
      }
      execution?.diagnostics?.stage("database", "success", databaseStarted);
    } catch (cause) {
      if (savepoint) {
        try { this.db.exec(`ROLLBACK TO SAVEPOINT ${savepoint}`); } catch { /* Preserve the search failure. */ }
        try { this.db.exec(`RELEASE SAVEPOINT ${savepoint}`); } catch { /* Preserve the search failure. */ }
      }
      execution?.diagnostics?.failStage("database", safeDiagnosticCode(cause), databaseStarted);
      // If the optional attached Japanese index becomes unavailable after
      // tokenization, retry the same AST against the standard index alone.
      if (japaneseMatches.size > 0 && allowJapaneseFallback) {
        execution?.diagnostics?.setMode("standard-only");
        return this.search(request, signal, new Map(), execution, false);
      }
      throw new SearchQueryError("Search could not be completed.", { cause });
    }
    const hasMore = rows.length > limit;
    const pageRows = hasMore ? rows.slice(0, limit) : rows;
    const results: OcrSearchHit[] = pageRows.map(row => ({
      id: row.id, label: row.file_path, fileName: row.file_name,
      reviewed: row.reviewed, snippet: makeSnippet(row.ocr_text, terms, this.config.snippetLength),
    }));
    execution?.diagnostics?.setCounts({ returned: results.length });
    return {
      results, returned: results.length, offset, limit, hasMore,
      nextAfterId: hasMore && results.length ? results[results.length - 1]!.id : null,
      ...(totalCount !== undefined ? { totalCount } : {}),
    };
  }

  close(): void {
    this.closed = true;
    this.prepared.clear();
    // The DatabaseSync belongs to the caller and is deliberately not closed.
  }

  private statement(sql: string): ReturnType<DatabaseSync["prepare"]> {
    let statement = this.prepared.get(sql);
    if (statement) {
      this.prepared.delete(sql);
      this.prepared.set(sql, statement);
      return statement;
    }
    if (this.prepared.size >= MAX_PREPARED_STATEMENTS) {
      const oldest = this.prepared.keys().next().value;
      if (oldest !== undefined) this.prepared.delete(oldest);
    }
    statement = this.db.prepare(sql);
    this.prepared.set(sql, statement);
    return statement;
  }
}
