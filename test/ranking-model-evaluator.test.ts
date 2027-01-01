import assert from "node:assert/strict";
import test from "node:test";
import { evaluateRankingModel, rankEvaluationRows } from "./support/ranking-model-evaluator.mjs";
import type { RankingEvaluationNode } from "./support/ranking-model-evaluator.mjs";

const termTokens = new Map<string, string[]>([
  ["alpha", ["a"]],
  ["beta", ["b"]],
  ["東京特許許可局", ["tokA", "tokB"]],
]);

const row = {
  id: 1,
  ocrText: "alpha beta",
  japaneseTokens: ["a", "b"],
};

test("AST-aware scoring counts repeated identical term evidence once in AND", () => {
  const single = { type: "term" as const, value: "alpha" };
  const duplicate = {
    type: "and" as const,
    nodes: [
      { type: "term" as const, value: "alpha" },
      { type: "term" as const, value: "alpha" },
    ],
  };

  const singleResult = evaluateRankingModel("ast-aware", single, row, termTokens);
  const duplicateResult = evaluateRankingModel("ast-aware", duplicate, row, termTokens);

  assert.equal(duplicateResult.matched, true);
  assert.equal(duplicateResult.score, singleResult.score);
  assert.equal(duplicateResult.evidence.length, 1);
});

test("AST-aware scoring deduplicates the same term across nested AND and OR branches", () => {
  const asts: RankingEvaluationNode[] = [
    {
      type: "and" as const,
      nodes: [
        { type: "term" as const, value: "alpha" },
        {
          type: "or" as const,
          nodes: [
            { type: "term" as const, value: "alpha" },
            { type: "term" as const, value: "beta" },
          ],
        },
      ],
    },
    {
      type: "and" as const,
      nodes: [
        {
          type: "or" as const,
          nodes: [
            { type: "term" as const, value: "alpha" },
            { type: "term" as const, value: "beta" },
          ],
        },
        { type: "term" as const, value: "alpha" },
      ],
    },
  ];

  for (const ast of asts) {
    const result = evaluateRankingModel("ast-aware", ast, row, termTokens);
    assert.equal(result.matched, true);
    assert.equal(result.score, 700);
    assert.equal(result.evidence.length, 1);
  }
});

test("phrase-only evidence removes OCR and all-token bonuses without changing candidates", () => {
  const phrase = {
    type: "term" as const,
    value: "東京特許許可局",
    match: "phrase" as const,
  };
  const rows = [
    { id: 1, ocrText: "OCR phrase absent", japaneseTokens: ["tokA", "tokB"] },
    { id: 2, ocrText: "OCR exact 東京特許許可局", japaneseTokens: ["tokA", "tokB"] },
  ];

  const current = rankEvaluationRows("ast-aware", phrase, rows, termTokens);
  const phraseOnly = rankEvaluationRows("ast-aware-phrase-only", phrase, rows, termTokens);

  assert.deepEqual(current.map(item => item.id), [2, 1]);
  assert.deepEqual(phraseOnly.map(item => item.id), [1, 2]);
  assert.deepEqual(
    phraseOnly.map(item => item.id).sort(),
    current.map(item => item.id).sort(),
  );
  assert.deepEqual(phraseOnly.map(item => item.score), [200, 200]);
});

test("phrase-only scoring does not alter ordinary-term evidence", () => {
  const ordinary = { type: "term" as const, value: "東京特許許可局" };
  const rows = [
    { id: 1, ocrText: "OCR phrase absent", japaneseTokens: ["tokA", "tokB"] },
    { id: 2, ocrText: "OCR exact 東京特許許可局", japaneseTokens: ["tokA", "tokB"] },
  ];

  const current = rankEvaluationRows("ast-aware", ordinary, rows, termTokens);
  const phraseOnlyModel = rankEvaluationRows("ast-aware-phrase-only", ordinary, rows, termTokens);

  assert.deepEqual(current.map(item => item.id), [2, 1]);
  assert.deepEqual(phraseOnlyModel.map(item => item.id), [2, 1]);
});
