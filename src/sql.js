// A deliberately small SQL-to-DCP translator for the demo.
// Supported: SELECT cols | * FROM view [WHERE cond (AND cond)*] [ORDER BY f [ASC|DESC], ...] [LIMIT n] [OFFSET n]
// Conditions: =, !=, <>, <, <=, >, >=, IN (...), BETWEEN a AND b, LIKE '%x%', IS [NOT] NULL.

import { Problem, b64urlEncode, stableStringify } from "./lib.js";

const KEYWORDS = new Set([
  "select", "from", "where", "and", "or", "order", "by", "limit", "offset",
  "between", "in", "like", "is", "not", "null", "asc", "desc",
]);

function fail(msg) {
  throw new Problem(400, "invalid-query", "Custom query could not be parsed", msg);
}

function tokenize(sql) {
  const out = [];
  let i = 0;
  const n = sql.length;
  while (i < n) {
    const ch = sql[i];
    if (/\s/.test(ch)) {
      i++;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const q = ch;
      let j = i + 1;
      let buf = "";
      while (j < n) {
        if (sql[j] === q) {
          if (sql[j + 1] === q) {
            buf += q;
            j += 2;
            continue;
          }
          break;
        }
        buf += sql[j++];
      }
      if (j >= n) fail("Unterminated string literal.");
      out.push({ type: "string", value: buf });
      i = j + 1;
      continue;
    }
    if (/[0-9]/.test(ch) || (ch === "-" && /[0-9]/.test(sql[i + 1] || ""))) {
      let j = i + 1;
      while (j < n && /[0-9.]/.test(sql[j])) j++;
      out.push({ type: "number", value: Number(sql.slice(i, j)) });
      i = j;
      continue;
    }
    const two = sql.slice(i, i + 2);
    if ([">=", "<=", "!=", "<>"].includes(two)) {
      out.push({ type: "op", value: two });
      i += 2;
      continue;
    }
    if ("=<>(),;*".includes(ch)) {
      out.push({ type: "punct", value: ch });
      i++;
      continue;
    }
    if (/[A-Za-z_#]/.test(ch)) {
      let j = i;
      while (j < n && /[A-Za-z0-9_.:#\/-]/.test(sql[j])) j++;
      out.push({ type: "word", value: sql.slice(i, j) });
      i = j;
      continue;
    }
    fail(`Unexpected character "${ch}".`);
  }
  return out;
}

export function parseSql(sql) {
  const toks = tokenize(String(sql || ""));
  if (!toks.length) fail("The query is empty. Example: SELECT * FROM worldbank:NY.GDP.PCAP.CD#gdp_per_capita LIMIT 10");
  let pos = 0;
  const peek = (o = 0) => toks[pos + o];
  const isWord = (t, w) => Boolean(t && t.type === "word" && t.value.toLowerCase() === w);
  const take = () => toks[pos++];
  const need = (cond, msg) => {
    if (!cond) fail(msg);
  };
  const expectWord = (w) => {
    const t = take();
    need(isWord(t, w), `Expected ${w.toUpperCase()} near "${t ? t.value : "end of query"}".`);
  };

  function parseValue() {
    const t = take();
    need(t, "Expected a value.");
    if (t.type === "string") return t.value;
    if (t.type === "number") return t.value;
    if (t.type === "word") {
      const low = t.value.toLowerCase();
      if (low === "true") return true;
      if (low === "false") return false;
      if (low === "null") return null;
      return t.value;
    }
    fail(`Expected a value near "${t.value}".`);
  }

  function parseIdent(what) {
    const t = take();
    need(
      t && t.type === "word" && !KEYWORDS.has(t.value.toLowerCase()),
      `Expected ${what} near "${t ? t.value : "end of query"}".`
    );
    return t.value;
  }

  expectWord("select");
  let select = null;
  if (peek() && peek().value === "*") {
    take();
  } else {
    select = [parseIdent("a column name")];
    while (peek() && peek().value === ",") {
      take();
      select.push(parseIdent("a column name"));
    }
  }

  expectWord("from");
  const fromTok = take();
  need(
    fromTok && fromTok.type === "word",
    "Expected a view after FROM, e.g. worldbank:NY.GDP.PCAP.CD#gdp_per_capita."
  );
  const view = fromTok.value;

  const filter = {};
  const addCond = (field, op, value) => {
    filter[field] = filter[field] || {};
    filter[field][op] = value;
  };

  if (peek() && isWord(peek(), "where")) {
    take();
    for (;;) {
      const field = parseIdent("a column name in WHERE");
      const t = peek();
      need(t, `Expected an operator after ${field}.`);
      if (isWord(t, "is")) {
        take();
        let neg = false;
        if (peek() && isWord(peek(), "not")) {
          take();
          neg = true;
        }
        expectWord("null");
        addCond(field, "isNull", !neg);
      } else if (isWord(t, "in")) {
        take();
        need(peek() && peek().value === "(", "Expected ( after IN.");
        take();
        const list = [parseValue()];
        while (peek() && peek().value === ",") {
          take();
          list.push(parseValue());
        }
        need(peek() && peek().value === ")", "Expected ) after the IN list.");
        take();
        addCond(field, "in", list);
      } else if (isWord(t, "between")) {
        take();
        const a = parseValue();
        expectWord("and");
        const b = parseValue();
        addCond(field, "gte", a);
        addCond(field, "lte", b);
      } else if (isWord(t, "like")) {
        take();
        let s = String(parseValue());
        if (s.startsWith("%")) s = s.slice(1);
        if (s.endsWith("%")) s = s.slice(0, -1);
        addCond(field, "contains", s);
      } else {
        const opTok = take();
        const map = { "=": "eq", "!=": "ne", "<>": "ne", ">": "gt", ">=": "gte", "<": "lt", "<=": "lte" };
        const op = opTok && (opTok.type === "op" || opTok.type === "punct") ? map[opTok.value] : null;
        need(op, `Unsupported operator near "${opTok ? opTok.value : "end of query"}". Use =, !=, <, <=, >, >=, IN, BETWEEN or LIKE.`);
        addCond(field, op, parseValue());
      }
      if (peek() && isWord(peek(), "and")) {
        take();
        continue;
      }
      if (peek() && isWord(peek(), "or")) {
        fail("OR is not supported in the demo query language. Send two queries, or use IN (...).");
      }
      break;
    }
  }

  const order = [];
  if (peek() && isWord(peek(), "order")) {
    take();
    expectWord("by");
    for (;;) {
      const field = parseIdent("an ORDER BY field");
      let dir = "asc";
      if (peek() && (isWord(peek(), "asc") || isWord(peek(), "desc"))) {
        dir = take().value.toLowerCase();
      }
      order.push({ field, dir });
      if (peek() && peek().value === ",") {
        take();
        continue;
      }
      break;
    }
  }

  let limit = null;
  let offset = 0;
  if (peek() && isWord(peek(), "limit")) {
    take();
    const t = take();
    need(t && t.type === "number" && Number.isInteger(t.value), "LIMIT needs a whole number.");
    limit = t.value;
  }
  if (peek() && isWord(peek(), "offset")) {
    take();
    const t = take();
    need(t && t.type === "number" && Number.isInteger(t.value) && t.value >= 0, "OFFSET needs a whole number.");
    offset = t.value;
  }
  if (peek() && peek().value === ";") take();
  need(pos === toks.length, `Unexpected text near "${peek() ? peek().value : ""}". Only one SELECT statement is supported.`);

  const input = { view, limit: limit == null ? 100 : limit };
  if (select) input.select = select;
  if (Object.keys(filter).length) input.filter = filter;
  if (order.length) input.order = order;
  if (offset > 0) input.cursor = b64urlEncode(stableStringify({ o: offset }));
  return input;
}
