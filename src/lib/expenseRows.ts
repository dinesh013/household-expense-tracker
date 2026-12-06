import { parseAmount, toPaise, validateExpense, type ExpenseInput, type ValidExpense } from './format';
import { checkSplit, EQUAL_SPLIT, type SplitDraft, type SplitPayload } from './split';

/** Most rows one save can hold. Keeps the screen manageable on a phone. */
export const MAX_ROWS = 20;

/** fromReceipt: filled in by "Read a receipt", so the card shows where it came from. */
export interface Row extends ExpenseInput { key: number; split: SplitDraft; fromReceipt?: boolean }
export type RowErrors = Partial<Record<keyof ExpenseInput | 'split', string>>;

let nextKey = 1;

export type RowDefaults = Pick<ExpenseInput, 'categoryId' | 'date' | 'paidBy'>;

/** A fresh row: no amount, description or note, and an equal split. */
export const blankRow = (defaults: RowDefaults): Row =>
  ({ key: nextKey++, amount: '', description: '', note: '', split: EQUAL_SPLIT, ...defaults });

/** Defaults for a fresh expense: Groceries (else the first category), today, and the signed-in person if they can pay. */
export function freshDefaults(categories: { id: string; name: string }[], today: string, me: string | undefined, payers: string[]): RowDefaults {
  const groceries = categories.find((c) => c.name.trim().toLowerCase() === 'groceries') ?? categories[0];
  return {
    categoryId: groceries?.id ?? '',
    date: today,
    paidBy: me && payers.includes(me) ? me : payers[0] ?? '',
  };
}

/** A row the person never typed into. Extra blank rows are skipped on save instead of blocking it. */
export const isBlank = (r: ExpenseInput) => !r.amount.trim() && !r.description.trim() && !r.note.trim();

export type SavedRow = ValidExpense & { split: SplitPayload };
export type RowsResult =
  | { ok: true; values: SavedRow[]; errors: RowErrors[] }
  | { ok: false; error: string; errors: RowErrors[] };

/** "October 2026" for a YYYY-MM-DD start month. */
export const startLabel = (start: string) =>
  new Date(`${start}T00:00:00Z`).toLocaleDateString('en-IN', { month: 'long', year: 'numeric', timeZone: 'UTC' });

/** Validates every row; blank rows are ignored unless every row is blank. */
export function validateRows(rows: (ExpenseInput & { split?: SplitDraft })[], today: string, start?: string): RowsResult {
  const errors: RowErrors[] = rows.map(() => ({}));
  const filled = rows.map((r, i) => ({ r, i })).filter(({ r }) => !isBlank(r));
  if (filled.length === 0) {
    errors[0] = { amount: 'Enter an amount.', description: 'Enter a description.' };
    return { ok: false, error: 'Fill in at least one expense.', errors };
  }
  const values: SavedRow[] = [];
  let bad = 0;
  for (const { r, i } of filled) {
    const v = validateExpense(r, today);
    const e: RowErrors = v.ok ? {} : { ...(v.errors ?? {}) };
    if (start && !e.date && r.date < start) e.date = `Records start in ${startLabel(start)}.`;
    const s = checkSplit(r.split ?? EQUAL_SPLIT, r.amount);
    if (!s.ok) e.split = s.error;
    if (v.ok && s.ok && Object.keys(e).length === 0) values.push({ ...v.value, split: s.value });
    else { errors[i] = e; bad++; }
  }
  if (bad) {
    const which = filled.filter(({ i }) => Object.keys(errors[i]).length).map(({ i }) => i + 1);
    return { ok: false, error: `Please fix the highlighted fields in expense ${which.join(', ')}.`, errors };
  }
  return { ok: true, values, errors };
}

/** Running total of the rows whose amount is valid, in paise. */
export const rowsTotalPaise = (rows: ExpenseInput[]) =>
  rows.reduce((sum, r) => {
    const a = parseAmount(r.amount);
    return a.ok ? sum + toPaise(a.value) : sum;
  }, 0);
