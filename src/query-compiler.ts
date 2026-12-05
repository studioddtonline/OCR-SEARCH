import type { QueryNode } from "./query.js";

export interface CompiledQuery {
  sql: string;
  params: Array<string | number>;
}

function quoteFts5Token(token: string): string {
  return `"${token.replaceAll('"', '""')}"`;
}

function quoteFts5Phrase(tokens: readonly string[]): string {
  return `"${tokens.join(" ").replaceAll('"', '""')}"`;
}

/**
 * Compile one AST against the live OCR database. Normal terms combine the
 * ordinary OCR predicate with Japanese FTS5 rowids when available. Phrase
 * terms use only the ordered token phrase in the Japanese FTS5 index.
 */
export function compileQuery(
  node: QueryNode,
  japaneseMatches: ReadonlyMap<string, readonly string[]> = new Map(),
): CompiledQuery {
  switch (node.type) {
    case "term": {
      const tokens = japaneseMatches.get(node.value) ?? [];
      if (node.match === "phrase") {
        if (tokens.length === 0) return { sql: "0", params: [] };
        return {
          sql: `si.id IN (
            SELECT rowid
            FROM ocr_search_japanese.japanese_fts
            WHERE japanese_fts MATCH ?
          )`,
          params: [quoteFts5Phrase(tokens)],
        };
      }
      const standard = compileTerm(node.value);
      if (tokens.length === 0) return standard;
      const match = [...new Set(tokens)].map(quoteFts5Token).join(" OR ");
      return {
        sql: `((${standard.sql}) OR si.id IN (
          SELECT rowid
          FROM ocr_search_japanese.japanese_fts
          WHERE japanese_fts MATCH ?
        ))`,
        params: [...standard.params, match],
      };
    }
    case "and":
    case "or": {
      const children = node.nodes.map(child => compileQuery(child, japaneseMatches));
      const operator = node.type === "and" ? "AND" : "OR";
      return {
        sql: `(${children.map(child => `(${child.sql})`).join(` ${operator} `)})`,
        params: children.flatMap(child => child.params),
      };
    }
    case "not": {
      const child = compileQuery(node.node, japaneseMatches);
      return { sql: `(NOT (${child.sql}))`, params: child.params };
    }
  }
}

function compileTerm(value: string): CompiledQuery {
  if ([...value].length <= 2) {
    return { sql: "instr(COALESCE(si.ocr_text, ''), ?) > 0", params: [value] };
  }
  return {
    sql: "si.id IN (SELECT rowid FROM images_fts WHERE images_fts MATCH ?)",
    params: [`"${value.replaceAll('"', '""')}"`],
  };
}
