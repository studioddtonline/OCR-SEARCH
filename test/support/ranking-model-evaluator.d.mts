export type RankingEvaluationNode =
  | { type: "term"; value: string; match?: "phrase" }
  | { type: "and" | "or"; nodes: RankingEvaluationNode[] }
  | { type: "not"; node: RankingEvaluationNode };

export interface RankingEvaluationDocument {
  ocrText?: string | null;
  japaneseTokens: string[];
}

export interface RankingEvaluationRow extends RankingEvaluationDocument {
  id: number;
}

export interface RankingEvaluationResult {
  id: number;
  matched: boolean;
  score: number;
  evidence: unknown[];
}

export function evaluateRankingModel(
  model: "flattened" | "ast-aware" | "ast-aware-phrase-only",
  ast: RankingEvaluationNode,
  row: RankingEvaluationDocument,
  termTokens: ReadonlyMap<string, readonly string[]>,
): Omit<RankingEvaluationResult, "id">;

export function rankEvaluationRows(
  model: "flattened" | "ast-aware" | "ast-aware-phrase-only",
  ast: RankingEvaluationNode,
  rows: readonly RankingEvaluationRow[],
  termTokens: ReadonlyMap<string, readonly string[]>,
): RankingEvaluationResult[];
