/**
 * @fileoverview grantsgov_search_opportunities — searches Grants.gov funding
 * opportunities by keyword and filters, deadline first, with facet counts. Three
 * modes share one enrichment contract: a plain upstream page, an exact
 * opportunity-number match paged locally, and a server-side closing-window scan.
 * @module mcp-server/tools/definitions/grantsgov-search-opportunities.tool
 */

import { tool, z } from '@cyanheads/mcp-ts-core';
import { JsonRpcErrorCode } from '@cyanheads/mcp-ts-core/errors';
import {
  cutClosingWindow,
  getGrantsGovService,
  isSameOpportunityNumber,
  quoteOppNum,
  SCAN_CEILING,
  STATUSES,
  type Status,
} from '@/services/grants-gov/grants-gov-service.js';
import { compileKeyword } from '@/services/grants-gov/keyword.js';
import {
  addDays,
  closeDateKind,
  daysBetween,
  decodeEntities,
  parseSlashDate,
  todayET,
} from '@/services/grants-gov/normalize.js';
import {
  agencyDiscoveryHints,
  encodeAgencyFilter,
  querySubAgencyFacets,
  resolveAgencyScope,
} from '@/services/grants-gov/reference.js';
import type {
  ClosingWindowScan,
  RawFacetOption,
  RawFacets,
  RawHit,
  Search2Body,
} from '@/services/grants-gov/types.js';
import {
  AGENCY_CODE_INPUT,
  normalizedString,
  numberFromDigits,
  OPPORTUNITY_NUMBER_INPUT,
  optionalList,
  optionalText,
  rawPattern,
  trimLower,
} from '../input-schemas.js';
import { blockquote, codeSpan, inline, tableCell, tableCodeSpan } from '../render.js';

const DEFAULT_STATUSES: readonly Status[] = ['forecasted', 'posted'];

const SORTS = [
  'relevance',
  'open_date_desc',
  'open_date_asc',
  'close_date_asc',
  'close_date_desc',
  'opportunity_number_asc',
  'opportunity_number_desc',
  'agency_asc',
  'agency_desc',
] as const;
type Sort = (typeof SORTS)[number];

/** `sortBy` per sort. Relevance is sent by omitting `sortBy`: every literal relevance value returns 0 upstream. */
const SORT_BY: Readonly<Record<Sort, string | undefined>> = {
  relevance: undefined,
  open_date_desc: 'openDate|desc',
  open_date_asc: 'openDate|asc',
  close_date_asc: 'closeDate|asc',
  close_date_desc: 'closeDate|desc',
  opportunity_number_asc: 'oppNum|asc',
  opportunity_number_desc: 'oppNum|desc',
  agency_asc: 'agency|asc',
  agency_desc: 'agency|desc',
};

const FUNDING_INSTRUMENTS = ['G', 'CA', 'PC', 'O'] as const;

/** Rows fetched for a local exact-match page in opportunity-number mode. */
const NUMBER_MODE_ROWS = 100;
/** The unrestricted applicant-type code ("open to any type of entity"). */
const UNRESTRICTED = '99';
/** The "Others" applicant-type code: the eligibility narrative names the eligible applicant types. */
const NARRATIVE = '25';

const trimUpper = (value: unknown): unknown =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;

/**
 * An applicant-type code, as a string or a number, zero-padded to two digits
 * (`7` → `07`): the upstream matches zero-padded codes only.
 */
const ELIGIBILITY_INPUT = z
  .union([
    z
      .string()
      .regex(rawPattern('\\d{1,2}'), 'An applicant-type code is one or two digits, e.g. 12.'),
    z.number().int().min(0).max(99),
  ])
  .transform((code) => String(code).trim().padStart(2, '0'))
  .pipe(z.string().regex(/^\d{2}$/));

/** A funding category code in any case (`hl` → `HL`; lowercase matches nothing upstream). */
const FUNDING_CATEGORY_INPUT = normalizedString(
  rawPattern('[A-Za-z]{1,4}'),
  'A funding category code is 1-4 letters, e.g. HL.',
  (code) => code.trim().toUpperCase(),
  z.string().regex(/^[A-Z]{1,4}$/),
);

/** Uppercases, strips a leading `ALN`/`CFDA` label, and dots a 5-character form (`93866` → `93.866`). */
const normalizeAln = (value: string): string => {
  const bare = value
    .trim()
    .toUpperCase()
    .replace(/^(?:ALN|CFDA)(?:\s*(?:NO\.?|NUMBER))?\s*[:#]?\s*/, '');
  return /^\d{2}[0-9A-Z]{3}$/.test(bare) ? `${bare.slice(0, 2)}.${bare.slice(2)}` : bare;
};

/**
 * One assistance listing number in any of its written forms (`93866`, `93.ech`,
 * `ALN 93.866`). The label's whitespace lives in one class, so no two runs can
 * claim the same characters.
 */
const ALN_INPUT = normalizedString(
  rawPattern('(?:[A-Za-z][A-Za-z\\s.]*(?:[:#]\\s*)?)?\\d{2}\\.?[0-9A-Za-z]{3}'),
  'An assistance listing number is two digits, a dot, and three characters, e.g. 93.866.',
  normalizeAln,
  z
    .string()
    .regex(
      /^\d{2}\.[0-9A-Z]{3}$/,
      'An assistance listing number is two digits, a dot, and three characters, e.g. 93.866.',
    ),
);

const facetList = (description: string) =>
  z
    .array(
      z
        .object({
          code: z
            .string()
            .describe('Value to pass to the matching grantsgov_search_opportunities input.'),
          label: z.string().describe('Human-readable name.'),
          count: z.number().describe('Opportunities with this value under the current filters.'),
        })
        .describe('One facet value with its count.'),
    )
    .describe(description);

const OpportunityRow = z
  .object({
    opportunity_id: z
      .string()
      .describe(
        'Numeric Grants.gov id as a digit string. Pass to grantsgov_get_opportunity.opportunity_ids.',
      ),
    opportunity_number: z
      .string()
      .describe('Agency-assigned opportunity number, e.g. HRSA-27-005.'),
    title: z.string().describe('Opportunity title (HTML entities decoded).'),
    status: z.enum(STATUSES).describe('Lifecycle status.'),
    doc_type: z
      .enum(['synopsis', 'forecast'])
      .describe('Whether the record is a posted synopsis or a forecast.'),
    agency_code: z
      .string()
      .optional()
      .describe('Owning agency code, e.g. HHS-HRSA. Omitted when the record lists none.'),
    agency_name: z
      .string()
      .optional()
      .describe('Owning agency name. Omitted when the record lists none.'),
    open_date: z.string().optional().describe('Posting date, YYYY-MM-DD. Omitted when not listed.'),
    close_date: z
      .string()
      .optional()
      .describe('Close date as listed, YYYY-MM-DD. Omitted when none is listed.'),
    close_date_kind: z
      .enum(['fixed', 'none_listed', 'placeholder'])
      .describe(
        'fixed = a real deadline; none_listed = no close date in search (rolling or open-ended, and every forecast: its estimated close date is on the grantsgov_get_opportunity record); placeholder = a far-future stand-in date the agency uses for "accepted anytime".',
      ),
    days_until_close: z
      .number()
      .int()
      .optional()
      .describe(
        'Days from today (US Eastern) to close_date. Present only when close_date_kind is fixed; 0 = closes today; negative for a posted record whose close date passed before Grants.gov updated its status.',
      ),
    assistance_listings: z
      .array(z.string().describe('One assistance listing number, e.g. 93.224.'))
      .describe('Assistance listing numbers (ALN, formerly CFDA). Empty when none listed.'),
  })
  .describe('One matching opportunity.');

type Row = z.infer<typeof OpportunityRow>;
type Facet = { code: string; label: string; count: number };

const AppliedFilters = z
  .object({
    statuses: z.array(z.enum(STATUSES).describe('One status.')).describe('Statuses searched.'),
    statuses_defaulted: z
      .boolean()
      .describe('True when statuses was not given and the default (forecasted, posted) applied.'),
    agencies_sent: z
      .string()
      .optional()
      .describe(
        'Agency filter as sent upstream: pipe-joined, with sub-agency subtrees expanded and codes containing spaces quoted.',
      ),
    eligibilities_sent: z
      .string()
      .optional()
      .describe(
        'Applicant-type codes as sent upstream, pipe-joined, including 99 and 25 when include_unrestricted and include_narrative_eligibility added them.',
      ),
    include_unrestricted: z
      .boolean()
      .describe('The include_unrestricted setting; it acts only when eligibilities is set.'),
    include_narrative_eligibility: z
      .literal(true)
      .optional()
      .describe(
        'Present, as true, only when include_narrative_eligibility was set; it acts only when eligibilities is set.',
      ),
    funding_categories: z
      .array(z.string().describe('One category code.'))
      .optional()
      .describe('Funding category codes applied.'),
    funding_instruments: z
      .array(z.string().describe('One instrument code.'))
      .optional()
      .describe('Funding instrument codes applied.'),
    assistance_listing: z.string().optional().describe('Assistance listing number applied.'),
    opportunity_number: z
      .string()
      .optional()
      .describe('Opportunity number matched exactly (case-insensitive).'),
    posted_within_days: z.number().optional().describe('Posting-date window applied, in days.'),
    closing_within_days: z.number().optional().describe('Closing window applied, in days.'),
    closing_cutoff_date: z
      .string()
      .optional()
      .describe('Last close date inside the closing window, YYYY-MM-DD (US Eastern).'),
    sort: z.enum(SORTS).describe('Sort order applied.'),
  })
  .describe('Filters as the server applied them, including defaults and expansions.');

type Applied = z.infer<typeof AppliedFilters>;

function renderAppliedFilters(applied: Applied): string {
  const parts = [
    `statuses ${applied.statuses.join(', ')}${applied.statuses_defaulted ? ' (default)' : ''}`,
    applied.agencies_sent !== undefined && `agencies sent ${codeSpan(applied.agencies_sent)}`,
    applied.eligibilities_sent !== undefined &&
      `eligibilities sent ${codeSpan(applied.eligibilities_sent)}`,
    `include_unrestricted ${applied.include_unrestricted}`,
    applied.include_narrative_eligibility && 'include_narrative_eligibility true',
    applied.funding_categories && `funding categories ${applied.funding_categories.join(', ')}`,
    applied.funding_instruments && `funding instruments ${applied.funding_instruments.join(', ')}`,
    applied.assistance_listing !== undefined && `assistance listing ${applied.assistance_listing}`,
    applied.opportunity_number !== undefined &&
      `opportunity number ${codeSpan(applied.opportunity_number)}`,
    applied.posted_within_days !== undefined && `posted within ${applied.posted_within_days} days`,
    applied.closing_within_days !== undefined &&
      `closing within ${applied.closing_within_days} days (through ${applied.closing_cutoff_date})`,
    `sort ${applied.sort}`,
  ].filter((part): part is string => typeof part === 'string');
  return `**Applied filters:** ${parts.join('; ')}`;
}

/** A search row as output. Upstream statuses and doc types are fixed vocabularies; anything else fails loudly at the output parse. */
function toRow(hit: RawHit, today: string): Row {
  const closeDate = parseSlashDate(hit.closeDate);
  const kind = closeDateKind(closeDate, today);
  const openDate = parseSlashDate(hit.openDate);
  const agencyCode = hit.agencyCode?.trim();
  const agencyName = hit.agency?.trim();
  return {
    opportunity_id: hit.id ?? '',
    opportunity_number: hit.number?.trim() ?? '',
    title: decodeEntities(hit.title?.trim() ?? ''),
    status: hit.oppStatus?.toLowerCase() as Status,
    doc_type: hit.docType?.toLowerCase() as Row['doc_type'],
    ...(agencyCode && { agency_code: agencyCode }),
    ...(agencyName && { agency_name: decodeEntities(agencyName) }),
    ...(openDate && { open_date: openDate }),
    ...(closeDate && { close_date: closeDate }),
    close_date_kind: kind,
    ...(closeDate && kind === 'fixed' && { days_until_close: daysBetween(today, closeDate) }),
    assistance_listings: (hit.cfdaList ?? []).filter((aln) => aln.trim() !== ''),
  };
}

function toFacets(options: readonly RawFacetOption[] | null | undefined): Facet[] {
  return (options ?? []).flatMap((option) => {
    const code = option.value?.trim();
    if (!code) return [];
    return [
      { code, label: decodeEntities(option.label?.trim() || code), count: option.count ?? 0 },
    ];
  });
}

/** Count per status from `oppStatusOptions`, which covers all four statuses whatever the status filter. */
function statusCount(facets: RawFacets, status: Status): number {
  return (
    facets.oppStatusOptions?.find((option) => option.value?.trim().toLowerCase() === status)
      ?.count ?? 0
  );
}

/** `['a']` → `a`; `['a', 'b']` → `a and b`; `['a', 'b', 'c']` → `a, b, and c`. */
const joinNames = (names: readonly string[]) =>
  names.length <= 2 ? names.join(' and ') : `${names.slice(0, -1).join(', ')}, and ${names.at(-1)}`;

const pluralDays = (days: number) => `${days} day${days === 1 ? '' : 's'}`;

/** `closing_within_days` as prose: 0 is today (US Eastern). */
const windowPhrase = (days: number) => (days === 0 ? 'today' : `within ${pluralDays(days)}`);

/**
 * The notice for an empty closing window over a non-empty posted set: the next
 * fixed close date when it is within reach, else why every posted match falls
 * outside the window.
 */
function emptyWindowNotice(scan: ClosingWindowScan, closingDays: number, today: string): string {
  const lead = 'No posted opportunity matching these filters';
  const window = windowPhrase(closingDays);
  const next = scan.nextCloseAfterWindow;
  const nextDate = parseSlashDate(next?.closeDate);
  if (nextDate !== undefined && closeDateKind(nextDate, today) === 'fixed') {
    const nextDays = daysBetween(today, nextDate);
    if (nextDays <= 365) {
      return `${lead} closes ${window}; the next one closes ${nextDate} (${pluralDays(nextDays)}). Raise closing_within_days to at least ${nextDays}.`;
    }
  }
  const one = scan.postedTotal === 1;
  const matches = one ? 'the 1 posted match' : `all ${scan.postedTotal} posted matches`;
  const tail =
    'Call grantsgov_search_opportunities without closing_within_days and with sort close_date_asc to see them.';
  const everyMatchBeforeToday = next === undefined;
  if (everyMatchBeforeToday) {
    return `${lead} closes ${window}; ${matches} ${one ? 'has a close date' : 'have close dates'} before today that Grants.gov has not yet marked closed. ${tail}`;
  }
  return `${lead} has a fixed deadline ${window}; ${matches} ${one ? 'closes' : 'close'} later or ${one ? 'lists' : 'list'} no fixed date. ${tail}`;
}

export const grantsgovSearchOpportunities = tool('grantsgov_search_opportunities', {
  title: 'Search Grants.gov Opportunities',
  description:
    'Search federal funding opportunities on Grants.gov by keyword, agency, applicant eligibility, funding category, funding instrument, assistance listing, opportunity number, posting window (posted_within_days), or closing window (closing_within_days). Returns forecasted and posted opportunities unless statuses says otherwise, each row led by its close date and days remaining, plus facet counts for narrowing. Bare keyword terms are all required; join alternatives with OR, in parentheses when other terms stay required. Rows carry no award amounts or eligibility detail; read those with grantsgov_get_opportunity. Filter codes come from grantsgov_list_reference.',
  annotations: { readOnlyHint: true, idempotentHint: true, openWorldHint: true },

  input: z.object({
    keyword: optionalText(z.string().max(500)).describe(
      'Full-text search over title, description, opportunity number, and agency. Bare terms are all required (rural broadband = rural AND broadband); join alternatives with OR, quote phrases ("mental health"), exclude with NOT or -term, and use a trailing * for prefixes (broad*). OR mixed with AND or with bare terms must be grouped in parentheses, e.g. (rural OR tribal) broadband; an ungrouped mix is rejected. A word with an internal hyphen or period (COVID-19, K-12) is matched as a phrase. Field prefixes (agency:NSF, cfda:93.866) are rejected: use the agencies, assistance_listing, or other filter instead. See grantsgov_list_reference topic keyword_syntax.',
    ),
    statuses: optionalList(z.preprocess(trimLower, z.enum(STATUSES)), 4).describe(
      'Lifecycle statuses to include: forecasted, posted, closed, archived. One whole string or an array, up to 4 nonblank entries. Default: forecasted and posted.',
    ),
    agencies: optionalList(AGENCY_CODE_INPUT, 10).describe(
      'Agency codes from grantsgov_list_reference topic agencies (e.g. HHS, HHS-NIH11, NSF). One whole string or an array, up to 10 nonblank entries. A code includes its sub-agencies. Case-insensitive. Any listed agency matches.',
    ),
    eligibilities: optionalList(ELIGIBILITY_INPUT, 17).describe(
      'Two-digit applicant-type codes from grantsgov_list_reference topic eligibilities (e.g. 12 = nonprofits with 501(c)(3) status, 07 = federally recognized tribal governments). One whole string or an array of strings or numbers, up to 17 nonblank entries. A single digit is zero-padded (7 = 07). Any listed type matches. Opportunities coded 25 ("Others"), whose eligible applicant types are given in the eligibility narrative, match on that code only when 25 is listed or include_narrative_eligibility is true.',
    ),
    include_unrestricted: z
      .boolean()
      .default(true)
      .describe(
        'When eligibilities is set, also match opportunities coded 99 (open to any applicant type) that do not list a requested code. Set false to stop adding 99; a 99 listed in eligibilities is still sent.',
      ),
    include_narrative_eligibility: z
      .boolean()
      .default(false)
      .describe(
        'When eligibilities is set, also match opportunities coded 25 ("Others"), whose eligible applicant types are given in the eligibility narrative instead of a code. Code 25 is the most common applicant-type code, so this widens a search substantially; read each narrative with grantsgov_get_opportunity before treating a match as a fit.',
      ),
    funding_categories: optionalList(FUNDING_CATEGORY_INPUT, 28).describe(
      'Funding category codes from grantsgov_list_reference topic funding_categories (e.g. HL = Health, ED = Education). One whole string or an array, up to 28 nonblank entries. Case-insensitive. Any listed category matches.',
    ),
    funding_instruments: optionalList(
      z.preprocess(trimUpper, z.enum(FUNDING_INSTRUMENTS)),
      4,
    ).describe(
      'Funding instruments: G (grant), CA (cooperative agreement), PC (procurement contract), O (other). One whole string or an array, up to 4 nonblank entries. Any listed instrument matches.',
    ),
    assistance_listing: optionalText(ALN_INPUT).describe(
      'One assistance listing number (ALN, formerly CFDA), e.g. 93.866 or 93866, in any case. Only one value is supported.',
    ),
    opportunity_number: optionalText(OPPORTUNITY_NUMBER_INPUT).describe(
      'Exact agency-assigned opportunity number (e.g. HRSA-27-005), matched case-insensitively; one pair of surrounding double quotes is removed. Numbers are not unique across agencies, so several rows can match. To look up a number across every status, prefer grantsgov_get_opportunity with opportunity_numbers.',
    ),
    posted_within_days: z
      .preprocess(numberFromDigits, z.number().int().min(1).max(3650).optional())
      .describe(
        'Only opportunities posted in the last N days (1-3650). Works only with the forecasted and posted statuses.',
      ),
    closing_within_days: z
      .preprocess(numberFromDigits, z.number().int().min(0).max(365).optional())
      .describe(
        'Only posted opportunities closing between today and N days from today, US Eastern (0-365; 0 = closing today). Searches posted opportunities in close-date order, so statuses may only be posted and sort only close_date_asc.',
      ),
    sort: optionalText(z.enum(SORTS)).describe(
      'Result order: relevance (best keyword match; needs keyword, otherwise the order is arbitrary), open_date_desc/open_date_asc (posting date), close_date_asc/close_date_desc (close date; no close date sorts last on asc), opportunity_number_asc/_desc, agency_asc/_desc. Default: relevance with a keyword, else open_date_desc.',
    ),
    limit: z
      .number()
      .int()
      .min(1)
      .max(1000)
      .default(25)
      .describe(
        'Requested rows per page (1-1,000; default 25). Values above 100 return 100 rows with a notice.',
      ),
    offset: z
      .number()
      .int()
      .min(0)
      .max(100_000)
      .default(0)
      .describe('Zero-based row offset for paging; use next_offset from the previous page.'),
    include_facets: z
      .boolean()
      .default(true)
      .describe('Include facet counts per filter value. Set false when paging to save space.'),
  }),

  output: z.object({
    reference_cache: z
      .object({
        status: z.literal('stale').describe('The validation vocabulary is expired.'),
        reason: z
          .enum(['upstream_unavailable', 'upstream_route_unavailable', 'rate_limited'])
          .describe('Sanitized refresh failure reason.'),
        retry_after: z.string().describe('ISO timestamp when a refresh can be attempted again.'),
        snapshot_date: z.string().describe('ISO timestamp of the vocabulary used for validation.'),
      })
      .optional()
      .describe('Degraded reference-cache provenance when a filter uses stale vocabulary.'),
    opportunities: z.array(OpportunityRow).describe('Matching opportunities, deadline first.'),
    facets: z
      .object({
        statuses: facetList(
          'Counts per status for the other filters, covering all four statuses whatever the statuses filter.',
        ),
        eligibilities: facetList('Counts per applicant-type code.'),
        funding_categories: facetList('Counts per funding category code.'),
        funding_instruments: facetList('Counts per funding instrument code.'),
        agencies: facetList('Counts per top-level agency code.'),
        sub_agencies: facetList(
          'Current-query subtree counts per sub-agency, including known intermediate parents. Present only when agencies is set. Number mode retains upstream facet scope; closing-window facets cover the wider posted set.',
        ).optional(),
      })
      .optional()
      .describe(
        'Counts per filter value for the current filters. Omitted when include_facets is false.',
      ),
  }),

  enrichment: {
    totalCount: z
      .number()
      .describe(
        'Matching opportunities counted. In closing_within_days mode, total_count_kind says whether this is exact or a lower bound.',
      ),
    total_count_kind: z
      .enum(['exact', 'lower_bound'])
      .optional()
      .describe(
        'Closing-window count precision: exact after exhaustion or an observed boundary; lower_bound when unscanned rows may still qualify. Omitted in other modes.',
      ),
    truncated: z
      .boolean()
      .describe(
        'True when more scanned matches remain after this page or a closing-window scan is incomplete, including on an empty page.',
      ),
    shown: z.number().describe('Rows returned on this page.'),
    cap: z.number().describe('The limit applied.'),
    next_offset: z
      .number()
      .optional()
      .describe(
        'Offset for the next reachable page of scanned matches; absent when none remain, even if the closing-window scan is incomplete.',
      ),
    effective_keyword: z.string().optional().describe('The keyword as compiled and sent upstream.'),
    applied_filters: AppliedFilters,
    notice: z
      .string()
      .optional()
      .describe(
        'Paging, zero-hit or closing-window guidance naming the next call, plus hints about separately listed top-level agency codes.',
      ),
  },
  enrichmentTrailer: {
    notice: { render: blockquote },
    totalCount: { render: (count) => `**Matching opportunities counted:** ${count}` },
    total_count_kind: {
      render: (kind) =>
        kind === 'lower_bound'
          ? '**Count precision:** lower bound; unscanned opportunities may also qualify.'
          : '**Count precision:** exact.',
    },
    applied_filters: { render: renderAppliedFilters },
  },

  errors: [
    {
      reason: 'invalid_keyword',
      code: JsonRpcErrorCode.ValidationError,
      when: 'The keyword has unbalanced quotes or parentheses, a leading AND/OR, a trailing or doubled operator, or nothing left after removing unsupported characters.',
      recovery:
        'Fix the keyword syntax, or call grantsgov_list_reference with topic keyword_syntax for the supported operators.',
    },
    {
      reason: 'unknown_agency',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An agencies code is neither a known agency code nor a hyphen-delimited prefix of one.',
      recovery:
        'Call grantsgov_list_reference with topic agencies and name_contains set to the agency name to find its code.',
    },
    {
      reason: 'unknown_eligibility',
      code: JsonRpcErrorCode.ValidationError,
      when: 'An eligibilities code is not in the applicant-type list.',
      recovery:
        'Call grantsgov_list_reference with topic eligibilities for the valid two-digit applicant-type codes.',
    },
    {
      reason: 'unknown_funding_category',
      code: JsonRpcErrorCode.ValidationError,
      when: 'A funding_categories code is not in the category list.',
      recovery:
        'Call grantsgov_list_reference with topic funding_categories for the valid category codes.',
    },
    {
      reason: 'filter_conflict',
      code: JsonRpcErrorCode.ValidationError,
      when: 'posted_within_days with closed or archived in statuses; closing_within_days with statuses other than posted or a sort other than close_date_asc.',
      recovery:
        'Remove the conflicting statuses or sort value and call grantsgov_search_opportunities again.',
    },
    {
      reason: 'upstream_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Grants.gov returned a malformed search page, or did not respond or returned a 5xx, a non-JSON body, a non-zero errorcode, or a backend-unavailable message after retries.',
      recovery:
        'Grants.gov is not responding; wait a minute and call grantsgov_search_opportunities again.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'rate_limited',
      code: JsonRpcErrorCode.RateLimited,
      when: 'Grants.gov answered HTTP 429 (rate limited) through every retry, or asked for a wait longer than the retry budget.',
      recovery:
        'Grants.gov is rate limiting requests; wait the retryAfter interval (or a minute) and call grantsgov_search_opportunities again.',
      retryable: true,
      thrownBy: 'service',
    },
    {
      reason: 'upstream_route_unavailable',
      code: JsonRpcErrorCode.ServiceUnavailable,
      when: 'Grants.gov answered HTTP 403 Missing Authentication Token: the search route no longer exists at the gateway.',
      recovery:
        'The Grants.gov search API route is not answering; the legacy API may have been retired, so report this to the server maintainer.',
      retryable: false,
      thrownBy: 'service',
    },
  ],

  async handler(input, ctx) {
    const limit = Math.min(input.limit, 100);
    ctx.enrich({ totalCount: 0, truncated: false, shown: 0, cap: limit });

    const today = todayET();
    const closingDays = input.closing_within_days;
    const oppNum = input.opportunity_number;
    const explicitStatuses = input.statuses && [...new Set(input.statuses)];

    if (closingDays !== undefined) {
      if (explicitStatuses?.some((status) => status !== 'posted')) {
        throw ctx.fail(
          'filter_conflict',
          `closing_within_days searches posted opportunities only, so it cannot combine with statuses ${explicitStatuses.join(', ')}.`,
          {
            recovery: {
              hint: 'Remove statuses (closing_within_days always searches posted opportunities), or remove closing_within_days, and call grantsgov_search_opportunities again.',
            },
          },
        );
      }
      if (input.sort !== undefined && input.sort !== 'close_date_asc') {
        throw ctx.fail(
          'filter_conflict',
          `closing_within_days orders results by close date, so it cannot combine with sort ${input.sort}.`,
          {
            recovery: {
              hint: 'Remove sort (closing_within_days always sorts close_date_asc), or remove closing_within_days, and call grantsgov_search_opportunities again.',
            },
          },
        );
      }
    }
    const statuses: readonly Status[] =
      closingDays !== undefined ? ['posted'] : (explicitStatuses ?? DEFAULT_STATUSES);
    if (input.posted_within_days !== undefined) {
      const late = statuses.filter((status) => status === 'closed' || status === 'archived');
      if (late.length > 0) {
        throw ctx.fail(
          'filter_conflict',
          `posted_within_days works only with the forecasted and posted statuses; Grants.gov ignores ${late.join(' and ')} when a posting window is set.`,
          {
            recovery: {
              hint: `Remove ${late.join(' and ')} from statuses, or remove posted_within_days, and call grantsgov_search_opportunities again.`,
            },
          },
        );
      }
    }

    let keyword: { compiled: string; andJoined: boolean } | undefined;
    if (input.keyword !== undefined) {
      const compiled = compileKeyword(input.keyword);
      if (!compiled.ok) {
        throw ctx.fail('invalid_keyword', `The keyword was rejected because ${compiled.problem}.`, {
          keyword: input.keyword,
          ...(compiled.hint !== undefined && { recovery: { hint: compiled.hint } }),
        });
      }
      keyword = compiled;
    }

    const service = getGrantsGovService();
    const needsSnapshot =
      input.agencies !== undefined ||
      input.eligibilities !== undefined ||
      input.funding_categories !== undefined;
    const snapshot = needsSnapshot ? await service.getReference(ctx) : undefined;

    let agenciesSent: string | undefined;
    if (input.agencies && snapshot) {
      const agencies = [...new Set(input.agencies)];
      const unknown = agencies.find((code) => !resolveAgencyScope(snapshot, code));
      if (unknown !== undefined) {
        throw ctx.fail(
          'unknown_agency',
          `No agency code "${unknown}" in the Grants.gov vocabulary.`,
          {
            agency: unknown,
            recovery: {
              hint: `Call grantsgov_list_reference with topic agencies and name_contains set to the agency name to find the code for "${unknown}".`,
            },
          },
        );
      }
      agenciesSent = encodeAgencyFilter(agencies, snapshot);
    }

    /** Applicant-type codes as sent upstream, including any 99 and 25 the toggles add. */
    let eligibilityCodes: string[] | undefined;
    if (input.eligibilities && snapshot) {
      const known = new Set(snapshot.eligibilities.map((entry) => entry.code));
      const codes = [...new Set(input.eligibilities)];
      const unknown = codes.find((code) => !known.has(code));
      if (unknown !== undefined) {
        throw ctx.fail(
          'unknown_eligibility',
          `"${unknown}" is not a Grants.gov applicant-type code.`,
          { eligibility: unknown },
        );
      }
      if (input.include_unrestricted && !codes.includes(UNRESTRICTED)) codes.push(UNRESTRICTED);
      if (input.include_narrative_eligibility && !codes.includes(NARRATIVE)) codes.push(NARRATIVE);
      eligibilityCodes = codes;
    }
    const eligibilitiesSent = eligibilityCodes?.join('|');

    const fundingCategories = input.funding_categories && [...new Set(input.funding_categories)];
    if (fundingCategories && snapshot) {
      const known = new Set(snapshot.fundingCategories.map((entry) => entry.code));
      const unknown = fundingCategories.find((code) => !known.has(code));
      if (unknown !== undefined) {
        throw ctx.fail(
          'unknown_funding_category',
          `"${unknown}" is not a Grants.gov funding category code.`,
          { fundingCategory: unknown },
        );
      }
    }
    const fundingInstruments = input.funding_instruments && [...new Set(input.funding_instruments)];

    const sort: Sort =
      closingDays !== undefined
        ? 'close_date_asc'
        : (input.sort ?? (keyword ? 'relevance' : 'open_date_desc'));
    const cutoff = closingDays !== undefined ? addDays(today, closingDays) : undefined;

    const applied: Applied = {
      statuses: [...statuses],
      statuses_defaulted: closingDays === undefined && explicitStatuses === undefined,
      ...(agenciesSent !== undefined && { agencies_sent: agenciesSent }),
      ...(eligibilitiesSent !== undefined && { eligibilities_sent: eligibilitiesSent }),
      include_unrestricted: input.include_unrestricted,
      ...(input.include_narrative_eligibility && { include_narrative_eligibility: true }),
      ...(fundingCategories && { funding_categories: fundingCategories }),
      ...(fundingInstruments && { funding_instruments: fundingInstruments }),
      ...(input.assistance_listing !== undefined && {
        assistance_listing: input.assistance_listing,
      }),
      ...(oppNum !== undefined && { opportunity_number: oppNum }),
      ...(input.posted_within_days !== undefined && {
        posted_within_days: input.posted_within_days,
      }),
      ...(closingDays !== undefined && { closing_within_days: closingDays }),
      ...(cutoff !== undefined && { closing_cutoff_date: cutoff }),
      sort,
    };
    ctx.enrich({
      applied_filters: applied,
      ...(keyword && { effective_keyword: keyword.compiled }),
    });

    /** Every filter except status, sort, paging, and the opportunity number. */
    const filters: Search2Body = {
      ...(keyword && { keyword: keyword.compiled }),
      ...(agenciesSent !== undefined && { agencies: agenciesSent }),
      ...(eligibilitiesSent !== undefined && { eligibilities: eligibilitiesSent }),
      ...(fundingCategories && { fundingCategories: fundingCategories.join('|') }),
      ...(fundingInstruments && { fundingInstruments: fundingInstruments.join('|') }),
      ...(input.assistance_listing !== undefined && { cfda: input.assistance_listing }),
      ...(input.posted_within_days !== undefined && {
        dateRange: String(input.posted_within_days),
      }),
    };
    const sortBy = SORT_BY[sort];
    const page = (hits: readonly RawHit[]) => hits.slice(input.offset, input.offset + limit);

    /**
     * One local page for an opportunity number, kept to exact matches. Sent quoted
     * as given; on no exact match with lowercase letters present, retried once
     * uppercased (the upstream match is case-sensitive).
     */
    const searchNumber = async (number: string) => {
      const exact = (hits: readonly RawHit[]) =>
        hits.filter((hit) => isSameOpportunityNumber(hit.number, number));
      const lookup = (sent: string) =>
        service.search(
          {
            ...filters,
            oppNum: quoteOppNum(sent),
            oppStatuses: statuses.join('|'),
            ...(sortBy !== undefined && { sortBy }),
            rows: NUMBER_MODE_ROWS,
            startRecordNum: 0,
          },
          ctx,
        );
      let result = await lookup(number);
      if (exact(result.hits).length === 0 && /[a-z]/.test(number)) {
        result = await lookup(number.toUpperCase());
      }
      return { matches: exact(result.hits), facets: result.facets };
    };

    let hits: RawHit[];
    let total: number;
    let facets: RawFacets;
    /** Notice text that replaces the zero-hit composition when set. */
    let primaryNotice: string | undefined;
    let ceilingHit = false;

    if (cutoff !== undefined && closingDays !== undefined) {
      let scan: ClosingWindowScan;
      if (oppNum === undefined) {
        scan = await service.scanClosingWindow(filters, cutoff, ctx);
      } else {
        /**
         * A number narrows the posted set to a handful of rows, so one close-date
         * page is cut locally over exact matches only: the window, the next close
         * after it, and the posted count all exclude non-equal upstream hits.
         */
        const posted = await searchNumber(oppNum);
        scan = {
          ...cutClosingWindow(posted.matches, today, cutoff),
          postedTotal: posted.matches.length,
          facets: posted.facets,
          ceilingHit: false,
        };
      }
      total = scan.windowHits.length;
      hits = page(scan.windowHits);
      facets = scan.facets;
      ceilingHit = scan.ceilingHit;
      ctx.enrich({ total_count_kind: ceilingHit ? 'lower_bound' : 'exact' });
      if (total === 0 && scan.postedTotal > 0 && !ceilingHit) {
        primaryNotice = emptyWindowNotice(scan, closingDays, today);
      }
    } else if (oppNum !== undefined) {
      const numbered = await searchNumber(oppNum);
      total = numbered.matches.length;
      hits = page(numbered.matches);
      facets = numbered.facets;
    } else {
      const result = await service.search(
        {
          ...filters,
          oppStatuses: statuses.join('|'),
          ...(sortBy !== undefined && { sortBy }),
          rows: limit,
          startRecordNum: input.offset,
        },
        ctx,
      );
      total = result.hitCount;
      /** `rows` asks for `limit` rows; the slice keeps a longer upstream page out of the response. */
      hits = result.hits.slice(0, limit);
      facets = result.facets;
    }

    const opportunities = hits.map((hit) => toRow(hit, today));

    const fragments: string[] = [];
    if (input.limit > limit)
      fragments.push(`Requested limit ${input.limit} was capped at ${limit} rows per page.`);
    if (primaryNotice !== undefined) {
      fragments.push(primaryNotice);
    } else if (total === 0 && !ceilingHit) {
      fragments.push('No opportunities matched these filters.');
      const closed = statusCount(facets, 'closed');
      const archived = statusCount(facets, 'archived');
      // In number mode these counts include the non-equal hits; the exact-match fragment names the right call instead.
      if (applied.statuses_defaulted && oppNum === undefined && closed + archived > 0) {
        fragments.push(
          `${closed} closed and ${archived} archived opportunities match; add "closed" and/or "archived" to statuses to include them.`,
        );
      }
      if (keyword?.andJoined) {
        fragments.push(
          `All keyword terms were required (${keyword.compiled}); join alternatives with OR, in parentheses when other terms stay required, or drop a term.`,
        );
      }
      if (eligibilityCodes && !eligibilityCodes.includes(UNRESTRICTED)) {
        fragments.push(
          'Set include_unrestricted to true to add opportunities open to any applicant type.',
        );
      }
      if (eligibilityCodes && !eligibilityCodes.includes(NARRATIVE)) {
        fragments.push(
          'Set include_narrative_eligibility to true to add opportunities coded 25, whose eligible applicant types are given in the eligibility narrative.',
        );
      }
      if (input.posted_within_days !== undefined) {
        fragments.push(
          `Raise posted_within_days or remove it; it limits results to opportunities posted in the last ${pluralDays(input.posted_within_days)}.`,
        );
      }
      if (oppNum !== undefined) {
        fragments.push(
          'opportunity_number is exact-match; call grantsgov_get_opportunity with opportunity_numbers to search every status, or put the number in quotes in keyword for a full-text match.',
        );
      }
      if (input.assistance_listing !== undefined) {
        fragments.push(
          `assistance_listing is one exact ALN (${input.assistance_listing}); confirm the number (each grantsgov_get_opportunity record lists its assistance_listings), or drop assistance_listing and search the program name as keyword.`,
        );
      }
      const codeFilters = [
        input.agencies !== undefined && 'agencies',
        input.eligibilities !== undefined && 'eligibilities',
        fundingCategories !== undefined && 'funding_categories',
        fundingInstruments !== undefined && 'funding_instruments',
      ].filter((name): name is string => typeof name === 'string');
      if (codeFilters.length > 0) {
        fragments.push(
          `Remove one filter at a time, or confirm the ${joinNames(codeFilters)} codes with grantsgov_list_reference.`,
        );
      }
      fragments.push('Rerun with fewer filters to see facet counts for refining.');
    } else if (opportunities.length === 0 && input.offset >= total && !ceilingHit) {
      fragments.push(
        `Offset ${input.offset} is past the end of ${total} results. Call again with offset 0, or a multiple of limit below ${total}.`,
      );
    }
    if (ceilingHit) {
      fragments.push(
        `At least ${total} matching opportunities were found before the ${SCAN_CEILING.toLocaleString('en-US')}-row scan ceiling; unscanned posted rows may also qualify. Add filters to narrow, or call grantsgov_search_opportunities without closing_within_days, with statuses posted and sort close_date_asc, preserving the other filters.`,
      );
    }
    if (closingDays !== undefined && input.include_facets) {
      fragments.push(
        'Facet counts describe every posted opportunity matching the other filters, not only those closing in the window.',
      );
    }

    const nextOffset = input.offset + opportunities.length;
    const more = opportunities.length > 0 && nextOffset < total;
    if (more) fragments.push(`More results: call again with offset ${nextOffset}.`);
    if (input.agencies && snapshot)
      fragments.push(...agencyDiscoveryHints(snapshot, input.agencies));
    const notice = fragments.join(' ');

    ctx.enrich({ totalCount: total, shown: opportunities.length });
    if (more) ctx.enrich({ next_offset: nextOffset });
    if (more || ceilingHit) {
      ctx.enrich.truncated({ shown: opportunities.length, cap: limit, guidance: notice });
    } else if (notice) {
      ctx.enrich.notice(notice);
    }

    ctx.log.info('Searched Grants.gov opportunities', {
      mode:
        closingDays !== undefined ? 'closing_window' : oppNum !== undefined ? 'number' : 'search',
      total,
      shown: opportunities.length,
    });

    const provenance = snapshot?.cache
      ? { reference_cache: { ...snapshot.cache, snapshot_date: snapshot.fetchedAt } }
      : {};
    if (!input.include_facets) return { opportunities, ...provenance };
    return {
      opportunities,
      ...provenance,
      facets: {
        statuses: toFacets(facets.oppStatusOptions),
        eligibilities: toFacets(facets.eligibilities),
        funding_categories: toFacets(facets.fundingCategories),
        funding_instruments: toFacets(facets.fundingInstruments),
        agencies: toFacets(facets.agencies),
        ...(input.agencies !== undefined &&
          snapshot && {
            sub_agencies: querySubAgencyFacets(facets, snapshot),
          }),
      },
    };
  },

  format: (result) => {
    const lines: string[] = ['## Grants.gov opportunities', ''];
    if (result.reference_cache)
      lines.push(
        `Reference cache: ${result.reference_cache.status}; vocabulary fetched ${result.reference_cache.snapshot_date}; refresh failed (${result.reference_cache.reason}); retry after ${result.reference_cache.retry_after}.`,
        '',
      );
    if (result.opportunities.length === 0) {
      lines.push('No opportunities on this page.');
    } else {
      lines.push(
        '| Close date | Days left | Title | Opportunity number | ID | Agency | Status | Posted | ALN |',
        '|:---|:---|:---|:---|:---|:---|:---|:---|:---|',
      );
      for (const row of result.opportunities) {
        const closes =
          row.close_date_kind === 'none_listed'
            ? 'none listed'
            : row.close_date_kind === 'placeholder'
              ? `${row.close_date} (placeholder date: open-ended)`
              : (row.close_date ?? '');
        const agency =
          [
            row.agency_name !== undefined && tableCell(row.agency_name),
            row.agency_code !== undefined && tableCodeSpan(row.agency_code),
          ]
            .filter(Boolean)
            .join(' ') || 'Not listed';
        lines.push(
          `| ${closes} | ${row.days_until_close ?? '—'} | ${tableCell(row.title)} | ${tableCodeSpan(row.opportunity_number)} | ${tableCell(row.opportunity_id)} | ${agency} | ${row.status} (${row.doc_type}) | ${row.open_date ?? 'not listed'} | ${row.assistance_listings.map(tableCell).join(', ') || 'none'} |`,
        );
      }
    }

    const { facets } = result;
    if (facets) {
      const groups: [string, Facet[] | undefined][] = [
        ['Statuses', facets.statuses],
        ['Applicant eligibility', facets.eligibilities],
        ['Funding categories', facets.funding_categories],
        ['Funding instruments', facets.funding_instruments],
        ['Agencies', facets.agencies],
        ['Sub-agencies', facets.sub_agencies],
      ];
      lines.push('', '### Facet counts');
      for (const [heading, list] of groups) {
        if (!list) continue;
        const values = list.map(
          (facet) => `${codeSpan(facet.code)} ${inline(facet.label)} (${facet.count})`,
        );
        lines.push(`- **${heading}:** ${values.length > 0 ? values.join('; ') : 'none'}`);
      }
    }
    return [{ type: 'text', text: lines.join('\n') }];
  },
});
