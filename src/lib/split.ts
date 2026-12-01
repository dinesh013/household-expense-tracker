import { formatPaise } from './format';
import type { StoredSplit } from './types';

/** How an expense is shared. 'equal' = today's rule: equally among everyone in that month's split. */
export type SplitMode = 'equal' | 'percent' | 'amount';

/** What the form holds while someone types: one text box per person (user id -> text). */
export interface SplitDraft { mode: SplitMode; shares: Record<string, string> }

export const EQUAL_SPLIT: SplitDraft = { mode: 'equal', shares: {} };

/** "12.5" -> 1250 hundredths; "" -> 0; anything else -> null. Commas allowed. */
export function parseHundredths(text: string): number | null {
  const t = text.replace(/,/g, '').trim();
  if (t === '') return 0;
  if (!/^\d{1,8}(\.\d{0,2})?$/.test(t)) return null;
  const [whole, frac = ''] = t.split('.');
  return Number(whole) * 100 + Number((frac + '00').slice(0, 2));
}

const fmt = (hundredths: number) => (hundredths % 100 === 0 ? String(hundredths / 100) : (hundredths / 100).toFixed(2));

/** Even starting values when switching to % or ₹: 100% (or the amount) shared, remainder to the first people. */
export function evenShares(mode: Exclude<SplitMode, 'equal'>, people: string[], amountText: string): Record<string, string> {
  if (people.length === 0) return {};
  const total = mode === 'percent' ? 10000 : parseHundredths(amountText) ?? 0;
  const base = Math.floor(total / people.length);
  const rem = total - base * people.length;
  return Object.fromEntries(people.map((id, i) => [id, total === 0 ? '' : fmt(base + (i < rem ? 1 : 0))]));
}

export function draftFromStored(s: StoredSplit | null | undefined): SplitDraft {
  if (!s) return EQUAL_SPLIT;
  return { mode: s.mode, shares: Object.fromEntries(Object.entries(s.shares).map(([k, v]) => [k, fmt(Math.round(Number(v) * 100))])) };
}

/** How much is assigned vs needed, in hundredths (of a % or of a rupee), for the live "left to assign" line. */
export function splitProgress(d: SplitDraft, amountText: string): { assigned: number; target: number | null; valid: boolean } {
  let assigned = 0;
  let valid = true;
  for (const v of Object.values(d.shares)) {
    const h = parseHundredths(v);
    if (h === null) valid = false;
    else assigned += h;
  }
  const target = d.mode === 'percent' ? 10000 : d.mode === 'amount' ? parseHundredths(amountText) : null;
  return { assigned, target: target && target > 0 ? target : null, valid };
}

export type SplitPayload = { mode: 'percent' | 'amount'; shares: Record<string, number> } | null;

/** Client-side mirror of the database check. Returns the payload to save (null = equal). */
export function checkSplit(d: SplitDraft, amountText: string): { ok: true; value: SplitPayload } | { ok: false; error: string } {
  if (d.mode === 'equal') return { ok: true, value: null };
  const { assigned, target, valid } = splitProgress(d, amountText);
  if (!valid) return { ok: false, error: 'Use numbers with up to 2 decimals.' };
  if (assigned === 0) return { ok: false, error: 'Give at least one person a share.' };
  if (target === null) return { ok: false, error: 'Enter the amount first.' };
  if (assigned !== target) {
    return d.mode === 'percent'
      ? { ok: false, error: `The percentages add up to ${fmt(assigned)}%, not 100%.` }
      : { ok: false, error: `The split adds up to ${formatPaise(assigned)}, not ${formatPaise(target)}.` };
  }
  const shares: Record<string, number> = {};
  for (const [id, v] of Object.entries(d.shares)) {
    const h = parseHundredths(v) ?? 0;
    if (h > 0) shares[id] = h / 100;
  }
  return { ok: true, value: { mode: d.mode, shares } };
}

/** "Arun 40% · Priya 60%" or "Arun ₹100.00 · Priya ₹200.00"; "Equally" for no split. */
export function describeSplit(s: Pick<StoredSplit, 'mode' | 'shares'> | null | undefined, nameOf: (id: string) => string): string {
  if (!s) return 'Equally';
  return Object.entries(s.shares)
    .map(([id, v]) => `${nameOf(id)} ${s.mode === 'percent' ? `${fmt(Math.round(Number(v) * 100))}%` : formatPaise(Math.round(Number(v) * 100))}`)
    .join(' · ');
}
