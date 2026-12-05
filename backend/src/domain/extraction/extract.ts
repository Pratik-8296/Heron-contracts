/**
 * Reads the key terms of a contract from its plain text.
 *
 * The approach is deliberately simple and explainable: first look for labelled
 * lines ("Start date: ..."), using a list of synonyms per field; then fall back
 * to sentence patterns ("... by giving 6 months' notice"); then to weak
 * heuristics (an all-caps heading as the title, a company-looking name as the
 * counterparty). Each step has a fixed confidence, adjusted down when parsing
 * the value itself is ambiguous (e.g. 03/04/2027, or "90 days" as months).
 *
 * Everything here is pure and synchronous so it can be unit-tested without PDFs.
 */
import { endDateFromTerm, isValidIsoDate, termInMonths, toIsoDate } from '../../lib/dates.js';
import type { Category, ExtractedField, Extraction } from '../types.js';

type Field<T> = ExtractedField<T>;
const none = <T>(): Field<T> => ({ value: null, confidence: 0, source: null });
const round2 = (n: number) => Math.round(n * 100) / 100;

// ---------------------------------------------------------------------------
// Text normalisation
// ---------------------------------------------------------------------------

export function normaliseText(raw: string): string[] {
  return raw
    .replace(/\r\n?/g, '\n')
    .replace(/[‘’′]/g, "'")
    .replace(/[“”]/g, '"')
    .replace(/[–—]/g, '-')
    .replace(/ /g, ' ')
    .replace(/ﬁ/g, 'fi')
    .replace(/ﬂ/g, 'fl')
    .split('\n')
    .map((l) => l.replace(/[ \t]+/g, ' ').trim())
    .filter((l) => l.length > 0);
}

// ---------------------------------------------------------------------------
// Value parsers
// ---------------------------------------------------------------------------

const MONTHS: Record<string, number> = {
  jan: 1, january: 1, feb: 2, february: 2, mar: 3, march: 3, apr: 4, april: 4, may: 5,
  jun: 6, june: 6, jul: 7, july: 7, aug: 8, august: 8, sep: 9, sept: 9, september: 9,
  oct: 10, october: 10, nov: 11, november: 11, dec: 12, december: 12,
};
const MONTH_NAMES = Object.keys(MONTHS).sort((a, b) => b.length - a.length).join('|');

/** A date in any of the supported forms, anywhere in a string. */
export const DATE_PATTERN = new RegExp(
  [
    String.raw`\d{4}-\d{1,2}-\d{1,2}`,
    String.raw`\d{1,2}(?:st|nd|rd|th)?\s+(?:day\s+of\s+)?(?:${MONTH_NAMES})\.?,?\s+\d{4}`,
    String.raw`(?:${MONTH_NAMES})\.?\s+\d{1,2}(?:st|nd|rd|th)?,?\s+\d{4}`,
    String.raw`\d{1,2}[/.]\d{1,2}[/.]\d{4}`,
  ].join('|'),
  'i',
);

export interface ParsedDate {
  date: string;
  /** 1 when unambiguous; lower when the day/month order had to be assumed. */
  certainty: number;
}

export function parseDate(input: string): ParsedDate | null {
  const s = input.trim();
  let m = /(\d{4})-(\d{1,2})-(\d{1,2})/.exec(s);
  if (m) return valid(+m[1]!, +m[2]!, +m[3]!, 1);

  m = new RegExp(String.raw`(\d{1,2})(?:st|nd|rd|th)?\s+(?:day\s+of\s+)?(${MONTH_NAMES})\.?,?\s+(\d{4})`, 'i').exec(s);
  if (m) return valid(+m[3]!, MONTHS[m[2]!.toLowerCase()]!, +m[1]!, 1);

  m = new RegExp(String.raw`(${MONTH_NAMES})\.?\s+(\d{1,2})(?:st|nd|rd|th)?,?\s+(\d{4})`, 'i').exec(s);
  if (m) return valid(+m[3]!, MONTHS[m[1]!.toLowerCase()]!, +m[2]!, 1);

  m = /(\d{1,2})[/.](\d{1,2})[/.](\d{4})/.exec(s);
  if (m) {
    const a = +m[1]!;
    const b = +m[2]!;
    // Day-first (as in the UK/AU/EU), unless that's impossible.
    if (a > 12) return valid(+m[3]!, b, a, 0.95);
    if (b > 12) return valid(+m[3]!, a, b, 0.9);
    return valid(+m[3]!, b, a, a === b ? 1 : 0.75);
  }
  return null;

  function valid(y: number, mo: number, d: number, certainty: number): ParsedDate | null {
    const iso = toIsoDate(y, mo, d);
    return isValidIsoDate(iso) ? { date: iso, certainty } : null;
  }
}

const WORD_NUMBERS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17,
  eighteen: 18, nineteen: 19, twenty: 20, thirty: 30, forty: 40, fifty: 50, sixty: 60,
  'twenty-four': 24, 'twenty four': 24, 'thirty-six': 36, 'thirty six': 36,
  'forty-eight': 48, 'forty eight': 48, a: 1, an: 1,
};
const WORDS = Object.keys(WORD_NUMBERS).sort((a, b) => b.length - a.length).join('|');

export const DURATION_PATTERN = new RegExp(
  String.raw`\b(\d{1,3}|${WORDS})\s*(?:\(\s*\d{1,3}\s*\)\s*)?(?:calendar\s+)?(months?|years?|weeks?|days?)\b`,
  'i',
);

export interface ParsedDuration {
  months: number;
  certainty: number;
}

/** "6 months", "six (6) months", "2 years", "90 days" → months. */
export function parseDuration(input: string): ParsedDuration | null {
  const m = DURATION_PATTERN.exec(input);
  if (!m) return null;
  const rawN = m[1]!.toLowerCase();
  const n = /^\d+$/.test(rawN) ? Number(rawN) : WORD_NUMBERS[rawN];
  if (n === undefined || n <= 0) return null;
  // "a" / "an" only count in front of "month"/"year" ("a year's notice").
  const unit = m[2]!.toLowerCase().replace(/s$/, '');
  switch (unit) {
    case 'month':
      return { months: n, certainty: 1 };
    case 'year':
      return { months: n * 12, certainty: 1 };
    case 'week': {
      const months = Math.round(n / 4.345);
      return months > 0 ? { months, certainty: 0.6 } : null;
    }
    case 'day': {
      const months = Math.round(n / 30.4);
      if (months <= 0) return null;
      // 30/60/90 days map cleanly to months; other numbers are a guess.
      return { months, certainty: n % 30 === 0 ? 0.7 : 0.5 };
    }
    default:
      return null;
  }
}

/** "84,000.00", "$84 000", "AUD 1.2 million", "120k" → number. */
export function parseAmount(input: string): { amount: number; certainty: number } | null {
  const s = input.replace(/\b(?:AUD|USD|EUR|GBP|NZD|CAD|INR|SGD)\b/gi, '').replace(/[$€£¥₹]/g, '');
  if (/^\s*(nil|none|n\/a|no (?:fee|charge|cost))\b/i.test(s)) return { amount: 0, certainty: 0.7 };
  const m = /(-?\d{1,3}(?:[, ]\d{3})+(?:\.\d+)?|-?\d+(?:\.\d+)?)\s*(million|thousand|m\b|k\b)?/i.exec(s);
  if (!m) return null;
  let amount = Number(m[1]!.replace(/[, ]/g, ''));
  if (!Number.isFinite(amount)) return null;
  const mult = m[2]?.toLowerCase();
  if (mult === 'million' || mult === 'm') amount *= 1_000_000;
  if (mult === 'thousand' || mult === 'k') amount *= 1_000;
  return { amount: round2(amount), certainty: mult ? 0.85 : 1 };
}

export function parseYesNo(input: string): boolean | null {
  const s = input.trim().toLowerCase();
  if (/^(yes|y|true|applies|automatic)\b/.test(s)) return true;
  if (/^(no|n|false|none|not applicable|n\/a)\b/.test(s)) return false;
  return null;
}

// ---------------------------------------------------------------------------
// Labelled lines
// ---------------------------------------------------------------------------

interface Label {
  re: RegExp;
  confidence: number;
}

function labels(primary: string[], secondary: string[] = [], tertiary: string[] = []): Label[] {
  const mk = (words: string[], confidence: number) =>
    words.map((w) => ({ re: new RegExp(String.raw`^${w.replace(/ /g, String.raw`[\s-]*`)}\s*(?:\([^)]*\))?\s*(?::|-|=|\s{2,}|$)\s*(.*)$`, 'i'), confidence }));
  return [...mk(primary, 0.95), ...mk(secondary, 0.85), ...mk(tertiary, 0.7)];
}

const L = {
  title: labels(['contract title', 'agreement title'], ['title', 'agreement name', 'contract name', 'name of agreement'], ['subject', 'project', 're']),
  counterparty: labels(
    ['counterparty', 'counter party'],
    ['supplier', 'vendor', 'service provider', 'provider', 'contractor', 'consultant', 'landlord', 'lessor', 'licensor', 'other party'],
    ['customer', 'client', 'licensee', 'tenant', 'party b', 'company'],
  ),
  value: labels(
    ['contract value', 'total contract value', 'total value'],
    ['total fees', 'total fee', 'fees', 'contract price', 'total price', 'contract sum', 'consideration', 'price'],
    ['annual fee', 'annual fees', 'annual rent', 'rent', 'amount', 'value', 'fee'],
  ),
  start: labels(['start date', 'commencement date', 'effective date'], ['date of commencement', 'commencement', 'start', 'effective from', 'term start', 'lease start', 'starts on']),
  end: labels(['end date', 'expiry date', 'expiration date'], ['termination date', 'expiry', 'expires', 'expires on', 'end', 'term end', 'lease end', 'ends on']),
  term: labels(['term', 'initial term', 'contract term'], ['duration', 'lease term', 'term of agreement', 'period']),
  notice: labels(['notice period', 'termination notice', 'notice period for termination'], ['notice', 'notice required', 'notice to terminate']),
  autoRenew: labels(['automatic renewal', 'auto renewal', 'auto renew', 'automatically renews'], ['renewal', 'renews automatically', 'rollover']),
  renewalTerm: labels(['renewal term', 'renewal period'], ['renewal length', 'extension term']),
};

interface LabelHit {
  value: string;
  confidence: number;
  line: string;
}

/** Finds the first line matching one of the labels; the value may be on the next line. */
function findLabelled(lines: string[], defs: Label[], accept: (v: string) => boolean = (v) => v.length > 0): LabelHit | null {
  let best: LabelHit | null = null;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    for (const { re, confidence } of defs) {
      const m = re.exec(line);
      if (!m) continue;
      let value = m[1]!.trim();
      let source = line;
      let conf = confidence;
      if (!value && i + 1 < lines.length) {
        value = lines[i + 1]!.trim();
        source = `${line} ${value}`;
        conf -= 0.05; // value on its own line is a little less certain
      }
      if (!accept(value)) continue;
      if (!best || conf > best.confidence) best = { value, confidence: conf, line: source };
      break;
    }
  }
  return best;
}

// ---------------------------------------------------------------------------
// Category
// ---------------------------------------------------------------------------

const CATEGORY_KEYWORDS: Record<Exclude<Category, 'other'>, RegExp[]> = {
  software: [/\bsoftware\b/, /\bsaas\b/, /\bsubscription\b/, /\blicen[cs]e\b/, /\bplatform\b/, /\bcloud\b/, /\bhosting\b/, /\bapplication\b/, /\buser seats?\b/],
  professional_services: [/\bconsult(?:ing|ancy|ant)\b/, /\badvisory\b/, /\bprofessional services\b/, /\bservices agreement\b/, /\bstatement of work\b/, /\bengagement\b/, /\bsupport services\b/],
  lease: [/\blease\b/, /\bpremises\b/, /\btenan(?:cy|t)\b/, /\blandlord\b/, /\brent\b/, /\bsub-?lease\b/, /\bproperty\b/, /\bfloor\b/],
  supply: [/\bsupply\b/, /\bgoods\b/, /\bpurchase order\b/, /\bdeliver(?:y|ies)\b/, /\bproducts?\b/, /\bwholesale\b/, /\bmanufactur/],
  confidentiality: [/\bconfidentiality\b/, /\bnon-?disclosure\b/, /\bnda\b/, /\bconfidential information\b/],
};

function guessCategory(lines: string[], heading: string | null, title: string | null): Field<Category> {
  const scores = new Map<Category, number>();
  const add = (text: string, weight: number) => {
    const t = text.toLowerCase();
    for (const [cat, patterns] of Object.entries(CATEGORY_KEYWORDS) as [Category, RegExp[]][]) {
      const hits = patterns.filter((p) => p.test(t)).length;
      if (hits) scores.set(cat, (scores.get(cat) ?? 0) + hits * weight);
    }
  };
  if (heading) add(heading, 4);
  if (title) add(title, 2);
  add(lines.slice(0, 60).join(' '), 1);

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1]);
  if (!ranked.length) return { value: 'other', confidence: 0.3, source: null };
  const [top, topScore] = ranked[0]!;
  const total = ranked.reduce((s, [, n]) => s + n, 0);
  const share = topScore / total;
  const confidence = round2(Math.min(0.9, 0.35 + share * 0.45 + Math.min(topScore, 8) * 0.02));
  return { value: top, confidence, source: heading ?? title };
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

const HEADING_RE = /\b(agreement|contract|lease|deed|licen[cs]e|order|terms|memorandum|undertaking)\b/i;
const COMPANY_RE = /\b([A-Z][A-Za-z0-9&.'-]*(?:\s+[A-Z&][A-Za-z0-9&.'-]*){0,6}\s+(?:Pty\.?\s+Ltd\.?|Pty\s+Limited|Ltd\.?|Limited|Inc\.?|LLC|LLP|GmbH|PLC|plc|Corp(?:oration)?\.?|Co\.|S\.A\.|B\.V\.|AG))(?=$|[\s,;)"'])/;

function titleCase(s: string): string {
  const small = new Set(['and', 'of', 'for', 'the', 'a', 'an', 'to', 'in', 'on']);
  return s
    .toLowerCase()
    .split(/\s+/)
    .map((w, i) => (i > 0 && small.has(w) ? w : w.charAt(0).toUpperCase() + w.slice(1)))
    .join(' ');
}

function cleanValue(v: string): string {
  return v.replace(/^["'(]+|["'),.;]+$/g, '').replace(/\s+/g, ' ').trim();
}

export function extractTerms(rawText: string, pageCount = 1): Extraction {
  const lines = normaliseText(rawText);
  const text = lines.join(' ');
  const sentences = text.split(/(?<=[.;])\s+(?=[A-Z(])/);

  // --- heading (used for title fallback and category) ---
  const heading =
    lines.slice(0, 8).find((l) => l.length <= 90 && HEADING_RE.test(l) && l === l.toUpperCase() && /[A-Z]/.test(l)) ??
    lines.slice(0, 5).find((l) => l.length <= 90 && HEADING_RE.test(l) && !l.includes(':')) ??
    null;

  // --- title ---
  let title = none<string>();
  const titleHit = findLabelled(lines, L.title);
  if (titleHit) title = { value: cleanValue(titleHit.value).slice(0, 255), confidence: titleHit.confidence, source: titleHit.line };
  else if (heading) title = { value: titleCase(heading).slice(0, 255), confidence: 0.5, source: heading };

  // --- counterparty ---
  let counterparty = none<string>();
  const cpHit = findLabelled(lines, L.counterparty, (v) => /[A-Za-z]{2}/.test(v));
  if (cpHit) {
    counterparty = { value: cleanValue(cpHit.value).slice(0, 255), confidence: cpHit.confidence, source: cpHit.line };
  } else {
    const between = /\bbetween\s+(.+?)\s+and\s+(.+?)(?:[.;(]|$)/i.exec(text);
    const candidates = between ? [between[2]!, between[1]!] : [];
    const fromBetween = candidates.map((c) => COMPANY_RE.exec(c)?.[1]).find(Boolean);
    const anyCompany = lines.map((l) => COMPANY_RE.exec(l)?.[1]).find(Boolean);
    const name = fromBetween ?? anyCompany;
    if (name) counterparty = { value: cleanValue(name), confidence: fromBetween ? 0.5 : 0.35, source: name };
  }

  // --- value ---
  let value = none<number>();
  const valueHit = findLabelled(lines, L.value, (v) => parseAmount(v) !== null);
  if (valueHit) {
    const p = parseAmount(valueHit.value)!;
    value = { value: p.amount, confidence: round2(valueHit.confidence * p.certainty), source: valueHit.line };
  } else {
    const s = /\b(?:total\s+)?(?:fees?|value|price|consideration|sum|rent)\s+(?:payable\s+)?(?:of|is|are|will be|shall be|totalling|totaling)\s+((?:[A-Z]{3}\s*|[$€£])?\d[\d, ]*(?:\.\d+)?(?:\s*(?:million|thousand|k|m))?)/i.exec(text);
    if (s) {
      const p = parseAmount(s[1]!);
      if (p) value = { value: p.amount, confidence: round2(0.6 * p.certainty), source: s[0] };
    }
  }

  // --- dates ---
  const dateField = (defs: Label[], sentenceRe: RegExp): Field<string> => {
    const hit = findLabelled(lines, defs, (v) => parseDate(v) !== null);
    if (hit) {
      const p = parseDate(hit.value)!;
      return { value: p.date, confidence: round2(hit.confidence * p.certainty), source: hit.line };
    }
    const m = sentenceRe.exec(text);
    if (m) {
      const p = parseDate(m[1]!);
      if (p) return { value: p.date, confidence: round2(0.65 * p.certainty), source: m[0] };
    }
    return none();
  };
  const D = DATE_PATTERN.source;
  const start = dateField(L.start, new RegExp(String.raw`(?:commenc\w*|start\w*|effective|begin\w*)\s+(?:on|from|as of)\s+(?:the\s+)?(${D})`, 'i'));
  let end = dateField(L.end, new RegExp(String.raw`(?:end\w*|expir\w*|terminat\w*)\s+on\s+(?:the\s+)?(${D})`, 'i'));
  if (!end.value) {
    const m = new RegExp(String.raw`\buntil\s+(?:and\s+including\s+)?(?:the\s+)?(${D})`, 'i').exec(text);
    const p = m ? parseDate(m[1]!) : null;
    if (p) end = { value: p.date, confidence: round2(0.6 * p.certainty), source: m![0] };
  }

  // --- term ---
  let termField = none<number>();
  const termHit = findLabelled(lines, L.term, (v) => parseDuration(v) !== null);
  if (termHit) {
    const p = parseDuration(termHit.value)!;
    termField = { value: p.months, confidence: round2(0.9 * p.certainty), source: termHit.line };
  } else {
    const m = new RegExp(String.raw`(?:for\s+(?:an?\s+)?(?:initial\s+)?(?:term|period)\s+of|initial\s+term\s+(?:is|of)|term\s+of\s+this\s+agreement\s+is)\s+(${DURATION_PATTERN.source})`, 'i').exec(text);
    const p = m ? parseDuration(m[1]!) : null;
    if (p) termField = { value: p.months, confidence: round2(0.7 * p.certainty), source: m![0] };
  }

  let endFromTerm = false;
  if (!end.value && start.value && termField.value) {
    end = {
      value: endDateFromTerm(start.value, termField.value),
      confidence: round2(Math.min(start.confidence, termField.confidence) * 0.95),
      source: `${termField.source} (calculated from start date + term)`,
    };
    endFromTerm = true;
  }
  if (start.value && end.value && end.value >= start.value) {
    const computed = termInMonths(start.value, end.value);
    if (!termField.value) termField = { value: computed, confidence: round2(Math.min(start.confidence, end.confidence)), source: 'calculated from start and end dates' };
  }

  // --- notice period ---
  let notice = none<number>();
  const noticeHit = findLabelled(lines, L.notice, (v) => parseDuration(v) !== null);
  if (noticeHit) {
    const p = parseDuration(noticeHit.value)!;
    notice = { value: p.months, confidence: round2(noticeHit.confidence * p.certainty), source: noticeHit.line };
  } else {
    const patterns = [
      new RegExp(String.raw`(?:at\s+least|not\s+less\s+than|no\s+less\s+than|giving|give|provides?|providing|with)\s+(?:the\s+other\s+party\s+)?(${DURATION_PATTERN.source})'?s?\s+(?:prior\s+|advance\s+)?(?:written\s+)?notice`, 'i'),
      new RegExp(String.raw`(${DURATION_PATTERN.source})'?s?\s+(?:prior\s+|advance\s+)?(?:written\s+)?notice`, 'i'),
      new RegExp(String.raw`notice\s+(?:period\s+)?of\s+(?:at\s+least\s+|not\s+less\s+than\s+)?(${DURATION_PATTERN.source})`, 'i'),
    ];
    for (const re of patterns) {
      const sentence = sentences.find((s) => re.test(s));
      if (!sentence) continue;
      const p = parseDuration(re.exec(sentence)![1]!);
      if (p) {
        notice = { value: p.months, confidence: round2(0.75 * p.certainty), source: sentence };
        break;
      }
    }
  }

  // --- automatic renewal & renewal term ---
  let autoRenew = none<boolean>();
  let renewalTerm = none<number>();
  const arHit = findLabelled(lines, L.autoRenew, (v) => parseYesNo(v) !== null);
  if (arHit) {
    autoRenew = { value: parseYesNo(arHit.value), confidence: arHit.confidence, source: arHit.line };
    const p = autoRenew.value ? parseDuration(arHit.value) : null;
    if (p) renewalTerm = { value: p.months, confidence: round2(0.9 * p.certainty), source: arHit.line };
  } else {
    const negative = /\b(?:(?:does|will|shall)\s+not\s+(?:be\s+)?(?:automatically\s+renew\w*|renew\w*\s+automatically|auto-?renew\w*)|no\s+automatic\s+renewal|not\s+(?:be\s+)?subject\s+to\s+(?:automatic|auto-?)\s*renewal|will\s+expire\s+(?:and\s+not\s+renew|without\s+renewal))/i;
    const positive = /\b(?:automatically\s+renew\w*|renew\w*\s+automatically|auto-?renew\w*|automatically\s+(?:be\s+)?extend\w*|automatically\s+roll\w*\s+over)\b/i;
    const negSentence = sentences.find((s) => negative.test(s));
    const posSentence = sentences.find((s) => positive.test(s) && !negative.test(s));
    if (negSentence) autoRenew = { value: false, confidence: 0.8, source: negSentence };
    else if (posSentence) {
      autoRenew = { value: true, confidence: 0.75, source: posSentence };
      const m = new RegExp(String.raw`(?:for\s+(?:a\s+|one\s+)?(?:further|successive|additional|consecutive|subsequent)?\s*(?:periods?|terms?)\s+of|for\s+(?:a\s+)?(?:further\s+)?)\s*(${DURATION_PATTERN.source})`, 'i').exec(posSentence);
      const p = m ? parseDuration(m[1]!) : null;
      if (p) renewalTerm = { value: p.months, confidence: round2(0.7 * p.certainty), source: posSentence };
    }
  }
  const rtHit = findLabelled(lines, L.renewalTerm, (v) => parseDuration(v) !== null);
  if (rtHit) {
    const p = parseDuration(rtHit.value)!;
    const conf = round2(rtHit.confidence * p.certainty);
    if (conf > renewalTerm.confidence) renewalTerm = { value: p.months, confidence: conf, source: rtHit.line };
  }

  const category = guessCategory(lines, heading, title.value);

  return {
    fields: {
      title,
      counterparty,
      value,
      start_date: start,
      end_date: end,
      term_months: termField,
      notice_months: notice,
      auto_renew: autoRenew,
      renewal_term_months: renewalTerm,
      category,
    },
    end_date_from_term: endFromTerm,
    page_count: pageCount,
    char_count: rawText.length,
    extracted_at: new Date().toISOString(),
    engine: 'heron-rules-v1',
  };
}
