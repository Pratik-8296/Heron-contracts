import { describe, expect, it } from 'vitest';
import { decide, DEFAULT_RULE_NAME, ruleInputSchema, ruleMatches, type Rule, type RuleFacts } from '../../src/domain/rules.js';

const facts = (f: Partial<RuleFacts> = {}): RuleFacts => ({
  value: 100_000,
  category: 'software',
  term_months: 12,
  auto_renew: false,
  counterparty_id: 7,
  ...f,
});

let nextId = 1;
const rule = (r: Partial<Rule>): Rule => ({
  id: nextId++,
  name: 'rule',
  position: nextId,
  enabled: true,
  combinator: 'and',
  conditions: [],
  outcome_type: 'require_approval',
  required_approvals: 1,
  approver_group: 'reviewers',
  approver_user_ids: null,
  priority: 'normal',
  reject_reason: null,
  ...r,
});

describe('conditions', () => {
  it('supports every operator', () => {
    expect(ruleMatches(rule({ conditions: [{ field: 'value', op: 'gt', value: 50_000 }] }), facts())).toBe(true);
    expect(ruleMatches(rule({ conditions: [{ field: 'value', op: 'lt', value: 50_000 }] }), facts())).toBe(false);
    expect(ruleMatches(rule({ conditions: [{ field: 'category', op: 'eq', value: 'software' }] }), facts())).toBe(true);
    expect(ruleMatches(rule({ conditions: [{ field: 'category', op: 'neq', value: 'software' }] }), facts())).toBe(false);
    expect(ruleMatches(rule({ conditions: [{ field: 'counterparty_id', op: 'in', value: [3, 7] }] }), facts())).toBe(true);
    expect(ruleMatches(rule({ conditions: [{ field: 'auto_renew', op: 'eq', value: false }] }), facts())).toBe(true);
    expect(ruleMatches(rule({ conditions: [{ field: 'term_months', op: 'eq', value: 12 }] }), facts())).toBe(true);
  });

  it('combines with AND or OR', () => {
    const conditions = [
      { field: 'value' as const, op: 'gt' as const, value: 500_000 },
      { field: 'category' as const, op: 'eq' as const, value: 'software' },
    ];
    expect(ruleMatches(rule({ combinator: 'and', conditions }), facts())).toBe(false);
    expect(ruleMatches(rule({ combinator: 'or', conditions }), facts())).toBe(true);
  });

  it('treats missing values as not matching, except "does not equal"', () => {
    expect(ruleMatches(rule({ conditions: [{ field: 'value', op: 'gt', value: 0 }] }), facts({ value: null }))).toBe(false);
    expect(ruleMatches(rule({ conditions: [{ field: 'value', op: 'neq', value: 0 }] }), facts({ value: null }))).toBe(true);
    // Unstated automatic renewal counts as "does not renew".
    expect(ruleMatches(rule({ conditions: [{ field: 'auto_renew', op: 'eq', value: false }] }), facts({ auto_renew: null }))).toBe(true);
  });
});

describe('decide', () => {
  it('uses the first enabled matching rule in order', () => {
    const rules = [
      rule({ name: 'disabled', position: 1, enabled: false }),
      rule({ name: 'big', position: 2, conditions: [{ field: 'value', op: 'gt', value: 1_000_000 }] }),
      rule({ name: 'software', position: 3, conditions: [{ field: 'category', op: 'eq', value: 'software' }], required_approvals: 2, priority: 'high' }),
      rule({ name: 'catch-all', position: 4 }),
    ];
    const d = decide(rules, facts());
    expect(d.ruleName).toBe('software');
    expect(d.outcome).toMatchObject({ type: 'require_approval', required: 2, priority: 'high' });
  });

  it('respects position, not array order', () => {
    const rules = [rule({ name: 'second', position: 2 }), rule({ name: 'first', position: 1 })];
    expect(decide(rules, facts()).ruleName).toBe('first');
  });

  it('can reject automatically', () => {
    const d = decide([rule({ outcome_type: 'auto_reject', reject_reason: 'Blocked', conditions: [{ field: 'counterparty_id', op: 'eq', value: 7 }] })], facts());
    expect(d.outcome).toEqual({ type: 'auto_reject', reason: 'Blocked' });
  });

  it('falls back to one Legal reviewer at Normal priority', () => {
    const d = decide([rule({ conditions: [{ field: 'value', op: 'gt', value: 10 ** 9 }] })], facts());
    expect(d.rule).toBeNull();
    expect(d.ruleName).toBe(DEFAULT_RULE_NAME);
    expect(d.outcome).toEqual({ type: 'require_approval', required: 1, group: 'reviewers', userIds: [], priority: 'normal' });
  });
});

describe('rule validation', () => {
  it('rejects operators that do not fit the field', () => {
    const r = ruleInputSchema.safeParse({ name: 'x', conditions: [{ field: 'category', op: 'gt', value: 'lease' }], outcome_type: 'auto_reject', reject_reason: 'no' });
    expect(r.success).toBe(false);
  });

  it('requires 1 to 3 approvals and a group', () => {
    expect(ruleInputSchema.safeParse({ name: 'x', conditions: [], outcome_type: 'require_approval', required_approvals: 4, approver_group: 'reviewers', priority: 'low' }).success).toBe(false);
    expect(ruleInputSchema.safeParse({ name: 'x', conditions: [], outcome_type: 'require_approval', required_approvals: 2, approver_group: 'users', approver_user_ids: [1], priority: 'low' }).success).toBe(false);
    expect(ruleInputSchema.safeParse({ name: 'x', conditions: [], outcome_type: 'require_approval', required_approvals: 2, approver_group: 'admins', priority: 'urgent' }).success).toBe(true);
  });
});
