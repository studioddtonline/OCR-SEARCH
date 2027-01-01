/**
 * Evaluation-only ranking models. This module intentionally does not import
 * production search code or alter the public API.
 *
 * Model A mirrors the current flattened positive-term sum.
 * Model B evaluates score attribution recursively through the Boolean AST:
 * AND merges evidence from all satisfied children; OR selects the satisfied
 * child with the highest deduplicated evidence score; NOT gates matching.
 *
 * Model B's evidence identity is (match mode, exact term value). Repeated
 * occurrences of that identity contribute once when AND branches are merged.
 * Ordinary and phrase terms with the same value remain distinct evidence.
 */

function termEvidence(termNode, row, termTokens, phraseOnly = false) {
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
  const score = termNode.match === "phrase" && phraseOnly
    ? (phraseMatch ? 200 : 0)
    : (ocrMatch ? 400 : 0) +
      (phraseMatch ? 200 : 0) +
      (allTokensMatch ? 100 : partialScore);
  return {
    matched: termMatch(termNode, { ocrMatch, matchedTokenCount, phraseMatch }),
    score,
    evidence: { ocrMatch, phraseMatch, allTokensMatch, matchedTokenCount, uniqueTokenCount: uniqueTokens.length },
  };
}

function termMatch(term, evidence) {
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

function evidenceIdentity(node) {
  return JSON.stringify([node.match === "phrase" ? "phrase" : "term", node.value]);
}

function scoreEvidenceMap(evidenceMap) {
  let score = 0;
  for (const item of evidenceMap.values()) score += item.score;
  return score;
}

function evaluateAst(node, row, termTokens, phraseOnly = false) {
  switch (node.type) {
    case "term": {
      const result = termEvidence(node, row, termTokens, phraseOnly);
      const evidenceMap = new Map();
      if (result.matched) evidenceMap.set(evidenceIdentity(node), { term: node.value, match: node.match ?? "term", ...result });
      return { matched: result.matched, evidenceMap };
    }
    case "not": {
      const child = evaluateAst(node.node, row, termTokens, phraseOnly);
      return { matched: !child.matched, evidenceMap: new Map() };
    }
    case "and": {
      const children = node.nodes.map(child => evaluateAst(child, row, termTokens, phraseOnly));
      const matched = children.every(child => child.matched);
      const evidenceMap = new Map();
      if (matched) {
        for (const child of children) {
          for (const [identity, evidence] of child.evidenceMap) {
            if (!evidenceMap.has(identity)) evidenceMap.set(identity, evidence);
          }
        }
      }
      return { matched, evidenceMap };
    }
    case "or": {
      const satisfied = node.nodes
        .map(child => evaluateAst(child, row, termTokens, phraseOnly))
        .filter(child => child.matched);
      if (!satisfied.length) return { matched: false, evidenceMap: new Map() };
      let best = satisfied[0]!;
      for (const candidate of satisfied.slice(1)) {
        if (scoreEvidenceMap(candidate.evidenceMap) > scoreEvidenceMap(best.evidenceMap)) best = candidate;
      }
      return { matched: true, evidenceMap: new Map(best.evidenceMap) };
    }
  }
}

export function evaluateRankingModel(model, ast, row, termTokens) {
  if (model === "ast-aware" || model === "ast-aware-phrase-only") {
    const result = evaluateAst(ast, row, termTokens, model === "ast-aware-phrase-only");
    const evidence = [...result.evidenceMap.values()];
    return {
      matched: result.matched,
      score: scoreEvidenceMap(result.evidenceMap),
      evidence,
    };
  }
  if (model !== "flattened") throw new TypeError("Unknown ranking evaluation model: " + model);
  const candidate = evaluateAst(ast, row, termTokens);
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
