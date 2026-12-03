export type SearchDiagnosticsLevel = "summary" | "detail";
export interface SearchDiagnosticsRequest {
  level: SearchDiagnosticsLevel;
  requestId: string;
}
export interface SearchExecutionOptions {
  diagnostics?: SearchDiagnosticsRequest;
}
export interface SearchStageDiagnostic {
  outcome: "success" | "error" | "skipped";
  durationMs: number | null;
  code?: string;
}
export interface SearchDiagnostics {
  schemaVersion: 1;
  requestId: string;
  level: SearchDiagnosticsLevel;
  outcome: "success" | "error";
  mode: "standard-only" | "standard+japanese" | "unknown";
  stages: {
    parse: SearchStageDiagnostic;
    tokenize: SearchStageDiagnostic;
    compile: SearchStageDiagnostic;
    database: SearchStageDiagnostic;
  };
  counts: {
    astNodes: number | null;
    terms: number | null;
    phraseTerms: number | null;
    tokens: number | null;
    returned: number | null;
  };
  totalDurationMs: number;
  detail?: {
    sqlTemplate: string | null;
    bindParameters: Array<{
      index: number;
      type: "null" | "integer" | "real" | "text" | "blob" | "unknown";
      length?: number;
    }> | null;
  };
}
type StageName = keyof SearchDiagnostics["stages"];
type Mode = SearchDiagnostics["mode"];
const skipped = (): SearchStageDiagnostic => ({ outcome: "skipped", durationMs: null });

export function validateDiagnosticsRequest(value: unknown): SearchDiagnosticsRequest {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    throw new TypeError("Search diagnostics options must be an object.");
  }
  const request = value as Record<string, unknown>;
  if (request.level !== "summary" && request.level !== "detail") {
    throw new TypeError("Search diagnostics level must be summary or detail.");
  }
  if (typeof request.requestId !== "string" ||
      request.requestId.length < 1 || request.requestId.length > 128 ||
      !/^[\\x21-\\x7e]+$/.test(request.requestId)) {
    throw new TypeError("Search diagnostics requestId must contain 1 to 128 visible ASCII characters.");
  }
  return { level: request.level, requestId: request.requestId };
}

/** Request-local mutable collector. Never share an instance between searches. */
export class SearchDiagnosticsCollector {
  readonly request: SearchDiagnosticsRequest;
  readonly startedAt = performance.now();
  private readonly stages: SearchDiagnostics["stages"] = {
    parse: skipped(), tokenize: skipped(), compile: skipped(), database: skipped(),
  };
  private readonly counts: SearchDiagnostics["counts"] = {
    astNodes: null, terms: null, phraseTerms: null, tokens: null, returned: null,
  };
  private mode: Mode = "unknown";
  private sqlTemplate: string | null = null;
  private bindParameters: SearchDiagnostics["detail"] extends infer D
    ? D extends { bindParameters: infer B } ? B : never : never = null;

  constructor(request: SearchDiagnosticsRequest) { this.request = request; }
  setMode(mode: Mode): void { this.mode = mode; }
  setCounts(values: Partial<SearchDiagnostics["counts"]>): void { Object.assign(this.counts, values); }
  stage(name: StageName, outcome: SearchStageDiagnostic["outcome"], startedAt: number, code?: string): void {
    this.stages[name] = {
      outcome,
      durationMs: Math.max(0, performance.now() - startedAt),
      ...(code ? { code } : {}),
    };
  }
  skipStage(name: StageName): void { this.stages[name] = skipped(); }
  failStage(name: StageName, code: string, startedAt = performance.now()): void {
    this.stages[name] = { outcome: "error", durationMs: Math.max(0, performance.now() - startedAt), code };
  }
  setSql(sql: string, params: readonly unknown[]): void {
    if (this.request.level !== "detail") return;
    this.sqlTemplate = sql;
    this.bindParameters = params.map((value, index) => {
      if (value === null) return { index: index + 1, type: "null" as const };
      if (typeof value === "bigint" || (typeof value === "number" && Number.isInteger(value))) return { index: index + 1, type: "integer" as const };
      if (typeof value === "number") return { index: index + 1, type: "real" as const };
      if (typeof value === "string") return { index: index + 1, type: "text" as const, length: value.length };
      if (value instanceof Uint8Array) return { index: index + 1, type: "blob" as const, length: value.byteLength };
      return { index: index + 1, type: "unknown" as const };
    });
  }
  snapshot(outcome: "success" | "error"): SearchDiagnostics {
    const totalDurationMs = Math.max(0, performance.now() - this.startedAt);
    return {
      schemaVersion: 1,
      requestId: this.request.requestId,
      level: this.request.level,
      outcome,
      mode: this.mode,
      stages: {
        parse: { ...this.stages.parse }, tokenize: { ...this.stages.tokenize },
        compile: { ...this.stages.compile }, database: { ...this.stages.database },
      },
      counts: { ...this.counts },
      totalDurationMs,
      ...(this.request.level === "detail" ? {
        detail: { sqlTemplate: this.sqlTemplate, bindParameters: this.bindParameters ? [...this.bindParameters] : null },
      } : {}),
    };
  }
}

export function safeDiagnosticCode(error: unknown): string {
  if (error && typeof error === "object" && "code" in error &&
      typeof (error as { code?: unknown }).code === "string" &&
      /^[A-Z0-9_]{1,64}$/.test((error as { code: string }).code)) {
    return (error as { code: string }).code;
  }
  return "SEARCH_FAILED";
}
