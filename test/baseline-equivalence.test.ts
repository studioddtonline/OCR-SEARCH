import assert from "node:assert/strict";
import test from "node:test";
import { createStandardSearchFixture } from "./support/standard-search-fixture.mjs";
import { OcrRepository } from "./baseline/repository.js";
import { StandardSearchRepository } from "../src/standard-search.js";
import { extractPositiveTerms, parseSearchQuery } from "../src/query.js";

interface FixtureQuery {
  query: unknown;
  label?: string;
  reviewed?: boolean;
  limit?: number;
  offset?: number;
  afterId?: number;
  snippetLength?: number;
}
interface FixtureCase {
  id: string;
  queries: FixtureQuery[];
}

test("extracted standard search matches the pinned source implementation exactly", async () => {
  const { readFileSync } = await import("node:fs");
  const { resolve } = await import("node:path");
  const baseline = JSON.parse(readFileSync(resolve(import.meta.dirname, "fixtures/standard-search-baseline.json"), "utf8")) as { cases: FixtureCase[] };

  for (const scenario of baseline.cases) {
    const sourceDb = createStandardSearchFixture(scenario.id);
    const extractedDb = createStandardSearchFixture(scenario.id);
    const source = new OcrRepository(sourceDb);
    try {
      for (let index = 0; index < scenario.queries.length; index += 1) {
        const query = scenario.queries[index]!;
        const limit = query.limit ?? 20;
        const offset = query.offset ?? 0;
        const snippetLength = query.snippetLength ?? 160;
        // The pinned implementation is ID-ordered. Fetch its full matching
        // candidate set, then apply the new documented ranking and page boundary.
        const sourceRows = source.search({
          query: query.query,
          ...(query.label === undefined ? {} : { label: query.label }),
          ...(query.reviewed === undefined ? {} : { reviewed: query.reviewed }),
          limit: 1000,
          offset: 0,
          ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
          snippetLength,
        });
        const positiveTerms = [...new Set(extractPositiveTerms(parseSearchQuery(query.query)))];
        const rankedRows = [...sourceRows.results].sort((left, right) => {
          const score = (row: typeof left) => {
            const text = String(sourceDb.prepare("SELECT ocr_text FROM source_images WHERE id = ?").get(row.id)?.ocr_text ?? "").toLowerCase();
            return positiveTerms.reduce(
              (total, term) => total + (text.includes(term.toLowerCase()) ? 400 : 0),
              0,
            );
          };
          const reviewedRank = (row: typeof left) => row.reviewed !== 0 ? 1 : 0;
          return score(right) - score(left) ||
            reviewedRank(right) - reviewedRank(left) ||
            left.id - right.id;
        });
        const pageRows = rankedRows.slice(offset, offset + limit);
        const hasMore = rankedRows.length > offset + limit;
        const expected = {
          results: pageRows,
          returned: pageRows.length,
          offset,
          limit,
          hasMore,
          nextAfterId: hasMore && pageRows.length ? pageRows[pageRows.length - 1]!.id : null,
        };
        const extracted = new StandardSearchRepository(extractedDb, { snippetLength });
        try {
          const actual = await extracted.search({
            query: query.query,
            ...(query.label === undefined ? {} : { label: query.label }),
            ...(query.reviewed === undefined ? {} : { reviewed: query.reviewed }),
            limit,
            offset,
            ...(query.afterId === undefined ? {} : { afterId: query.afterId }),
          });
          // The extracted package intentionally exposes normalized public field names.
          // Translate only the hit shape back to the pinned source contract so this
          // test continues to compare search semantics, pagination and snippets.
          const comparable = {
            ...actual,
            results: actual.results.map(({ id, label, fileName, reviewed, snippet }) => ({
              id,
              file_path: label,
              file_name: fileName,
              reviewed,
              snippet,
            })),
          };
          assert.deepEqual(comparable, expected, `${scenario.id} query #${index + 1}`);
        } finally {
          extracted.close();
        }
      }
    } finally {
      sourceDb.close();
      extractedDb.close();
    }
  }
});
