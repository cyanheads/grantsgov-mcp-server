/**
 * @fileoverview Grants.gov amendment metadata shared by current and historical records.
 * @module mcp-server/tools/revision-history
 */
import { z } from '@cyanheads/mcp-ts-core';
import { htmlToText } from '@/services/grants-gov/html-to-text.js';
import {
  closeDateKind,
  parseLongDate,
  parseMoney,
  parseStrDate,
} from '@/services/grants-gov/normalize.js';

/** Maximum prior revisions returned per opportunity. */
export const HISTORY_CAP = 10;

/** Historical scalar fields only. No current-record values fill gaps. */
export const Revision = z
  .object({
    revision: z
      .number()
      .int()
      .describe('Source revision number, which can skip numbers and start at zero.'),
    doc_type: z.enum(['forecast', 'synopsis']).describe('Document in this revision.'),
    updated: z.string().optional().describe('Calendar date of the revision timestamp, YYYY-MM-DD.'),
    note: z.string().optional().describe('Agency note for this revision, when available.'),
    changed: z
      .array(z.string())
      .optional()
      .describe('Reported changes using public field names or upstream: for unknown names.'),
    close_date: z.string().optional().describe('Closing date at this revision, YYYY-MM-DD.'),
    close_date_kind: z
      .enum(['fixed', 'placeholder'])
      .optional()
      .describe(
        'Present with close_date. A placeholder is a far-future stand-in. A fixed date can still be a forecast estimate.',
      ),
    close_date_is_estimate: z.boolean().optional().describe('True for a forecast closing date.'),
    estimated_total_funding_usd: z.number().optional().describe('Estimated total funding in USD.'),
    award_ceiling_usd: z.number().optional().describe('Maximum award in USD.'),
    award_floor_usd: z.number().optional().describe('Minimum award in USD.'),
    applicant_types: z
      .array(z.string())
      .optional()
      .describe('Applicant type codes as listed in this revision.'),
  })
  .describe('One earlier synopsis or forecast revision.');

const REVISION_FIELDS = new Map(
  Object.entries({
    opportunityNumber: 'opportunity_number',
    opportunityTitle: 'title',
    cfdas: 'assistance_listings',
    responseDate: 'close_date',
    responseDateStr: 'close_date',
    responseDateDesc: 'close_date_explanation',
    applicantTypes: 'applicant_types',
    applicantEligibilityDesc: 'eligibility_narrative',
    agencyContactEmail: 'agency_contact.email',
    agencyContactName: 'agency_contact.name',
    agencyContactPhone: 'agency_contact.phone',
    agencyContactDesc: 'agency_contact.details',
    agencyContactEmailDesc: 'agency_contact.details',
    synopsisDesc: 'description',
    forecastDesc: 'description',
    awardCeiling: 'award_ceiling_usd',
    awardFloor: 'award_floor_usd',
    estimatedFunding: 'estimated_total_funding_usd',
    numberOfAwards: 'expected_awards',
    costSharing: 'cost_sharing_required',
    fundingActivityCategories: 'funding_categories',
    fundingActivityCategoryDesc: 'funding_category_explanation',
    fundingInstruments: 'funding_instruments',
    fundingDescLinkUrl: 'additional_info_url',
    fundingDescLinkDesc: 'additional_info_label',
    postingDate: 'posted_date',
    postingDateStr: 'posted_date',
    archiveDate: 'archive_date',
    archiveDateStr: 'archive_date',
    lastUpdatedDate: 'last_updated',
    estApplicationResponseDate: 'close_date',
    estApplicationResponseDateStr: 'close_date',
    estApplicationResponseDateDesc: 'close_date_explanation',
    estSynopsisPostingDate: 'forecast_estimates.est_post_date',
    estSynopsisPostingDateStr: 'forecast_estimates.est_post_date',
    estAwardDate: 'forecast_estimates.est_award_date',
    estAwardDateStr: 'forecast_estimates.est_award_date',
    estProjectStartDate: 'forecast_estimates.est_project_start_date',
    estProjectStartDateStr: 'forecast_estimates.est_project_start_date',
    fiscalYear: 'forecast_estimates.fiscal_year',
  }),
);

/** Keep unknown change names in source order and omit technical bookkeeping. */
export function revisionChanges(fields: string[] | null | undefined): string[] {
  return [
    ...new Set(
      fields
        ?.filter((field) => !['revision', 'version', 'createTimeStamp'].includes(field))
        .map((field) => REVISION_FIELDS.get(field) ?? `upstream:${field}`),
    ),
  ];
}

/** A lone period and the literal "undefined" are agency placeholders. */
export function revisionNote(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return;
  const note = htmlToText(raw).trim();
  return note && note !== '.' && note !== 'undefined' ? note : undefined;
}

// The scalar parsers validate each value independently so a malformed date cannot hide a funding amendment.
const Block = z.object({
  createTimeStamp: z.unknown().optional(),
  modComments: z.unknown().optional(),
  estimatedFunding: z.unknown().optional(),
  awardCeiling: z.unknown().optional(),
  awardFloor: z.unknown().optional(),
  responseDateStr: z.unknown().optional(),
  estApplicationResponseDateStr: z.unknown().optional(),
  applicantTypes: z
    .array(z.object({ id: z.unknown().optional() }).nullable().catch(null))
    .optional()
    .catch(undefined),
});
const modifiedFields = z
  .array(z.unknown())
  .transform((fields) => fields.filter((field) => typeof field === 'string'))
  .optional()
  .catch(undefined);
const Entry = z.object({
  revision: z.number().int().nonnegative(),
  forecast: Block.nullish(),
  synopsis: Block.nullish(),
  forecastModifiedFields: modifiedFields,
  synopsisModifiedFields: modifiedFields,
});

function entryOf(raw: unknown) {
  const result = Entry.safeParse(raw);
  if (!result.success) return [];
  const { revision, synopsis, forecast, synopsisModifiedFields, forecastModifiedFields } =
    result.data;
  const block = synopsis ?? forecast;
  if (!block || (synopsis && forecast)) return [];
  return {
    revision,
    doc_type: synopsis ? 'synopsis' : 'forecast',
    block,
    fields: synopsis ? synopsisModifiedFields : forecastModifiedFields,
  } as const;
}

/** Sort by the opportunity revision, never the per-document version or day. Normalize text on the selected page only. */
export function revisionHistory(
  source: unknown[] | undefined,
  reported: number,
  offset: number,
  today: string,
) {
  if (!source) return { incomplete: reported > 0 };
  const entries = source.flatMap(entryOf).sort((a, b) => b.revision - a.revision);
  const total = entries.length;
  if (source.length && !total) return { incomplete: true };
  const incomplete = reported > total || total !== source.length;
  const rows = entries
    .slice(offset, offset + HISTORY_CAP)
    .map(({ revision, doc_type, block, fields }): z.infer<typeof Revision> => {
      const forecast = doc_type === 'forecast';
      const updated = parseLongDate(block.createTimeStamp);
      const close = parseStrDate(
        forecast ? block.estApplicationResponseDateStr : block.responseDateStr,
      );
      const kind = closeDateKind(close, today);
      const note = revisionNote(block.modComments);
      const changed = revisionChanges(fields);
      const ceiling = parseMoney(block.awardCeiling);
      const floor = parseMoney(block.awardFloor);
      const funding = parseMoney(block.estimatedFunding);
      const codes = block.applicantTypes?.flatMap(
        (entry) => (typeof entry?.id === 'string' && entry.id.trim()) || [],
      );
      return {
        revision,
        doc_type,
        ...(updated && { updated }),
        ...(kind !== 'none_listed' && {
          close_date: close,
          close_date_kind: kind,
          close_date_is_estimate: forecast,
        }),
        ...(note && { note }),
        ...(changed.length > 0 && { changed }),
        ...(ceiling !== undefined && { award_ceiling_usd: ceiling }),
        ...(floor !== undefined && { award_floor_usd: floor }),
        ...(funding !== undefined && { estimated_total_funding_usd: funding }),
        ...(codes &&
          (codes.length > 0 || block.applicantTypes?.length === 0) && { applicant_types: codes }),
      };
    });
  return { total, incomplete, rows };
}
