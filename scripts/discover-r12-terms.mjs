#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";

function usage() {
  console.error("Usage: node scripts/discover-r12-terms.mjs <extension-path> <terms-file>");
  console.error("terms-file: UTF-8, one candidate Japanese query term per line; blank lines and # comments are ignored.");
  process.exitCode = 2;
}

const [, , extensionArg, termsFile] = process.argv;
if (!extensionArg || !termsFile) {
  usage();
} else {
  const extensionPath = resolve(extensionArg);
  const candidates = [...new Set(readFileSync(resolve(termsFile), "utf8")
    .split(/\\r?\\n/u)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.startsWith("#")))];

  const db = new DatabaseSync(":memory:", { allowExtension: true });
  try {
    db.loadExtension(extensionPath, "sqlite3_vaporetto_init");
    db.enableLoadExtension(false);
    const split = db.prepare("SELECT vaporetto_split(?, ' ') AS tokens");
    const tokenized = candidates.map(term => {
      const raw = String(split.get(term)?.tokens ?? "").split(/\\s+/u).filter(Boolean);
      const tokens = [...new Set(raw)];
      return { term, tokens };
    });
    const eligible = tokenized.filter(item => item.tokens.length === 2);
    const selected = [];

    // Exact depth-first search for a pairwise-disjoint set. Candidate order is
    // preserved, making the result deterministic for a fixed input file/model.
    function find(start, used) {
      if (selected.length === 16) return true;
      if (selected.length + eligible.length - start < 16) return false;
      for (let i = start; i < eligible.length; i++) {
        const item = eligible[i];
        if (item.tokens.some(token => used.has(token))) continue;
        selected.push(item);
        for (const token of item.tokens) used.add(token);
        if (find(i + 1, used)) return true;
        selected.pop();
        for (const token of item.tokens) used.delete(token);
      }
      return false;
    }

    const found = find(0, new Set());
    process.stdout.write(JSON.stringify({
      candidateCount: candidates.length,
      exactlyTwoUniqueTokens: eligible.length,
      found16PairwiseDisjointTerms: found,
      selected: found ? selected : [],
      eligible: eligible.map(item => ({ term: item.term, tokens: item.tokens })),
      rejected: tokenized.filter(item => item.tokens.length !== 2)
        .map(item => ({ term: item.term, tokenCount: item.tokens.length, tokens: item.tokens })),
    }, null, 2) + "\\n");
    if (!found) process.exitCode = 1;
  } finally {
    db.close();
  }
}
