# Licence evidence research: core registered sources

**Checked:** 2026-12-29
**Scope:** Research candidates for the core registered sources named in `2026-12-29_130727-verify-ingest-assets.md`. This is evidence gathering only. It does **not** confirm any dataset or distribution as open, and no individual asset should be marked confirmed-open automatically from this file.

Companion machine-readable file: `core-sources.json`.

## Usable now as scope evidence (still requires per-asset matching)

| Source | What the evidence supports | Main limit |
|---|---|---|
| **OpenAlex** | Portal-wide CC0 1.0 for OpenAlex data; commercial use explicitly allowed. | Not external full texts/PDFs linked from records; API limits separate. |
| **Wikidata** | Structured data in main/Property/Lexeme/EntitySchema namespaces is CC0 1.0. | Other-namespace text is CC BY-SA 4.0. |
| **Natural Earth** | Public domain for all Natural Earth raster/vector map data on the site; commercial use and redistribution allowed. | Covers map data; page notes third-party source material/releases. |
| **DataCite** | CC0 1.0 for DataCite Data File (DOIs and deposited metadata). | Does not cover linked datasets/resources or individuals' rights. |
| **data.europa.eu** | Portal metadata dedicated to CC0 1.0; editorial content CC BY 4.0. | Published resources have their own licences; no licence info means check original portal. |
| **Statistics Canada WDS** | Statistics Canada Open Licence permits commercial use, sale, distribution and sublicensing with attribution. | Only for Statistics Canada-owned/licensed Information; third-party rights preserved. Distinct from OGL-Canada 2.0. |
| **Open Canada** | OGL-Canada 2.0 permits commercial use and redistribution with attribution. | Record-level licence and third-party/personal-information exemptions must be checked. |
| **World Bank** | CC BY 4.0 default for World Bank Datasets with attribution and additional terms. | "Unless specifically labeled otherwise"; third-party datasets/indicators may be restricted. |
| **Eurostat** | Reuse of statistical data for commercial or non-commercial purposes authorised with source acknowledgment; CC BY 4.0 explicitly stated for editorial content. | Individual copyright notices and exceptions (third-party, non-EU/EFTA/candidate countries, specific trade data) apply. |
| **Data.gov** | U.S. federal works default to public domain; dataset-level licence and Access & Use Information control. | Non-federal records may differ; no portal-wide licence for all catalog records/distributions. |

## Denied for commercial use absent permission

| Source | Evidence | Main limit |
|---|---|---|
| **GADM** | Academic and other non-commercial use only; "Redistribution or commercial use is not allowed without prior permission." | Country-specific exceptions exist (page lists Austria under CC BY-SA 2.0); must check per country. |

## Source-by-source details

### 1. Data.gov catalog (data.gov)

- **Publisher / source:** U.S. General Services Administration (GSA) — Data.gov catalog (`catalog.data.gov`).
- **Terms URL:** https://data.gov/privacy-policy/#licensing
- **Related URLs:** https://resources.data.gov/open-licenses/ ; https://www.usa.gov/government-copyright
- **Licence name / ID:** Varies per dataset. U.S. federal government works default to U.S. public domain; DCAT-US metadata includes a per-dataset `license` URL. No single portal-wide SPDX licence established.
- **Commercial use:** Varies by dataset. Quoted: *"In most cases, U.S. Federal data available through Data.gov is offered free and without restriction. Data and content created by government employees within the scope of their employment are not subject to domestic copyright protection under 17 U.S.C. § 105. In case of exceptions to the general rule that federal datasets are available without restrictions, users should check the “Access & Use Information” section for each dataset."*
- **Redistribution:** Varies by dataset. Quoted: *"Non-federal data available through Data.gov may have different licensing."* and *"Check the “Access and Use Information” section on each dataset page to find the terms applicable to that particular dataset."*
- **Attribution:** Varies; some agencies require attribution or CC-BY terms.
- **Scope caveats / third-party data:** Catalog aggregates federal, state, local, tribal, university and multiple-source records. USA.gov cautions: *"Not everything that appears on a federal government website is a government work."* and *"The U.S. government work designation does not apply to works of state and local governments. Those works may be protected by copyright."*
- **Portal-wide policy?** **No — must be assessed per dataset.** Existing repo metadata licence `us-gov-work` points to a general federal-works page, not a portal-wide catalogue licence.
- **Usable for:** reading dataset-level `license`/Access & Use Information; treating federal employee-created works as public-domain candidates; flagging non-federal records for separate review.

### 2. data.europa.eu

- **Publisher / source:** European Commission — Publications Office of the EU; data.europa.eu portal and metadata catalog.
- **Terms URL:** https://data.europa.eu/en/copyright-notice
- **Licence name / ID:** Portal metadata: CC0 1.0 Universal Public Domain Dedication. Editorial content: CC BY 4.0. Published resources: per-resource licence.
- **Commercial use:** Portal metadata CC0 allows reuse. Quoted: *"To the extent possible under law, the European Union has waived all copyright and related or neighbouring rights to metadata of the open data portal via Creative Commons CC0 1.0 Universal Public Domain Dedication deed."* Editorial content: *"Unless otherwise noted (e.g. in individual copyright notices), the reuse of the editorial content on this website owned by the EU is authorized under the Creative Commons Attribution 4.0 International (CC BY 4.0) licence. This means that reuse is allowed, provided appropriate credit is given and any changes are indicated."*
- **Redistribution:** Metadata CC0; resources vary. Quoted: *"Most of the resources published display a specific reference to the licence under which the owner has chosen to release them."* and *"For the resources without licence information, users must consult the licence conditions in the original portal where the resources were initially published."*
- **Attribution:** CC0 metadata does not require it; CC BY 4.0 editorial content does; resource licences may add conditions.
- **Scope caveats / third-party data:** Third-party works, identifiable individuals, patents/trademarks/logos may require separate permission. Portal aggregates EU and national/regional/local portals.
- **Portal-wide policy?** **Metadata only; resources must be assessed per dataset.** CC0 covers portal metadata, not published dataset files.
- **Stale evidence URLs:** `https://data.europa.eu/en/terms-and-conditions` (harvest config) and `https://data.europa.eu/en/terms` (`data/licences.json` publisherEvidence) both returned **HTTP 404** on 2026-12-29. Use `/en/copyright-notice`.

### 3. open.canada.ca

- **Publisher / source:** Government of Canada — Open Government Portal (CKAN catalog).
- **Terms URL:** https://open.canada.ca/en/open-government-licence-canada
- **Licence name / ID:** Open Government Licence – Canada 2.0 (`OGL-Canada-2.0`).
- **Commercial use:** Allowed. Quoted: *"The Information Provider grants you a worldwide, royalty-free, perpetual, non-exclusive licence to use the Information, including for commercial purposes, subject to the terms below."*
- **Redistribution:** Allowed with conditions. Quoted: *"Copy, modify, publish, translate, adapt, distribute or otherwise use the Information in any medium, mode or format for any lawful purpose."*
- **Attribution:** Required. Prescribed statement: *"Contains information licensed under the Open Government Licence – Canada."*
- **Scope caveats / third-party data:** Excludes personal information, *"third party rights the Information Provider is not authorized to license"*, official symbols and other IP rights. Check each CKAN record's licence id; do not inherit OGL for third-party or separately licensed records.
- **Portal-wide policy?** **Portal-wide default for OGL records, with per-record licence and exemption checks.**

### 4. Statistics Canada WDS

- **Publisher / source:** Statistics Canada; Web Data Service (WDS) and catalogue.
- **Terms URL:** https://www.statcan.gc.ca/en/terms-conditions/open-licence — legacy `https://www.statcan.gc.ca/en/reference/licence` resolves to the same page.
- **Licence name / ID:** Statistics Canada Open Licence (`statcan-open-licence` in harvest metadata). Distinct from OGL-Canada-2.0.
- **Commercial use:** Allowed with conditions. Quoted: *"Subject to this licence, Statistics Canada grants you a worldwide, royalty-free, non-exclusive licence to:"* *"use, reproduce, publish, freely distribute, or sell the Information;"* *"use, reproduce, publish, freely distribute, or sell Value-added Products;"* and *"sublicence any or all such rights, under terms consistent with this licence."*
- **Redistribution:** Allowed with prescribed source/adaptation notices, accuracy, no endorsement, no misrepresentation, no re-identification/linking and no reverse engineering.
- **Attribution:** Required. Quoted: *"Source: Statistics Canada, name of product, reference date. Reproduced and distributed on an \"as is\" basis with the permission of Statistics Canada."* and adaptation notice *"Adapted from Statistics Canada, name of product, reference date. This does not constitute an endorsement by Statistics Canada of this product."*
- **Scope caveats / third-party data:** The licence defines Information as Statistics Canada results *"for which Statistics Canada is the owner or a licensee of all intellectual property rights"*; *"Intellectual property rights that third parties may have in the Information shall remain their property."* WDS page publishes no separate WDS licence; no separate WDS terms located.
- **Portal-wide policy?** **Portal-wide default for Statistics Canada-owned Information, with third-party/per-dataset verification.** Repo note: `src/registry.js` currently labels `statcan:cubes` with OGL-Canada-2.0 credit while harvest metadata uses `statcan-open-licence`; consistency review needed separately (not edited here).

### 5. World Bank

- **Publisher / source:** The World Bank (World Bank Group); Data Catalog and APIs.
- **Terms URL:** https://www.worldbank.org/ext/en/legal/terms-conditions/datasets
- **Related URLs:** https://data.worldbank.org/summary-terms-of-use ; general terms https://www.worldbank.org/ext/en/legal/terms-conditions
- **Licence name / ID:** Creative Commons Attribution 4.0 International (CC BY 4.0) with additional mandatory terms, unless specifically labeled otherwise.
- **Commercial use:** Allowed with conditions and exceptions. Quoted: *"Unless specifically labeled otherwise, these Datasets are provided to you under a Creative Commons Attribution 4.0 International License (CC BY 4.0), with the additional terms below."* Summary: *"Unless indicated otherwise in the data or indicator metadata, you are free to copy, distribute, adapt, display or include the data in other products for commercial or noncommercial purposes at no cost under a Creative Commons Attribution 4.0 International License, with the additional terms below."*
- **Redistribution:** Allowed. Quoted: *"You may extract, download, and make copies of the data contained in the Datasets, and you may share that data with third parties according to these terms of use."* Third-party exception: *"Some datasets and indicators are provided by third parties, and may not be redistributed or reused without the consent of the original data provider, or may be subject to terms and conditions that are different from those described above. Where applicable, these conditions are included in the dataset or indicator metadata."*
- **Attribution:** Required; generally *"The World Bank: Dataset name: Data source (if known)."* Pass acknowledgment to sublicensees.
- **Scope caveats / third-party data:** Third-party datasets/indicators may be restricted. General T&C says content is non-commercial unless otherwise stated, but Dataset Terms expressly prevail where conflict. Summary is only a summary; Dataset Terms control.
- **Portal-wide policy?** **CC BY 4.0 default with per-dataset/third-party exceptions.**
- **Stale evidence URLs:** `https://data.worldbank.org/terms-of-use` (`data/licences.json` publisherEvidence) returned **HTTP 404** on 2026-12-29. Legacy `https://www.worldbank.org/en/about/legal/terms-of-use-for-datasets` resolved to the general T&C page, not dataset-specific terms.

### 6. Eurostat

- **Publisher / source:** European Commission — Eurostat.
- **Terms URL:** https://ec.europa.eu/eurostat/help/copyright-notice — legacy `https://ec.europa.eu/eurostat/web/main/help/copyright-notice` also returned the same page.
- **Licence name / ID:** Eurostat copyright notice / European Commission reuse policy (Commission Decision 2011/833/EU). CC BY 4.0 is explicitly stated for editorial content; statistical-data reuse is authorised with source acknowledgment, not explicitly labelled CC BY 4.0 on that page.
- **Commercial use:** Allowed with attribution and exceptions. Quoted: *"Reuse of statistical data, metadata, publications, and other dissemination tools published on this website for commercial or non-commercial purposes is authorised provided the source is acknowledged. The reuse policy of the European Commission is implemented by the Decision of 12 December 2011."*
- **Redistribution:** Allowed with source acknowledgment and conditions; modifications/translations must be disclosed with disclaimer.
- **Scope caveats / third-party data:** *"The permission granted above does not extend to any material whose copyright is identified as belonging to a third-party..."* Exceptions include non-Eurostat data, non-EU/EFTA/candidate-country data, Liechtenstein/Switzerland trade data from 1995 for specified classifications, and Austrian 8-digit Combined Nomenclature trade data. Individual copyright notices can add conditions.
- **Portal-wide policy?** **Portal-wide default with dataset-level exceptions.** Treat mapping of statistical datasets to `CC-BY-4.0` as an inference unless a dataset explicitly states it; the page explicitly states CC BY 4.0 for editorial content and a separate commercial/non-commercial reuse authorisation for statistical data.

### 7. OpenAlex

- **Publisher / source:** OurResearch — OpenAlex dataset and API.
- **Terms URL:** https://help.openalex.org/data/how-its-built/
- **Related URLs:** https://help.openalex.org/api/authentication/ ; https://help.openalex.org/access/pricing/
- **Licence name / ID:** CC0 1.0 Universal public-domain dedication.
- **Commercial use:** Allowed with no non-commercial carve-out. Quoted: *"Charging your own users is fine: the data is CC0, with no non-commercial carve-out and no license to buy."* and *"However you access it, the data is free: everything is released under a CC0 public-domain license, with no “personal use only” carve-out and no permission to ask."*
- **Redistribution:** Allowed; API access/rate limits and paid service tiers are operational, not data-licence restrictions.
- **Scope caveats:** Covers OpenAlex dataset/metadata, not external full texts, publisher PDFs or linked landing pages. Per-work open-access licence fields describe the works, not the OpenAlex dataset.
- **Portal-wide policy?** **Yes — portal-wide CC0 for the OpenAlex dataset.**

### 8. DataCite

- **Publisher / source:** DataCite e.V.; DataCite Data File / REST API metadata.
- **Terms URL:** https://support.datacite.org/docs/datacite-data-file-use-policy
- **Licence name / ID:** CC0 1.0 waiver for the DataCite Data File (all DOIs and deposited metadata in DataCite's database).
- **Commercial use / redistribution:** Allowed for the Data File. Quoted: *"To the extent possible under law, DataCite e.V. has waived all copyright and related or neighboring rights to DataCite Data File. The DataCite Data File includes all DOIs and deposited metadata in our database."* and *"Consistent with this broad waiver, DataCite does not impose any conditions on access to and use of the DataCite Data File."*
- **Attribution:** Community norm to attribute DataCite and not make data false/misleading; not a CC0 condition.
- **Scope caveats / third-party data:** *"DataCite can only waive rights that it owns; therefore, (i) the waiver does not apply to resources that are listed by links in the DataCite Data File, for example, datasets, and (ii) the underlying data elements remain subject to any rights of the individuals featured, including rights of privacy and publicity."* Marks/logos excluded.
- **Portal-wide policy?** **Portal-wide for DataCite metadata only; linked datasets per-resource.**

### 9. Wikidata

- **Publisher / source:** Wikimedia Foundation / Wikidata community.
- **Terms URL:** https://www.wikidata.org/wiki/Wikidata:Licensing
- **Licence name / ID:** CC0 1.0 for structured data (main, Property, Lexeme, EntitySchema namespaces); CC BY-SA 4.0 for text in other namespaces.
- **Commercial use / redistribution:** Structured data CC0. Quoted: *"All structured data (i.e. the main, Property, Lexeme, and EntitySchema namespaces) is released into the public domain under Creative Commons Zero."* Text: *"Text in other namespaces is copyrighted and available under the Creative Commons Attribution-ShareAlike 4.0 License."*
- **Scope caveats:** Namespace-dependent; structured data/SPARQL results are CC0, wiki text is CC BY-SA 4.0. Page notes dataset-copyright claims are contested but states all Wikidata data has a CC0 licence.
- **Portal-wide policy?** **Portal-wide for structured-data namespaces; per-namespace for text.**

### 10. Natural Earth

- **Publisher / source:** Natural Earth (Tom Patterson, Nathaniel Vaughn Kelso and contributors).
- **Terms URL:** https://www.naturalearthdata.com/about/terms-of-use/
- **Licence name / ID:** Public domain (no SPDX ID stated; repo uses `PD`).
- **Commercial use / redistribution:** Public domain and explicitly allowed. Quoted: *"All versions of Natural Earth raster + vector map data found on this website are in the public domain. You may use the maps in any manner, including modifying the content and design, electronic dissemination, and offset printing. The primary authors, Tom Patterson and Nathaniel Vaughn Kelso, and all other contributors renounce all financial claim to the maps and invites you to use them for personal, educational, and commercial purposes."* and *"No permission is needed to use Natural Earth. Crediting the authors is unnecessary."*
- **Scope caveats:** Covers raster/vector map data on the website; page lists third-party source releases (e.g., Washington Post, European Commission JRC, International Mapping Associates, Wikidata CC0). Attribution optional.
- **Portal-wide policy?** **Yes — portal-wide public domain for Natural Earth map data.**

### 11. GADM

- **Publisher / source:** GADM — Global Administrative Areas.
- **Terms URL:** https://gadm.org/license.html
- **Licence name / ID:** GADM license (non-commercial; `gadm-non-commercial` / `LicenseRef-NonCommercial`).
- **Commercial use:** Prohibited without prior permission. Quoted: *"The data are freely available for academic use and other non-commercial use. Redistribution or commercial use is not allowed without prior permission."*
- **Redistribution:** Prohibited without prior permission. Narrow academic-article map use is allowed but does not authorise general redistribution.
- **Scope caveats:** Country-specific licences override the default; page states *"Data for the following countries is covered by a different license"* and lists **Austria: Creative Commons Attribution-ShareAlike 2.0 (source: Government of Austria)**. Check each country.
- **Portal-wide policy?** **Portal-wide non-commercial default with country exceptions; denied for commercial use absent permission or a reviewed country exception.**

## Still needs review

1. **Every individual distribution/dataset** must be matched to the controlling evidence and scope. No entry here is an automatic confirmation of open rights.
2. **Catalog resource contents** (not portal metadata) require per-resource licence checks, especially:
   - data.europa.eu published resources and resources lacking licence info;
   - DataCite linked datasets;
   - World Bank third-party indicators/datasets;
   - Data.gov non-federal records and any dataset exceptions;
   - Eurostat exception categories and individual copyright notices;
   - open.canada.ca third-party/personal-information exclusions and record-level licence ids;
   - Statistics Canada third-party content or non-StatsCan-owned data.
3. **GADM** should remain excluded from commercial-use ingestion unless prior permission or a reviewed country-specific licence is documented.
4. **Stale URLs** in existing repo inputs to flag in the later rights-ledger work: data.europa.eu `/en/terms-and-conditions` and `/en/terms` (404), World Bank `data.worldbank.org/terms-of-use` (404), and the World Bank legacy dataset URL now resolving to general T&C. These source files were not edited in this task.
5. **Licence mapping nuance:** Eurostat's page explicitly labels editorial content CC BY 4.0; statistical datasets are covered by its separate commercial/non-commercial reuse authorisation with attribution. If the platform uses `CC-BY-4.0` as the dataset licence id, record that as a policy mapping rather than a direct quoted licence label.
