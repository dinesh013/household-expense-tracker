import { describe, expect, it } from 'vitest';
import {
  dataRange, generateInsight, InsightError, SYSTEM_PROMPT, summarise, validateInsight, type InsightInput,
} from '../supabase/functions/ai-insight/insight.ts';

const cats = [{ id: 'g', name: 'Groceries' }, { id: 'r', name: 'Rent' }, { id: 'd', name: 'Dining & Takeaway' }];
const good = {
  category: 'Groceries', headline: 'Groceries ₹3,000 over a typical Velachery flat',
  tips: ['Buy veggies at Velachery market', 'Plan meals weekly'], funny: 'Your fridge eats better than most of Velachery.',
  benchmark_note: 'Typical 2-person Chennai grocery spend ~₹8,000/month (2025)',
};
const input = { categories: [{ name: 'Groceries', this_month: 9000, avg_previous_months: 7000 }] } as unknown as InsightInput;

describe('AI insight data', () => {
  it('loads the 3 months before plus the chosen month', () => {
    expect(dataRange({ year: 2026, month: 2 })).toEqual({ from: '2025-11-01', to: '2026-03-01' });
  });

  it('summarises this month against the household average, in rupees, biggest first', () => {
    const s = summarise([
      { amount: '1000.50', category_id: 'g', expense_date: '2026-11-03' },
      { amount: 500, category_id: 'g', expense_date: '2026-11-10' },
      { amount: 15000, category_id: 'r', expense_date: '2026-11-01' },
      { amount: 1200, category_id: 'g', expense_date: '2026-10-05' },
      { amount: 800, category_id: 'g', expense_date: '2026-09-05' },
    ], cats, { year: 2026, month: 11 }, 2, '2026-11-20');
    expect(s.categories).toEqual([
      { name: 'Rent', this_month: 15000, avg_previous_months: 0 },
      { name: 'Groceries', this_month: 1500.5, avg_previous_months: 1000 },
    ]);
    expect([s.month, s.days_of_data, s.days_in_month, s.people_sharing, s.total_this_month]).toEqual(['November 2026', 20, 30, 2, 16500.5]);
  });

  it('a past month counts every day; no history means no average', () => {
    const s = summarise([{ amount: 10, category_id: 'd', expense_date: '2026-10-01' }], cats, { year: 2026, month: 10 }, 3, '2026-11-20');
    expect([s.days_of_data, s.categories]).toEqual([31, [{ name: 'Dining & Takeaway', this_month: 10, avg_previous_months: null }]]);
  });
});

describe('AI insight output', () => {
  it('accepts a complete insight and trims spacing', () => {
    expect(validateInsight({ ...good, funny: '  Your fridge   eats well. ' })?.funny).toBe('Your fridge eats well.');
  });

  it('rejects missing, empty or oversized fields', () => {
    expect(validateInsight({ ...good, tips: [] })).toBeNull();
    expect(validateInsight({ ...good, tips: ['a', 'b', 'c', 'd'] })).toBeNull();
    expect(validateInsight({ ...good, headline: 'x'.repeat(200) })).toBeNull();
    expect(validateInsight({ ...good, funny: '' })).toBeNull();
    expect(validateInsight('nope')).toBeNull();
  });

  it('tells the model it has no web access and must answer in JSON', () => {
    expect(SYSTEM_PROMPT).toMatch(/no internet access/);
    expect(SYSTEM_PROMPT).toMatch(/ONLY a JSON object/);
  });
});

describe('AI insight conversation', () => {
  it('sends the prompt and data, and returns the checked insight with no sources', async () => {
    const seen: string[] = [];
    const out = await generateInsight(async (system, user) => { seen.push(system, user); return good; }, input);
    expect(seen[0]).toBe(SYSTEM_PROMPT);
    expect(seen[1]).toContain('"this_month": 9000');
    expect(out).toEqual({ ...good, sources: [] });
  });

  it('an incomplete answer or an invented category becomes a friendly error', async () => {
    await expect(generateInsight(async () => ({ category: 'Groceries' }), input)).rejects.toThrow(/incomplete/);
    await expect(generateInsight(async () => ({ ...good, category: 'Yachts' }), input)).rejects.toBeInstanceOf(InsightError);
  });
});
