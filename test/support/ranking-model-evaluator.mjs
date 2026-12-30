/**
 * Evaluation-only ranking models. This module intentionally does not import
 * production search code or alter the public API.
 *
 * Model A mirrors the current flattened positive-term sum.
 * Model B evaluates score attribution recursively through the Boolean AST:
 * AND sums all satisfied required children; OR takes the maximum score among
 * satisfied children; NOT gates eligibility and contributes no score.
 */

function termEvidence(termNode, row, termTokens) {
  const term = termNode.value;
  const tokens = termTokens.get(term) ?? [];
  const uniqueTokens = [...new Set(tokens)];
  const rowTokens = new Set(row.japaneseTokens);
  const ocrMatch = String(row.ocrText ?? "").toLowerCase().includes(term.toLowerCase());
  const matchedTokenCount = uniqueTokens.filter(token => rowTokens.has(token)).length;
  const allTokensMatch = uniqueTokens.length > 0 && matchedTokenCount === uniqueTokens.length;
  let phraseMatch = false;
  if (tokens.length > 0 && row.japaneseTokens.length >= tokens.length) {
    outer: for (let start = 0; start <= row.japaneseTokens.length - tokens.length; start++) {
      for (let offset = 0; offset < tokens.length; offset++) {
        if (row.japaneseTokens[start + offset] !== tokens[offset]) continue outer;
      }
      phraseMatch = true;
      break;
    }
  }
  const partialScore = uniqueTokens.length > 0 && !allTokensMatch
    ? (99 / uniqueTokens.length) * matchedTokenCount
    : 0;
  const score = (ocrMatch ? 400 : 0) +
    (phraseMatch ? 200 : 0) +
    (allTokensMatch ? 100 : partialScore);
  return {
    matched: termMatch(termNode, row, { ocrMatch, matchedTokenCount, phraseMatch }),
    score,
    evidence: { ocrMatch, phraseMatch, allTokensMatch, matchedTokenCount, uniqueTokenCount: uniqueTokens.length },
  };
}

function termMatch(term, row, evidence) {
  if (term.match === "phrase") return evidence.phraseMatch;
  return evidence.ocrMatch || evidence.matchedTokenCount > 0;
}

function extractPositiveTerms(node, negated = false, output = []) {
  switch (node.type) {
    case "term":
      if (!negated) output.push(node.value);
      break;
    case "not":
      extractPositiveTerms(node.node, !negated, output);
      break;
    case "and":
    case "or":
      for (const child of node.nodes) extractPositiveTerms(child, negated, output);
      break;
  }
  return output;
}

function evaluateAst(node, row, termTokens) {
  switch (node.type) {
    case "term":
      return termEvidence(node, row, termTokens);
    case "not": {
      const child = evaluateAst(node.node, row, termTokens);
      return { matched: !child.matched, score: 0, evidence: { not: child } };
    }
    case "and": {
      const children = node.nodes.map(child => evaluateAst(child, row, termTokens));
      const matched = children.every(child => child.matched);
      return {
        matched,
        score: matched ? children.reduce((sum, child) => sum + child.score, 0) : 0,
        evidence: { children },
      };
    }
    case "or": {
      const children = node.nodes.map(child => evaluateAst(child, row, termTokens));
      const satisfied = children.filter(child => child.matched);
      return {
        matched: satisfied.length > 0,
        score: satisfied.length ? Math.max(...satisfied.map(child => child.score)) : 0,
        evidence: { children },
      };
    }
  }
}

export function evaluateRankingModel(model, ast, row, termTokens) {
  const candidate = evaluateAst(ast, row, termTokens);
  if (model === "ast-aware") return candidate;
  if (model !== "flattened") throw new TypeError("Unknown ranking evaluation model: " + model);
  const terms = [...new Set(extractPositiveTerms(ast))];
  const evidence = terms.map(term => ({ term, ...termEvidence({ type: "term", value: term }, row, termTokens) }));
  return {
    matched: candidate.matched,
    score: evidence.reduce((sum, item) => sum + item.score, 0),
    evidence,
  };
}

export function rankEvaluationRows(model, ast, rows, termTokens) {
  return rows
    .map(row => ({ id: row.id, ...evaluateRankingModel(model, ast, row, termTokens) }))
    .filter(row => row.matched)
    .sort((a, b) => b.score - a.score || a.id - b.id);
}
