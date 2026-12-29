# Proposed origin additions — rights-confirmed assets (v1)

**Status:** Proposal only. `data/publisher-origins.json` was not modified; human approval is required before any allowlist change.  
**Reviewed:** 2026-12-29 (HTTPS checks ~18:40–18:50 UTC)  
**Inputs:** `data/licence-evidence/candidates/v1.candidates.json` (175 asset-scoped confirmed-open records), `public/index/v1/` shards, `data/publisher-origins.json`, `data/origin-review/queue.json`.  
**Machine-readable evidence:** `data/origin-review/proposed-additions.json`

## Counts

| Measure | Origins | Assets |
|---|---:|---:|
| Exact HTTPS origins used by the 175 candidate assets | 38 | 174 |
| — already in `data/publisher-origins.json` | 4 | 11 |
| — remaining, reviewed here | 34 | 163 |
| — **propose-approve** | **22** | **141** |
| — needs-review | 8 | 12 |
| — reject | 4 | 10 |

- One of the 175 rights-confirmed assets has no URL (`data.europa.eu:es-gopeg-wfs-bu:d61bf3f9-5b59-480a-9f1f-465953fe525b`), so 174 assets map to 38 exact origins.
- The 175 rights-confirmed assets belong to 92 unique dataset records.
- **Proposed count: 22 origins covering 141 assets.** These are proposals, not production approvals.
- Already allowlisted origins (unchanged): `data.novascotia.ca` (7 assets, 1 dataset), `open.canada.ca` (2, 1), `ec.europa.eu` (1, 1), `www.statcan.gc.ca` (1, 1).

## Method

Each of the 34 remaining exact origins was checked over public HTTPS on 2026-12-29: public DNS resolution, strict TLS handshake with hostname verification, homepage GET, `/robots.txt` GET, and one HEAD (or bounded GET where HEAD was not supported) on a sample asset URL. Probes used User-Agent `open-data-dcp-origin-review/1.0 (+https://data.ryancook.name/)`, at least 1.1 s spacing per host, at most 6 concurrent requests globally, and 15 s timeouts. No certificate checks, blocks, or rate limits were bypassed.

- **propose-approve:** public DNS, valid host-matching TLS certificate, clear publisher/record-domain correspondence, and a substantive HTTPS service response (2xx, or a live API response).
- **needs-review:** identity or TLS partially supported but verification incomplete/blocked (TLS failure, timeout, connection reset, all-request 403, or explicit AI-agent robots restriction).
- **reject:** shared user-content, raw-asset, or URL-shortener host where exact-origin approval cannot establish publisher ownership and would grant broad third-party content access.

## Origin review (sorted by asset count)

| Origin | Assets | Datasets | Sources | HTTP result | Host identity evidence | Recommendation |
|---|---:|---:|---|---|---|---|
| https://www.opendata.maggioli.cloud | 34 | 34 | data.europa.eu | home 200 “Benvenuti - Portale Dati Aperti Maggioli”; asset 200 text/csv | cert CN=*.opendata.maggioli.cloud (Google Trust Services); page “Benvenuti - Portale Dati Aperti Maggioli” | **propose-approve** |
| https://dati.toscana.it | 30 | 8 | data.europa.eu | home 200 “Benvenuti - OpenData - Regione Toscana”; asset 200 text/csv | cert Regione Toscana, CN=dati.toscana.it (Telecom Italia Trust Technologies S.R.L.); page “Benvenuti - OpenData - Regione Toscana” | **propose-approve** |
| https://ws.cso.ie | 16 | 4 | data.europa.eu | home 403 “403 - Forbidden: Access is denied.”; asset 200 text/csv | cert Central Statistics Office, CN=*.cso.ie (DigiCert Inc); page “403 - Forbidden: Access is denied.” | **propose-approve** |
| https://www.dati.lombardia.it | 15 | 3 | data.europa.eu | home 200; asset 410 text/csv | cert CN=www.dati.lombardia.it (GlobalSign nv-sa); page “Regione Lombardia (og:site_name)” | **propose-approve** |
| https://opendata.comune.palermo.it | 7 | 6 | data.europa.eu | home 200 “Portale Open Data - Comune di Palermo”; asset 200 text/csv | cert SISPI SISTEMA PALERMO INNOVAZIONE S.P.A., CN=*.comune.palermo.it (DigiCert, Inc.); page “Portale Open Data - Comune di Palermo” | **propose-approve** |
| https://naxos.getmap.gr | 6 | 1 | data.europa.eu | home 200; asset 200 application/xml | cert CN=naxos.getmap.gr (Let's Encrypt) | **propose-approve** |
| https://docs.google.com | 5 | 3 | data.europa.eu | home 200; asset 200 text/csv | cert CN=*.google.com (Google Trust Services) | **reject** |
| https://www.provincia.bz.it | 4 | 2 | data.europa.eu | home 200; asset 200 text/html | cert CN=www.provincia.bz.it (DigiCert Inc) | **propose-approve** |
| https://appc.provincia.bz.it | 3 | 1 | data.europa.eu | home 200 “Bevölkerungsschutz \| Autonome Provinz Bozen - ”; asset 200 text/html | cert CN=appc.provincia.bz.it (DigiCert Inc); page “Bevölkerungsschutz \| Autonome Provinz Boze” | **propose-approve** |
| https://doc.statbel.fgov.be | 3 | 2 | data.europa.eu | home 400; asset 200 application/pdf | cert CN=doc.statbel.fgov.be (DigiCert Inc) | **propose-approve** |
| https://geoservices2.civis.bz.it | 3 | 1 | data.europa.eu | home 200 “GeoServer: Redirecting”; asset 200 application/xml | cert INFORMATICA ALTO ADIGE SPA, CN=*.civis.bz.it (Sectigo Limited); page “GeoServer: Redirecting” | **propose-approve** |
| https://opendata.cityofathens.gr | 3 | 3 | data.europa.eu | home 200 “OpenData - CityOfAthens”; asset 200 application/octet-stream | cert CN=*.cityofathens.gr (Sectigo Limited); page “OpenData - CityOfAthens” | **needs-review** |
| https://share.scb.se | 3 | 3 | data.europa.eu | home 200; asset 200 text/xml | cert CN=*.scb.se (Let's Encrypt) | **propose-approve** |
| https://astat.provincia.bz.it | 2 | 1 | data.europa.eu | home 200 “Landesinstitut für Statistik ASTAT \| Autonome ”; asset 200 text/html | cert CN=astat.provincia.bz.it (DigiCert Inc); page “Landesinstitut für Statistik ASTAT \| Auton” | **propose-approve** |
| https://astat.provinz.bz.it | 2 | 1 | data.europa.eu | home 200 “Landesinstitut für Statistik ASTAT \| Autonome ”; asset 200 text/html | cert CN=astat.provinz.bz.it (DigiCert Inc); page “Landesinstitut für Statistik ASTAT \| Auton” | **propose-approve** |
| https://ckan.datenplattform.heidelberg.de | 2 | 1 | data.europa.eu | error (DEPTH_ZERO_SELF_SIGNED_CERT); asset error (DEPTH_ZERO_SELF_SIGNED_CERT) | TLS invalid: DEPTH_ZERO_SELF_SIGNED_CERT | **needs-review** |
| https://data.worldbank.org | 2 | 2 | registry | home 403 “Just a moment...”; asset 403 text/html | cert CN=data.worldbank.org (Google Trust Services); page “Just a moment...” | **needs-review** |
| https://geoservices1.civis.bz.it | 2 | 1 | data.europa.eu | home 200 “GeoServer: Redirecting”; asset 200 application/xml | cert INFORMATICA ALTO ADIGE SPA, CN=*.civis.bz.it (Sectigo Limited); page “GeoServer: Redirecting” | **propose-approve** |
| https://geoservices8.civis.bz.it | 2 | 1 | data.europa.eu | home 200 “GeoServer: Redirecting”; asset 200 text/xml | cert INFORMATICA ALTO ADIGE SPA, CN=*.civis.bz.it (Sectigo Limited); page “GeoServer: Redirecting” | **propose-approve** |
| https://geoservizi.regione.liguria.it | 2 | 1 | data.europa.eu | home 403 “403 Forbidden”; asset 200 text/xml | cert Regione Liguria, CN=*.regione.liguria.it (Actalis S.p.A.); page “403 Forbidden” | **propose-approve** |
| https://github.com | 2 | 1 | data.europa.eu | home 200 “GitHub · Change is constant. GitHub keeps you ”; asset 200 text/html | cert CN=github.com (Let's Encrypt); page “GitHub · Change is constant. GitHub keeps ” | **reject** |
| https://irisapi.nso.gov.mt | 2 | 2 | data.europa.eu | home 403 “403 - Forbidden: Access is denied.”; asset 405 | cert The Government of Malta, CN=*.nso.gov.mt (Sectigo Limited); page “403 - Forbidden: Access is denied.” | **propose-approve** |
| https://raw.githubusercontent.com | 2 | 2 | data.europa.eu | home 200 “GitHub · Change is constant. GitHub keeps you ”; asset 200 text/plain | cert CN=*.github.io (Let's Encrypt); page “GitHub · Change is constant. GitHub keeps ” | **reject** |
| https://api.smartdatanet.it | 1 | 1 | data.europa.eu | error (timeout); asset error (timeout) | TLS invalid: tls timeout | **needs-review** |
| https://data.gov.gr | 1 | 1 | data.europa.eu | home 403; asset 403 | cert CN=*.data.gov.gr (DigiCert Inc) | **needs-review** |
| https://geodata.scb.se | 1 | 1 | data.europa.eu | home 200; asset 200 text/xml | cert CN=*.scb.se (Let's Encrypt) | **propose-approve** |
| https://goo.gl | 1 | 1 | data.europa.eu | home 400 “Invalid Dynamic Link”; asset 200 text/csv | cert CN=*.google.com (Google Trust Services); page “Invalid Dynamic Link” | **reject** |
| https://nastat.navarra.es | 1 | 1 | data.europa.eu | error (timeout); asset error (timeout) | TLS invalid: tls timeout | **needs-review** |
| https://openalex.org | 1 | 1 | registry | home 200 “OpenAlex: The open catalog to the global resea”; asset 200 text/html | cert CN=openalex.org (Google Trust Services); page “OpenAlex: The open catalog to the global r” | **propose-approve** |
| https://srvcarto.regione.liguria.it | 1 | 1 | data.europa.eu | home 200 “Home - geoportal Regione Liguria”; asset 200 text/html | cert Regione Liguria, CN=*.regione.liguria.it (Actalis S.p.A.); page “Home - geoportal Regione Liguria” | **propose-approve** |
| https://stat.nbb.be | 1 | 1 | data.europa.eu | error (ECONNRESET); asset error (ECONNRESET) | cert Banque Nationale de Belgique SA, CN=*.nbb.be (GlobalSign nv-sa) | **needs-review** |
| https://www.comune.sassari.it | 1 | 1 | data.europa.eu | error (UNABLE_TO_VERIFY_LEAF_SIGNATURE); asset error (UNABLE_TO_VERIFY_LEAF_SIGNATURE) | TLS invalid: UNABLE_TO_VERIFY_LEAF_SIGNATURE | **needs-review** |
| https://www.dati.gov.it | 1 | 1 | data.europa.eu | home 200 “Home Page \| dati.gov.it”; asset 200 text/csv | cert CN=dati.gov.it (Amazon); page “Home Page \| dati.gov.it” | **propose-approve** |
| https://www.wikidata.org | 1 | 1 | registry | home 200 “Wikidata”; asset 200 text/html | cert CN=*.wikipedia.org (Let's Encrypt); page “Wikidata” | **propose-approve** |

Per-origin dataset counts are unique dataset records within that origin; one dataset with assets on multiple origins is counted in each origin.

## Needs review (8 origins, 12 assets)

- `https://ckan.datenplattform.heidelberg.de` (2 assets) — TLS presents a self-signed `O=Acme Co, CN=Kubernetes Ingress Controller Fake Certificate` with hostname mismatch; no HTTPS content retrievable under validation.
- `https://data.worldbank.org` (2) — valid `CN=data.worldbank.org` certificate and clear World Bank identity, but homepage, robots.txt and sample asset all return 403 Cloudflare "Just a moment..." challenge; `api.worldbank.org` is already allowlisted.
- `https://opendata.cityofathens.gr` (3) — valid certificate and "OpenData - CityOfAthens" page; `robots.txt` explicitly disallows AI/LLM agents (GPTBot, ClaudeBot, CCBot, PerplexityBot and others) with `Crawl-delay: 10`. Policy decision needed.
- `https://api.smartdatanet.it` (1) — DNS resolves to public 158.102.203.202 but TCP/TLS on 443 timed out after 25 s; no certificate or HTTP result.
- `https://data.gov.gr` (1) — valid `*.data.gov.gr` certificate, but homepage, robots.txt and sample asset all return 403 with empty body.
- `https://nastat.navarra.es` (1) — DNS resolves to public 176.12.84.29 but TCP/TLS on 443 timed out after 25 s; no certificate or HTTP result.
- `https://stat.nbb.be` (1) — valid `*.nbb.be` certificate (`O=Banque Nationale de Belgique SA`), but every HTTP request is reset by peer (ECONNRESET).
- `https://www.comune.sassari.it` (1) — TLS chain incomplete/mismatched: leaf `CN=*.comune.sassari.it` issued by "RapidSSL G5 TLS RSA4096 SHA384 2022 CA1", server sends "RapidSSL TLS RSA CA G1"; strict verification fails.

## Reject (4 origins, 10 assets) — suspicious / high-risk hosts

- `https://docs.google.com` (5 assets, 3 datasets) — shared Google Docs host. Homepage redirects to accounts.google.com sign-in; published-sheet CSV redirects 307/302 to `doc-*-sheets.googleusercontent.com`. TLS identifies Google only; no publisher ownership. Google terms/privacy are operator terms, not dataset licence.
- `https://github.com` (2, 1) — shared code host; sample asset is an HTML blob page in `INSPIRE-MIF/technical-guidelines`. The publisher (Provincia Autonoma di Bolzano) does not own the host or clearly the repository.
- `https://raw.githubusercontent.com` (2, 2) — raw user-content host; files are in user repositories `giovinazzoTD/popolazione` and `RTDLIZZANO/Comune_di_Lizzano`; mutable with no ownership verification.
- `https://goo.gl` (1, 1) — URL shortener; `/M8koO5` returns 302 to a `docs.google.com` spreadsheet export, then 307 to `googleusercontent.com`. Mutable redirect; resolve and review the final publisher URL instead.

## Propose-approve notes (22 origins, 141 assets)

- Largest blocks: `www.opendata.maggioli.cloud` (34), `dati.toscana.it` (30), `ws.cso.ie` (16), `www.dati.lombardia.it` (15), `opendata.comune.palermo.it` (7), `naxos.getmap.gr` (6) — 108 of 141 assets.
- Rate/robots limits to honor:
  - `www.opendata.maggioli.cloud`, `dati.toscana.it`: `robots.txt` sets `Crawl-Delay: 10` and disallows `/dataset/rate/`, `/revision/`, `/dataset/*/history`, `/api/`.
  - `www.dati.lombardia.it`: `Crawl-delay: 1`.
  - `www.dati.gov.it`: `robots.txt` returns 403 (could not be read).
- Off-origin redirects (exact-origin allowlist needs separate review of targets if redirects are followed):
  - `www.provincia.bz.it` → `home.provincia.bz.it` (homepage) and `natura-territorio.provincia.bz.it` (sample asset)
  - `appc.provincia.bz.it` → `protezione-civile.provincia.bz.it`
  - `astat.provinz.bz.it` → `astat.provincia.bz.it` (sibling in this proposed list)
  - `srvcarto.regione.liguria.it` → `geoportal.regione.liguria.it`
- Vendor/third-party hosting caveats (ownership is evidenced via portal/dataset identity, not a publisher apex domain):
  - `www.opendata.maggioli.cloud` is Maggioli S.p.A.'s multi-tenant municipal portal (34 municipalities).
  - `geoservices1/2/8.civis.bz.it` certificate `O=INFORMATICA ALTO ADIGE SPA` (provincial IT company); `www.dati.lombardia.it` is a Socrata portal; `opendata.comune.palermo.it` certificate `O=SISPI S.p.A.`; `naxos.getmap.gr` is a getmap.gr GIS subdomain; `doc.statbel.fgov.be` is an Azure Blob file host.
- Sample asset anomalies (origin still verified):
  - `www.dati.lombardia.it` legacy `/api/views/3nm6-h9ee/rows.csv?accessType=DOWNLOAD` returns 410 Gone; alternate `/resource/3nm6-h9ee.csv` returns 200.
  - `ws.cso.ie`, `geoservizi.regione.liguria.it`, `geoservices1/2/8`, `irisapi.nso.gov.mt`, `doc.statbel.fgov.be` return 403/405 on root or HEAD, but their asset/API paths respond (200 CSV/XML/PDF; irisapi GET returns 200 SDMX XML/JSON).
- Several proposed assets are HTML landing pages or OGC service endpoints: `openalex.org`, `www.wikidata.org`, `www.provincia.bz.it`, `astat.*`, `appc.provincia.bz.it`, `srvcarto.regione.liguria.it`. Origin approval is separate from non-tabular/geospatial classification.

## Discovered terms / privacy URLs

| Origin | Terms | Privacy |
|---|---|---|
| https://dati.toscana.it | — | https://www.regione.toscana.it/privacy |
| https://www.dati.lombardia.it | — | https://www.dati.lombardia.it/privacy |
| https://opendata.comune.palermo.it | https://opendata.comune.palermo.it/opendata-note-legali.php | https://opendata.comune.palermo.it/opendata-cookie-policy.php |
| https://docs.google.com | https://policies.google.com/terms | https://policies.google.com/privacy |
| https://data.worldbank.org | https://www.worldbank.org/ext/en/legal/terms-conditions | — |
| https://github.com | https://docs.github.com/en/site-policy/github-terms/github-terms-of-service | https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement |
| https://raw.githubusercontent.com | https://docs.github.com/en/site-policy/github-terms/github-terms-of-service | https://docs.github.com/en/site-policy/privacy-policies/github-general-privacy-statement |
| https://goo.gl | https://policies.google.com/terms | https://policies.google.com/privacy |
| https://srvcarto.regione.liguria.it | https://www.regione.liguria.it/note-legali.html | — |
| https://www.dati.gov.it | https://www.dati.gov.it/note-legali | — |
| https://www.wikidata.org | https://foundation.wikimedia.org/wiki/Special:MyLanguage/Policy:Terms_of_Use | https://foundation.wikimedia.org/wiki/Special:MyLanguage/Policy:Privacy_policy |

Blank/— means no terms or privacy link was discoverable from the fetched homepage or robots.txt. For shared hosts (`docs.google.com`, `goo.gl`, `github.com`, `raw.githubusercontent.com`) these are the operator's policies and do not establish dataset rights.

## High-risk / suspicious host summary

- **Rejected:** `goo.gl` (URL shortener), `docs.google.com` (shared documents), `github.com` (shared code host), `raw.githubusercontent.com` (raw user content).
- **Approved with vendor/shared-platform caveat:** `www.opendata.maggioli.cloud` (Maggioli multi-tenant municipal portal), Socrata/GeoServer/regional-IT-company subdomains listed above.
- **Access/policy blockers needing review:** `data.worldbank.org` (Cloudflare 403), `data.gov.gr` (403), `stat.nbb.be` (connection reset), `opendata.cityofathens.gr` (AI-crawler robots disallow), `api.smartdatanet.it` and `nastat.navarra.es` (TLS connect timeout), `ckan.datenplattform.heidelberg.de` (self-signed TLS), `www.comune.sassari.it` (broken TLS chain).

## Artifacts and validation

- `data/origin-review/proposed-additions.json` — full per-origin evidence: DNS, TLS certificate identity, homepage/robots/sample-asset HTTP results, sample titles, publishers, sources, licence IDs, terms/privacy URLs, risks, non-empty `reviewer`/`reviewedAt`/`evidence[]`, and `requiresHumanApproval: true`.
- `data/origin-review/validate-proposed.mjs` — independent reconciliation against the candidate ledger, index shards and `data/publisher-origins.json`. Run:

```bash
node data/origin-review/validate-proposed.mjs
```

Expected/observed result: validation passed — 38 total origins = 4 already allowlisted + 34 reviewed; 175 assets = 1 no-URL + 11 already allowlisted + 163 reviewed; 22 origins/141 assets propose-approve, 8/12 needs-review, 4/10 reject.

- `data/publisher-origins.json`, `data/licence-evidence/v1.json`, the candidate ledger, `data/origin-review/queue.json`, source modules and live services were not modified.
- Limitations: automated subagent review from a single network vantage point; not a licence review; origin approval does not override robots/rate limits or asset-level format/rights classification.
