import { describe, expect, it } from 'vitest';
import { checkSplit, describeSplit, draftFromStored, evenShares, parseHundredths, splitProgress } from './split';

describe('uneven split', () => {
  it('parses shares in hundredths', () => {
    expect([parseHundredths('12.5'), parseHundredths('1,200'), parseHundredths(''), parseHundredths('1.234'), parseHundredths('-1')]).toEqual([1250, 120000, 0, null, null]);
  });

  it('starts evenly, giving any remainder to the first people', () => {
    expect(evenShares('percent', ['a', 'b', 'c'], '')).toEqual({ a: '33.34', b: '33.33', c: '33.33' });
    expect(evenShares('amount', ['a', 'b'], '100.01')).toEqual({ a: '50.01', b: '50' });
    expect(evenShares('amount', ['a', 'b'], '')).toEqual({ a: '', b: '' });
  });

  it('accepts shares that add up, dropping zeros', () => {
    expect(checkSplit({ mode: 'percent', shares: { a: '40', b: '60', c: '0' } }, '500')).toEqual({ ok: true, value: { mode: 'percent', shares: { a: 40, b: 60 } } });
    expect(checkSplit({ mode: 'amount', shares: { a: '100.50', b: '199.50' } }, '300')).toEqual({ ok: true, value: { mode: 'amount', shares: { a: 100.5, b: 199.5 } } });
    expect(checkSplit({ mode: 'equal', shares: {} }, '')).toEqual({ ok: true, value: null });
  });

  it('explains what is wrong', () => {
    const err = (r: ReturnType<typeof checkSplit>) => (r.ok ? null : r.error);
    expect(err(checkSplit({ mode: 'percent', shares: { a: '40', b: '50' } }, '10'))).toBe('The percentages add up to 90%, not 100%.');
    expect(err(checkSplit({ mode: 'amount', shares: { a: '40', b: '50' } }, '100'))).toBe('The split adds up to ₹90.00, not ₹100.00.');
    expect(err(checkSplit({ mode: 'amount', shares: { a: '40' } }, ''))).toBe('Enter the amount first.');
    expect(err(checkSplit({ mode: 'percent', shares: { a: 'x' } }, '10'))).toBe('Use numbers with up to 2 decimals.');
  });

  it('shows progress and round-trips a stored split', () => {
    expect(splitProgress({ mode: 'amount', shares: { a: '30', b: '' } }, '100')).toEqual({ assigned: 3000, target: 10000, valid: true });
    expect(draftFromStored({ mode: 'percent', shares: { a: 33.5, b: 66.5 } })).toEqual({ mode: 'percent', shares: { a: '33.50', b: '66.50' } });
    expect(describeSplit({ mode: 'percent', shares: { a: 40, b: 60 } }, (id) => id.toUpperCase())).toBe('A 40% · B 60%');
    expect(describeSplit(null, String)).toBe('Equally');
  });
});
