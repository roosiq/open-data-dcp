// Wikidata adapter: SPARQL endpoint, RDF triples exposed as a view of rows.

import { Problem } from "../lib.js";
import { fetchJson, collect } from "./common.js";

function term(v) {
  const s = String(v).trim();
  if (/^Q\d+$/.test(s)) return "wd:" + s;
  if (/^P\d+$/.test(s)) return "wdt:" + s;
  if (/^(wd|wdt):[A-Za-z0-9_.-]+$/.test(s)) return s;
  if (/^https?:\/\//.test(s)) return "<" + s.replace(/[<>]/g, "") + ">";
  return JSON.stringify(s);
}

export async function run(ds, view, q) {
  const f = q.filters || {};
  const subj = collect(f.subject, "eq", "in");
  const pred = collect(f.predicate, "eq", "in");
  const obj = collect(f.object, "eq", "in");

  if (!subj.length && !pred.length && !obj.length) {
    throw new Problem(
      400,
      "invalid-query",
      "A Wikidata query needs a filter",
      "Give at least one of subject, predicate or object — for example subject wd:Q183 and predicate wdt:P36."
    );
  }

  const where = [];
  if (subj.length) where.push(`VALUES ?subject { ${subj.map(term).join(" ")} }`);
  if (pred.length) where.push(`VALUES ?predicate { ${pred.map(term).join(" ")} }`);
  if (obj.length) where.push(`VALUES ?object { ${obj.map(term).join(" ")} }`);

  const orderBy = (q.order || [])
    .filter((o) => ["subject", "predicate", "object"].includes(o.field))
    .map((o) => `?${o.field} ${o.dir === "desc" ? "DESC" : "ASC"}`)
    .join(" ");

  const sparql =
    "PREFIX wd: <http://www.wikidata.org/entity/> " +
    "PREFIX wdt: <http://www.wikidata.org/prop/direct/> " +
    `SELECT ?subject ?predicate ?object WHERE { ${where.join(" ")} ?subject ?predicate ?object } ` +
    (orderBy ? `ORDER BY ${orderBy} ` : "") +
    `LIMIT ${Number(q.limit) || 20} OFFSET ${Number(q.offset) || 0}`;

  const url = new URL("https://query.wikidata.org/sparql");
  url.searchParams.set("query", sparql);
  url.searchParams.set("format", "json");

  const data = await fetchJson(url.toString(), { headers: { accept: "application/sparql-results+json" } });
  const rows = (data.results?.bindings || []).map((b) => ({
    subject: b.subject?.value ?? "",
    predicate: b.predicate?.value ?? "",
    object: b.object?.value ?? "",
  }));
  return { rows, hasMore: rows.length === q.limit, sources: [url.toString()] };
}
