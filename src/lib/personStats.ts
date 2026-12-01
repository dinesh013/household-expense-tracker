import { toPaise } from './format';
import type { Expense, MonthSummary } from './types';

export interface CategoryLine { categoryId: string; paidPaise: number; sharePaise: number }

export interface PersonBreakdown {
  paidPaise: number;
  paidCount: number;
  /** Expenses this person typed in (whoever paid). */
  loggedCount: number;
  /** Their share (what they owe for), worked out per expense like the settlement. Totals match it to within a few paise. */
  sharePaise: number;
  byCategory: CategoryLine[];
  biggest: Expense | null;
}

/**
 * One person's month: what they paid, what their share is, by category.
 * Equal-split expenses are divided among the month's participants; split expenses use the exact stored shares.
 */
export function personBreakdown(expenses: Expense[], summary: Pick<MonthSummary, 'people' | 'participant_count'>, userId: string): PersonBreakdown {
  const me = summary.people.find((p) => p.user_id === userId);
  const n = summary.participant_count;
  const lines = new Map<string, CategoryLine>();
  const line = (id: string) => {
    let l = lines.get(id);
    if (!l) lines.set(id, (l = { categoryId: id, paidPaise: 0, sharePaise: 0 }));
    return l;
  };
  let paidPaise = 0;
  let paidCount = 0;
  let loggedCount = 0;
  let sharePaise = 0;
  let biggest: Expense | null = null;

  for (const e of expenses) {
    const amount = toPaise(e.amount);
    if (e.paid_by === userId) {
      paidPaise += amount;
      paidCount++;
      line(e.category_id).paidPaise += amount;
      if (!biggest || amount > toPaise(biggest.amount)) biggest = e;
    }
    if (e.logged_by === userId) loggedCount++;
    const share = e.split
      ? Number(e.split.paise?.[userId] ?? 0)
      : me?.is_participant && n > 0 ? amount / n : 0;
    if (share > 0) {
      sharePaise += share;
      line(e.category_id).sharePaise += share;
    }
  }

  const byCategory = [...lines.values()]
    .map((l) => ({ ...l, sharePaise: Math.round(l.sharePaise) }))
    .filter((l) => l.paidPaise > 0 || l.sharePaise > 0)
    .sort((a, b) => b.sharePaise - a.sharePaise || b.paidPaise - a.paidPaise);
  return { paidPaise, paidCount, loggedCount, sharePaise: Math.round(sharePaise), byCategory, biggest };
}
