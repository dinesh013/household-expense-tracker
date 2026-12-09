import { describe, expect, it } from 'vitest';
import { blankRow, isBlank, MAX_ROWS } from './expenseRows';
import { mergeRows, receiptDate, rowsFromScan } from './receipt';
import type { ScanResult } from './types';

const defaults = { categoryId: 'g', date: '2026-12-06', paidBy: 'me' };
const result: ScanResult = {
  merchant: 'Zepto', date: '2026-12-05', total_paid_paise: 14300, rows_total_paise: 14300, item_count: 3, warnings: [],
  rows: [
    { category_id: 'g', date: '2026-12-05', amount: '113.00', description: 'Zepto: Milk, Bread', note: 'Milk ₹68\nBread ₹45', items: 2 },
    { category_id: 'gone', date: '2026-12-05', amount: '30.00', description: 'Zepto: Vim bar', note: 'Vim bar ₹30', items: 1 },
  ],
};

describe('receipt rows', () => {
  it('uses the receipt date only between the start month and today', () => {
    expect(receiptDate('2026-12-05', '2026-12-06', '2026-10-01')).toEqual({ date: '2026-12-05', note: null });
    expect(receiptDate(null, '2026-12-06', '2026-10-01')).toEqual({ date: '2026-12-06', note: null });
    expect(receiptDate('2026-12-09', '2026-12-06', '2026-10-01').note).toMatch(/in the future/);
    expect(receiptDate('2026-09-03', '2026-12-06', '2026-10-01')).toEqual({ date: '2026-12-06', note: expect.stringMatching(/before records start in October 2026/) });
  });

  it('fills amount, description, note and the receipt date; payer and equal split stay the defaults; unknown category falls back', () => {
    const { rows, notes } = rowsFromScan(result, defaults, ['g', 'h'], '2026-10-01');
    expect(rows.map((r) => [r.amount, r.categoryId, r.paidBy, r.date, r.split.mode, r.fromReceipt])).toEqual([
      ['113.00', 'g', 'me', '2026-12-05', 'equal', true],
      ['30.00', 'g', 'me', '2026-12-05', 'equal', true],
    ]);
    expect(notes).toEqual([]);
    expect(rows[0].note).toBe('Milk ₹68\nBread ₹45');
    expect(rows[0].key).not.toBe(rows[1].key);
  });

  it('each row keeps its own date (a chat over several days); unusable dates become today, explained once', () => {
    const chat: ScanResult = {
      ...result, merchant: null, date: null,
      rows: [
        { category_id: 'g', date: '2026-12-03', amount: '450.00', description: 'Vegetables', note: '', items: 1 },
        { category_id: 'h', date: '2026-12-04', amount: '120.00', description: 'Phenyl', note: '', items: 1 },
        { category_id: 'g', date: '2026-12-08', amount: '60.00', description: 'Milk', note: '', items: 1 },
        { category_id: 'g', date: '2026-12-09', amount: '40.00', description: 'Curd', note: '', items: 1 },
        { category_id: 'g', amount: '10.00', description: 'Old app reply', note: '', items: 1 },
      ],
    };
    const { rows, notes } = rowsFromScan(chat, defaults, ['g', 'h'], '2026-10-01');
    expect(rows.map((r) => r.date)).toEqual(['2026-12-03', '2026-12-04', '2026-12-06', '2026-12-06', '2026-12-06']);
    expect(notes).toEqual([expect.stringMatching(/receipt date \(.*\) is in the future/), expect.stringMatching(/receipt date \(.*\) is in the future/)]);
  });

  it('replaces untouched rows, keeps typed ones, and stops at the row limit', () => {
    const typed = { ...blankRow(defaults), amount: '50', description: 'Auto' };
    const scanned = rowsFromScan(result, defaults, ['g']).rows;
    expect(mergeRows([blankRow(defaults)], scanned, isBlank).rows).toEqual(scanned);
    expect(mergeRows([typed, blankRow(defaults)], scanned, isBlank).rows).toEqual([typed, ...scanned]);
    const full = Array.from({ length: MAX_ROWS - 1 }, () => typed);
    expect(mergeRows(full, scanned, isBlank)).toEqual({ rows: [...full, scanned[0]], dropped: 1, repeated: 0 });
  });

  it('reading the same receipt again does not add its rows twice', () => {
    const first = rowsFromScan(result, defaults, ['g', 'h']).rows;
    const again = rowsFromScan(result, defaults, ['g', 'h']).rows;
    const merged = mergeRows(first, again, isBlank);
    expect(merged.rows).toEqual(first);
    expect(merged.repeated).toBe(2);
    // A different receipt with the same total still goes in.
    const other = rowsFromScan({ ...result, rows: [{ ...result.rows[0], description: 'Blinkit: Milk, Bread' }] }, defaults, ['g']).rows;
    expect(mergeRows(first, other, isBlank)).toMatchObject({ repeated: 0, rows: [...first, ...other] });
  });
});
