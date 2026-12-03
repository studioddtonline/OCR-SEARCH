import type { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { SearchQueryValidationError } from "./query.js";
import { extractAllTerms, extractPhraseTerms, parseSearchQuery } from "./query.js";
import { SearchCancelledError, SearchUnavailableError } from "./errors.js";
import { SearchDiagnosticsCollector, safeDiagnosticCode, validateDiagnosticsRequest, type SearchExecutionOptions } from "./diagnostics.js";
import { StandardSearchRepository, type StandardSearchOptions, type StandardSearchRequest, type StandardSearchResult } from "./standard-search.js";
import { assertSearchDatabaseCompatible } from "./testing.js";
import { JapaneseSearchRepository, type JapaneseSearchOptions, type JapaneseSearchStatus } from "./japanese/repository.js";

export interface OcrSearchOptions {
  /** Caller-owned OCR database connection. OCR-SEARCH never closes it. */
  database: DatabaseSync;
  standard?: StandardSearchOptions;
  /**
   * Optional Japanese index. By default, unavailable Japanese search falls
   * back to standard OCR search. Set required: true to prohibit that fallback.
   */
  japanese?: JapaneseSearchOptions;
}

export type SearchRequest = StandardSearchRequest;
export type SearchResult = StandardSearchResult;
export type SearchOptions = OcrSearchOptions;

/** Unified search facade. The caller owns and must close the supplied source database. */
export class OcrSearch {
  private readonly standard: StandardSearchRepository;
  private readonly japanese: JapaneseSearchRepository | undefined;
  private readonly database: DatabaseSync;
  private japaneseAttached = false;
  private readonly japaneseConfigured: boolean;
  private readonly japaneseRequired: boolean;
  private japaneseInitializationFailed = false;
  private closed = false;

  constructor(options: OcrSearchOptions) {
    assertSearchDatabaseCompatible(options.database);
    this.database = options.database;
    this.standard = new StandardSearchRepository(options.database, options.standard);
    this.japaneseConfigured = options.japanese !== undefined;
    this.japaneseRequired = options.japanese?.required === true;
    if (this.japaneseRequired && !options.japanese) {
      throw new SearchQueryValidationError("Japanese search is required but no Japanese search options were provided.");
    }

    if (options.japanese) {
      const maxPendingRequests = options.japanese.maxPendingRequests ?? 4;
      if (!Number.isSafeInteger(maxPendingRequests) || maxPendingRequests < 1 || maxPendingRequests > 64) {
        throw new SearchQueryValidationError("Japanese search maxPendingRequests must be an integer from 1 to 64.");
      }
      if (!Number.isSafeInteger(options.japanese.busyTimeoutMs) || options.japanese.busyTimeoutMs < 0 || options.japanese.busyTimeoutMs > 120000) {
        throw new SearchQueryValidationError("Japanese search busyTimeoutMs must be an integer from 0 to 120000.");
      }

      try {
        // Attach the index read-only so the same SQL expression can evaluate the
        // complete Boolean AST against live source rows and Japanese FTS rowids.
        const indexUri = `${pathToFileURL(options.japanese.indexPath).href}?mode=ro`;
        this.database.prepare("ATTACH DATABASE ? AS ocr_search_japanese").run(indexUri);
        this.japaneseAttached = true;
        const fts = this.database.prepare(
          "SELECT sql FROM ocr_search_japanese.sqlite_master WHERE type = 'table' AND name = 'japanese_fts'",
        ).get() as { sql?: string } | undefined;
        if (!fts?.sql || !/\bUSING\s+fts5\b/i.test(fts.sql)) {
          throw new Error("Japanese search index does not contain the required FTS5 table.");
        }
        this.japanese = JapaneseSearchRepository.open(options.japanese);
      } catch (error) {
        options.japanese.log?.("[ocr-search] Japanese index initialization failed:", error);
        this.japaneseInitializationFailed = true;
        if (this.japaneseAttached) {
          try { this.database.exec("DETACH DATABASE ocr_search_japanese"); } catch { /* Preserve standard-search availability. */ }
          this.japaneseAttached = false;
        }
        if (this.japaneseRequired) {
          throw new SearchUnavailableError("Required Japanese search could not be initialized.", {
            cause: error,
            retryable: false,
          });
        }
      }
    }
  }

  /** True only when the optional Japanese index is attached and its Worker was created. */
  get japaneseEnabled(): boolean {
    return this.japanese !== undefined && this.japaneseAttached;
  }

  /** A side-effect-free snapshot; null means Japanese search was not configured. */
  getJapaneseStatus(): JapaneseSearchStatus | null {
    if (!this.japaneseConfigured) return null;
    if (this.closed) {
      return { state: "closed", code: "JAPANESE_SEARCH_CLOSED", retryable: false };
    }
    if (this.japanese) return this.japanese.getStatus();
    if (this.japaneseInitializationFailed) {
      return { state: "unavailable", code: "JAPANESE_INDEX_INITIALIZATION_FAILED", retryable: false };
    }
    return { state: "unavailable", code: "JAPANESE_SEARCH_UNAVAILABLE", retryable: false };
  }

  /** Resolve when the configured Japanese tokenizer Worker is ready. */
  ready(signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) {
      return Promise.reject(new SearchCancelledError("Japanese search readiness wait was cancelled.", { cause: signal.reason }));
    }
    if (this.closed) return Promise.reject(new SearchUnavailableError("Search instance is closed."));
    if (!this.japaneseEnabled || !this.japanese) {
      return Promise.reject(new SearchUnavailableError("Japanese search is not enabled."));
    }
    return this.japanese.ready(signal);
  }

  async search(request: StandardSearchRequest, signal?: AbortSignal, execution?: SearchExecutionOptions): Promise<StandardSearchResult> {
    const diagnosticsRequest = execution?.diagnostics === undefined ? undefined : validateDiagnosticsRequest(execution.diagnostics);
    const diagnostics = diagnosticsRequest ? new SearchDiagnosticsCollector(diagnosticsRequest) : undefined;
    const attachErrorDiagnostics = (error: unknown): void => {
      if (!diagnostics) return;
      try {
        if (error && typeof error === "object") {
          const snapshot = diagnostics.snapshot("error");
          Object.defineProperty(error, "diagnostics", { value: snapshot, configurable: true, enumerable: true });
        }
      } catch { /* Diagnostics must never replace the original search error. */ }
    };
    try {
      if (this.closed) throw new SearchUnavailableError("Search instance is closed.");
      if (signal?.aborted) throw new SearchCancelledError();

      const parseStarted = diagnostics ? performance.now() : 0;
      let ast: ReturnType<typeof parseSearchQuery>;
      try { ast = parseSearchQuery(request?.query); }
      catch (error) {
        diagnostics?.failStage("parse", safeDiagnosticCode(error), parseStarted);
        throw error;
      }
      const walk = (node: typeof ast): { nodes: number; terms: number; phrases: number } => {
        if (node.type === "term") return { nodes: 1, terms: 1, phrases: node.match === "phrase" ? 1 : 0 };
        if (node.type === "not") { const child = walk(node.node); return { nodes: child.nodes + 1, terms: child.terms, phrases: child.phrases }; }
        return node.nodes.reduce((sum, child) => { const item = walk(child); return { nodes: sum.nodes + item.nodes, terms: sum.terms + item.terms, phrases: sum.phrases + item.phrases }; }, { nodes: 1, terms: 0, phrases: 0 });
      };
      const terms = [...new Set(extractAllTerms(ast))];
      const phraseTerms = new Set(extractPhraseTerms(ast));
      const requiresJapanese = this.japaneseRequired || phraseTerms.size > 0;
      if (diagnostics) {
        const astCounts = walk(ast);
        diagnostics.setCounts({ astNodes: astCounts.nodes, terms: astCounts.terms, phraseTerms: astCounts.phrases });
      }
      diagnostics?.stage("parse", "success", parseStarted);
      if (requiresJapanese && (!this.japaneseEnabled || !this.japanese)) {
        diagnostics?.failStage("tokenize", "SEARCH_UNAVAILABLE");
        throw new SearchUnavailableError("This query requires an available Japanese search index and tokenizer.", { retryable: true });
      }

      let japaneseMatches: Map<string, readonly string[]> | undefined;
      if (this.japaneseEnabled && this.japanese) {
        const tokenizeStarted = diagnostics ? performance.now() : 0;
        try {
          japaneseMatches = new Map();
          let tokenCount = 0;
          for (const term of terms) {
            if (signal?.aborted) throw new SearchCancelledError();
            const tokens = await this.japanese.tokenize(term, signal);
            if (tokens.length === 0 && (this.japaneseRequired || phraseTerms.has(term))) {
              throw new SearchQueryValidationError("The Japanese tokenizer produced no searchable tokens for a query term.");
            }
            if (tokens.length > 0) japaneseMatches.set(term, tokens);
            if (diagnostics) {
              tokenCount += tokens.length;
              diagnostics.setCounts({ tokens: tokenCount });
            }
          }
          diagnostics?.stage("tokenize", "success", tokenizeStarted);
        } catch (error) {
          diagnostics?.failStage("tokenize", safeDiagnosticCode(error), tokenizeStarted);
          if (error instanceof SearchCancelledError || signal?.aborted) throw error;
          if (requiresJapanese) throw error;
          japaneseMatches = undefined;
        }
      }
      const usedJapanese = !!japaneseMatches && japaneseMatches.size > 0;
      diagnostics?.setMode(usedJapanese ? "standard+japanese" : "standard-only");
      if (diagnostics && !this.japaneseEnabled) diagnostics.skipStage("tokenize");
      const result = await this.standard.search(request, signal, japaneseMatches, { ast, diagnostics }, !requiresJapanese);
      if (diagnostics) {
        try { return { ...result, diagnostics: diagnostics.snapshot("success") }; }
        catch { return result; }
      }
      return result;
    } catch (error) {
      attachErrorDiagnostics(error);
      throw error;
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.standard.close();
    this.japanese?.close();
    if (this.japaneseAttached) {
      try { this.database.exec("DETACH DATABASE ocr_search_japanese"); } catch { /* The caller still owns the source DB. */ }
      this.japaneseAttached = false;
    }
  }
}

export function createOcrSearch(options: OcrSearchOptions): OcrSearch {
  return new OcrSearch(options);
}
