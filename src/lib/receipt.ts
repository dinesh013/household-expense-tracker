import { blankRow, MAX_ROWS, startLabel, type Row, type RowDefaults } from './expenseRows';
import { shortDate } from './format';
import type { ScanResult } from './types';

/** Matches receipt_scan_daily_limit() in the database and MAX_IMAGES in the Edge Function. */
export const SCAN_DAILY_LIMIT = 20;
export const MAX_SCAN_IMAGES = 4;
/** Long side in pixels. Enough to read small print on a phone screenshot, small enough to upload fast. */
const MAX_SIDE = 1600;
const MAX_CHARS = 2_500_000;

/** A JPEG data URL of the image, shrunk to MAX_SIDE, with the photo's own rotation applied. */
export async function shrinkImage(file: Blob): Promise<string> {
  if (!/^image\//.test(file.type)) throw new Error('Choose a photo or screenshot (an image file).');
  let bmp: ImageBitmap;
  try {
    bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
  } catch {
    throw new Error("That image couldn't be opened. Try a JPEG or PNG screenshot.");
  }
  try {
    for (const [side, quality] of [[MAX_SIDE, 0.82], [1200, 0.7], [900, 0.6]] as const) {
      const scale = Math.min(1, side / Math.max(bmp.width, bmp.height));
      const canvas = document.createElement('canvas');
      canvas.width = Math.max(1, Math.round(bmp.width * scale));
      canvas.height = Math.max(1, Math.round(bmp.height * scale));
      const ctx = canvas.getContext('2d')!;
      ctx.fillStyle = '#fff'; // transparent PNGs become white, not black
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(bmp, 0, 0, canvas.width, canvas.height);
      const url = canvas.toDataURL('image/jpeg', quality);
      if (url.length <= MAX_CHARS) return url;
    }
  } finally {
    bmp.close();
  }
  throw new Error('That image is too large. Try a smaller screenshot.');
}

/** The receipt's date if it can be used (between the start month and today), else today with the reason. */
export function receiptDate(date: string | null, today: string, start: string): { date: string; note: string | null } {
  if (!date) return { date: today, note: null };
  if (date > today) return { date: today, note: `The receipt date (${shortDate(date)}) is in the future, so today's date is used.` };
  if (start && date < start) return { date: today, note: `The receipt date (${shortDate(date)}) is before records start in ${startLabel(start)}, so today's date is used.` };
  return { date, note: null };
}

/**
 * Form rows for a scan: amount, description, category, note and date from the receipt; payer and split as usual.
 * Each row takes its own date (chats) or the receipt's, if usable; `notes` says why any date was replaced by today.
 */
export function rowsFromScan(result: ScanResult, defaults: RowDefaults, categoryIds: string[], start = ''): { rows: Row[]; notes: string[] } {
  const notes = new Set<string>();
  const rows = result.rows.map((r) => {
    const when = receiptDate(r.date ?? result.date, defaults.date, start);
    if (when.note) notes.add(when.note);
    return {
      ...blankRow({ ...defaults, date: when.date, categoryId: categoryIds.includes(r.category_id) ? r.category_id : defaults.categoryId }),
      amount: r.amount,
      description: r.description,
      note: r.note,
      fromReceipt: true,
    };
  });
  return { rows, notes: [...notes] };
}

/** Same expense as far as a repeated read is concerned. */
const sameExpense = (a: Row, b: Row) =>
  a.categoryId === b.categoryId && a.date === b.date && a.description === b.description && Number(a.amount) === Number(b.amount);

/**
 * Adds scanned rows to the form: rows nobody typed into are replaced, filled ones are kept.
 * A row already in the form (the same receipt read again) isn't added twice.
 * Returns how many were skipped as repeats and how many didn't fit under MAX_ROWS.
 */
export function mergeRows(current: Row[], scanned: Row[], isBlank: (r: Row) => boolean): { rows: Row[]; dropped: number; repeated: number } {
  const kept = current.filter((r) => !isBlank(r));
  const fresh = scanned.filter((s) => !kept.some((k) => sameExpense(k, s)));
  const room = Math.max(0, MAX_ROWS - kept.length);
  const rows = [...kept, ...fresh.slice(0, room)];
  return { rows: rows.length ? rows : current, dropped: Math.max(0, fresh.length - room), repeated: scanned.length - fresh.length };
}
