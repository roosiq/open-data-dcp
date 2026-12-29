# Talk to public data

**A semantic layer and conversational front door for public data — where publishers already host it.**

Talk to public data is the reference web app for **DCP 0.1**, a small open protocol for describing public datasets with DCAT 3 JSON-LD, finding the right source by meaning, querying a table view, and getting a receipt that says where the answer came from and how it was produced. This repository contains the specification, the working reference implementation, and a verification pipeline.

- **Live demo:** [data.ryancook.name](https://data.ryancook.name/)
- **Documentation:** [data.ryancook.name/docs.html](https://data.ryancook.name/docs.html)
- **Protocol spec:** [`public/spec.md`](public/spec.md)
- **OpenAPI:** [data.ryancook.name/dcp/openapi.json](https://data.ryancook.name/dcp/openapi.json)

![DCP 0.1 architecture](public/brand/architecture.svg)

## What it does

- **Ask** takes a plain-language question and returns a sourced table — or an explicit refusal with the reason no figure can be given.
- **Discover** searches a metadata graph of concepts, datasets, distributions and fields without reading rows.
- **Explore** previews rows, builds queries, runs a small SQL subset, and opens verified connectors through the same query engine.
- **Verify** records licence evidence and origin review before any content read, profiles schemas with bounded readers, and publishes metadata-only connector profiles.

DCP 0.1 uses DCAT 3 JSON-LD for dataset descriptions, Frictionless Table Schema for table views, SPDX-style licence references, RFC 9457 problem documents, and only five small `dcp:` additions (`dcp:shape`, `dcp:filter`, `dcp:schema`, `dcp:rowCount`, `dcp:maxPageSize`).

## Run locally

Requirements: Node.js 24 or later.

```bash
git clone https://github.com/roosiq/open-data-dcp.git
cd open-data-dcp
npm install
npm test

node server/origin.mjs
# open http://127.0.0.1:8817/
```

The checked-in metadata index lives under `public/index/v1/`. `npm run harvest:check` validates it without network access. The optional Cloudflare Workers path is available through `npm run dev`.

## Verification model

Publisher rows are never copied into a permanent platform warehouse. The durable layer contains metadata, evidence and profiles.

1. **Inventory** — every distribution gets a stable ID; duplicate fetch URLs are deduplicated while provenance stays attached to every distribution.
2. **Rights and origins** — exact-asset licence evidence and a reviewed exact origin are required before a content read.
3. **Reachability** — HEAD-first probes record availability and content type under per-host pacing.
4. **Bounded profiles** — eligible CSV/TSV, JSON/NDJSON and GeoJSON resources are parsed under fixed limits to infer observed schema fields and a checksum.
5. **Published registry** — metadata-only profiles carry adapter, canonical URL, observed fields, licence evidence and expiry; the runtime queries only active, unexpired, eligible profiles.
6. **Receipts and replay** — answers and queries expose source, publisher, retrieval time, filters, calculation, licence and a replay link.

The public demo currently indexes 813 dataset records and 2,120 distributions; the live service reports current active-connector and coverage counts in `/assets/v1/manifest.json` and `/dcp/datasets`.

## Hugging Face and Kaggle

Two live catalog sources extend the registry beyond government portals:

- `huggingface:catalog` — Hugging Face Hub public dataset metadata plus a `files` view for a repository.
- `kaggle:catalog` — public Kaggle dataset metadata plus a `files` view for a dataset.

Both have `datasets` and `files` views, work for public listings without credentials, exclude private repositories, and return each dataset's recorded licence column for checking before reuse. They are live query sources, not a bulk row copy.

Optional server-side credentials are read from environment/Wrangler secrets only:

- `HF_TOKEN` — Hugging Face bearer token (API token or OAuth-issued token; OAuth metadata at `https://huggingface.co/docs/hub/oauth`).
- `KAGGLE_API_TOKEN` or `KAGGLE_OAUTH_ACCESS_TOKEN` — Kaggle bearer token (including `KGAT_…` OAuth access tokens); or legacy `KAGGLE_USERNAME` + `KAGGLE_KEY` for Basic auth.

`GET /dcp/auth` reports configuration state, mechanism and provider OAuth metadata without returning credential values. The browser never submits tokens. See `/docs.html#providers` for the current authentication boundary and examples.

## Repository map

| Path | What lives there |
|---|---|
| `src/` | Worker entry, DCAT/OpenAPI generation, query engine, SQL translator, adapters, question planner, node graph and verification modules |
| `src/assets/` | Inventory, rights resolver, probes, bounded readers, schema profiler, registry, runtime and publication pipeline |
| `public/` | Hosted UI, docs page, brand assets, spec, metadata index and verified profile shards |
| `scripts/` | Harvest, graph build, asset verification, publication and browser verification utilities |
| `data/` | Ontology, licence rules, reviewed evidence, origin allowlist and verification state |
| `test/` | Node test suites for safety, adapters, questions, graph tools and asset verification |

## Limits

- External portal harvests are bounded samples, not complete catalogues. A miss in the index is not proof that a dataset does not exist.
- Metadata-only records are not connected sources. Unknown or unconfirmed licences block publisher row reads.
- The natural-language Ask planner currently uses the core semantic mappings; verified connectors are queryable through Explore, `/dcp/assets`, `/dcp/query` and `/dcp/sql`.
- The demo runs without paid services or a permanent row store.

## Open source

- Code: [MIT](LICENSE)
- Documentation and specification: [CC BY 4.0](LICENSE-DOCS)
- Contributions: [CONTRIBUTING.md](CONTRIBUTING.md)
- Security: [SECURITY.md](SECURITY.md)
- Community: [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md)

The product name is **Talk to public data**; the protocol is **DCP 0.1**. The visual system follows the **Concrete / Ash — Field Ledger (Candidate C)** direction: dark `#0d0d0c` field, ash ink `#e9e7e1`, grain, hairline rules, zero radius, League Spartan display, Instrument Sans body and IBM Plex Mono metadata. Brand and UI tokens live in `public/style.css`; fonts are vendored under `public/fonts/` with their OFL licences.
