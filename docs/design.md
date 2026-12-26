# grantsgov-mcp-server — Design

Search US federal grant opportunities on Grants.gov and read full opportunity detail: eligibility, award range, deadlines, attachments. It wraps the keyless legacy Grants.gov REST API (`https://api.grants.gov/v1/api`: `POST search2`, `POST fetchOpportunity`), which serves every federal agency's forecasted, posted, closed, and archived funding opportunities (~83K records).

> **Every request/response field below was confirmed against the live API on 2026-09-24 (ET)**, then re-probed in a cold review the same day (probe table in [API Reference](#api-reference)). Counts cited as examples are as of that date.

---

## MCP Surface

### Tools

| Name | Description | Key Inputs | Annotations |
|:-----|:------------|:-----------|:------------|
| `grantsgov_search_opportunities` | Search federal funding opportunities by keyword, agency, applicant eligibility, funding category/instrument, assistance listing, opportunity number, posting window, or closing window. Returns deadline-first rows plus facet counts for refining. | `keyword`, `statuses`, `agencies`, `eligibilities`, `include_unrestricted`, `include_narrative_eligibility`, `funding_categories`, `funding_instruments`, `assistance_listing`, `opportunity_number`, `posted_within_days`, `closing_within_days`, `sort`, `limit`, `offset`, `include_facets` | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true` |
| `grantsgov_get_opportunity` | Accept up to 50 unique identifiers, read the first five, and continue the deferred queue; return deadline, funding, eligibility, narratives, attachments, packages and optional revision history. | `opportunity_ids`, `opportunity_numbers`, `description_offset`, `eligibility_offset`, `funding_category_explanation_offset`, `attachment_offset`, `application_package_offset`, `related_opportunity_offset`, `include_history`, `history_offset` | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true` |
| `grantsgov_list_reference` | Decode the codes the search filters take (agencies, applicant eligibility, funding categories and instruments), plus statuses, sort options, and keyword syntax. | `topic`, `name_contains`, `parent_code` | `readOnlyHint: true`, `idempotentHint: true`, `openWorldHint: true` |

### Resources

`skill://grantsgov-guide/SKILL.md` serves the published grant-review guide through the MCP Skills extension and the `skill://{+path}` resource template. It covers eligibility, deadline, completeness, and application-requirements gates. Opportunity records remain reachable through `grantsgov_get_opportunity`.

### Prompts

None.

---

## Overview

Grants.gov is the single federal portal where agencies post discretionary funding solicitations. The server answers "what federal funding is open for X right now, can my organization apply, how much, and by when," then carries the join keys (assistance listing number, opportunity number) out to other sources.

Audience: nonprofits, universities, tribes, local governments, and small businesses looking for funding; grant-writing agents; civic-tech and public-money tooling.

Two identifiers run through the surface:

| Identifier | Example | Where it comes from | Where it goes |
|:-----------|:--------|:--------------------|:--------------|
| Opportunity id | `363423` | `search2` rows (`id`, a digit string) and `fetchOpportunity` (`id`, an integer) | `grantsgov_get_opportunity.opportunity_ids`; public URL `https://www.grants.gov/search-results-detail/{id}` |
| Opportunity number | `HRSA-27-005`, `PAR-25-144`, `26-523` | Agency-assigned | `grantsgov_search_opportunities.opportunity_number`, `grantsgov_get_opportunity.opportunity_numbers` |

The opportunity number is **not unique**: `oppNum: "1"` returns five archived records from four agencies. Resolution by number therefore has an `ambiguous` outcome.

## Requirements

- Keyless. No env vars required. No published rate limit; a 25-request burst returned 25× 200 (idea-stage probe, not repeated).
- Read-only. Nothing is written upstream.
- Every tool works for a user who installs only this server.
- Every silent-widening or silent-empty upstream behavior is closed at the tool boundary: the input is mapped to the working form, or the call is rejected with a typed error naming the fix.
- Deadline first. Close date relative to today (Eastern Time, the zone Grants.gov publishes in) leads every row and record.
- Agency-authored text (titles, descriptions, eligibility narrative, close-date explanations, contact blocks) is untrusted data. See [Untrusted text handling](#untrusted-text-handling).

## User Goals

1. Find open or upcoming opportunities matching a topic, agency, applicant type, or funding category ("open NSF education grants a nonprofit can apply to"). → search
2. Find what closes soon ("posted opportunities closing in the next 30 days for tribal governments"). → search `closing_within_days`
3. Find what was posted recently ("new HHS forecasts this week"). → search `posted_within_days`
4. Read one opportunity in full: eligibility (codes and narrative), award ceiling/floor, expected awards, total funding, cost sharing, key dates, contact, NOFO attachments. → get
5. Look up an opportunity when all the user has is its number. → get `opportunity_numbers`, or search `opportunity_number`
6. Ground filters in valid codes, since agency codes like `HHS-NIH11` are opaque. → list_reference
7. Carry join keys to other sources: the assistance listing number (ALN, formerly CFDA) and the opportunity number. → surfaced on every row and record

---

## Tools — detail

### Shared input conventions

These apply to every tool and are written once here so each param table can reference them.

**Blank means unset.** Form clients submit every optional field, blank. Optional string inputs are wrapped so `''` or whitespace-only reads as `undefined`. This is never `.min(1)`:

```ts
/** Treat blank/whitespace-only strings as unset; trim everything else. */
const blankToUndefined = (v: unknown) =>
  typeof v === 'string' ? (v.trim() === '' ? undefined : v.trim()) : v;

const optionalText = <T extends z.ZodType>(schema: T) =>
  z.preprocess(blankToUndefined, schema.optional());
```

List inputs accept one whole string or an array, without splitting strings. Blank elements are dropped before checking the nonblank-member bound, and a list left empty reads as unset. The helper rejects numeric scalars directly, but MCP argument repair can normalize them before schema parsing: raw MCP calls with `opportunity_ids: 344001`, `opportunity_numbers: 1`, and `eligibilities: 1` succeed. The advertised schema remains string-or-array. Its finite length check follows normalization, so blank padding remains accepted:

```ts
const optionalList = <T extends z.ZodType>(item: T, max: number) =>
  z.preprocess(
    (v) => {
      if (typeof v === 'string') v = [v];
      if (!Array.isArray(v)) return v;
      const kept = v.map(blankToUndefined).filter((x) => x !== undefined);
      return kept.length === 0 ? undefined : kept;
    },
    z.union([z.string(), z.array(z.union([item, z.string().regex(/^\s*$/)]))])
      .optional().transform((value): unknown => value)
      .catch((ctx: z.core.$ZodCatchCtx | undefined) => ctx?.value),
  ).pipe(z.preprocess((value) => value,
    z.array(item).max(max, `Pass at most ${max} nonblank entries.`).optional()));
```

**The advertised schema admits the raw form; normalization runs in the schema.** Every normalization a `.describe()` promises (trim, case, zero-padding, prefix stripping, surrounding quotes) happens in the schema, and the handler never sees the raw form. A pattern input is built as `z.string().regex(RAW).transform(normalize).pipe(NORMALIZED)` (`normalizedString` in `input-schemas.ts`): `tools/list` (input-side JSON Schema) emits only the first stage, so `RAW` is written to admit every spelling the description promises (both cases, surrounding whitespace, blank), with no regex flags, since only the source is advertised. `NORMALIZED` then validates what the handler receives. A `z.preprocess` in front of a pattern would advertise the post-normalization pattern instead, and a client that validates arguments before sending would reject `hhs`, `7`, or `"363423"`. `RAW` runs on the unbounded caller string (up to the 1 MiB HTTP body limit), so it must fail in linear time: `rawPattern(core)` emits `^\s*(?:(?:core)\s*)?$`, the core starts and ends with non-whitespace, and no two adjacent quantified runs can match the same character. The opportunity-number pattern is written out as `^(?:[^"]*|\s*"[^"]*"\s*)$` for the same reason. `NORMALIZED` carries the length caps (`agencies` codes ≤ 100 characters, opportunity numbers ≤ 100), which also bound what an error echoes back. Enum inputs (`statuses`, `funding_instruments`, `sort`, `topic`) keep their canonical `enum`: their descriptions promise no other spelling, and case is still normalized server-side.

The raw union advertises accepted spellings; its failed parse passes the original value to the mandatory final member validator. Invalid nonblank entries therefore receive the domain error without advice to supply whitespace. The optional catch context accommodates JSON Schema export, which probes the callback without one.

**Optional numbers** (`posted_within_days`, `closing_within_days`) accept `''` as unset through the same `blankToUndefined` preprocess, then `z.number().int()` with bounds. A digit string (`"30"`) is coerced to a number in the preprocess because the mapping is exact.

### `grantsgov_search_opportunities`

**Description (draft):** `Search federal funding opportunities on Grants.gov by keyword, agency, applicant eligibility, funding category, funding instrument, assistance listing, opportunity number, posting window (posted_within_days), or closing window (closing_within_days). Returns forecasted and posted opportunities unless statuses says otherwise, each row led by its close date and days remaining, plus facet counts for narrowing. Bare keyword terms are all required; join alternatives with OR, in parentheses when other terms stay required. Rows carry no award amounts or eligibility detail; read those with grantsgov_get_opportunity. Filter codes come from grantsgov_list_reference.`

#### Params

| Param | Type | Maps to (`search2` body) | Notes |
|:------|:-----|:-------------------------|:------|
| `keyword` | `optionalText(z.string().max(500))` | `keyword` (after [keyword compilation](#keyword-compilation)) | Full-text over title, description, number, agency. Bare terms are ANDed by the tool; OR mixed with AND (or with bare terms) must be parenthesized, and field prefixes (`agency:NSF`) are rejected. The compiled string is echoed as `effective_keyword`. |
| `statuses` | `optionalList(z.preprocess(lowercase, z.enum(['forecasted','posted','closed','archived'])), 4)` | `oppStatuses`, **pipe-joined string** | Default `['forecasted','posted']`, applied by the handler and echoed with `statuses_defaulted: true`. Case normalized (`Posted` → `posted`). The upstream takes a pipe string only: an array returns 0, and comma-joined returns 0. |
| `agencies` | `optionalList(AGENCY_CODE_INPUT, 10)` (advertises a case-insensitive pattern) | `agencies`, pipe-joined, each code expanded and quoted as needed ([agency code encoding](#agency-code-encoding)) | `normalizeAgencyCode`: trim, uppercase (`hhs-nih11` → `HHS-NIH11`; lowercase returns 0 upstream), collapse internal whitespace runs to one space. `AGENCY_CODE = /^[A-Z0-9](?:[A-Z0-9 -]*[A-Z0-9])?$/`: ten real codes contain spaces (`DOT-FAA-FAA COE`, `DOT-FTA - TPM`, `DOT-DOT X-50`). Validated against the reference snapshot. Unknown → `unknown_agency`. |
| `eligibilities` | `optionalList(string of 1–2 digits \| integer 0–99 → zero-padded, 17)` | `eligibilities`, pipe-joined | Applicant-type codes, as strings or numbers. Single digits zero-padded (`7` → `07`; bare `7` returns 0 upstream). Validated against the snapshot; unknown → `unknown_eligibility`. OR within the list. Opportunities coded `25` ("Others"; eligible types given in the eligibility narrative) match on that code only when `25` is listed or `include_narrative_eligibility` is true; one that also carries a listed code matches on that code. |
| `include_unrestricted` | `z.boolean().default(true)` | adds `99` to `eligibilities` | Only acts when `eligibilities` is set and lacks `99`. Code `99` ("Unrestricted — open to any type of entity") is a separate code that overlaps the specific ones (74 of 159 open `99` records also list `07`), but filtering on `12` alone still misses the 85 of 159 that do not list `12`. `false` stops adding `99`; a `99` the caller lists is still sent. Echoed. |
| `include_narrative_eligibility` | `z.boolean().default(false)` | adds `25` to `eligibilities`, after any `99` | Only acts when `eligibilities` is set and the codes sent lack `25`. Independent of `include_unrestricted` (`include_unrestricted: false` plus the flag sends `07\|25`). A caller-listed `25` or `99` is always sent and never duplicated; order sent is the caller's codes, then `99`, then `25`. Code `25` is the most common applicant-type code, so the flag widens a search substantially, and each match needs its narrative read. Echoed as `applied_filters.include_narrative_eligibility: true` only when set. |
| `funding_categories` | `optionalList(1–4 letters, any case → uppercased, 28)` | `fundingCategories`, pipe-joined | Uppercased (`hl` → `HL`; lowercase returns 0). Validated against the snapshot; unknown → `unknown_funding_category`. |
| `funding_instruments` | `optionalList(z.preprocess(trimUpper, z.enum(['G','CA','PC','O'])), 4)` | `fundingInstruments`, pipe-joined | Grant, Cooperative Agreement, Procurement Contract, Other. Uppercased (`g` returns 0 upstream). |
| `assistance_listing` | `optionalText(ALN_INPUT)` (advertises the raw forms; validates `/^\d{2}\.[0-9A-Z]{3}$/` after normalizing) | `cfda` | **Single value.** Upstream ignores pipes (`93.866\|47.076` → 0). `normalizeAln`: trim, uppercase, strip a leading `ALN`/`CFDA` label, insert the dot into a 5-char form (`93866` → `93.866`). ALNs can be alphanumeric (`93.ECH`, `93.U01`-style), hence `[0-9A-Z]`. The documented `aln` key is ignored upstream; only `cfda` works. |
| `opportunity_number` | `optionalText(OPPORTUNITY_NUMBER_INPUT)` (≤ 100 chars after unquoting) | `oppNum`, **always wrapped in double quotes** | The upstream parses `oppNum` as a query, not a literal: `PAR-25-14*` is a wildcard (8 hits), and a number containing a space matches nothing unquoted (`PAS-TUNIS- APS FY2026` → 0, quoted → 1). Quoting makes it literal (`"PAR-25-14*"` → 0) and is harmless for plain numbers. One pair of double quotes around the whole value is removed (`"HRSA-27-005"` → `HRSA-27-005`); any other `"` is rejected by the schema, since no real number contains one. Case-sensitive upstream (`hrsa-27-005` → 0): sent as given, and on zero exact matches with lowercase letters present, retried once uppercased. Rows are post-filtered to exact equality (after trim, case-insensitive), because `oppNum: "1"` also returns an unrelated `21561-9-F017A`, quoted or not. **Paging in this mode is local:** fetch `rows: 100` at offset 0 with the caller's other filters, filter, then slice by `offset`/`limit`; `totalCount` is the filtered count, never the upstream `hitCount`. |
| `posted_within_days` | `z.preprocess(blankOrDigits, z.number().int().min(1).max(3650).optional())` | `dateRange` (string of the integer) | Posting date within the last N days. Upstream returns 0 for `0`, negatives, and non-numerics, hence `min(1)`. **Only valid when every status is `forecasted` or `posted`**. With `closed`/`archived`, the upstream drops the status filter and returns forecasted+posted rows. → `filter_conflict`. |
| `closing_within_days` | `z.preprocess(blankOrDigits, z.number().int().min(0).max(365).optional())` | `oppStatuses: 'posted'`, `sortBy: 'closeDate\|asc'`, then a server-side window cut | `0` = closing today (ET). Forces `statuses = ['posted']` and `sort = close_date_asc`; an explicit conflicting `statuses` or `sort` → `filter_conflict`. There is no upstream close-date filter. See [Closing-window scan](#closing-window-scan). |
| `sort` | `optionalText(z.enum([...]))` | `sortBy` | `relevance` (omit `sortBy`), `open_date_desc`/`open_date_asc` (`openDate\|desc/asc`), `close_date_asc`/`close_date_desc` (`closeDate\|…`), `opportunity_number_asc`/`_desc` (`oppNum\|…`), `agency_asc`/`_desc` (`agency\|…`). Default: `relevance` when `keyword` is set, else `open_date_desc`. Echoed. Any other `sortBy` (`relevance`, `title\|asc`, `oppTitle\|asc`, `openDate` with no direction) returns 0 upstream, so the enum is the allowlist. |
| `limit` | `z.number().int().min(1).max(1000).default(25)` | `rows`, capped at 100 | Accepted requests above 100 receive a clamp notice. The effective limit drives upstream rows, local slices, `cap`, `shown`, and `next_offset` in every mode. 1,000 bounds caller input; 100 bounds the returned page. |
| `offset` | `z.number().int().min(0).max(100000).default(0)` | `startRecordNum` | 0-based. Past the end, upstream returns 0 rows with the true `hitCount`, which gets a notice. |
| `include_facets` | `z.boolean().default(true)` | none (`search2` always returns facets) | `false` drops the ~4 KB facet block when paging. |

The body is built from a typed interface holding exactly the twelve verified keys. An unknown key is ignored upstream and silently widens to the default scope (`{"foo":"bar"}` → 1,531, same as `{}`), so no field ever passes through by name.

#### Agency code encoding

The upstream parses `agencies` as a query too. A code containing a space must be sent double-quoted, or it is split into terms and silently mismatches: `DOT-FAA-FAA COE` unquoted → 0 (quoted → 4); `DOT-FTA - TPM` unquoted → 197, which is `DOT-FTA`'s count, not its own 2. Each validated code is encoded from the snapshot:

1. **Self.** A space-free code is sent bare; a code with a space is sent as `"CODE"`.
2. **Descendants** (only when the snapshot has codes under it; a prefix-only value such as `HHS-OS` sends just `HHS-OS-*`). A space-free code adds `CODE-*`: the `-*` suffix wildcard is an exact subtree at every level (`DOC` → 8, `DOC\|DOC-*` → 24), while a bare parent matches only records filed at exactly that code (`HHS` → 0, `HHS\|HHS-*` → 940 open). `CODE*` is never used: 27 codes are non-hyphen prefixes of unrelated codes (`USDA-FS` → `USDA-FSA`, `USDA-FSIS`; `DOS-PA` → `DOS-PAK`). A code with a space cannot carry a wildcard inside quotes, so each of its snapshot descendants is listed explicitly, quoted (`"DOT-FAA-FAA COE"\|"DOT-FAA-FAA COE-AJFE"\|…` → 9, matching the subtree).
3. **Descendants the wildcard misses.** Any snapshot descendant that `CODE-*` cannot match (`DOT-FTA - TPM` under `DOT-FTA`) is appended explicitly, quoted.

The encoded, pipe-joined string is echoed as `applied_filters.agencies_sent`.

For a selected top-level agency, search and `grantsgov_list_reference` with `parent_code` check the all-status snapshot for another top-level label starting with the selected label, ` - ` and a nonempty suffix. Only explicit labels qualify. Each unselected match adds one hint to `notice`, even with facets off or an empty page. For example, Office of Science listings under `PAMS-SC` require `PAMS` in addition to `DOE` for a department-wide search. The snapshot supplies the hint without another request. Filters, reference entries, counts and facets retain their original scope.

#### Keyword compilation

The upstream keyword grammar was probed and has these traps. Each one returns HTTP 200, `errorcode: 0`, and a plausible count:

| Input | Upstream behavior | Tool behavior |
|:------|:------------------|:--------------|
| `rural broadband` | Implicit **OR** (120 ≈ 108 ∪ 19) | Bare adjacent terms joined with `AND` → `rural AND broadband` (7). The tool contract is all-terms, documented in `.describe()`. |
| `rural and broadband` | Lowercase `and` is indexed as a term matching nearly everything (1,494) | `and`/`or`/`not` (any case) standing alone between terms are operators, uppercased. |
| `rural AND broadband AND` | Dangling operator widens to 1,494 | Rejected: `invalid_keyword`. |
| `"unterminated` / `(rural` | Unbalanced quote → 0; unbalanced paren tolerated | Rejected: `invalid_keyword`. |
| `COVID-19`, `K-12`, `93.866` | Split on `-`/`.` and ORed (`COVID-19` → 300, quoted → 24) | A token with an internal `-` or `.` is auto-quoted as a phrase. |
| `broadband?` | `?` is a single-char wildcard (5 vs 19) | Stripped with the other unsupported specials. |
| `broadband OR internet rural` (= `broadband OR internet AND rural`) | No precedence applied to an ungrouped AND/OR mix: returns exactly `internet AND rural` (15); the OR branch is dropped. Grouped: `(broadband OR internet) AND rural` 17, `broadband OR (internet AND rural)` 29 | Rejected: `invalid_keyword`, with a hint spelling out both groupings. A grouping level (the whole keyword, or one pair of parentheses) may join its operands with AND or with OR, not both; bare adjacent terms count as AND. |
| `agency:NSF`, `cfda:93.866`, `title:broadband` | Field syntax → 0; stripping the colon instead ANDs the field name in as a term (`agency AND NSF` 46 vs `NSF` 119; `cfda AND "93.866"` 0) | A `word:value` prefix outside quotes is rejected: `invalid_keyword`, with a hint naming the filter that does the job (`agencies`, `assistance_listing`, `opportunity_number`, `eligibilities`, `funding_categories`, `funding_instruments`, `statuses`), or, for a text field (`title:`), dropping the prefix. A colon followed by a space or a symbol (`Healthy Start: …`, `https://…`) is not a prefix. |
| `broadband~`, `[a TO z]`, `^`, `\`, `{}`, `!`, `+` | `~` fuzzy; range → everything; `+` ignored | Characters `: ~ ? [ ] { } ^ \ / ! +` replaced by a space before tokenizing. `&&` → `AND`, `\|\|` → `OR`. |

Supported, and passed through as-is: quoted phrases (`"mental health"` → 109), `AND`/`OR`/`NOT`, leading `-term` (= `NOT term`), parentheses (`(rural OR tribal) AND broadband` → 18), trailing `*` prefix wildcard (`broad*` → 477). A lone `NOT term` is valid (1,512).

`compileKeyword(raw): { ok: true, compiled } | { ok: false, problem, hint? }` is a pure function in the service layer. Steps: reject a field prefix → replace unsupported specials → tokenize (quoted phrases, parens, words) → classify operators → auto-quote internal-punctuation tokens → insert `AND` between adjacent operands → validate (balanced quotes/parens, no leading `AND`/`OR`, no trailing operator, no two binary operators adjacent) → reject a level mixing AND and OR → join. If nothing remains after stripping (keyword was only specials), the result is `invalid_keyword`. The handler maps `ok: false` to `ctx.fail('invalid_keyword', …)`, with `hint` as the recovery hint when present (field prefix, AND/OR mix).

#### Closing-window scan

Probed on posted opportunities with `sortBy: closeDate|asc`: close dates are monotonic, the first row is today (ET), blank close dates sort last (77 of 940), and far-future placeholders sit in date order near the end. The scan:

1. `cutoff = todayET + closing_within_days`.
2. Page `search2` with the caller's other filters, `oppStatuses: 'posted'`, `sortBy: 'closeDate|asc'`, `rows: 500`, `startRecordNum: 0, 500, …`.
3. Stop at the first row whose close date is blank or later than `cutoff`, when a page comes back short, when the reported posted total is exhausted, or after 2,000 rows scanned. Reaching the ceiling with unscanned posted rows and no observed window boundary makes the count a lower bound; exact exhaustion at the ceiling remains complete. The first row past the window is kept as `nextCloseAfterWindow` for the empty-window notice.
4. The window is `todayET ≤ close_date ≤ cutoff`. A posted row dated before today (a status flip the upstream has not run yet) is skipped, not counted. `window_total` = rows inside the window. The returned page is `window.slice(offset, offset + limit)`.

One call covers the typical case (242 posted opportunities closed within 30 days at the idea-stage probe). Facet counts in this mode describe the whole posted set matching the other filters, not the window. The notice says so when facets are included.

With `opportunity_number` also set, there is no paged scan. A quoted number narrows the posted set to a handful of rows, so the tool reads one number-mode page (`oppNum` quoted, `oppStatuses: 'posted'`, `sortBy: 'closeDate|asc'`, `rows: 100`), keeps exact matches only, and applies the same window cut to them. The window, the next close after it, and the posted count used by the empty-window notice all exclude non-equal upstream hits. The uppercase retry fires only when the number has no exact posted match at all, so a lowercase number whose only match closes after the window keeps its own result.

#### Output

```ts
output: z.object({
  opportunities: z.array(z.object({
    opportunity_id: z.string().describe('Numeric Grants.gov id as a digit string. Pass to grantsgov_get_opportunity.opportunity_ids.'),
    opportunity_number: z.string().describe('Agency-assigned opportunity number, e.g. HRSA-27-005.'),
    title: z.string().describe('Opportunity title (HTML entities decoded).'),
    status: z.enum(['forecasted','posted','closed','archived']).describe('Lifecycle status.'),
    doc_type: z.enum(['synopsis','forecast']).describe('Whether the record is a posted synopsis or a forecast.'),
    agency_code: z.string().optional().describe('Owning agency code, e.g. HHS-HRSA. Omitted when the record lists none.'),
    agency_name: z.string().optional().describe('Owning agency name. Omitted when the record lists none.'),
    open_date: z.string().optional().describe('Posting date, YYYY-MM-DD. Omitted when not listed.'),
    close_date: z.string().optional().describe('Close date as listed, YYYY-MM-DD. Omitted when none is listed.'),
    close_date_kind: z.enum(['fixed','none_listed','placeholder']).describe('fixed = a real deadline; none_listed = no close date in search (rolling or open-ended, and every forecast: its estimated close date is on the grantsgov_get_opportunity record); placeholder = a far-future stand-in date the agency uses for "accepted anytime".'),
    days_until_close: z.number().int().optional().describe('Days from today (US Eastern) to close_date. Present only when close_date_kind is fixed; 0 = closes today; negative for a posted record whose close date passed before Grants.gov updated its status.'),
    assistance_listings: z.array(z.string()).describe('Assistance listing numbers (ALN, formerly CFDA). Empty when none listed.'),
  })).describe('Matching opportunities, deadline first.'),
  facets: z.object({
    statuses: FacetList, eligibilities: FacetList, funding_categories: FacetList,
    funding_instruments: FacetList, agencies: FacetList,
    sub_agencies: FacetList.optional(),
  }).optional().describe('Counts per filter value for the current filters. Omitted when include_facets is false.'),
})
// FacetList = z.array(z.object({ code, label, count })).describe(...)
```

- **Close-date mapping.** `closeDate: ""` → `close_date` absent, `none_listed`. Forecast rows never carry a search close date (548 of 548 forecasts sampled), so every forecast row is `none_listed`; the estimate lives on the detail record (`forecast_estimates.est_close_date`). A year ≥ current ET year + 25 → `placeholder`, with the date kept as listed and no `days_until_close`. This covers the `01/01/2099` sentinel (12 posted DOS listings) and the NSF "Proposals accepted anytime" dates (`08/17/2076`, 13 posted NSF listings, whose detail record says so in `responseDateDesc`). Long-running DOD BAAs closing in 2034–2044 stay `fixed`. Search close dates are date-only; no time is reported.
- `facets.statuses` counts all four statuses for the other filters, regardless of the `statuses` filter (upstream `oppStatusOptions` behavior). That is what makes the "add closed/archived" notice possible.
- `facets.agencies` preserves top-level counts (already subtree counts). `sub_agencies` is present only with an `agencies` filter and aggregates each current-response exact-code count once along the known hierarchy, including missing intermediate parents with matches. Cached reference data supplies hierarchy and normalized fallback labels, never counts; prefix-only scopes do not become synthetic agency codes. For example a CDC subtree can count 87 without a keyword and 3 with `opioid`. These counts retain the current upstream query scope, including the wider posted set in closing-window mode.
- Labels are trimmed (20 of 940 agency names carry a trailing space).
- In opportunity-number mode, facet counts are the upstream's for the quoted number, so they can include the non-equal hits the exact filter drops from the rows.

#### Enrichment

```ts
enrichment: {
  totalCount: z.number().describe('Matching opportunities counted; closing-window precision is given by total_count_kind.'),
  total_count_kind: z.enum(['exact', 'lower_bound']).optional().describe('Closing-window count precision; omitted in other modes.'),
  truncated: z.boolean().describe('More scanned matches remain or the closing-window scan is incomplete, including an empty page.'),
  shown: z.number().describe('Rows returned on this page.'),
  cap: z.number().describe('The limit applied.'),
  next_offset: z.number().optional().describe('Next reachable page within scanned matches; absent when none remain.'),
  effective_keyword: z.string().optional().describe('The keyword as compiled and sent upstream.'),
  applied_filters: z.object({ statuses, statuses_defaulted, agencies_sent, eligibilities_sent, include_unrestricted, include_narrative_eligibility /* present, as true, only when set */, funding_categories, funding_instruments, assistance_listing, opportunity_number, posted_within_days, closing_within_days, closing_cutoff_date, sort }).describe('Filters as the server applied them, including defaults and expansions.'),
  notice: z.string().optional().describe('Paging, zero-hit or closing-window guidance naming the next call, plus hints about separately listed top-level agency codes.'),
},
enrichmentTrailer: { applied_filters: { render: renderAppliedFilters } },
```

**Required fields are written unconditionally before the handler branches.** The first enrichment call follows the effective page-limit calculation. `applied_filters` is written once validation and agency encoding finish (they need the reference snapshot and can only throw), ahead of any mode branch:

```ts
const limit = Math.min(input.limit, 100);
ctx.enrich({ totalCount: 0, truncated: false, shown: 0, cap: limit });
// …validation, snapshot lookup, agency encoding…
ctx.enrich({ applied_filters: applied, ...(keyword && { effective_keyword: keyword.compiled }) });
// …search, opportunity-number, or closing-window branch…
const more = rows.length > 0 && input.offset + rows.length < total;
if (more) fragments.push(`More results: call again with offset ${input.offset + rows.length}.`);
const notice = fragments.join(' ') || undefined; // zero-hit, window, scan-ceiling, facet-scope, more-results
ctx.enrich({ totalCount: total, shown: rows.length });
if (more) ctx.enrich({ next_offset: input.offset + rows.length });
if (more || ceilingHit) {
  ctx.enrich.truncated({ shown: rows.length, cap: limit, guidance: notice });
} else if (notice) {
  ctx.enrich.notice(notice);
}
```

A write from one branch only would fail the framework's `output.extend(enrichment)` parse on every other page. `ctx.enrich.truncated()` always writes `notice` (its `guidance`, or a generated default) and the last write wins, so every notice fragment, the "More results" pointer included, is composed into one string first and passed through a single final write, never written separately before it.

#### Outcome states

| State | Condition | Result |
|:------|:----------|:-------|
| Page of results | `0 < shown ≤ limit` | Rows + facets; `truncated`/`next_offset` when more remain. |
| Last page | Complete count and `offset + shown == totalCount` | `truncated: false`, no `next_offset`. |
| Offset past end | Complete count and `offset ≥ totalCount > 0` | Empty rows + notice: `Offset {offset} is past the end of {totalCount} results. Call again with offset 0, or a multiple of limit below {totalCount}.` |
| Zero hits | Complete count and `totalCount == 0` | Success, empty rows, composed notice (below). |
| Window empty, posted matches exist | closing mode, `window_total == 0`, posted hits > 0 (exact matches only in opportunity-number mode) | When `nextCloseAfterWindow` is a `fixed` date with `d ≤ 365`: `No posted opportunity matching these filters closes within {N} days; the next one closes {date} ({d} days). Raise closing_within_days to at least {d}.` When it is blank, a placeholder, or more than 365 days out: `No posted opportunity matching these filters has a fixed deadline within {N} days; all {postedTotal} posted matches close later or list no fixed date. Call grantsgov_search_opportunities without closing_within_days and with sort close_date_asc to see them.` When no row past the window was reached (every posted match is dated before today, awaiting the upstream status flip): `No posted opportunity matching these filters closes within {N} days; all {postedTotal} posted matches have close dates before today that Grants.gov has not yet marked closed.` plus the same pointer. `within {N} days` reads `today` for `N = 0`, days are pluralized, and a count of 1 reads `the 1 posted match` with singular verbs. |
| Incomplete scan | Ceiling reached with unscanned posted rows and no observed window boundary | Numeric `totalCount` is a lower bound, `total_count_kind: lower_bound`, and `truncated: true`, including empty pages. Continue only through remaining scanned matches; otherwise narrow filters or remove `closing_within_days` and use `statuses: posted`, `sort: close_date_asc`, preserving the other filters. No claim is made about how many unscanned rows qualify. |
| Invalid input | see errors | Typed error. |

**Zero-hit notice composition.** Fragments append in this order when their condition holds. The first and last fragments are always present:

| Condition | Fragment |
|:----------|:---------|
| always | `No opportunities matched these filters.` |
| `statuses` defaulted, `opportunity_number` not set, and `facets.statuses` shows closed/archived matches | `{c} closed and {a} archived opportunities match; add "closed" and/or "archived" to statuses to include them.` (Skipped in opportunity-number mode: those counts include non-equal hits, and the `opportunity_number` fragment names the right call.) |
| `keyword` compiled to ≥2 ANDed operands | `All keyword terms were required ({effective_keyword}); join alternatives with OR, in parentheses when other terms stay required, or drop a term.` |
| `eligibilities` set and `99` not among the codes sent | `Set include_unrestricted to true to add opportunities open to any applicant type.` |
| `eligibilities` set and `25` not among the codes sent | `Set include_narrative_eligibility to true to add opportunities coded 25, whose eligible applicant types are given in the eligibility narrative.` |
| `posted_within_days` set | `Raise posted_within_days or remove it; it limits results to opportunities posted in the last {N} days.` |
| `opportunity_number` set | `opportunity_number is exact-match; call grantsgov_get_opportunity with opportunity_numbers to search every status, or put the number in quotes in keyword for a full-text match.` |
| `assistance_listing` set | `assistance_listing is one exact ALN ({aln}); confirm the number (each grantsgov_get_opportunity record lists its assistance_listings), or drop assistance_listing and search the program name as keyword.` (`grantsgov_list_reference` has no ALN topic, so it is never the pointer here.) |
| any of `agencies`/`eligibilities`/`funding_categories`/`funding_instruments` set | `Remove one filter at a time, or confirm the {filters set} codes with grantsgov_list_reference.` |
| always | `Rerun with fewer filters to see facet counts for refining.` |

#### Error contract

| reason | code | when | recovery |
|:-------|:-----|:-----|:---------|
| `invalid_keyword` | `ValidationError` | Keyword has unbalanced quotes or parentheses, a leading `AND`/`OR`, a trailing or doubled operator, nothing left after removing unsupported characters, a field prefix (`agency:NSF`), or AND mixed with OR in one grouping level. | `Fix the keyword syntax, or call grantsgov_list_reference with topic keyword_syntax for the supported operators.` (A field prefix gets a hint naming the matching filter; an AND/OR mix gets one spelling out both groupings.) |
| `unknown_agency` | `ValidationError` | An `agencies` code is neither a snapshot code nor a hyphen-delimited prefix of one (six prefixes such as `HHS-OS` group real codes without being codes themselves; they encode as their `-*` subtree). | `Call grantsgov_list_reference with topic agencies and name_contains set to the agency name to find its code.` |
| `unknown_eligibility` | `ValidationError` | An `eligibilities` code is not in the applicant-type list. | `Call grantsgov_list_reference with topic eligibilities for the valid two-digit applicant-type codes.` |
| `unknown_funding_category` | `ValidationError` | A `funding_categories` code is not in the category list. | `Call grantsgov_list_reference with topic funding_categories for the valid category codes.` |
| `filter_conflict` | `ValidationError` | `posted_within_days` with `closed`/`archived` in statuses; `closing_within_days` with statuses other than `['posted']` or a sort other than `close_date_asc`. | `Remove the conflicting statuses or sort value and call grantsgov_search_opportunities again.` (Dynamic hint names the exact field to drop.) |
| `upstream_unavailable` | `ServiceUnavailable`, `retryable: true`, `thrownBy: 'service'` | Grants.gov did not respond (network error or per-attempt timeout), or returned 5xx (504 included), an HTML/non-JSON body, a non-zero `errorcode`, or the "backend … is not available" in-band message, after retries. | `Grants.gov is not responding; wait a minute and call grantsgov_search_opportunities again.` |
| `rate_limited` | `RateLimited`, `retryable: true`, `thrownBy: 'service'` | HTTP 429 through every retry, or a `Retry-After` longer than the retry budget. `data.retryAfter` carries the upstream value. | `Grants.gov is rate limiting requests; wait the retryAfter interval (or a minute) and call grantsgov_search_opportunities again.` |
| `upstream_route_unavailable` | `ServiceUnavailable`, `retryable: false`, `thrownBy: 'service'` | HTTP 403 `Missing Authentication Token`: the route no longer exists at the gateway. | `The Grants.gov search API route is not answering; the legacy API may have been retired, so report this to the server maintainer.` |

Dynamic hints (`ctx.fail(reason, msg, { recovery: { hint } })`) interpolate the offending value where it helps. For example, `unknown_agency` names the rejected code, and `filter_conflict` names the field to drop.

### `grantsgov_get_opportunity`

**Description:** Read a Grants.gov record by id or opportunity number. Attachments, packages, related opportunities and narratives have independent pages. Each record includes the latest revision metadata when available. Request history to compare past revisions. Misses and ambiguous numbers are unresolved results with guidance.

#### Params

| Param | Type | Maps to | Notes |
|:------|:-----|:--------|:------|
| `opportunity_ids` | `optionalList(integer ≥ 1 \| digit string → number, 50)` | `fetchOpportunity` body `{ opportunityId }` | One digit string or an array of numeric ids/digit strings; blank members are discarded before the 50-entry bound. |
| `opportunity_numbers` | `optionalList(OPPORTUNITY_NUMBER_INPUT, 50)` | `search2` `oppNum` (double-quoted, all four statuses, `rows: 10`) → id → `fetchOpportunity` | One whole string or an array, at most 50 nonblank entries. Trimmed, with one pair of surrounding double quotes removed; internal spaces kept. Resolved as given; on no exact match with lowercase present, retried uppercased. Exact equality post-filter (case-insensitive). |
| Six default `*_offset` page inputs | nonnegative safe integer, optional | local normalized-section slice | Default zero; see Independent detail pages below. Applies independently to every returned record. |
| `include_history` | boolean, optional | `fetchOpportunity` response | Retain past revisions for local paging only when true. |
| `history_offset` | nonnegative safe integer, optional | descending revision list | Requires `include_history: true`. Start at row 0 by default, 10 rows per page. |

Validate the lists before resolving any identifier. At least one list must be nonempty (`no_identifiers`). Deduplicate ids numerically and numbers case-insensitively. Reject more than 50 unique identifiers combined (`too_many_identifiers`). Select the first five, ids before numbers. Merge selected aliases and fetch once per record. When inputs remain, return `deferred_ids`, `deferred_numbers` and an executable `continuation` for that queue. Preserve supplied section offsets and the history selection. Deferred identifiers are still pending, and a deferred number may resolve to an id from an earlier call.

The two lists are separate because digit-only opportunity numbers exist (`"1"` is a real, archived number). One mixed list would make such a value ambiguous between an id and a number.

#### Upstream outcomes (probed)

| Input | HTTP | Body | Classification |
|:------|:-----|:-----|:---------------|
| Known id (`363423`, or `"363423"`) | 200 | `data.id` set, full record | `found` |
| Unknown id (`999999999`) | 200 | `data.id: null`, `data.errorMessages: ["There is no record found for your search."]` | `not_found` result |
| `0` | 200 | `data.errorMsgs: ["Opportunity ID or opportunity number is required."]` | Prevented by schema `min(1)` |
| Non-numeric id / `{}` | 200 | `data.message: "No response received, as the webservice at the backend server … is not available."` | Prevented by schema. The same message on a numeric id is treated as `upstream_unavailable` (transient). |
| Malformed JSON body | 502 | `{"message":"Internal server error"}` | Server bug by construction. Classified `upstream_unavailable` because a genuine gateway 502 looks identical. |
| Wrong method or path | 403 | `{"message":"Missing Authentication Token"}` | `upstream_route_unavailable` |

The fetch runs at a plain-fetch boundary with a per-method accept-list, not a helper that throws on every non-2xx. For `fetchOpportunity`, the accepted statuses are `200` (parse the body and classify it as found / not_found / backend-unavailable) and `404` (`not_found`). Every other status goes through `httpErrorFromResponse` (429 → `RateLimited`, every 5xx including 504 → `ServiceUnavailable`), with 403 mapped to `upstream_route_unavailable` first. A not-found is a result, never thrown.

#### Output

```ts
output: z.object({
  opportunities: z.array(OpportunityRecord).describe('Records found, in input order.'),
  unresolved: z.array(z.object({
    input: z.string().describe('The id or number as given.'),
    input_kind: z.enum(['opportunity_id','opportunity_number']).describe('Which list it came from.'),
    outcome: z.enum(['not_found','ambiguous']).describe('not_found = no record; ambiguous = the number matches more than one opportunity.'),
    candidates: z.array(z.object({
      opportunity_id, opportunity_number, title, agency_code?, agency_name?, status, open_date?, close_date?,
    })).optional().describe('For ambiguous numbers: every match, to re-request by id.'),
    guidance: z.string().describe('The next call to make.'),
  })).describe('Inputs that did not resolve to exactly one record. Empty when all resolved.'),
})
```

`OpportunityRecord` (flat where possible; every numeric field carries its unit):

Source paths are relative to `fetchOpportunity`'s `data`. **`{block}` is `synopsis` when `data.docType` is `synopsis`, else `forecast`.** Money, eligibility, codes, contact, description, and link fields live only inside that block, never at the `data` root; a posted record also keeps a stale `forecast` block, which is never read.

| Field | Type | Source | Notes |
|:------|:-----|:------------------------------------|:------|
| `opportunity_id` | int | `id` | |
| `opportunity_number` | string | `opportunityNumber` | |
| `title` | string | `opportunityTitle` | Entities decoded. |
| `status` | enum | `ost` lowercased | `POSTED` → `posted`, etc. |
| `doc_type` | enum | `docType` | `synopsis` \| `forecast` |
| `category_code` / `category_label` | string? | `opportunityCategory.category` / `.description` | D Discretionary, M Mandatory, C Continuation, E Earmark, O Other. |
| `agency_code` / `agency_name` | string? | `agencyDetails.agencyCode` / `.agencyName` (root) | Code falls back to `owningAgencyCode`. Absent when the record lists none. |
| `top_agency_code` / `top_agency_name` | string? | `topAgencyDetails.agencyCode` / `.agencyName` (root) | |
| `grants_gov_url` | string | built | `https://www.grants.gov/search-results-detail/{id}` |
| `close_date` | string? | `synopsis.responseDateStr` or `forecast.estApplicationResponseDateStr` | `YYYY-MM-DD` from the `…Str` field (`2026-10-19-00-00-00`). The midnight time is an artifact and is dropped. |
| `close_date_kind` | enum | derived | Same rule as search. Forecast close dates are estimates, which `close_date_is_estimate: true` signals. |
| `close_date_is_estimate` | boolean | derived | `true` for forecasts. |
| `days_until_close` | int? | derived | Only when `fixed`. |
| `close_date_explanation` | string? | `synopsis.responseDateDesc` / `forecast.estApplicationResponseDateDesc` | Text-normalized, then trimmed. The literal string `"undefined"` (DOS 355211) and `""` → absent. Often the submission time rule (`…no later than 11:59 p.m., ET, on the listed application due date`). |
| `original_close_date` | string? | `originalDueDate` (root) | Parsed from `"Oct 19, 2026 12:00:00 AM EDT"` to `YYYY-MM-DD`. Shown only when it differs from `close_date` (NSF 21-595: 2021-10-15 vs 2026-10-14). |
| `posted_date` | string? | `{block}.postingDateStr` | |
| `archive_date` | string? | `{block}.archiveDateStr` | Absent on NSF rolling records and on posted records with no close date. |
| `last_updated` | string? | `{block}.lastUpdatedDate` | Parsed from `"Sep 18, 2026 02:07:27 PM EDT"` to `YYYY-MM-DD`. |
| `past_revision_count` | int | `synopsisHistCount + forecastHistCount` (root) | The reported count can differ from the available history. Use `pages.history_offset.total` to page through the returned list. |
| `revision_history` | array? | `opportunityHistoryDetails` (root) | With `include_history: true`, up to 10 prior revisions per page. The current record stays separate. |
| `last_revision_note` | string? | `{block}.modComments` | Agency text normalized with the narrative converter; blank and `.` omitted. Only the active block is read. |
| `last_revision_changed` | string[]? | `synopsisModifiedFields` / `forecastModifiedFields` | Active block's root list only. Explicit source-to-public mapping (e.g. `responseDate` → `close_date`, `applicantTypes` → `applicant_types`, `agencyContactEmail` → `agency_contact.email`); unknown names retain `upstream:<original>`. Drop exactly `revision`, `version`, `createTimeStamp`, deduplicate in upstream order, omit an empty list. Not a computed historical diff; missing metadata says nothing about whether changes occurred. |
| `pages` | object | normalized sections | One entry per section, with `offset`, full `total` when known, and optional `next_offset` and executable `{tool, arguments}` continuation. |
| `money_source` | enum | derived | `synopsis` \| `forecast`, naming `{block}`. A posted record can carry a stale `forecast` block with different numbers (HRSA-27-005: synopsis ceiling 10,116,100 vs forecast 19,182,000). |
| `award_ceiling_usd` / `award_floor_usd` | number? | `{block}.awardCeiling` / `{block}.awardFloor` | Strings upstream. `"none"`, `""`, `null`, missing → absent (PAR-25-144, NSF 26-523). `"0"` is kept as `0` and rendered `$0 (as listed)`: DOD records list 0 alongside a real funding total. The `…Formatted` twins are ignored. |
| `estimated_total_funding_usd` | number? | `{block}.estimatedFunding` | Same parsing. |
| `expected_awards` | int? | `{block}.numberOfAwards` | String upstream (`"63"`); missing on NSF 26-523 → absent. |
| `cost_sharing_required` | boolean? | `{block}.costSharing` | Absent when not a boolean. |
| `forecast_estimates` | object? | forecast only: `forecast.estSynopsisPostingDateStr`, `.estApplicationResponseDateStr`, `.estAwardDateStr`, `.estProjectStartDateStr`, `.fiscalYear` (integer) | `{ est_post_date?, est_close_date?, est_award_date?, est_project_start_date?, fiscal_year? }` |
| `applicant_types` | `{code,label}[]` | `{block}.applicantTypes[].id` / `.description` | Never shown without the narrative; see `eligibility_narrative`. |
| `eligibility_narrative` | string? | `{block}.applicantEligibilityDesc` | Text-normalized, capped at 6,000 chars (`eligibility_narrative_truncated`). Absent on some records (HRSA-27-005). Often plain text with literal `\n` lists (NSF 21-595) and bare entities (`&ldquo;` on DOD 356612). When absent, `format()` says `No additional eligibility text listed; see the attachments.` |
| `funding_instruments` | `{code,label}[]` | `{block}.fundingInstruments[].id` / `.description` | |
| `funding_categories` | `{code,label}[]` | `{block}.fundingActivityCategories[].id` / `.description` | |
| `funding_category_explanation` | string? | `{block}.fundingActivityCategoryDesc` | The text the `O` ("Other … see text field") category label points to. Text-normalized, capped at 2,000 chars (`funding_category_explanation_truncated`). Absent on most records (present on DOD 356612). |
| `assistance_listings` | `{number, program_title?}[]` | `cfdas[].cfdaNumber` / `.programTitle` (root) | |
| `description` | string? | `synopsis.synopsisDesc` / `forecast.forecastDesc` | Text-normalized, paged at 12,000 chars (`description_truncated` marks any missing prefix or suffix). HTML on most agencies, plain text with literal newlines on DOS. |
| `agency_contact` | object? | `{block}.agencyContactName`, `.agencyContactEmail`, `.agencyContactPhone`, `.agencyContactDesc` (synopsis only), `.agencyContactEmailDesc` | `{ name?, email?, phone?, details? }`. Published applicant-facing contact. Copied, never invented. `name` can hold a newline (`"samuel D Jensen\nGrantor"`), so it is an inline slot under [Untrusted text handling](#untrusted-text-handling). |
| `additional_info_url` / `additional_info_label` | string? | `{block}.fundingDescLinkUrl` / `{block}.fundingDescLinkDesc` | |
| `attachments` | array | `synopsisAttachmentFolders[]` (root) → `.synopsisAttachments[]` | `{ attachment_id: id, folder_type: folder.folderType, file_name: fileName, description?: fileDescription, mime_type: mimeType, size_in_bytes: fileLobSize, download_url }`. `download_url` = `https://apply07.grants.gov/grantsws/rest/opportunity/att/download/{id}` (keyless, confirmed 200 `application/pdf` with a `Content-Disposition` filename). Capped at 30, with `attachment_count` holding the full count. |
| `application_packages` | array | `opportunityPkgs[]` (root) | `{ package_id: packageId (e.g. PKG00294168), competition_id?: competitionId, competition_title?: competitionTitle, opening_date?: openingDate, closing_date?: closingDate, electronic_required?: electronicRequired }` (dates already `YYYY-MM-DD`; `electronicRequired` `"Y"`/`"N"` → boolean). Capped at 10 (`application_package_count`). The required-forms list is not in the API. |
| `closed_package_count` | int | `closedOpportunityPkgs.length` (root) | Count only (DOD 356612 carries 25). |
| `related_opportunities` | array | `relatedOpps[]` (root) | `{ opportunity_id: opportunityId, opportunity_number: opportunityNum, title: opportunityTitle, agency_code: agencyCode, posted_date?: postedDate, close_date?: closeDate, note?: comments }`. Dates arrive as `"Mar 20, 2015"` (no time) and are parsed to `YYYY-MM-DD`. Capped at 10, with `related_opportunity_count` holding the full count. |

`synopsisDocumentURLs` was empty on every sampled record (12 records across 8 agencies). Its item shape is unverified, so v1 does not surface it; see [Known Limitations](#known-limitations).

#### Independent detail pages

The zero-based safe-integer inputs `attachment_offset`, `application_package_offset`, `description_offset`, `eligibility_offset`, `funding_category_explanation_offset`, and `related_opportunity_offset` default to zero. Their page sizes stay 30, 10, 12,000, 6,000, 2,000, and 10 respectively. Normalize text once before slicing, without trimming slice boundaries, so joining consecutive pages reconstructs the entire normalized narrative. `*_truncated` remains true whenever a prefix or suffix is omitted, including a final noninitial page. An absent narrative remains absent with no `total`; a past-end listed narrative is `""`, and a past-end list is `[]`, with no next offset. Existing list counts remain whole-record totals. Attachment `created_date` copies `createdDate` unchanged, including its timezone text.

Every record's `pages` is keyed by those six offset input names, plus `history_offset` when history is requested. Each entry reports `offset`, optional full `total`, and, if more remains, `next_offset` plus `continuation`. A continuation advances only its own section and identifies one numeric opportunity, for example `{"tool":"grantsgov_get_opportunity","arguments":{"opportunity_ids":[347858],"attachment_offset":30}}`. Other offsets return to their defaults. Both response surfaces carry the same page metadata and literal executable continuations. Bounded pages preserve retrieval without making response size depend on the total number of attachments or length of a narrative.

#### Revision history

Use the entry’s `revision` in descending order, retaining gaps and tied dates. In 337086 the forecast at revision 1 and the synopsis at revision 2 both have version 1. Revision numbers survive that transition. The offset counts available rows, so a missing revision number does not skip a row. The next call for history carries one numeric id, `include_history: true` and the next `history_offset`.

Read each entry’s own `synopsis` or `forecast` for `doc_type`, the calendar date of `createTimeStamp` (`updated`), `modComments` (`note`), the close date, total funding, award limits and applicant-type codes. Map the corresponding `synopsisModifiedFields` or `forecastModifiedFields` into `changed` using the latest-revision mapping. Posting, archive, response and forecast estimate date names with and without the `Str` suffix map to the same public field before deduplication. Keep zeroes and omit missing fields. Exclude historical narrative bodies.

Classify a parsed historical `close_date` against the same US Eastern year as the current record. A year at least 25 years ahead is a `placeholder`, otherwise the date is `fixed`. Keep `close_date_is_estimate` independent of that classification so a forecast remains an estimate. Omit all three fields when the date is missing or invalid.

`pages.history_offset.total` counts usable rows. When the reported count exceeds that total or an entry is unusable, `incomplete: true` flags the gap. An explicit empty list or past-end offset yields `[]` with no continuation. An unavailable or wholly unusable list leaves both `revision_history` and the page total absent.

#### Enrichment

```ts
enrichment: {
  notice: z.string().optional().describe('Summary of unresolved inputs and what to call next.'),
},
```

This block has no required field. `notice` composes unresolved-input guidance and deferred-queue guidance when either applies. Explicit deferred arrays and an executable continuation describe queue progress separately from unresolved results.

#### Outcome states

| State | Result |
|:------|:-------|
| All resolved | `opportunities` in input order, `unresolved: []`. |
| Partial | `opportunities` + `unresolved` + `notice`. The framework's partial-success telemetry keys on a `failed` array. This tool's misses are results, not failures, so the field is named `unresolved` on purpose. |
| None resolved | `opportunities: []`, `unresolved` filled. **Not thrown.** |
| Number ambiguous | `outcome: 'ambiguous'` with `candidates` (no record fetched for it). Guidance: `Opportunity number "{n}" matches {k} opportunities; call grantsgov_get_opportunity with opportunity_ids set to the one you want.` |
| Number not found | Guidance: `No opportunity numbered "{n}" in any status. Check the exact spelling and punctuation, or find it by full text: call grantsgov_search_opportunities with keyword "{n}", double quotes included, and statuses forecasted, posted, closed, and archived.` |
| Id not found | Guidance: `No opportunity with id {id}. Ids come from grantsgov_search_opportunities rows (opportunity_id); search there to find the record.` |
| Upstream failure on one item | The whole call throws `upstream_unavailable`. A transient backend outage is not a per-record fact, and a partial answer would misreport which records exist. |

#### Error contract

| reason | code | when | recovery |
|:-------|:-----|:-----|:---------|
| `no_identifiers` | `ValidationError` | Both lists empty or unset. | `Pass opportunity_ids from grantsgov_search_opportunities rows, or opportunity_numbers such as HRSA-27-005.` |
| `too_many_identifiers` | `ValidationError` | More than 50 unique identifiers combined after de-duplication. | `Pass at most 50 unique identifiers per call; split longer lists across several grantsgov_get_opportunity calls.` |
| `history_requires_opt_in` | `ValidationError` | `history_offset` supplied without `include_history: true`. | `Set include_history to true or omit history_offset.` |
| `upstream_unavailable` | `ServiceUnavailable`, `retryable: true`, `thrownBy: 'service'` | As in search. | `Grants.gov is not responding; wait a minute and call grantsgov_get_opportunity again.` |
| `rate_limited` | `RateLimited`, `retryable: true`, `thrownBy: 'service'` | As in search. | `Grants.gov is rate limiting requests; wait the retryAfter interval (or a minute) and call grantsgov_get_opportunity again.` |
| `upstream_route_unavailable` | `ServiceUnavailable`, `retryable: false`, `thrownBy: 'service'` | HTTP 403 on `fetchOpportunity`, or on the `search2` route that resolves opportunity numbers. | `A Grants.gov API route is not answering; the legacy API may have been retired, so report this to the server maintainer.` |

### `grantsgov_list_reference`

**Description (draft):** `List the codes Grants.gov search filters accept, with labels and live opportunity counts: agencies (top level, or one agency's sub-agencies via parent_code, or matched by name via name_contains), applicant eligibility types, funding categories, funding instruments, statuses, sort options, and keyword syntax. Use the codes as grantsgov_search_opportunities inputs.`

#### Params

| Param | Type | Notes |
|:------|:-----|:------|
| `topic` | `z.preprocess(trimLower, z.enum(['agencies','eligibilities','funding_categories','funding_instruments','statuses','sort_options','keyword_syntax']))` | Required. Case and surrounding whitespace are normalized server-side; the advertised enum stays canonical. |
| `name_contains` | `optionalText(z.string().max(100))` | Local filter. Strict token match over label and code: normalize (lowercase, NFKD, strip diacritics and punctuation), every token must appear. A value that normalizes to no tokens (`---`) matches nothing and returns its own notice. For `agencies` it searches all 712 codes (top-level and sub-agencies) and ignores the top-level-only default. Applies to every topic. |
| `parent_code` | `optionalText(AGENCY_CODE_INPUT)` | `agencies` only: list every code under this one (`HHS` → its 58 sub-agencies; `DOD-DARPA` → its offices). Any other topic → `filter_not_applicable`. Unknown → `unknown_parent_code`. |
| `limit` | Integer 1–1,000, default 50 | Processing cap 100; larger requests are clamped with a notice. |
| `offset` | Nonnegative safe integer, default 0 | Offset into the complete filtered list; use the returned continuation for the next page. |

#### Data source

The service holds a **reference snapshot** built from two facets-only `search2` calls in parallel, cached in-process for 24 h with a single in-flight promise:

- `{ rows: 0, oppStatuses: 'forecasted|posted|closed|archived' }`: the full vocabulary (46 top-level agencies, 681 sub-agencies, 17 eligibility codes, 28 funding categories, 4 instruments) and `total_count` per code.
- `{ rows: 0 }`: default scope, giving `open_count` (forecasted + posted) per code.

Codes appear only if at least one opportunity carries them, which is what makes the snapshot a valid allowlist for search input validation. Agency hierarchy comes from `subAgencyOptions` plus hyphen prefixes. `subAgencyOptions` is flat: it lists every descendant of a top-level agency, not just its children (`DOT` lists `DOT-FAA-FAA COE-AJFE`). A code's parent is the longest other code `P` such that the code is `P`, then optional spaces, then `-`, then more (`DOT-FAA-FAA COE-AJFE` → `DOT-FAA-FAA COE`; `DOT-FTA - TPM` → `DOT-FTA`), else its top-level agency. Some parents list themselves as a sub-entry (`DOC`, `DOD`, `DOE`, `DOS`, `DOT`, `NASA`); the snapshot folds that entry into the parent row, which leaves 712 unique codes. Labels are trimmed. The snapshot also keeps each code's full descendant list, which [agency code encoding](#agency-code-encoding) reads.

Agency counts are subtree counts: what an `agencies` filter on the code returns. A top-level agency's facet count already covers its sub-agencies (`HHS` 940 open), but a sub-agency's facet count covers only records filed at exactly that code, so the snapshot adds its descendants' counts (each record carries one agency code). `HHS-CDC` has 0 open records filed at its own code and 93 under its centers; it reports 93 open and 3,920 in all statuses, the same counts `grantsgov_search_opportunities` returns for `agencies: ["HHS-CDC"]`.

`sort_options` and `keyword_syntax` need no upstream call. `statuses` has static labels but reads the snapshot for counts.

#### Output

```ts
output: z.object({
  topic: z.enum([...]).describe('The topic listed.'),
  entries: z.array(z.object({
    code: z.string().describe('Value to pass to the matching grantsgov_search_opportunities input.'),
    label: z.string().describe('Human-readable name.'),
    parent_code: z.string().optional().describe('agencies only: the parent agency code.'),
    has_children: z.boolean().optional().describe('agencies only: true when the code has sub-agencies (searching it includes them).'),
    open_count: z.number().optional().describe('Forecasted + posted opportunities with this code; for an agency, the code and every sub-agency under it.'),
    total_count: z.number().optional().describe('Opportunities with this code across all statuses.'),
    description: z.string().optional().describe('Usage notes for statuses, sort_options, and keyword_syntax entries.'),
  })).describe('Reference entries.'),
  snapshot_date: z.string().optional().describe('When the live vocabulary was fetched (ISO timestamp); absent for fully static topics.'),
})
```

Static entries: `statuses` (four, with descriptions and counts: forecasted = announced ahead of posting, estimated dates; posted = open for applications; closed = past the close date, awaiting archive; archived = past the archive date). `sort_options` (the nine sort enum values, each with a description and whether it needs a keyword). `keyword_syntax` (entries: `term`, `"phrase"`, `AND`, `OR`, `NOT` / `-term`, `( … )`, `term*`, `field:value`, and the removed characters, each with a real example and the count-free explanation, plus notes that bare terms are ANDed, that OR mixed with AND or bare terms must be parenthesized, that field prefixes are rejected in favor of the matching filter, and that tokens with internal `-`/`.` are matched as phrases).

#### Enrichment

```ts
enrichment: {
  totalCount: z.number().describe('Total entries matching filters before paging.'),
  shown: z.number().describe('Entries returned on this page.'),
  cap: z.number().describe('Effective page size, at most 100.'),
  truncated: z.boolean().describe('Matching entries remain after this page.'),
  notice: z.string().optional().describe('Paging guidance, advice when name_contains matched nothing or parent_code has no sub-agencies, and hints about separately listed top-level agency codes for parent_code.'),
},
```

Parent/name filters apply to the complete scope before pagination. Agency entries sort by code; other topics retain their declared order. `totalCount` reports the complete filtered count, `shown` the page length, and `cap` the effective limit. When matching entries remain, `truncated` is true and output `continuation` carries `topic`, the supplied filters, `limit`, and the next `offset`; the formatter prints those arguments as JSON. Past-end pages are empty with offset guidance, distinct from no matching entries. Live topics retain `snapshot_date` on every page; a stale snapshot also adds `reference_cache` with `status: stale`, a sanitized failure `reason`, and the `retry_after` ISO timestamp.

Zero-match notice: `No {topic} entry matched "{name_contains}". Try a shorter name or a single distinctive word, or call grantsgov_list_reference with topic {topic} and no name_contains to browse the full list.` When `parent_code` names an agency with no sub-agencies, `{parent_code} has no sub-agencies. Pass it directly as an agencies filter to grantsgov_search_opportunities.` takes precedence, with or without `name_contains`.

#### Error contract

| reason | code | when | recovery |
|:-------|:-----|:-----|:---------|
| `unknown_parent_code` | `NotFound` | `parent_code` is not a known agency code. | `Call grantsgov_list_reference with topic agencies and name_contains set to the agency name to find its code.` |
| `filter_not_applicable` | `ValidationError` | `parent_code` given with a topic other than `agencies`. | `Remove parent_code, or call grantsgov_list_reference with topic agencies to list sub-agencies.` |
| `rate_limited` | `RateLimited`, `retryable: true`, `thrownBy: 'service'` | The snapshot fetch got HTTP 429 through every retry, and no cached snapshot exists. | `Grants.gov is rate limiting requests; wait the retryAfter interval (or a minute) and call grantsgov_list_reference again.` |
| `upstream_unavailable` | `ServiceUnavailable`, `retryable: true`, `thrownBy: 'service'` | The snapshot fetch failed after retries and no cached snapshot exists. | `Grants.gov is not responding; wait a minute and call grantsgov_list_reference again.` |
| `upstream_route_unavailable` | `ServiceUnavailable`, `retryable: false`, `thrownBy: 'service'` | As above. | `The Grants.gov search API route is not answering; the legacy API may have been retired, so report this to the server maintainer.` |

A stale snapshot is served when a refresh fails and a previous snapshot exists, and for one minute after that failure it is served without contacting Grants.gov again. `snapshot_date` shows its age.

---

## Untrusted text handling

Titles, descriptions, eligibility narratives, close-date explanations, category explanations, agency names, contact blocks, attachment names and descriptions, package titles, related-opportunity notes, and facet/reference labels are authored by agencies. They are data, never instructions.

| Stage | Rule |
|:------|:-----|
| Entity normalization (both surfaces) | Human-readable titles, agency names, labels, filenames, contact fields, and narratives receive at most two decoding passes. HTML5 named references use exact case-sensitive lookup before the historical mixed-case aliases; numeric references retain valid Unicode code points. Unknown names, invalid numeric references, bare ampersands, identifiers, codes, and standalone URLs stay literal. |
| Narrative markup (both surfaces) | After decoding, `synopsisDesc`, `forecastDesc`, eligibility/category/deadline explanations, contact descriptions, and related notes pass through one forward markup scan. Recognized HTML elements are removed, with `p`/`div` adding paragraph breaks, `br` a line break, lists adding bounded indentation and bullets or numbers, and anchors adding their destination when different from the text. Non-HTML angle text and comparisons are preserved; an unfinished recognized tag is discarded. Completed comments (standard or alternate terminators), scripts, and styles are removed in fixed forward passes. Unterminated hidden spans keep their existing text behavior. Source newlines remain, each line is right-trimmed, nonbreaking spaces collapse, and runs of three or more newlines become a blank line. No decode or strip loop runs to stability. `structuredContent` carries this normalized text without HTML escaping or line-break flattening. |
| `format()` inline slots | Agency-authored prose has every line break flattened to one space: CRLF, LF, CR, VT, FF, NEL (U+0085), LS (U+2028), and PS (U+2029). The framework's `escapeMarkdownInline` encodes the flattened text once so punctuation renders literally, including pipes and backslashes inside table cells. |
| `format()` multi-line fields | `description`, `eligibility_narrative`, `funding_category_explanation`, `close_date_explanation` (when rendered as a block), `agency_contact.details`: split on the same line-break set, encode each line once with `escapeMarkdownInline`, then prefix with `> ` (blank lines as `>`). Generated quote markers remain separate from agency-authored text. |
| `format()` literal identifiers | `codeSpan()` retains literal characters inside a backtick fence longer than any embedded backtick run. Code spans do not decode HTML entities. `tableCodeSpan()` adds the single pipe escape consumed by GFM tables, preserving existing backslashes and table columns. Both helpers flatten source line breaks; ordinary identifier styling stays unchanged. |
| URLs | Attachment `download_url` is built by the server from a numeric id. `additional_info_url` uses an explicit Markdown link with separately escaped label and destination, preserving the upstream URL in released Markdown renderers. Links extracted from `a href` are upstream strings rendered as text. The server never fetches these URLs. |

HTML table cells are separated by ` | `, rows by line breaks, and tables by paragraph breaks; nested tables retain their own cell boundaries. The service keeps markup conversion in-house to preserve source newlines and bound each scan. The `entities` package supplies the complete HTML5 named-reference vocabulary; numeric validity and the fixed two-pass limit remain explicit in `normalize.ts`.

---

## Services

| Service | Wraps | Used By |
|:--------|:------|:--------|
| `GrantsGovService` (`src/services/grants-gov/grants-gov-service.ts`) | `POST https://api.grants.gov/v1/api/search2`, `POST https://api.grants.gov/v1/api/fetchOpportunity` | all three tools |

Supporting modules in `src/services/grants-gov/`: `types.ts` (raw upstream shapes and service results), `keyword.ts` (`compileKeyword`), `normalize.ts` (dates, money, close-date kind, ET "today", entity decoding), `html-to-text.ts`, `reference.ts` (snapshot build and agency tree). Search pages validate consumed fields before normalization: nonnegative integer counts, usable IDs, lifecycle values for displayed search rows, and facet shapes. A missing hit array is accepted for facets-only, zero-hit, or past-end requests; an expected nonempty page without it is malformed. Number resolution validates only its consumed candidate fields, retaining sparse or unknown lifecycle metadata. Malformed pages fail as non-retryable `upstream_unavailable`.

Methods:

| Method | Upstream | Returns |
|:-------|:---------|:--------|
| `search(body: Search2Body, ctx)` | 1× `search2` | `{ hitCount, hits: RawHit[], facets: RawFacets }` |
| `scanClosingWindow(body, cutoffDate, ctx)` | 1–4× `search2` (sequential pages of 500) | `{ windowHits, postedTotal, nextCloseAfterWindow?, facets, ceilingHit }`. Each page is cut by the pure `cutClosingWindow(hits, today, cutoffDate)`, which the search tool also applies to the exact matches of an opportunity-number closing search. |
| `resolveNumber(number, ctx)` | 1–2× `search2` (`oppNum` double-quoted, all statuses; uppercase retry) | `{ kind: 'unique', id } \| { kind: 'ambiguous', candidates } \| { kind: 'not_found' }` |
| `fetchOpportunity(id, ctx, includeHistory)` | 1× `fetchOpportunity` | `{ kind: 'found', record: RawDetail } \| { kind: 'not_found' }` (history stripped by default) |
| `getReference(ctx)` | 2× `search2` (`rows: 0`), cached 24 h | `ReferenceSnapshot` |

`Search2Body` is a closed interface with exactly `keyword`, `oppNum`, `cfda`, `agencies`, `eligibilities`, `fundingCategories`, `fundingInstruments`, `oppStatuses`, `dateRange`, `sortBy`, `rows`, `startRecordNum`, all multi-values pre-joined with `|`. `oppNum` arrives already double-quoted and `agencies` already encoded (quoting and subtree expansion), both built by one function each in the service so no caller path can send the raw form. No index signature, no spread of caller input.

### Resilience

| Concern | Decision |
|:--------|:---------|
| Transport | A plain `fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body, signal })` in one private `post()` helper. `signal` is `AbortSignal.any([attempt.signal, perAttempt])`, where `perAttempt` is an `AbortController` + `setTimeout(Math.min(15_000, remainingMs))` cleared in `finally` (never `AbortSignal.timeout()`, per the framework's Bun realm note). The destination is fixed, and no caller-supplied URL reaches it, so the SSRF guard in `fetchWithTimeout` buys nothing here. The throw-on-non-2xx helper is deliberately not used. |
| Status accept-list | Per method: `search2` accepts `{200}`; `fetchOpportunity` accepts `{200, 404}`, with a 404 read as `not_found` in case the upstream ever moves a miss out of band (today a miss is a 200 skeleton). An accepted status is parsed and classified. A non-accepted status is never parsed as data: `403` → `upstream_route_unavailable` (non-retryable); anything else → `httpErrorFromResponse(response, { service: 'Grants.gov', codeOverride })` (every 5xx → `ServiceUnavailable` tagged `upstream_unavailable`, with `codeOverride` keeping 504 off the helper's default `Timeout`; 429 → `RateLimited` tagged `rate_limited`, with `Retry-After`). The body the helper captures stays on the server (the failure log record), never on a client envelope: no call sets `exposeBody`. |
| Body classification | Non-JSON or HTML body → `serviceUnavailable` (transient). `errorcode !== 0` → `serviceUnavailable`. `fetchOpportunity` with `data.message` matching `/not available/i` → `serviceUnavailable` (transient). `data.id == null` with a "no record found" `errorMessages` entry → `not_found`. `search2` answers an unparseable parameter with a 200 skeleton that has no `searchParams` (array `oppStatuses`, `dateRange: "abc"`); schemas prevent every such input, so the parser treats `searchParams` as optional and never classifies on it. |
| Reason propagation | Every service throw carries its contract reason and no hint: `serviceUnavailable(msg, { reason: 'upstream_unavailable' })`, and `httpErrorFromResponse(response, { service: 'Grants.gov', data: { reason } })` for 5xx and 429. The framework fills the calling tool's declared recovery for that reason. The reason names are shared across the three tools and each tool's contract supplies its own recovery string, so the service stays tool-agnostic while each hint names the right tool to re-call. |
| Retry boundary | `withRetry` wraps fetch + parse + body classification per upstream call: `maxRetries: 2`, `baseDelayMs: 500` (observed latency 0.25–1.2 s), `deadlineMs: 25_000`, threading `attempt.signal` and `remainingMs` into the fetch. |
| Pacing | No published limit. One `createPacer({ name: 'grants-gov', maxConcurrent: 4 })` fronts every upstream call, so a 5-item get or a burst of agent calls never opens more than 4 concurrent requests from this process. `withRetry` sits outside the pacer, so each attempt re-queues. Disposed in `createApp({ teardown })`. |
| Fan-out | `grantsgov_get_opportunity` resolves numbers, then fetches records with `Promise.all` through the pacer (≤ 5). One failure throws the whole call (see Outcome states). |
| Reference cache | Process-local public vocabulary, 24 h TTL, one shared detached build. An operational refresh failure with an existing snapshot serves it with stale provenance and a 60 s retry backoff; both response surfaces disclose its original timestamp, sanitized reason, and retry time. Search carries the same provenance when it uses the snapshot. Healthy refresh clears degradation. Cold failures reach every waiter with its own tool recovery hint. No `ctx.state`. |
| Cancellation | `ctx.signal` threads into `withRetry`. Each reference waiter cancels independently without cancelling the shared build or receiving stale success. Closing-window pages share a 25 s operation deadline; reference validation plus scanning stays below the default 60 s client timeout. |

### Response-size budget

Historical raw upstream sizes and output estimates (not corpus maxima or byte ceilings):

| Call | Raw upstream | Tool output (estimate) | Control |
|:-----|:-------------|:-----------------------|:--------|
| Search, 25 rows + facets | 26.7 KB | ~7 KB rows + ~4 KB facets | `limit` ≤ 100; `include_facets: false` for paging |
| Search, 100 rows + facets | ~60 KB | ~30 KB | cap 100 |
| Closing scan (internal) | up to 4 × ~165 KB (500 rows) | same as a search page | server-side only; not returned |
| Get, 1 typical record | 5–54 KB (history stripped) | 3–15 KB | description ≤ 12,000 chars; narrative ≤ 6,000 |
| Get, NSF 21-595 sample, default call | 733 KB → ~19.5 KB after history strip | ~18 KB | history dropped, count kept |
| Get, 5 records | — | typical 15–60 KB (estimate) | batch ≤ 5; per-record pages; attachments ≤ 30, packages ≤ 10, related ≤ 10 |
| Reference, agencies top level | 58 KB (full facets) | ~4 KB (46 entries) | top level by default; 50 entries per page, cap 100 |
| Reference, `parent_code: DOS` | — | ~18 KB (218 entries, historical unpaged estimate) | 50 entries per page, cap 100; complete continuation |

Captured detail replays measured serialized UTF-8 JSON bytes on both caller surfaces (first page → final page):

| Opportunity / section | `structuredContent` bytes | `content[]` bytes |
|:---|---:|---:|
| 347858 / attachments, offset 0 → 30 | 21,022 → 10,806 | 18,061 → 9,923 |
| 362681 / application packages, offset 0 → 30 | 6,499 → 6,441 | 5,691 → 5,607 |
| 327185 / description, offset 0 → 12,000 | 14,626 → 5,952 | 14,789 → 6,023 |

These are sample measurements, not universal response-size bounds. Paging makes all 39 attachments, 40 packages, and the full normalized forecast description reachable without increasing existing page sizes.

---

## Config

| Env Var | Required | Description |
|:--------|:---------|:------------|
| — | — | None. The API is keyless, and the base URLs are fixed constants in the service. |

No server-specific `server-config.ts` is needed. `server.json` / `manifest.json` / plugin manifests declare no user config.

---

## Server Instructions

```text
Find federal funding with grantsgov_search_opportunities, then read full records (award range, eligibility narrative, attachments) with grantsgov_get_opportunity using the opportunity_id from each row. Search returns forecasted and posted opportunities unless statuses says otherwise; filter codes for agencies, applicant eligibility, and funding categories come from grantsgov_list_reference. Each record carries its assistance listing number (ALN) and opportunity number, the keys other federal spending and research-funding sources use.
```

---

## Workflow Analysis

`grantsgov_get_opportunity` with 2 numbers + 1 id (worst common case):

| # | Call | Purpose |
|:--|:-----|:--------|
| 1 | `search2` `{ oppNum, oppStatuses: all four, rows: 10 }` × 2 (parallel, paced) | Resolve each number → id, detect ambiguity |
| 1b | `search2` uppercased retry, only on miss with lowercase input | Case recovery |
| 2 | `fetchOpportunity` × 3 (parallel, paced) | Full records |

`grantsgov_search_opportunities` with `agencies` + `eligibilities` + `closing_within_days`:

| # | Call | Purpose |
|:--|:-----|:--------|
| 1 | `getReference` (cached; 2× `search2 rows:0` on a cold cache) | Validate and expand agency codes and eligibility codes |
| 2 | `search2` pages of 500, `closeDate\|asc` (usually 1 page) | Window scan |

---

## Known Limitations

- **Legacy API retirement.** Neither Grants.gov nor the Simpler.Grants.gov wiki marks `search2`/`fetchOpportunity` deprecated as of the idea-stage probe, but Simpler.Grants.gov is now the default web experience. A retired route surfaces as `upstream_route_unavailable`, and all upstream access sits behind `GrantsGovService` (see Decisions Log).
- **No close-date filter upstream.** `closing_within_days` is a server-side scan, bounded at 2,000 rows. It covers posted records only: search rows for forecasts carry no close date, so a forecast's estimated deadline is visible only on its `grantsgov_get_opportunity` record.
- **No award-amount or cost-sharing filters.** The legacy search has none. Amounts come from `grantsgov_get_opportunity`.
- **Multi-ALN and multi-number search not supported upstream.** `cfda` and `oppNum` take one value each.
- **Required forms are not in the API.** `opportunityPkgs` gives package metadata only. The forms usually live in the NOFO attachment, which v1 links to and does not parse.
- **`synopsisDocumentURLs` shape unverified.** It was empty on every sampled record, so it is not surfaced.
- **Placeholder close dates are inferred.** The ≥ 25-years-out rule is transparent and documented, and the listed date is always kept alongside the kind.
- **Keyword relevance ranking** is the upstream's own. The score is not exposed.

---

## API Reference

**Base:** `https://api.grants.gov/v1/api`, JSON over `POST`, keyless. `GET` or an unknown path → `403 {"message":"Missing Authentication Token"}`. Malformed JSON or a form body → `502 {"message":"Internal server error"}`. Every 200 carries `{ errorcode: 0, msg: "Webservice Succeeds", token, data }`, including in-band failures. `token` is a per-response JWT and is ignored.

### Probe log (2026-09-24)

| Endpoint / param | Probe | Finding |
|:-----------------|:------|:--------|
| `search2` `{}` | default | 200, 0.59 s, 26.7 KB. `hitCount` 1,531 (forecasted 591 + posted 940). Hit keys: `id` (digit string), `number`, `title`, `agencyCode`, `agency`, `openDate`/`closeDate` (`MM/DD/YYYY` or `""`), `oppStatus`, `docType`, `cfdaList[]`. `data.searchParams` echoes applied params. |
| `search2` `{rows:0, oppStatuses: all four}` | facets-only | 83,451 total. 17 eligibility codes, 28 categories, 4 instruments, 46 top-level agencies, 681 sub-agencies. |
| `oppStatuses` | array `["posted"]` | 0 hits, `searchParams.oppStatuses: null`: array form unsupported. |
| `oppStatuses` | `"posted,forecasted"` / `"open"` / `""` / `"Posted"` / `"posted\|bogus"` | 0 / 0 / default scope / 940 / 940. Pipe string only; case-insensitive; unknown members ignored. |
| unknown key | `{"foo":"bar"}` | Ignored → default scope (1,531). |
| `aln` vs `cfda` | `93.866` | `aln` ignored (1,531); `cfda` → 136. `cfda` accepts `93866` and lowercase alpha (`93.ech`). Pipe-joined multi → 0. Alphanumeric ALNs exist (`93.ECH`, `93.00L`). |
| `agencies` | `HHS` / `HHS*` / `HHS\|HHS-*` / `hhs` / `HHS-NIH11` / `hhs-nih11` / `DOE` / `NSF\|DOE` / `XYZ` | 0 / 940 / (all-status 23,899 = `HHS*`) / 0 / 697 / 0 / 0 open (1 archived) / 124 / 0. Bare code = exact match; `-*` suffix wildcard works at every level (`HHS-CDC\|HHS-CDC-*` 3,920 vs `HHS-CDC` 1,728 all-status). Whitespace trimmed upstream. No top-level code is a non-hyphen prefix of another code, but 27 codes below the top are (`USDA-FS` → `USDA-FSA`/`USDA-FSIS`: `USDA-FS*` 190 vs `USDA-FS\|USDA-FS-*` 145). |
| `agencies`, codes with spaces | `DOT-FAA-FAA COE` / `"DOT-FAA-FAA COE"` / `DOT-FTA - TPM` / `"DOT-FTA - TPM"` / `DOT-FTA` / quoted subtree list (5 codes) / `DOT-FAA-FAA?COE\|DOT-FAA-FAA?COE-*` | All-status: 0 / 4 / 197 (= `DOT-FTA`, wrong) / 2 / 197 / 9 / 9. The value is query-parsed: unquoted spaces split the code into terms. Ten of 712 codes contain spaces, all under `DOT`. `subAgencyOptions` is flat (every descendant, not only children). |
| `sortBy` | `openDate\|desc`, `closeDate\|asc`, `oppNum\|asc`, `agency\|asc`, `openDate\|DESC` | Work (direction case-insensitive). `oppTitle\|asc`, `title\|asc`, `relevance`, `relevance\|desc`, `score\|desc`, `openDate` (no direction), `OPENDATE\|DESC` → 0. |
| `closeDate\|asc` + `posted` | `rows:1000` | Monotonic; first row = today ET; 77 blanks last; 12 × `01/01/2099` (DOS), 13 × 2076 (NSF, "Proposals accepted anytime"), DOD 2034/2043/2044. |
| `oppNum` | `HRSA-27-005` / lowercase / padded / `HRSA-27` / `"A\|B"` / `"1"` | 1 / 0 / 1 / 0 / 0 / 6 hits incl. one non-equal number. Exact, case-sensitive, single-value, not unique. |
| `oppNum`, query syntax | `PAR-25-14*` / `"PAR-25-14*"` (quoted) / `PAS-TUNIS- APS FY2026` / same quoted / `"HRSA-27-005"` / `"1"` | 8 (wildcard) / 0 / 0 / 1 / 1 / 6 (same non-equal hit). Query-parsed like `agencies`; quoting makes it literal. Numbers with spaces exist (1 in 5,000 sampled). |
| `keyword` | see [Keyword compilation](#keyword-compilation) | Implicit OR; `AND`/`OR`/`NOT`/`-`/parens/quotes/`*` honored; lowercase operators are terms; dangling operator widens; hyphen/period tokens split; `?`/`~`/`:`/ranges have Lucene meanings. |
| `keyword`, AND/OR mix | `broadband OR internet AND rural` / `internet AND rural` / `(broadband OR internet) AND rural` / `broadband OR (internet AND rural)` / `broadband` (default statuses) | 15 / 15 / 17 / 29 / 19. An ungrouped mix drops the OR branch; each explicit grouping behaves as written. |
| agency counts | `agencies: "HHS-CDC\|HHS-CDC-*"` (the encoding of `HHS-CDC`), default and all statuses | 93 open / 3,920 total; the `HHS-CDC` sub-agency facet entry counts only records filed at exactly `HHS-CDC` (0 open, 1,728 total). |
| `eligibilities` | `12` / `12\|07` / `7` / `XX` / `12\|XX` | 883 / 944 / 0 / 0 / 883. OR within, AND across facets (`12` + `HL` → 758). Zero-padded only. |
| `eligibilities`, code `25` (2026-11-25 ET, default scope, 1,374 open) | `25` / `07\|99` / `07\|99\|25` / `12\|99` / `12\|99\|25` / `06\|99` / `06\|99\|25` / `02\|99` / `02\|99\|25` / `25\|99` / `98` added to `07\|99\|25` | `25` is on 1,035 (alone on 333). 886 / 1,282 (396 missed without `25`); 900 / 1,302 (402); 910 / 1,311 (401); 810 / 1,225 (415). `25\|99` matches 1,159; `12\|99\|25` matches 1,302 (94.8%). `07\|99\|25` returns exactly the union of the `07\|99` and `25` ID sets, and a code no record carries (`98`) leaves it unchanged: the pipe list is an OR. `99` is not disjoint from the specific codes: 74 of 159 open `99` records also list `07` and 74 also list `12`. |
| `fundingCategories`, `fundingInstruments` | `HL`, `hl`, `G`, `g`, `G\|CA` | 886, 0, 1,023, 0, 1,504. Case-sensitive. |
| `dateRange` | `"7"`, `7`, `"0"`, `"-3"`, `"abc"`, `"365"` | 38, 38, 0, 0, 0, 827. **With `closed` or `archived` in `oppStatuses`, the status filter is replaced**: `archived` + 365 → 827 forecasted+posted rows; `closed` + 365 → 466 posted rows. |
| `startRecordNum` | 3, 1530, 5000 | Offsets work; past end → 0 rows, true `hitCount`. |
| `rows` | `-1`, `"5"` | 0, 5 (string coerced). |
| Facet scoping | `agencies:"HHS\|HHS-*"` + keyword `opioid` | `agencies` facet narrows to HHS with its sub-agency breakdown; `oppStatusOptions` counts all four statuses regardless of the status filter. On zero hits the other facets are empty, but `oppStatusOptions` still counts the other statuses (`tuberculosis AND tribal AND museum`: 0 open, closed 1, archived 14), which the zero-hit notice reads. |
| `fetchOpportunity` | `363423` / `"363423"` | 200, 0.42 s, 54 KB. String id accepted. |
| `fetchOpportunity` | `999999999` | 200, `data.id: null`, `errorMessages: ["There is no record found for your search."]`. |
| `fetchOpportunity` | `0` / `"HRSA-27-005"` / `{}` | `errorMsgs: ["Opportunity ID or opportunity number is required."]` / backend "not available" message / same. |
| `fetchOpportunity` | `334326` (NSF 21-595) | 733 KB, 1.14 s; 713 KB is `opportunityHistoryDetails` (43 revisions). |
| `fetchOpportunity` | `363917` (forecast) | `forecast` block only; `est…Date`/`…Str` fields, `fiscalYear`; no attachments/packages. |
| `fetchOpportunity` | `363621`, `347679` (NSF) | `awardCeiling: "none"`, `numberOfAwards: null`, `archiveDate: null`, `responseDateDesc: "Proposals accepted anytime"` with a 2076 date. |
| `fetchOpportunity` | `355211` (DOS) | `responseDateDesc: "undefined"` (literal string), `01/01/2099` close. |
| `fetchOpportunity` | `356612` (DOD) | `awardCeiling: "0"`, 1 `relatedOpps` entry (`opportunityId`, `opportunityNum`, `opportunityTitle`, `agencyCode`, `postedDate`, `closeDate`), 25 `closedOpportunityPkgs`. |
| attachment download | `GET apply07.grants.gov/…/att/download/355067` (HEAD) | 200, `application/pdf`, `Content-disposition: attachment; filename="hrsa-27-005_full announcement.pdf"`. |
| error shapes | malformed JSON / GET / form body / bad path | 502 / 403 / 502 / 403, JSON `message` bodies. |
| keyword length | 3,000-char keyword | 200, handled. Schema caps at 500. |
| search forecasts | 5,000 rows, forecasted+posted+closed | 548 of 548 forecast rows have `closeDate: ""`. 7,261 ALNs all match `^\d{2}\.[0-9A-Z]{3}$`. |
| `search2` other | `dateRangeOptions` facet; `startRecordNum: 83000` all-status | Facet lists the 3–56-day posted windows with counts (unused). Deep offsets work. |
| `fetchOpportunity` field paths | `363423`, `363917`, `363621`, `355211`, `356612`, `334326` | Money, contact, `applicantTypes`, `fundingInstruments`, `fundingActivityCategories`, `applicantEligibilityDesc`, `fundingActivityCategoryDesc`, `fundingDescLink*` live under `synopsis`/`forecast`, not the `data` root. `agencyDetails`/`topAgencyDetails`, `cfdas`, attachments, packages, `relatedOpps`, `originalDueDate`, `ost`, `docType`, history counts are root. |
| `fetchOpportunity` | `-5` / `2147483648` / `99999999999999` | 502 after ~10 s / not-found skeleton / not-found skeleton. |

---

## Implementation Order

1. **Server setup.** Replace the echo definitions in `src/index.ts`. The `createApp()` identity block is exactly `name: 'grantsgov-mcp-server'` and `title: 'grantsgov-mcp-server'`, bare and hyphenated, with no other identity fields. Add `instructions` (above) and `teardown` (dispose the pacer). Delete the echo tool, app tool, resources, prompt, and their tests (`tests/tools/`, `tests/resources/`, `tests/prompts/`, `tests/fuzz/echo-tool.fuzz.test.ts`, `tests/integration/echo-contract.int.test.ts`); repoint `tests/smoke/definitions.smoke.test.ts` at the new definitions.
2. **Service primitives, pure and unit-tested first:** `normalize.ts` (ET today, `MM/DD/YYYY` and `…Str` and `"Oct 19, 2026 12:00:00 AM EDT"` date parsing, money parsing, close-date kind), `html-to-text.ts`, `keyword.ts`.
3. **`GrantsGovService` transport:** request helper (accept-list, body classification, retry, pacer), then `search`, `getReference` (snapshot + agency tree), `fetchOpportunity`, `resolveNumber`, `scanClosingWindow`.
4. **`grantsgov_list_reference`**. It grounds field-testing for the rest.
5. **`grantsgov_search_opportunities`**.
6. **`grantsgov_get_opportunity`**.
7. Register `src/mcp-server/tools/definitions/index.ts` with `createApp({ tools, skills: 'skills' })`. The skill resource supplies grant-review guidance; there are no record resources or prompts.

Each step is independently testable.

---

## Test Boundary

| Layer | What is tested | How |
|:------|:---------------|:--------|
| Pure functions | `compileKeyword` (every row of the keyword trap table, plus valid composites), date/money/close-kind parsing (blank, `none`, `null`, `"0"`, `"undefined"`, 2099, 2076, DOD 2044), text normalization (HTML lists, links, entities, `&nbsp;` runs; plain text with literal newlines and bare entities kept line-for-line), agency code encoding (space-free subtree `CODE\|CODE-*`, quoted space code with explicit quoted descendants, `DOT-FTA - TPM` appended under `DOT-FTA`, no `CODE*`), agency parent derivation, `oppNum` quoting, ALN/eligibility normalizers | Plain Vitest unit tests; no I/O. |
| Service at the HTTP boundary | Body allowlist (the exact JSON sent per input), accept-list and classification (200 found / 200 not-found skeleton / 404 on `fetchOpportunity` / 200 backend-unavailable message / 403 / 502 / HTML body / 429 with `Retry-After`), default history stripping and opt-in retention, snapshot caching + stale-on-failure, closing-window paging and stop conditions, number resolution (unique / ambiguous / not found / uppercase retry / non-equal upstream hit filtered out / number containing a space), opportunity-number search paging (local slice, filtered `totalCount`), block-scoped field reads (posted record with a stale `forecast` block) | `createFetchMock` with trimmed fixtures recorded from the probes above: sparse cases included (forecast-only record, NSF `"none"` ceilings, DOS `"undefined"` explanation, empty `closeDate`). Contact fields in fixtures are replaced with synthetic values (`Grants Contact`, `grants-contact@agency.example`, `555-0100`). |
| Tool handlers | Input normalization in the schemas (blank → unset, case, padding, digit-string ids, surrounding quotes), the advertised input-side JSON Schema admitting every raw form a description promises, `filter_conflict`/`unknown_*`/`invalid_keyword`/`no_identifiers` contracts, unconditional enrichment on every path (page, last page, zero hits, offset past end, closing-window empty), agency hints with zero-hit and paging notices, opt-in history and deferred queue continuations, partial-success shape | Handler tests with `createMockContext({ errors: tool.errors })` over the fetch-mocked service; `getEnrichment(ctx)` for enrichment assertions; `expect.schemaMatching(tool.output)`. |
| `format()` | Parity (lint), line-break flattening in inline slots (CR/LF and the Unicode breaks), table-cell pipe escaping, blockquote rendering of multi-line fields, `Not available` for absent money/eligibility | Snapshot-free assertions on rendered text from sparse and full fixtures. |
| Robustness | Every advertised input pattern and `htmlToText` finish in linear time on 100 KB adversarial strings; the three tools survive `fuzzTool` valid and adversarial runs with no crash, leak, or prototype pollution | Timed unit tests; `tests/fuzz/tools.fuzz.test.ts` over the fetch-mocked service. |
| Live API | Real shapes and traps | **Not** in `bun run test`. Covered by the `field-test` skill against a running server, and by re-running this doc's probe table when the upstream changes. |

---

## Decisions Log

| Decision | Why |
|:---------|:----|
| Build on the legacy keyless `api.grants.gov` API, not Simpler.Grants.gov. | Simpler needs a per-user Login.gov-minted `X-API-Key` on every opportunity endpoint (keyless → 401), so a hosted server would run on one personal key. The legacy API is keyless and reads the same database. |
| All upstream access behind one `GrantsGovService` interface. | Legacy retirement is plausible though undated. A move to Simpler (server-held key) or to the keyless daily XML extract should be a service change, not a tool-surface change. |
| Three tools: search, get, list_reference. | Search and read cover every user goal. The reference tool is the routing target for every recovery hint, since agency codes are opaque and a bare parent code silently returns zero. |
| Keyword terms are ANDed by the tool, with operators normalized and malformed syntax rejected. | Upstream implicit OR, lowercase-operator-as-term, and dangling-operator behavior each silently widen results by 10–200×. Agents writing "rural broadband" expect both words. |
| AND mixed with OR in one grouping level is rejected with both groupings spelled out, rather than grouped by a precedence rule. | Grants.gov applies no precedence to an ungrouped mix and silently drops the OR branch (`broadband OR internet rural` = `internet AND rural`). Callers split on which operator binds tighter (search engines read `a OR b c` as `(a OR b) c`; boolean convention as `a OR (b c)`), so either rule would silently run the other reading for some callers. A rejection costs one retry, and its hint gives both groupings to copy. |
| Field prefixes (`agency:NSF`, `cfda:93.866`) are rejected with a hint naming the matching filter, not mapped to that filter. | Stripping the colon ANDs the field name in as a term and silently narrows (`cfda:93.866` → 0). Mapping to a filter would change semantics without saying so (a keyword `NSF` is a full-text match, the `agencies` filter a subtree of codes) and has no faithful form inside `OR`/`NOT`/parentheses. |
| Pattern inputs advertise their raw forms and validate the normalized value in a later stage. | A `z.preprocess` in front of a pattern advertises the post-normalization shape, so a client that validates arguments against `tools/list` rejects spellings the description promises (`hhs`, `7`, `"363423"`) before the server sees them. |
| Raw patterns are written to fail in linear time, and length caps live in the normalized stage. | Raw validation runs up to the HTTP body limit, so scans must have bounded cost while preserving accepted spellings. Normalized length caps retain the advertised input contract. |
| Tokens with an internal `-` or `.` are auto-quoted. | Upstream splits and ORs them (`COVID-19` 300 vs quoted 24). The quoted form is exactly what the caller typed. |
| Agency codes expand to `CODE\|CODE-*` whenever the code has descendants, at any level. | A bare parent code matches only records filed at exactly that code (`HHS` → 0). The `-*` form is an exact subtree; `CODE*` would also catch the 27 codes that extend another code without a hyphen (`USDA-FS*` 190 vs subtree 145). |
| Treat a matching top-level label as a hint only. | A name can suggest another search, but only the agency code determines which records belong in a filtered count. |
| Agency codes with a space are sent quoted, with their descendants listed explicitly; `oppNum` is always sent quoted. | Both upstream fields are query-parsed: an unquoted space splits the value into terms and silently returns 0 or another code's rows (`DOT-FTA - TPM` → `DOT-FTA`'s 197), and `*`/`?` in a number act as wildcards. A wildcard cannot sit inside quotes, so a quoted code's subtree is enumerated from the snapshot. |
| Unknown agency, eligibility, and category codes are rejected against a live snapshot, not passed through. | Every unknown value returns 0 upstream. A typed error routed to the reference tool beats a silent empty result. |
| `include_unrestricted` defaults true. | Code `99` (open to any applicant type) overlaps the specific codes only partly: 74 of 159 open `99` records also list `12`, so filtering on `12` alone hides the other 85 that a nonprofit can apply to. The toggle exists for "targeted at tribes specifically" searches. |
| `include_narrative_eligibility` defaults false. | Code `25` is on 1,035 of 1,374 open opportunities, so `25\|99` matches 1,159 and default-on would make `eligibilities` nearly a no-op and change every caller's results. `99` is a match by definition; `25` is a candidate whose narrative must be read. |
| `posted_within_days` rejects `closed`/`archived` statuses. | Upstream replaces the status filter when `dateRange` is set, returning forecasted/posted rows under an archived request. |
| `closing_within_days` forces `posted` + close-date sort and conflicts on explicit contrary values. | The window scan depends on monotonic close-date order over posted records. Silently overriding an explicit input would hide the change from the caller. |
| `closing_within_days` with `opportunity_number` cuts the window from one page of exact matches instead of running the paged scan. | The scan stops at the first row past the window and counts every upstream hit, so non-equal `oppNum` hits leaked into the empty-window notice and the uppercase-retry decision. A quoted number returns a handful of rows, so one local page gives exact counts at no extra cost. |
| Sort default: relevance with a keyword, else newest-posted first. | Without a keyword, upstream default order is arbitrary. `relevance` is sent by omitting `sortBy`, since every literal relevance value returns 0. |
| Close dates carry a `close_date_kind` (`fixed`/`none_listed`/`placeholder`), and the listed date is kept. | Agencies use `01/01/2099` and posting+50-years (NSF "accepted anytime") as stand-ins. Reporting them as deadlines misleads, and dropping them would discard upstream data. The ≥ 25-years rule keeps real long-running BAAs (2034–2044) as fixed. |
| `today` is computed in US Eastern Time. | Grants.gov publishes dates in ET, and status flips to closed on the ET day after the close date (probe: rows closing 09/23 were `closed` at 01:25 ET 09/24). |
| Get takes two lists (`opportunity_ids`, `opportunity_numbers`), not one mixed list. | Digit-only opportunity numbers exist (`"1"`), so a mixed list is ambiguous between an id and a number. |
| Number resolution searches all four statuses and has an `ambiguous` outcome. | Numbers are agency-assigned and not unique (`"1"` → 5 records). The default status scope would hide closed/archived matches. |
| Misses are results (`unresolved[]`), and upstream failures throw the whole get call. | A miss is an expected fact about the input. A transient outage is not a fact about any record. |
| Money comes from the block matching `docType`, labeled `money_source`. | Posted records keep a stale forecast block with different figures (HRSA-27-005: $10.1M vs $19.2M ceiling). |
| Strip history by default. Page past revisions on request using the existing detail response. | `fetchOpportunity` has no field selection. In one NSF 21-595 response the history accounted for 713 of 733 KB. Comparing funding and deadlines needs only the values, dates and change metadata. |
| A plain `fetch` with a per-method accept-list (`search2` {200}; `fetchOpportunity` {200, 404}), with 403 classified as `upstream_route_unavailable`. | A miss is a result, so it must never pass through a helper that throws on non-2xx. Today it arrives in-band on a 200, and a 404 is accepted in case that changes. A 403 "Missing Authentication Token" is what a retired or moved gateway route returns, and it should read as that, not as a generic outage. |
| One process-wide pacer (`maxConcurrent: 4`) and no env config. | There is no published limit, so the server stays polite for a hosted deployment without inventing a rate. Keyless with fixed URLs leaves nothing to configure. |
| Every 5xx surfaces as `ServiceUnavailable` / `upstream_unavailable`, 504 included, and 429 is its own `rate_limited` contract reason. | The contract promises one code per reason; the framework helper's default maps 504 to `Timeout`, which would split one upstream outage across two codes. A 429 is a predictable failure the agent should wait out, not an untyped error. |
| Search pages cap at 100 rows, below what `search2` accepts per page (`rows: 1000` in the probe log). | Response size per page: 100 rows with facets come to ~30 KB of tool output (Response-size budget), and `next_offset` paging reaches the rest. |
| Upstream error bodies stay off client envelopes (`httpErrorFromResponse` without `exposeBody`). | Grants.gov's 429 and 5xx bodies are gateway text written for its operators. Each reason's recovery hint names the caller's next step, and the log record keeps the body for diagnosis. |
| A `name_contains` value with no letters or digits matches nothing, with its own notice. | With no tokens, the every-token rule is vacuously true and would return the whole list. Treating it as unset would also widen silently; an explicit empty result tells the caller the value was unusable. |
| Forward HTML → text conversion; `entities` for HTML5 named references. | Narrative layout needs source-newline preservation and bounded scans. A maintained named-reference decoder covers the HTML5 vocabulary without duplicating its table; fixed decoding passes keep double encoding predictable. |
| Publish one grant-review skill resource; no record resources, prompts, or DataCanvas. | Tools cover every record. The skill carries the judgment gates between discovery and recommendations: eligibility, deadlines, complete retrieval, and announcement review. It ships through plugins, npm, Docker, MCPB, and MCP so clients can retrieve that guidance. |
| Deferred: `grantsgov_read_attachment` (NOFO PDF → outlined text). | Required forms and detailed eligibility often live only in the PDF, but PDF parsing and large-document handling are a separate build. v1 returns `download_url`s. |
