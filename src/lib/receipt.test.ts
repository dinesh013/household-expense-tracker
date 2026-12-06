import { describe, expect, it } from 'vitest';
import { blankRow, isBlank, MAX_ROWS } from './expenseRows';
import { mergeRows, receiptDate, rowsFromScan } from './receipt';
import type { ScanResult } from './types';

const defaults = { categoryId: 'g', date: '2026-12-06', paidBy: 'me' };
const result: ScanResult = {
  merchant: 'Zepto', date: '2026-12-05', total_paid_paise: 14300, rows_total_paise: 14300, item_count: 3, warnings: [],
  rows: [
    { category_id: 'g', amount: '113.00', description: 'Zepto: Milk, Bread', note: 'Milk ₹68\nBread ₹45', items: 2 },
    { category_id: 'gone', amount: '30.00', description: 'Zepto: Vim bar', note: 'Vim bar ₹30', items: 1 },
  ],
};

describe('receipt rows', () => {
  it('uses the receipt date only between the start month and today', () => {
    expect(receiptDate('2026-12-05', '2026-12-06', '2026-10-01')).toEqual({ date: '2026-12-05', note: null });
    expect(receiptDate(null, '2026-12-06', '2026-10-01')).toEqual({ date: '2026-12-06', note: null });
    expect(receiptDate('2026-12-09', '2026-12-06', '2026-10-01').note).toMatch(/in the future/);
    expect(receiptDate('2026-09-03', '2026-12-06', '2026-10-01')).toEqual({ date: '2026-12-06', note: expect.stringMatching(/before records start in October 2026/) });
  });

  it('fills amount, description and note; payer, date and equal split stay the defaults; unknown category falls back', () => {
    const rows = rowsFromScan(result, defaults, ['g', 'h']);
    expect(rows.map((r) => [r.amount, r.categoryId, r.paidBy, r.date, r.split.mode, r.fromReceipt])).toEqual([
      ['113.00', 'g', 'me', '2026-12-06', 'equal', true],
      ['30.00', 'g', 'me', '2026-12-06', 'equal', true],
    ]);
    expect(rows[0].note).toBe('Milk ₹68\nBread ₹45');
    expect(rows[0].key).not.toBe(rows[1].key);
  });

  it('replaces untouched rows, keeps typed ones, and stops at the row limit', () => {
    const typed = { ...blankRow(defaults), amount: '50', description: 'Auto' };
    const scanned = rowsFromScan(result, defaults, ['g']);
    expect(mergeRows([blankRow(defaults)], scanned, isBlank).rows).toEqual(scanned);
    expect(mergeRows([typed, blankRow(defaults)], scanned, isBlank).rows).toEqual([typed, ...scanned]);
    const full = Array.from({ length: MAX_ROWS - 1 }, () => typed);
    expect(mergeRows(full, scanned, isBlank)).toEqual({ rows: [...full, scanned[0]], dropped: 1 });
  });
});
