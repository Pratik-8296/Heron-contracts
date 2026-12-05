import type { Category, Priority, Status } from './types';

export const STATUS_LABEL: Record<Status, string> = {
  draft: 'Draft',
  in_review: 'In legal review',
  negotiation: 'Negotiation',
  rejected: 'Rejected',
  ready_to_sign: 'Ready to sign',
  active: 'Active',
  notice_given: 'Notice given',
  ended: 'Ended',
};
export const STATUS_ORDER: Status[] = ['draft', 'in_review', 'negotiation', 'ready_to_sign', 'active', 'notice_given', 'ended', 'rejected'];

export const CATEGORY_LABEL: Record<Category, string> = {
  software: 'Software',
  professional_services: 'Professional services',
  lease: 'Lease',
  supply: 'Supply',
  confidentiality: 'Confidentiality',
  other: 'Other',
};
export const CATEGORIES = Object.keys(CATEGORY_LABEL) as Category[];

export const PRIORITY_LABEL: Record<Priority, string> = { low: 'Low', normal: 'Normal', high: 'High', urgent: 'Urgent' };

const money = new Intl.NumberFormat('en-AU', { minimumFractionDigits: 0, maximumFractionDigits: 2 });
export function fmtMoney(v: number | null | undefined): string {
  if (v === null || v === undefined) return '-';
  return money.format(v);
}
export function fmtCompact(v: number): string {
  return new Intl.NumberFormat('en-AU', { notation: 'compact', maximumFractionDigits: 1 }).format(v);
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** Calendar dates are strings; never pass them through Date (timezones would shift them). */
export function fmtDate(iso: string | null | undefined): string {
  if (!iso) return '-';
  const [y, m, d] = iso.slice(0, 10).split('-').map(Number);
  return `${d} ${MONTHS[m! - 1]} ${y}`;
}
export function fmtMonth(ym: string): string {
  const [y, m] = ym.split('-').map(Number);
  return `${MONTHS[m! - 1]} ${String(y).slice(2)}`;
}

/** Instants (DATETIME columns) in the viewer's timezone. */
export function fmtDateTime(iso: string | null | undefined, timeZone?: string): string {
  if (!iso) return '-';
  return new Intl.DateTimeFormat('en-AU', { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(new Date(iso));
}
export function fmtRelative(iso: string): string {
  const diff = (Date.now() - new Date(iso).getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)} min ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)} h ago`;
  if (diff < 86400 * 7) return `${Math.floor(diff / 86400)} d ago`;
  return fmtDateTime(iso).split(',')[0]!;
}

export function daysBetween(fromIso: string, toIso: string): number {
  const a = Date.UTC(+fromIso.slice(0, 4), +fromIso.slice(5, 7) - 1, +fromIso.slice(8, 10));
  const b = Date.UTC(+toIso.slice(0, 4), +toIso.slice(5, 7) - 1, +toIso.slice(8, 10));
  return Math.round((b - a) / 86_400_000);
}
export function inDays(n: number): string {
  if (n === 0) return 'today';
  if (n === 1) return 'tomorrow';
  if (n === -1) return 'yesterday';
  return n > 0 ? `in ${n} days` : `${-n} days ago`;
}

export function initials(name: string): string {
  return name
    .split(/\s+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');
}
const AVATAR_COLOURS = ['#1f4a3f', '#34587a', '#6b4b7a', '#8a560c', '#5b6b2f', '#7a3b4b', '#2f6a73'];
export function avatarColour(id: number): string {
  return AVATAR_COLOURS[id % AVATAR_COLOURS.length]!;
}

export function bytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
  return `${(n / 1024 / 1024).toFixed(1)} MB`;
}

export const ROLE_LABEL = { owner: 'Contract owner', reviewer: 'Legal reviewer', admin: 'Admin' } as const;

export function todayIso(): string {
  const d = new Date();
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}
