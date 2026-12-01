import { describe, expect, it } from 'vitest';
import { personBreakdown } from './personStats';
import type { Expense } from './types';

const exp = (id: string, amount: number, cat: string, paidBy: string, extra: Partial<Expense> = {}): Expense => ({
  id, household_id: 'h', amount, description: id, category_id: cat, expense_date: '2026-11-10', paid_by: paidBy,
  logged_by: paidBy, note: null, split: null, created_at: '', updated_at: '', ...extra,
});
const people = [
  { user_id: 'a', display_name: 'Arun', paid_paise: 0, share_paise: 0, balance_paise: 0, is_participant: true },
  { user_id: 'p', display_name: 'Priya', paid_paise: 0, share_paise: 0, balance_paise: 0, is_participant: true },
];

describe('per-person analysis', () => {
  const expenses = [
    exp('rent', 18000, 'rent', 'a'),
    exp('veg', 600, 'groc', 'p', { logged_by: 'a' }),
    exp('cake', 300, 'food', 'a', { split: { mode: 'amount', shares: { a: 100, p: 200 }, paise: { a: 10000, p: 20000 } } }),
  ];

  it('works out paid, logged and share by category, like the settlement', () => {
    const p = personBreakdown(expenses, { people, participant_count: 2 }, 'p');
    expect([p.paidPaise, p.paidCount, p.loggedCount, p.sharePaise]).toEqual([60000, 1, 0, 900000 + 30000 + 20000]);
    expect(p.byCategory).toEqual([
      { categoryId: 'rent', paidPaise: 0, sharePaise: 900000 },
      { categoryId: 'groc', paidPaise: 60000, sharePaise: 30000 },
      { categoryId: 'food', paidPaise: 0, sharePaise: 20000 },
    ]);
    expect(p.biggest?.id).toBe('veg');
    const a = personBreakdown(expenses, { people, participant_count: 2 }, 'a');
    expect([a.paidPaise, a.loggedCount, a.sharePaise, a.biggest?.id]).toEqual([1830000, 3, 900000 + 30000 + 10000, 'rent']);
  });

  it('someone outside the equal split only has their uneven shares', () => {
    const out = [{ ...people[1], is_participant: false }, people[0]];
    expect(personBreakdown(expenses, { people: out, participant_count: 1 }, 'p').sharePaise).toBe(20000);
  });
});
