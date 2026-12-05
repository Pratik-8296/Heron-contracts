import { addMonths } from '../lib/dates.js';
import type { Category } from '../domain/types.js';

export interface DocSpec {
  title: string;
  category: Category;
  counterparty: string;
  value: number | null;
  start: string;
  end: string;
  term: number;
  notice: number | null;
  autoRenew: boolean;
  renewalTerm: number | null;
}

const HEADINGS: Record<Category, string> = {
  software: 'SOFTWARE SUBSCRIPTION AGREEMENT',
  professional_services: 'SERVICES AGREEMENT',
  lease: 'LEASE OF PREMISES',
  supply: 'SUPPLY AGREEMENT',
  confidentiality: 'MUTUAL CONFIDENTIALITY AGREEMENT',
  other: 'AGREEMENT',
};

const money = (n: number) => n.toLocaleString('en-AU', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
const longDate = (iso: string) => {
  const [y, m, d] = iso.split('-').map(Number) as [number, number, number];
  return `${d} ${['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'][m - 1]} ${y}`;
};

const BOILERPLATE = [
  '',
  '1. Services and deliverables',
  'The Supplier will provide the services described in Schedule 1 with due care and skill, in accordance with good industry practice and all applicable laws.',
  '2. Payment',
  'Invoices are payable within 30 days of receipt. Amounts are exclusive of tax unless stated otherwise.',
  '3. Confidentiality',
  'Each party must keep the other party\'s confidential information secret and use it only for the purposes of this agreement.',
  '4. Liability',
  'Neither party is liable for indirect or consequential loss. Each party\'s total liability is capped at the fees paid in the preceding twelve months.',
  '5. General',
  'This agreement is governed by the laws of New South Wales. Any variation must be in writing and signed by both parties.',
];

/**
 * Renders a contract in one of three layouts, mirroring the variation the
 * extractor has to cope with: labelled fields, prose with a term, and a
 * schedule with alternative labels and long-form dates.
 */
export function contractLines(spec: DocSpec, layout: 0 | 1 | 2): string[] {
  const heading = HEADINGS[spec.category];
  if (layout === 0) {
    return [
      heading,
      `Contract title: ${spec.title}`,
      `Counterparty: ${spec.counterparty}`,
      ...(spec.value !== null ? [`Contract value: ${money(spec.value)}`] : []),
      `Start date: ${spec.start}`,
      `End date: ${spec.end}`,
      ...(spec.notice !== null ? [`Notice period: ${spec.notice} month${spec.notice === 1 ? '' : 's'}`] : []),
      `Automatic renewal: ${spec.autoRenew ? `Yes, for ${spec.renewalTerm} months` : 'No'}`,
      ...BOILERPLATE,
    ];
  }
  if (layout === 1) {
    return [
      heading,
      `Title: ${spec.title}`,
      `Supplier: ${spec.counterparty}`,
      `Commencement date: ${longDate(spec.start)}`,
      `Term: ${spec.term} months`,
      ...(spec.value !== null ? [`Total fees: ${money(spec.value)}`] : []),
      '',
      ...(spec.notice !== null ? [`Either party may end this agreement by giving ${spec.notice} months' notice before the end of the term.`] : []),
      spec.autoRenew
        ? `This agreement renews automatically for successive periods of ${spec.renewalTerm} months unless notice is given.`
        : 'This agreement does not renew automatically.',
      ...BOILERPLATE,
    ];
  }
  return [
    heading,
    `This agreement is made between Kestrel Freight Co. ("Customer") and ${spec.counterparty} ("Provider").`,
    '',
    'SCHEDULE 1 - KEY TERMS',
    `Agreement name: ${spec.title}`,
    `Provider: ${spec.counterparty}`,
    `Effective date: ${longDate(spec.start)}`,
    `Expiry date: ${longDate(spec.end)}`,
    ...(spec.value !== null ? [`Contract price: AUD ${money(spec.value)}`] : ['Contract price: as per rate card']),
    ...(spec.notice !== null ? [`Notice period: ${spec.notice * 30} days`] : []),
    `Renewal: ${spec.autoRenew ? `Yes - renews for a further ${spec.renewalTerm} months` : 'No'}`,
    ...BOILERPLATE,
  ];
}

export { addMonths };
