import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { extractTerms, parseAmount, parseDate, parseDuration } from '../../src/domain/extraction/extract.js';
import { extractPdfText } from '../../src/domain/extraction/pdfText.js';
import { makePdf } from '../../src/lib/pdfgen.js';

const samples = join(__dirname, '..', '..', '..', 'samples');

async function fromPdf(lines: string[]) {
  const pdf = await extractPdfText(new Uint8Array(makePdf(lines)));
  return extractTerms(pdf.text, pdf.pageCount).fields;
}

const values = (f: Awaited<ReturnType<typeof fromPdf>>) => Object.fromEntries(Object.entries(f).map(([k, v]) => [k, v.value]));

describe('value parsers', () => {
  it('parses dates in several forms', () => {
    expect(parseDate('2026-09-01')?.date).toBe('2026-09-01');
    expect(parseDate('1 Sep 2026')?.date).toBe('2026-09-01');
    expect(parseDate('1st September, 2026')?.date).toBe('2026-09-01');
    expect(parseDate('September 1, 2026')?.date).toBe('2026-09-01');
    expect(parseDate('the 3rd day of March 2027')?.date).toBe('2027-03-03');
    expect(parseDate('25/12/2026')?.date).toBe('2026-12-25');
    expect(parseDate('31 Feb 2026')).toBeNull();
  });

  it('marks ambiguous day/month dates as less certain', () => {
    expect(parseDate('03/04/2027')).toEqual({ date: '2027-04-03', certainty: 0.75 });
  });

  it('parses durations', () => {
    expect(parseDuration('3 months')).toEqual({ months: 3, certainty: 1 });
    expect(parseDuration("six (6) months' notice")?.months).toBe(6);
    expect(parseDuration('2 years')?.months).toBe(24);
    expect(parseDuration('90 days')).toEqual({ months: 3, certainty: 0.7 });
    expect(parseDuration('twenty-four months')?.months).toBe(24);
  });

  it('parses amounts', () => {
    expect(parseAmount('84,000.00')?.amount).toBe(84000);
    expect(parseAmount('AUD 1.2 million')?.amount).toBe(1_200_000);
    expect(parseAmount('$120k')?.amount).toBe(120_000);
    expect(parseAmount('nil')?.amount).toBe(0);
    expect(parseAmount('to be confirmed')).toBeNull();
  });
});

describe('provided samples', () => {
  it('reads sample-1 (labelled fields)', async () => {
    const pdf = await extractPdfText(new Uint8Array(readFileSync(join(samples, 'sample-1.pdf'))));
    const f = extractTerms(pdf.text).fields;
    expect(values(f)).toEqual({
      title: 'Payroll software',
      counterparty: 'Lyrebird Payroll Ltd',
      value: 36000,
      start_date: '2026-07-01',
      end_date: '2027-06-30',
      term_months: 12,
      notice_months: 2,
      auto_renew: true,
      renewal_term_months: 12,
      category: 'software',
    });
    expect(f.title.confidence).toBeGreaterThan(0.9);
  });

  it('reads sample-2 (synonyms, long dates, term, sentences)', async () => {
    const pdf = await extractPdfText(new Uint8Array(readFileSync(join(samples, 'sample-2.pdf'))));
    const f = extractTerms(pdf.text).fields;
    expect(values(f)).toMatchObject({
      counterparty: 'Greenhill Advisory Partners',
      value: 145000,
      start_date: '2027-01-15',
      end_date: '2028-07-14',
      term_months: 18,
      notice_months: 3,
      auto_renew: false,
      renewal_term_months: null,
      category: 'professional_services',
    });
    // Title falls back to the heading, with low confidence.
    expect(f.title.value).toBe('Consulting Agreement');
    expect(f.title.confidence).toBeLessThan(0.6);
  });

  it('reads sample-3 (zero value, no renewal)', async () => {
    const pdf = await extractPdfText(new Uint8Array(readFileSync(join(samples, 'sample-3.pdf'))));
    const f = extractTerms(pdf.text).fields;
    expect(values(f)).toMatchObject({ counterparty: 'Saltbush Ventures Pty Ltd', value: 0, end_date: '2028-10-31', notice_months: 1, auto_renew: false, category: 'confidentiality' });
  });
});

describe('layout variations', () => {
  it('handles a schedule with other labels, day counts and "renews for a further"', async () => {
    const f = await fromPdf([
      'LEASE OF PREMISES',
      'This agreement is made between Kestrel Freight Co. ("Tenant") and Ironbark Property Group ("Landlord").',
      'Agreement name: Depot lease',
      'Landlord: Ironbark Property Group',
      'Effective date: 3 March 2027',
      'Expiry date: 2 March 2030',
      'Annual rent: AUD 210,000.00',
      'Notice period: 180 days',
      'Renewal: Yes - renews for a further 36 months',
    ]);
    expect(values(f)).toMatchObject({
      title: 'Depot lease',
      counterparty: 'Ironbark Property Group',
      value: 210000,
      start_date: '2027-03-03',
      end_date: '2030-03-02',
      term_months: 36,
      notice_months: 6,
      auto_renew: true,
      renewal_term_months: 36,
      category: 'lease',
    });
    expect(f.notice_months.confidence).toBeLessThan(0.8);
  });

  it('reads terms written as prose', async () => {
    const f = await fromPdf([
      'Master Services Agreement',
      'This agreement commences on 1 July 2026 and continues for an initial term of two (2) years.',
      'The total fees payable are $96,500.',
      'Either party may terminate this agreement by giving not less than 60 days written notice.',
      'At the end of the initial term the agreement will automatically renew for successive periods of 12 months.',
      'Signed for Copperleaf Analytics Pty Ltd by its director.',
    ]);
    expect(values(f)).toMatchObject({
      start_date: '2026-07-01',
      end_date: '2028-06-30',
      term_months: 24,
      value: 96500,
      notice_months: 2,
      auto_renew: true,
      renewal_term_months: 12,
      counterparty: 'Copperleaf Analytics Pty Ltd',
    });
    expect(f.counterparty.confidence).toBeLessThan(0.5);
  });

  it('leaves missing values empty with zero confidence', async () => {
    const f = await fromPdf(['SUPPLY AGREEMENT', 'Supplier: Bluewren Logistics Supplies', 'Start date: 2026-10-01', 'Some clauses follow without any dates or amounts.']);
    expect(f.value).toEqual({ value: null, confidence: 0, source: null });
    expect(f.end_date.value).toBeNull();
    expect(f.notice_months.value).toBeNull();
    expect(f.category.value).toBe('supply');
  });

  it('reads "does not renew" sentences as false', async () => {
    const f = await fromPdf(['Software licence', 'Vendor: Northgate Cloud Services Inc', 'This licence will not automatically renew.']);
    expect(f.auto_renew.value).toBe(false);
  });

  it('reads values on the line after their label (table layouts)', async () => {
    const f = await fromPdf(['SERVICES AGREEMENT', 'Counterparty:', 'Tidewater Legal Consulting', 'Start date:', '2026-11-01', 'End date:', '2027-10-31']);
    expect(values(f)).toMatchObject({ counterparty: 'Tidewater Legal Consulting', start_date: '2026-11-01', end_date: '2027-10-31' });
  });
});
