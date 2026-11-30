import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";

test("Japanese Worker is limited to Vaporetto tokenization for unified AST search", () => {
  const workerPath = resolve(import.meta.dirname, "../src/japanese/worker.mjs");
  const source = readFileSync(workerPath, "utf8");
  assert.match(source, /vaporetto_split\(\?, ' '\)/);
  assert.match(source, /message\.tokenizeOnly !== true/);
  assert.match(source, /queryTokens/);
  assert.doesNotMatch(source, /bm25\s*\(/i);
  assert.doesNotMatch(source, /ORDER BY score/i);
});
