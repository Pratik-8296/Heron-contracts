import { z } from 'zod';
import { CATEGORIES, PRIORITIES, type Category, type Priority } from './types.js';

export const RULE_FIELDS = ['value', 'category', 'term_months', 'auto_renew', 'counterparty_id'] as const;
export type RuleField = (typeof RULE_FIELDS)[number];
export const OPERATORS = ['eq', 'neq', 'gt', 'lt', 'in'] as const;
export type Operator = (typeof OPERATORS)[number];

const OPS_BY_FIELD: Record<RuleField, Operator[]> = {
  value: ['eq', 'neq', 'gt', 'lt', 'in'],
  term_months: ['eq', 'neq', 'gt', 'lt', 'in'],
  category: ['eq', 'neq', 'in'],
  counterparty_id: ['eq', 'neq', 'in'],
  auto_renew: ['eq', 'neq'],
};

export const conditionSchema = z
  .object({
    field: z.enum(RULE_FIELDS),
    op: z.enum(OPERATORS),
    value: z.union([z.number(), z.string(), z.boolean(), z.array(z.union([z.number(), z.string()])).min(1).max(200)]),
  })
  .superRefine((c, ctx) => {
    if (!OPS_BY_FIELD[c.field].includes(c.op)) {
      ctx.addIssue({ code: 'custom', message: `"${c.op}" can't be used with ${c.field}` });
      return;
    }
    const values = Array.isArray(c.value) ? c.value : [c.value];
    if ((c.op === 'in') !== Array.isArray(c.value)) {
      ctx.addIssue({ code: 'custom', message: c.op === 'in' ? '"is one of" needs a list of values' : 'Only "is one of" takes a list' });
      return;
    }
    for (const v of values) {
      const ok =
        c.field === 'category'
          ? CATEGORIES.includes(v as Category)
          : c.field === 'auto_renew'
            ? typeof v === 'boolean'
            : c.field === 'counterparty_id'
              ? Number.isInteger(v) && (v as number) > 0
              : typeof v === 'number' && Number.isFinite(v) && v >= 0;
      if (!ok) ctx.addIssue({ code: 'custom', message: `Invalid value ${JSON.stringify(v)} for ${c.field}` });
    }
  });

export type Condition = z.infer<typeof conditionSchema>;

export const ruleInputSchema = z
  .object({
    name: z.string().trim().min(1).max(200),
    enabled: z.boolean().default(true),
    combinator: z.enum(['and', 'or']).default('and'),
    conditions: z.array(conditionSchema).max(20),
    outcome_type: z.enum(['require_approval', 'auto_reject']),
    required_approvals: z.number().int().min(1).max(3).nullish(),
    approver_group: z.enum(['reviewers', 'admins', 'users']).nullish(),
    approver_user_ids: z.array(z.number().int().positive()).max(50).nullish(),
    priority: z.enum(PRIORITIES).nullish(),
    reject_reason: z.string().trim().max(2000).nullish(),
  })
  .superRefine((r, ctx) => {
    if (r.outcome_type === 'require_approval') {
      if (!r.required_approvals) ctx.addIssue({ code: 'custom', path: ['required_approvals'], message: 'Choose 1 to 3 approvals' });
      if (!r.approver_group) ctx.addIssue({ code: 'custom', path: ['approver_group'], message: 'Choose who approves' });
      if (!r.priority) ctx.addIssue({ code: 'custom', path: ['priority'], message: 'Choose a priority' });
      if (r.approver_group === 'users' && (!r.approver_user_ids || r.approver_user_ids.length === 0))
        ctx.addIssue({ code: 'custom', path: ['approver_user_ids'], message: 'Pick at least one person' });
      if (r.approver_group === 'users' && r.approver_user_ids && r.required_approvals && r.approver_user_ids.length < r.required_approvals)
        ctx.addIssue({ code: 'custom', path: ['approver_user_ids'], message: 'Pick at least as many people as approvals required' });
    } else if (!r.reject_reason) {
      ctx.addIssue({ code: 'custom', path: ['reject_reason'], message: 'Give a reason for the automatic rejection' });
    }
  });

export type RuleInput = z.infer<typeof ruleInputSchema>;

export interface Rule {
  id: number;
  name: string;
  position: number;
  enabled: boolean;
  combinator: 'and' | 'or';
  conditions: Condition[];
  outcome_type: 'require_approval' | 'auto_reject';
  required_approvals: number | null;
  approver_group: 'reviewers' | 'admins' | 'users' | null;
  approver_user_ids: number[] | null;
  priority: Priority | null;
  reject_reason: string | null;
}

/** The contract values a rule can look at. */
export interface RuleFacts {
  value: number | null;
  category: Category | null;
  term_months: number | null;
  auto_renew: boolean | null;
  counterparty_id: number | null;
}

/**
 * Missing values never satisfy equals / greater than / less than / is one of,
 * and always satisfy does not equal. A contract with no value therefore does
 * not match "value > 100000".
 */
export function conditionMatches(c: Condition, facts: RuleFacts): boolean {
  let actual: unknown = facts[c.field];
  if (c.field === 'auto_renew') actual = actual ?? false; // not stated = does not renew
  if (actual === null || actual === undefined) return c.op === 'neq';
  const eq = (a: unknown, b: unknown) => (typeof a === 'number' || typeof b === 'number' ? Number(a) === Number(b) : a === b);
  switch (c.op) {
    case 'eq':
      return eq(actual, c.value);
    case 'neq':
      return !eq(actual, c.value);
    case 'gt':
      return Number(actual) > Number(c.value);
    case 'lt':
      return Number(actual) < Number(c.value);
    case 'in':
      return (c.value as unknown[]).some((v) => eq(actual, v));
  }
}

/** A rule with no conditions matches everything (useful as a catch-all). */
export function ruleMatches(rule: Pick<Rule, 'combinator' | 'conditions'>, facts: RuleFacts): boolean {
  if (rule.conditions.length === 0) return true;
  return rule.combinator === 'and'
    ? rule.conditions.every((c) => conditionMatches(c, facts))
    : rule.conditions.some((c) => conditionMatches(c, facts));
}

export interface Decision {
  rule: Rule | null;
  ruleName: string;
  outcome:
    | { type: 'require_approval'; required: number; group: 'reviewers' | 'admins' | 'users'; userIds: number[]; priority: Priority }
    | { type: 'auto_reject'; reason: string };
}

export const DEFAULT_RULE_NAME = 'Default: one Legal reviewer';

/** Rules are checked in order; the first enabled rule that matches decides. */
export function decide(rules: Rule[], facts: RuleFacts): Decision {
  const ordered = [...rules].sort((a, b) => a.position - b.position || a.id - b.id);
  for (const rule of ordered) {
    if (!rule.enabled || !ruleMatches(rule, facts)) continue;
    if (rule.outcome_type === 'auto_reject') {
      return { rule, ruleName: rule.name, outcome: { type: 'auto_reject', reason: rule.reject_reason ?? 'Rejected by approval rule' } };
    }
    return {
      rule,
      ruleName: rule.name,
      outcome: {
        type: 'require_approval',
        required: rule.required_approvals ?? 1,
        group: rule.approver_group ?? 'reviewers',
        userIds: rule.approver_user_ids ?? [],
        priority: rule.priority ?? 'normal',
      },
    };
  }
  return {
    rule: null,
    ruleName: DEFAULT_RULE_NAME,
    outcome: { type: 'require_approval', required: 1, group: 'reviewers', userIds: [], priority: 'normal' },
  };
}

/**
 * Compiles a rule's conditions to SQL over the `contracts c` table, with the
 * same semantics as ruleMatches. Used to preview which contracts a draft rule
 * would match without loading them all into memory.
 */
export function ruleToSql(rule: Pick<Rule, 'combinator' | 'conditions'>): { sql: string; params: unknown[] } {
  if (rule.conditions.length === 0) return { sql: '1=1', params: [] };
  const params: unknown[] = [];
  const parts = rule.conditions.map((c) => {
    const col = c.field === 'auto_renew' ? 'COALESCE(c.auto_renew, 0)' : `c.${c.field}`;
    const v = c.field === 'auto_renew' ? (c.value ? 1 : 0) : c.value;
    switch (c.op) {
      case 'eq':
        params.push(v);
        return `(${col} IS NOT NULL AND ${col} = ?)`;
      case 'neq':
        params.push(v);
        return `(${col} IS NULL OR ${col} <> ?)`;
      case 'gt':
        params.push(v);
        return `(${col} IS NOT NULL AND ${col} > ?)`;
      case 'lt':
        params.push(v);
        return `(${col} IS NOT NULL AND ${col} < ?)`;
      case 'in':
        params.push(v);
        return `(${col} IS NOT NULL AND ${col} IN (?))`;
    }
  });
  return { sql: `(${parts.join(rule.combinator === 'and' ? ' AND ' : ' OR ')})`, params };
}

export function rowToRule(r: any): Rule {
  const json = (v: unknown) => (typeof v === 'string' ? JSON.parse(v) : v);
  return {
    id: r.id,
    name: r.name,
    position: r.position,
    enabled: !!r.enabled,
    combinator: r.combinator,
    conditions: json(r.conditions) ?? [],
    outcome_type: r.outcome_type,
    required_approvals: r.required_approvals,
    approver_group: r.approver_group,
    approver_user_ids: json(r.approver_user_ids),
    priority: r.priority,
    reject_reason: r.reject_reason,
  };
}
