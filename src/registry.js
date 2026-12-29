// Dataset registry for the open-data DCP demo.
// Every dataset is described once here; dcat.js turns it into DCAT 3 JSON-LD,
// and adapters/*.js answer queries for its views.

const CC_BY_4 = {
  id: "CC-BY-4.0",
  url: "https://spdx.org/licenses/CC-BY-4.0",
  commercial: true,
  shareAlike: false,
};

const CC0 = {
  id: "CC0-1.0",
  url: "https://spdx.org/licenses/CC0-1.0",
  commercial: true,
  shareAlike: false,
};

const OGL_CANADA = {
  id: "OGL-Canada-2.0",
  url: "https://open.canada.ca/en/open-government-licence-canada",
  commercial: true,
  shareAlike: false,
};

// Provider auth descriptors live with the source they belong to. Adapters
// receive the dataset object and the shared adapter layer resolves headers
// from these descriptors; no browser-supplied tokens are accepted.
const HF_AUTH = Object.freeze({
  provider: "huggingface",
  label: "Hugging Face",
  origins: ["https://huggingface.co"],
  bearerEnv: ["HF_TOKEN", "HUGGING_FACE_TOKEN", "HUGGINGFACE_API_TOKEN"],
  basic: false,
  tokenEnv: ["HF_TOKEN", "HUGGING_FACE_TOKEN", "HUGGINGFACE_API_TOKEN"],
  docs: "https://huggingface.co/docs/hub/oauth",
  apiDocs: "https://huggingface.co/docs/hub/api",
  oauth: {
    authorizationUrl: "https://huggingface.co/oauth/authorize",
    tokenUrl: "https://huggingface.co/oauth/token",
    scopes: ["openid", "profile"],
    pkce: "S256",
    note: "Authorization Code + PKCE (public clients) or Device Code. Put the resulting token in HF_TOKEN for server-side use.",
  },
  note: "Public catalog metadata works without a token. A server-side token lifts rate limits and can cover public gated metadata; credential values are never returned or sent to the browser.",
});

const KAGGLE_AUTH = Object.freeze({
  provider: "kaggle",
  label: "Kaggle",
  origins: ["https://www.kaggle.com"],
  bearerEnv: ["KAGGLE_API_TOKEN", "KAGGLE_OAUTH_ACCESS_TOKEN", "KAGGLE_TOKEN"],
  usernameEnv: ["KAGGLE_USERNAME"],
  keyEnv: ["KAGGLE_KEY"],
  basic: true,
  tokenEnv: ["KAGGLE_API_TOKEN", "KAGGLE_OAUTH_ACCESS_TOKEN", "KAGGLE_TOKEN", "KAGGLE_USERNAME + KAGGLE_KEY"],
  docs: "https://www.kaggle.com/docs/api",
  apiDocs: "https://www.kaggle.com/docs/api",
  oauth: {
    authorizationUrl: "https://www.kaggle.com/api/v1/oauth2/authorize",
    tokenUrl: "https://www.kaggle.com/api/v1/oauth2/token",
    scopes: ["datasets.get:*"],
    pkce: "S256",
    note: "Authorization Code + PKCE for public clients. OAuth access tokens use Bearer (KGAT_…); legacy API keys use Basic username:key.",
  },
  note: "Public dataset listings work without credentials. Configure KAGGLE_API_TOKEN (Bearer, including OAuth-issued KGAT_ tokens) or KAGGLE_USERNAME + KAGGLE_KEY for authenticated access and rate limits; values are never returned or sent to the browser.",
});

const WB_COLS_BASE = [
  { name: "country", type: "string", role: "entity", description: "ISO 3166-1 alpha-3 country code", filters: ["eq", "in"] },
  { name: "country_name", type: "string", description: "Country name" },
  { name: "year", type: "integer", role: "time", description: "Calendar year", filters: ["eq", "in", "gte", "lte", "range"] },
];

export const DATASETS = [
  {
    id: "worldbank:NY.GDP.PCAP.CD",
    title: "GDP per capita (current US$)",
    description:
      "GDP per capita in current US dollars, annual, from World Bank national accounts data. One row per country and year.",
    publisher: "World Bank",
    licence: { ...CC_BY_4, credit: "World Bank, GDP per capita (current US$), CC BY 4.0" },
    version: "2026-12-16",
    modified: "2026-12-16",
    temporal: { start: "1960-01-01", end: "2024-12-31" },
    temporalResolution: "P1Y",
    accrualPeriodicity: "http://publications.europa.eu/resource/authority/frequency/ANNUAL",
    landingPage: "https://data.worldbank.org/indicator/NY.GDP.PCAP.CD",
    keywords: ["gdp", "income", "countries", "economy", "world bank"],
    theme: "http://publications.europa.eu/resource/authority/data-theme/ECON",
    status: "open",
    views: [
      {
        name: "gdp_per_capita",
        shape: "table",
        adapter: "worldbank",
        params: { indicator: "NY.GDP.PCAP.CD" },
        maxPageSize: 1000,
        columns: [
          ...WB_COLS_BASE,
          { name: "value", type: "number", role: "measure", unit: "USD", description: "GDP per capita, current US dollars" },
        ],
      },
    ],
  },
  {
    id: "worldbank:SP.POP.TOTL",
    title: "Population, total",
    description:
      "Total population by country and year from World Bank national accounts data. One row per country and year.",
    publisher: "World Bank",
    licence: { ...CC_BY_4, credit: "World Bank, Population, total, CC BY 4.0" },
    version: "2026-12-16",
    modified: "2026-12-16",
    temporal: { start: "1960-01-01", end: "2024-12-31" },
    temporalResolution: "P1Y",
    accrualPeriodicity: "http://publications.europa.eu/resource/authority/frequency/ANNUAL",
    landingPage: "https://data.worldbank.org/indicator/SP.POP.TOTL",
    keywords: ["population", "demography", "countries", "world bank"],
    theme: "http://publications.europa.eu/resource/authority/data-theme/POP",
    status: "open",
    views: [
      {
        name: "population",
        shape: "table",
        adapter: "worldbank",
        params: { indicator: "SP.POP.TOTL" },
        maxPageSize: 1000,
        columns: [
          ...WB_COLS_BASE,
          { name: "value", type: "number", role: "measure", unit: "people", description: "Total population" },
        ],
      },
    ],
  },
  {
    id: "eurostat:demo_gind",
    title: "Population on 1 January (demo_gind)",
    description:
      "Annual population on 1 January by country, from Eurostat's demographic balance dataset (indic_de = JAN). One row per country and year.",
    publisher: "Eurostat",
    licence: { ...CC_BY_4, credit: "Eurostat, Population on 1 January, CC BY 4.0" },
    version: "2026-11-26",
    modified: "2026-11-26",
    temporal: { start: "1960-01-01", end: "2025-12-31" },
    temporalResolution: "P1Y",
    accrualPeriodicity: "http://publications.europa.eu/resource/authority/frequency/ANNUAL",
    landingPage: "https://ec.europa.eu/eurostat/databrowser/view/demo_gind/default/table?lang=en",
    keywords: ["population", "europe", "demography", "eurostat"],
    theme: "http://publications.europa.eu/resource/authority/data-theme/POP",
    status: "open",
    views: [
      {
        name: "population",
        shape: "table",
        adapter: "eurostat",
        params: { dataset: "demo_gind", indic_de: "JAN" },
        maxPageSize: 1000,
        columns: [
          { name: "geo", type: "string", role: "entity", description: "Eurostat geo code (e.g. DE, FR, EU27_2020)", filters: ["eq", "in"] },
          { name: "geo_name", type: "string", description: "Country or area name" },
          { name: "year", type: "integer", role: "time", description: "Calendar year", filters: ["eq", "in", "gte", "lte", "range"] },
          { name: "value", type: "number", role: "measure", unit: "persons", description: "Population on 1 January" },
        ],
      },
    ],
  },
  {
    id: "openalex:works",
    title: "Scholarly works (OpenAlex)",
    description:
      "Scholarly works indexed by OpenAlex: title, publication year, citation count, DOI and open-access status. Nested JSON records are exposed as a view of rows with dotted columns.",
    publisher: "OpenAlex (OurResearch)",
    licence: { ...CC0, credit: "OpenAlex, CC0 1.0" },
    version: "daily",
    modified: "2026-12-28",
    landingPage: "https://openalex.org/",
    keywords: ["papers", "scholarly", "citations", "open access", "research"],
    status: "open",
    views: [
      {
        name: "works",
        shape: "nested",
        adapter: "openalex",
        maxPageSize: 200,
        columns: [
          { name: "id", type: "string", role: "entity", description: "OpenAlex work URL" },
          { name: "title", type: "string", description: "Work title", filters: ["contains"] },
          { name: "year", type: "integer", role: "time", sourcePath: "publication_year", filters: ["eq", "in", "gte", "lte", "range"] },
          { name: "citations", type: "integer", role: "measure", sourcePath: "cited_by_count" },
          { name: "doi", type: "string", description: "DOI URL, if one is recorded" },
          { name: "is_oa", type: "boolean", sourcePath: "open_access.is_oa", filters: ["eq"], description: "Open access (from open_access.is_oa)" },
          { name: "open_access", type: "object", sourcePath: "open_access", description: "Raw OpenAlex open_access object" },
        ],
      },
    ],
  },
  {
    id: "datacite:dois",
    title: "Research datasets (DataCite DOIs)",
    description:
      "Dataset records registered with DataCite: DOI, title, publication year, publisher, resource type, rights statement and landing URL. Nested JSON records are exposed as a view of rows.",
    publisher: "DataCite",
    licence: { ...CC0, credit: "DataCite, CC0 1.0 (metadata)" },
    version: "daily",
    modified: "2026-12-28",
    landingPage: "https://api.datacite.org/",
    keywords: ["datasets", "dois", "research data", "repositories", "open data", "data citation"],
    status: "open",
    views: [
      {
        name: "datasets",
        shape: "nested",
        adapter: "datacite",
        maxPageSize: 200,
        columns: [
          { name: "doi", type: "string", role: "entity", description: "DOI" },
          { name: "title", type: "string", description: "Dataset title", filters: ["contains"] },
          { name: "year", type: "integer", role: "time", sourcePath: "publicationYear", filters: ["eq", "in", "gte", "lte", "range"] },
          { name: "publisher", type: "string", description: "Publisher or repository" },
          { name: "resource_type", type: "string", description: "Resource type general (Dataset, Software, Text, ...)", filters: ["eq"] },
          { name: "rights", type: "string", description: "Rights statement(s) recorded in the record" },
          { name: "version", type: "string", description: "Version, if recorded" },
          { name: "creator", type: "string", description: "First creator name" },
          { name: "url", type: "string", role: "link", description: "Landing-page URL" },
        ],
      },
    ],
  },
  {
    id: "usgov:catalog",
    title: "Data.gov catalog (US federal, state, local, tribal)",
    description:
      "Metadata records from the Data.gov catalog: title, publisher, theme, the licence recorded for the dataset, last modification date and landing page. `title contains` runs the catalog's own full-text search.",
    publisher: "Data.gov (US General Services Administration)",
    licence: { ...CC0, credit: "Data.gov catalog metadata — US Government work, public domain (CC0 1.0)" },
    version: "daily",
    modified: "2026-12-28",
    landingPage: "https://catalog.data.gov/",
    keywords: ["government", "united states", "data.gov", "catalog", "federal", "open data"],
    status: "open",
    views: [
      {
        name: "datasets",
        shape: "nested",
        adapter: "datagov",
        maxPageSize: 50,
        columns: [
          { name: "slug", type: "string", role: "entity", description: "Data.gov dataset slug" },
          { name: "title", type: "string", description: "Dataset title (full-text search via the portal)", filters: ["contains"] },
          { name: "publisher", type: "string", description: "Publishing organization" },
          { name: "theme", type: "string", description: "First theme label" },
          { name: "licence", type: "string", description: "Licence recorded in the dataset metadata" },
          { name: "modified", type: "string", role: "time", description: "Last modification date (ISO 8601)" },
          { name: "landing", type: "string", role: "link", description: "Data.gov landing page" },
        ],
      },
      {
        name: "resources",
        shape: "nested",
        adapter: "datagov",
        maxPageSize: 50,
        columns: [
          { name: "dataset", type: "string", role: "entity", description: "Data.gov dataset slug (required filter)", filters: ["eq", "in"] },
          { name: "title", type: "string", description: "Distribution title" },
          { name: "url", type: "string", role: "link", description: "Download URL (open with POST /dcp/open)" },
          { name: "access_url", type: "string", role: "link", description: "Access URL" },
          { name: "media_type", type: "string", description: "Media type" },
          { name: "format", type: "string", description: "Format" },
          { name: "licence", type: "string", description: "Licence recorded for the distribution or dataset" },
          { name: "description", type: "string", description: "Distribution description" },
        ],
      },
    ],
  },
  {
    id: "usgov:federal-register",
    title: "Federal Register documents",
    description:
      "US Federal Register documents: document number, title, type, publication date, agency, citation and link. A public-domain US Government work; `title contains` searches document text.",
    publisher: "Office of the Federal Register (US National Archives)",
    licence: { ...CC0, credit: "Federal Register — US Government work, public domain (CC0 1.0)" },
    version: "daily",
    modified: "2026-12-28",
    landingPage: "https://www.federalregister.gov/",
    keywords: ["government", "united states", "federal register", "regulations", "documents", "rules"],
    status: "open",
    views: [
      {
        name: "documents",
        shape: "nested",
        adapter: "federalregister",
        maxPageSize: 200,
        columns: [
          { name: "document_number", type: "string", role: "entity", description: "Federal Register document number" },
          { name: "title", type: "string", description: "Document title (full-text search via the portal)", filters: ["contains"] },
          { name: "type", type: "string", description: "Document type (RULE, PRORULE, NOTICE, PRESDOCU)", filters: ["eq", "in"] },
          { name: "publication_date", type: "string", role: "time", description: "Publication date (YYYY-MM-DD)" },
          { name: "year", type: "integer", role: "time", description: "Publication year", filters: ["eq", "in", "gte", "lte", "range"] },
          { name: "agency", type: "string", description: "First listed agency" },
          { name: "citation", type: "string", description: "Federal Register citation" },
          { name: "html_url", type: "string", role: "link", description: "Document URL" },
        ],
      },
    ],
  },
  {
    id: "europa:catalog",
    title: "data.europa.eu catalog (EU and national portals)",
    description:
      "Datasets from data.europa.eu, the EU open data portal aggregating EU institutions and national, regional and local portals: title, publisher, source catalogue, country, licence and landing page. `title contains` runs the portal search.",
    publisher: "Publications Office of the European Union",
    licence: { ...CC_BY_4, credit: "data.europa.eu metadata, CC BY 4.0" },
    version: "daily",
    modified: "2026-12-28",
    landingPage: "https://data.europa.eu/en",
    keywords: ["europe", "europa", "european union", "catalog", "national portals", "open data"],
    status: "open",
    views: [
      {
        name: "datasets",
        shape: "nested",
        adapter: "europa",
        maxPageSize: 20,
        columns: [
          { name: "id", type: "string", role: "entity", description: "data.europa.eu dataset id" },
          { name: "title", type: "string", description: "Dataset title, English when present (full-text search via the portal)", filters: ["contains"] },
          { name: "publisher", type: "string", description: "Publisher name" },
          { name: "catalog", type: "string", description: "Source portal / catalogue name" },
          { name: "country", type: "string", description: "Country of the source portal" },
          { name: "licence", type: "string", description: "Licence recorded on the first distribution" },
          { name: "modified", type: "string", role: "time", description: "Last modification date (ISO 8601)" },
          { name: "landing", type: "string", role: "link", description: "data.europa.eu landing page" },
        ],
      },
      {
        name: "distributions",
        shape: "nested",
        adapter: "europa",
        maxPageSize: 50,
        columns: [
          { name: "dataset", type: "string", role: "entity", description: "data.europa.eu dataset id (required filter)", filters: ["eq", "in"] },
          { name: "title", type: "string", description: "Distribution title" },
          { name: "url", type: "string", role: "link", description: "Download URL (open with POST /dcp/open)" },
          { name: "access_url", type: "string", role: "link", description: "Access URL" },
          { name: "format", type: "string", description: "Format" },
          { name: "media_type", type: "string", description: "Media type" },
          { name: "licence", type: "string", description: "Licence recorded on the distribution" },
          { name: "modified", type: "string", role: "time", description: "Distribution modification date" },
        ],
      },
    ],
  },
  {
    id: "canada:catalog",
    title: "Open Government catalogue (open.canada.ca)",
    description:
      "Datasets published on open.canada.ca: title, publishing organization, keywords, resource count, licence, last modified date and landing page. `title contains` runs the CKAN search.",
    publisher: "Government of Canada",
    licence: { ...OGL_CANADA, credit: "Contains information licensed under the Open Government Licence – Canada." },
    version: "daily",
    modified: "2026-12-28",
    landingPage: "https://open.canada.ca/en/open-data",
    keywords: ["canada", "government", "open government", "catalog", "ckan", "open data"],
    status: "open",
    views: [
      {
        name: "datasets",
        shape: "nested",
        adapter: "canadagov",
        maxPageSize: 100,
        columns: [
          { name: "slug", type: "string", role: "entity", description: "Open Government dataset slug" },
          { name: "title", type: "string", description: "Dataset title (CKAN search)", filters: ["contains"] },
          { name: "org", type: "string", description: "Publishing organization" },
          { name: "keywords", type: "string", description: "English keywords, semicolon-separated" },
          { name: "resources", type: "integer", role: "measure", description: "Number of resources (files, APIs, maps)" },
          { name: "licence", type: "string", description: "CKAN licence id (for example ca-ogl-lgo)" },
          { name: "modified", type: "string", role: "time", description: "Last modification date (ISO 8601)" },
          { name: "landing", type: "string", role: "link", description: "open.canada.ca landing page" },
        ],
      },
      {
        name: "resources",
        shape: "nested",
        adapter: "canadagov",
        maxPageSize: 100,
        columns: [
          { name: "dataset", type: "string", role: "entity", description: "open.canada.ca dataset slug (required filter)", filters: ["eq", "in"] },
          { name: "title", type: "string", description: "Resource title" },
          { name: "format", type: "string", description: "Resource format (CSV, JSON, XLSX, ZIP, HTML, ...)" },
          { name: "media_type", type: "string", description: "MIME type" },
          { name: "url", type: "string", role: "link", description: "Resource URL (open with POST /dcp/open)" },
          { name: "licence", type: "string", description: "Resource or package licence id" },
          { name: "size", type: "integer", description: "Size in bytes, if given" },
          { name: "last_modified", type: "string", role: "time", description: "Last modified" },
          { name: "datastore_active", type: "boolean", description: "True when CKAN's datastore can query this resource" },
        ],
      },
    ],
  },
  {
    id: "huggingface:catalog",
    title: "Hugging Face dataset catalog",
    description:
      "Public dataset repositories on the Hugging Face Hub: repo id, title, author, licence from dataset card/tags, gated flag, downloads, likes, last modified date and landing page. `title contains` runs Hub search. Credentials, when configured server-side, lift rate limits and cover public gated metadata; private repositories are excluded. A `files` view lists files in a public repository.",
    publisher: "Hugging Face",
    auth: HF_AUTH,
    licence: {
      id: "LicenseRef-Per-Dataset",
      url: "https://huggingface.co/datasets",
      commercial: null,
      shareAlike: null,
      credit: "Per-dataset licence recorded in the licence column; check the dataset card before reuse.",
    },
    version: "live",
    modified: "2026-12-29",
    landingPage: "https://huggingface.co/datasets",
    keywords: ["huggingface", "hugging face", "hub", "datasets", "machine learning", "catalog", "open data"],
    status: "open",
    views: [
      {
        name: "datasets",
        shape: "nested",
        adapter: "huggingface",
        maxPageSize: 100,
        columns: [
          { name: "id", type: "string", role: "entity", description: "Hugging Face repo id (owner/name)" },
          { name: "title", type: "string", description: "Dataset title (Hub search pushdown)", filters: ["contains"] },
          { name: "author", type: "string", description: "Dataset owner/author", filters: ["eq", "contains"] },
          { name: "licence", type: "string", description: "Licence recorded in cardData or license tag", filters: ["contains"] },
          { name: "gated", type: "boolean", description: "Gated repository flag", filters: ["eq"] },
          { name: "downloads", type: "integer", role: "measure", description: "Download count reported by the Hub" },
          { name: "likes", type: "integer", role: "measure", description: "Likes reported by the Hub" },
          { name: "modified", type: "string", role: "time", description: "Last modification time (ISO 8601)" },
          { name: "landing", type: "string", role: "link", description: "Hugging Face dataset page" },
        ],
      },
      {
        name: "files",
        shape: "nested",
        adapter: "huggingface",
        maxPageSize: 100,
        columns: [
          { name: "dataset", type: "string", role: "entity", description: "Hugging Face repo id (required filter)", filters: ["eq", "in"] },
          { name: "path", type: "string", description: "Repository path at revision main" },
          { name: "type", type: "string", description: "file or directory", filters: ["eq"] },
          { name: "size", type: "integer", description: "Size in bytes, if reported" },
          { name: "oid", type: "string", description: "Git object id" },
          { name: "url", type: "string", role: "link", description: "Repository resolve URL for a file" },
        ],
      },
    ],
  },
  {
    id: "kaggle:catalog",
    title: "Kaggle dataset catalog",
    description:
      "Public datasets on Kaggle: dataset ref, title, owner, licence name, last updated date, download count, votes, size and landing page. `title contains` runs Kaggle search. Public listings work keyless; optional server-side credentials cover authenticated access and rate limits. Private datasets are excluded. A `files` view lists files in a public dataset.",
    publisher: "Kaggle",
    auth: KAGGLE_AUTH,
    licence: {
      id: "LicenseRef-Per-Dataset",
      url: "https://www.kaggle.com/datasets",
      commercial: null,
      shareAlike: null,
      credit: "Per-dataset licence recorded in the licence column; check the Kaggle dataset page before reuse.",
    },
    version: "live",
    modified: "2026-12-29",
    landingPage: "https://www.kaggle.com/datasets",
    keywords: ["kaggle", "datasets", "machine learning", "competition data", "catalog", "open data"],
    status: "open",
    views: [
      {
        name: "datasets",
        shape: "nested",
        adapter: "kaggle",
        maxPageSize: 100,
        columns: [
          { name: "id", type: "string", role: "entity", description: "Kaggle dataset ref (owner/dataset)" },
          { name: "title", type: "string", description: "Dataset title (Kaggle search pushdown)", filters: ["contains"] },
          { name: "owner", type: "string", description: "Dataset owner name", filters: ["eq", "contains"] },
          { name: "licence", type: "string", description: "Licence name recorded by Kaggle", filters: ["contains"] },
          { name: "modified", type: "string", role: "time", description: "Last updated time (ISO 8601)" },
          { name: "downloads", type: "integer", role: "measure", description: "Download count reported by Kaggle" },
          { name: "votes", type: "integer", role: "measure", description: "Vote count reported by Kaggle" },
          { name: "size_bytes", type: "integer", role: "measure", description: "Total dataset size in bytes" },
          { name: "landing", type: "string", role: "link", description: "Kaggle dataset page" },
        ],
      },
      {
        name: "files",
        shape: "nested",
        adapter: "kaggle",
        maxPageSize: 100,
        columns: [
          { name: "dataset", type: "string", role: "entity", description: "Kaggle dataset ref (required filter)", filters: ["eq", "in"] },
          { name: "name", type: "string", description: "File name" },
          { name: "description", type: "string", description: "File description recorded by Kaggle" },
          { name: "file_type", type: "string", description: "File type, if recorded" },
          { name: "size", type: "integer", description: "Size in bytes, if reported" },
          { name: "modified", type: "string", role: "time", description: "Creation time (ISO 8601)" },
        ],
      },
    ],
  },
  {
    id: "statcan:cubes",
    title: "Statistics Canada data tables (WDS catalogue)",
    description:
      "The Statistics Canada Web Data Service cube catalogue: product id, CANSIM id, title, frequency code, coverage dates, release date, subject and survey codes, archived flag and landing page. Filters and paging run over the full catalogue list.",
    publisher: "Statistics Canada",
    licence: { ...OGL_CANADA, credit: "Statistics Canada, Open Government Licence – Canada 2.0" },
    version: "daily",
    modified: "2026-12-28",
    landingPage: "https://www.statcan.gc.ca/en/developers/wds",
    keywords: ["canada", "statistics", "statcan", "tables", "catalogue", "wds"],
    status: "open",
    views: [
      {
        name: "tables",
        shape: "nested",
        adapter: "statcan",
        maxPageSize: 500,
        columns: [
          { name: "product_id", type: "integer", role: "entity", description: "Statistics Canada product (table) id" },
          { name: "cansim_id", type: "string", description: "CANSIM id (for example 183-0021)" },
          { name: "title", type: "string", description: "Table title (English)", filters: ["contains"] },
          { name: "frequency_code", type: "integer", role: "measure", description: "WDS frequency code", filters: ["eq", "in"] },
          { name: "start_date", type: "string", role: "time", description: "Coverage start date" },
          { name: "end_date", type: "string", role: "time", description: "Coverage end date" },
          { name: "released", type: "string", role: "time", description: "Release date" },
          { name: "subject_code", type: "integer", description: "Subject code", filters: ["eq", "in"] },
          { name: "survey_code", type: "integer", description: "Survey code", filters: ["eq", "in"] },
          { name: "archived", type: "integer", description: "WDS archived flag", filters: ["eq"] },
          { name: "landing", type: "string", role: "link", description: "Statistics Canada table page" },
        ],
      },
    ],
  },
  {
    id: "wikidata:triples",
    title: "Wikidata statements (RDF triples)",
    description:
      "Triples from Wikidata as a view of rows: subject, predicate, object. Use wd:Q… for items and wdt:P… for direct properties — for example subject wd:Q183 with predicate wdt:P36 gives Berlin (wd:Q64).",
    publisher: "Wikidata (Wikimedia Foundation)",
    licence: { ...CC0, credit: "Wikidata, CC0 1.0" },
    version: "live",
    modified: "2026-12-28",
    landingPage: "https://www.wikidata.org/",
    keywords: ["wikidata", "rdf", "graph", "triples", "knowledge graph"],
    status: "open",
    views: [
      {
        name: "triples",
        shape: "rdf",
        adapter: "wikidata",
        maxPageSize: 500,
        columns: [
          { name: "subject", type: "string", role: "entity", description: "Subject IRI (e.g. wd:Q183)", filters: ["eq", "in"] },
          { name: "predicate", type: "string", description: "Predicate IRI (e.g. wdt:P36)", filters: ["eq", "in"] },
          { name: "object", type: "string", description: "Object IRI or literal", filters: ["eq", "in"] },
        ],
      },
    ],
  },
  {
    id: "naturalearth:countries-110m",
    title: "Natural Earth — Admin 0 countries (110m)",
    description:
      "Country boundaries at 1:110m scale, shapefile ZIP from Natural Earth (public domain). A bulk-only dataset: no query view, just a download distribution.",
    publisher: "Natural Earth",
    licence: {
      id: "PD",
      url: "https://www.naturalearthdata.com/about/terms-of-use/",
      commercial: true,
      shareAlike: false,
      credit: "Natural Earth (public domain)",
    },
    landingPage: "https://www.naturalearthdata.com/downloads/110m-cultural-vectors/",
    keywords: ["boundaries", "countries", "shapefile", "maps", "natural earth"],
    status: "open",
    views: [],
    bulk: [
      {
        slug: "countries",
        title: "Admin 0 — Countries (110m) shapefile ZIP",
        url: "https://naciscdn.org/naturalearth/110m/cultural/ne_110m_admin_0_countries.zip",
        mediaType: "application/zip",
        format: "ZIP (shapefile)",
      },
    ],
  },
  {
    id: "gadm:gadm41",
    title: "GADM — Administrative areas (excluded)",
    description:
      "Global administrative boundaries from GADM. Listed here as an example of a source that is free to read but fails the open-licence test, so it is not queryable through this gateway.",
    publisher: "GADM",
    licence: {
      id: "LicenseRef-NonCommercial",
      url: "https://gadm.org/license.html",
      commercial: false,
      shareAlike: false,
      credit: "GADM — academic and other non-commercial use only; redistribution and commercial use need permission",
    },
    version: "4.1",
    landingPage: "https://gadm.org/",
    keywords: ["boundaries", "administrative", "excluded", "non-commercial"],
    status: "excluded",
    excludedReason:
      "GADM is free for academic and other non-commercial use only. Redistribution and commercial use need permission, so it is not admitted to the open query layer.",
    views: [],
  },
];

// ---------------------------------------------------------------------------
// Lookups
// ---------------------------------------------------------------------------

export function slug(s) {
  return String(s).replace(/[^A-Za-z0-9._-]+/g, "-");
}

export function datasetSlug(ds) {
  return slug(ds.id);
}

export function viewSlug(ds, v) {
  return `${slug(ds.id)}--${v.name}`;
}

export function viewRef(ds, v) {
  return `${ds.id}#${v.name}`;
}

export function findDataset(key) {
  if (!key) return null;
  return DATASETS.find((d) => d.id === key || datasetSlug(d) === key) || null;
}

export function findViewBySlug(s) {
  for (const d of DATASETS) {
    for (const v of d.views || []) {
      if (viewSlug(d, v) === s) return { dataset: d, view: v };
    }
  }
  return null;
}

export function findViewByRef(datasetId, viewName) {
  const ds = findDataset(datasetId);
  if (!ds) return null;
  const v = (ds.views || []).find((x) => x.name === viewName);
  if (!v) return null;
  return { dataset: ds, view: v };
}

export function summary(ds) {
  return {
    id: ds.id,
    slug: datasetSlug(ds),
    title: ds.title,
    description: ds.description,
    publisher: ds.publisher,
    licence: ds.licence,
    status: ds.status || "open",
    excludedReason: ds.excludedReason,
    views: (ds.views || []).map((v) => ({ name: v.name, shape: v.shape, ref: viewRef(ds, v) })),
    hasBulk: Boolean((ds.bulk || []).length),
  };
}

export function allowedFilters(view) {
  return [...new Set(view.columns.flatMap((c) => c.filters || []))];
}
