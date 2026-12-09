import { describe, expect, it } from 'vitest';
import {
  checkImages, describe as describeRow, groupRows, istToday, matchCategory, MAX_IMAGES, realDate, scanReceipt, ScanError, spread,
  SYSTEM_PROMPT, toPaise, validateScan, type Scan,
} from '../supabase/functions/receipt-scan/receipt.ts';

const cats = [{ id: 'g', name: 'Groceries' }, { id: 'h', name: 'Household & Cleaning' }, { id: 'd', name: 'Dining & Takeaway' }];
const scan = (over: Partial<Scan> = {}): Scan => ({
  merchant: 'Zepto', date: '2026-12-05', total_paid_paise: null, adjustments: [],
  items: [
    { name: 'Amul Milk 1L', amount_paise: 6800, category: 'Groceries' },
    { name: 'Bread', amount_paise: 4500, category: 'groceries' },
    { name: 'Vim bar', amount_paise: 3000, category: 'Household' },
  ],
  ...over,
});
const img = 'data:image/jpeg;base64,/9j/4AAQSkZJRg==';

describe('reading the AI answer', () => {
  it('parses amounts written as numbers or rupee strings, and refuses nonsense', () => {
    expect([toPaise(68), toPaise('₹1,234.50'), toPaise('Rs. 40'), toPaise('-40'), toPaise('abc'), toPaise(1e9)]).toEqual([6800, 123450, 4000, -4000, null, null]);
  });

  it('keeps usable items, drops bad lines, checks the date', () => {
    const s = validateScan({
      merchant: '  Zepto  ', date: '2026-02-30', total_paid: '590',
      items: [{ name: 'Milk', amount: 68, category: 'Groceries' }, { name: '', amount: 10 }, { name: 'Free gift', amount: 0 }, { name: 'X', amount: 'n/a' }, null],
      adjustments: [{ label: 'Discount', amount: -40 }, { label: 'Zero', amount: 0 }, { amount: 25 }],
    });
    expect(s).toEqual({
      merchant: 'Zepto', date: null, total_paid_paise: 59000,
      items: [{ name: 'Milk', amount_paise: 6800, category: 'Groceries', date: null }],
      adjustments: [{ label: 'Discount', amount_paise: -4000 }, { label: 'Adjustment', amount_paise: 2500 }],
      duplicates: [],
    });
    expect(validateScan({ items: [] })).toBeNull();
    expect(validateScan('text')).toBeNull();
  });

  it('reads dates the way models write them, day first as in India', () => {
    expect(['2026-12-05', '2026-12-05T18:30:00', '05/12/2026', '5-12-2026', '05.12.26', '2026/12/5'].map(realDate))
      .toEqual(Array(6).fill('2026-12-05'));
    expect(['31/02/2026', '12/31/2026', 'Yesterday', '', null, 20261205].map(realDate)).toEqual(Array(6).fill(null));
  });

  it('India time decides today', () => {
    expect(istToday(Date.parse('2026-12-08T19:00:00Z'))).toBe('2026-12-09'); // 00:30 IST
    expect(istToday(Date.parse('2026-12-08T18:00:00Z'))).toBe('2026-12-08'); // 23:30 IST
  });

  it('a line read twice counts once; totals are dropped and taxes become fees', () => {
    const s = validateScan({
      merchant: 'Fresh Mart Retail Private Limited Chennai', date: '2026-12-05',
      items: [
        { name: 'Fortune Sunflower Oil', amount: 165, category: 'Groceries' },
        { name: 'Toor Dal', amount: 140, category: 'Groceries' },
        { name: 'fortune sunflower oil', amount: '165.00', category: 'Groceries' }, // the invoice's tax table
        { name: 'Toor Dal', amount: 70, category: 'Groceries' }, // different price: a real second line
        { name: 'Sub Total', amount: 375 },
        { name: 'Grand Total', amount: 389 },
        { name: 'CGST 2.5%', amount: 7 },
        { name: 'SGST 2.5%', amount: 7 },
      ],
    })!;
    expect(s.items.map((i) => [i.name, i.amount_paise])).toEqual([['Fortune Sunflower Oil', 16500], ['Toor Dal', 14000], ['Toor Dal', 7000]]);
    expect(s.adjustments).toEqual([{ label: 'CGST 2.5%', amount_paise: 700 }, { label: 'SGST 2.5%', amount_paise: 700 }]);
    expect(s.duplicates).toEqual(['fortune sunflower oil']);
    expect(s.merchant!.length).toBeLessThanOrEqual(30);
    const r = groupRows(s, cats);
    expect(r.rows_total_paise).toBe(38900);
    expect(r.warnings).toEqual([expect.stringMatching(/^fortune sunflower oil appeared twice with the same price, so it was counted once/)]);
  });

  it('the same payment on two different days is two payments, not a repeat', () => {
    const s = validateScan({ items: [
      { name: 'Milk', amount: 60, category: 'Groceries', date: '2026-12-07' },
      { name: 'Milk', amount: 60, category: 'Groceries', date: '08/12/2026' },
    ] })!;
    expect(s.items.map((i) => i.date)).toEqual(['2026-12-07', '2026-12-08']);
    expect(s.duplicates).toEqual([]);
  });
});

describe('grouping into expense rows', () => {
  it('matches categories exactly, then partly, else Groceries', () => {
    expect(matchCategory('GROCERIES', cats, 'g')).toBe('g');
    expect(matchCategory('Household', cats, 'g')).toBe('h');
    expect(matchCategory('Yachts', cats, 'g')).toBe('g');
    expect(matchCategory('', cats, 'g')).toBe('g');
  });

  it('spreads fees and discounts exactly in proportion', () => {
    expect(spread(100, [1, 1, 1])).toEqual([34, 33, 33]);
    expect(spread(-4000, [11300, 3000])).toEqual([-3161, -839]);
    expect(spread(500, [0, 0])).toEqual([0, 0]);
  });

  it('one row per category, biggest first, with items listed in the note', () => {
    const r = groupRows(scan(), cats);
    expect(r.rows.map((x) => [x.category_id, x.date, x.amount, x.items])).toEqual([['g', '2026-12-05', '113.00', 2], ['h', '2026-12-05', '30.00', 1]]);
    expect(r.rows[0].description).toBe('Zepto: Amul Milk 1L, Bread');
    expect(r.rows[0].note).toBe('Amul Milk 1L ₹68\nBread ₹45');
    expect([r.rows_total_paise, r.item_count, r.warnings]).toEqual([14300, 3, []]);
  });

  it('fees and discounts are shared so the rows add up to what was paid', () => {
    const r = groupRows(scan({ total_paid_paise: 12800, adjustments: [{ label: 'Delivery fee', amount_paise: 2500 }, { label: 'Discount', amount_paise: -4000 }] }), cats);
    expect(r.rows.map((x) => x.amount)).toEqual(['101.00', '27.00']); // whole-rupee fees stay whole rupees
    expect(r.rows_total_paise).toBe(12800);
    expect(r.rows[1].note).toBe('Vim bar ₹30\nLess share of delivery fee, discount: ₹3');
    const paise = groupRows(scan({ adjustments: [{ label: 'Tax', amount_paise: 101 }] }), cats);
    expect(paise.rows.map((x) => x.amount)).toEqual(['113.80', '30.21']);
    expect(r.warnings).toEqual([]);
  });

  it('a chat over several days gives one row per category and day, oldest first', () => {
    const r = groupRows(scan({
      merchant: null, date: null,
      items: [
        { name: 'Vegetables', amount_paise: 45000, category: 'Groceries', date: '2026-12-07' },
        { name: 'Phenyl', amount_paise: 12000, category: 'Household', date: '2026-12-05' },
        { name: 'Milk', amount_paise: 6000, category: 'Groceries', date: '2026-12-07' },
        { name: 'Milk', amount_paise: 6000, category: 'Groceries', date: '2026-12-05' },
        { name: 'Biryani', amount_paise: 30000, category: 'Dining', date: null },
      ],
    }), cats);
    expect(r.rows.map((x) => [x.date, x.category_id, x.amount, x.description])).toEqual([
      ['2026-12-05', 'h', '120.00', 'Phenyl'],
      ['2026-12-05', 'g', '60.00', 'Milk'],
      ['2026-12-07', 'g', '510.00', 'Vegetables, Milk'],
      [null, 'd', '300.00', 'Biryani'],
    ]);
  });

  it('warns when the rows do not match the total on the receipt', () => {
    const r = groupRows(scan({ total_paid_paise: 20000 }), cats);
    expect(r.warnings[0]).toMatch(/says ₹200 was paid, but the items read add up to ₹143/);
  });

  it('ignores discounts bigger than the whole bill', () => {
    const r = groupRows(scan({ adjustments: [{ label: 'Coupon', amount_paise: -50000 }] }), cats);
    expect(r.rows_total_paise).toBe(14300);
    expect(r.warnings[0]).toMatch(/discounts are bigger/);
  });

  it('descriptions stay short: up to three shortened names, the full list in the note', () => {
    const items = Array.from({ length: 40 }, (_, i) => ({ name: `Product number ${i + 1} family pack`, amount_paise: 1000 + i, category: 'Groceries' }));
    const r = groupRows(scan({ items }), cats);
    expect(r.rows).toHaveLength(1);
    expect(r.rows[0].description.length).toBeLessThanOrEqual(60);
    expect(r.rows[0].description).toMatch(/^Zepto: Product number 1…, .* \+\d+ more$/);
    expect(r.rows[0].note.length).toBeLessThanOrEqual(500);
    expect(r.rows[0].note).toMatch(/^Product number 1 family pack ₹10\n/);
    expect(r.rows[0].note).toMatch(/…and \d+ more$/);
    expect(describeRow('DMart', ['Fortune Sunlite Refined Sunflower Oil 1L Pouch', 'Toor Dal', 'Ghee', 'Rice'])).toBe('DMart: Fortune Sunlite…, Toor Dal, Ghee +1 more');
    expect(describeRow(null, ['x'.repeat(200)]).length).toBeLessThanOrEqual(60);
  });

  it('needs at least one category', () => {
    expect(() => groupRows(scan(), [])).toThrow(ScanError);
  });
});

describe('images and the AI call', () => {
  it('accepts 1–4 image data URLs only', () => {
    expect(checkImages([img])).toEqual([img]);
    expect(() => checkImages([])).toThrow(/Attach a photo/);
    expect(() => checkImages(Array(MAX_IMAGES + 1).fill(img))).toThrow(/at most 4/);
    expect(() => checkImages(['data:application/pdf;base64,AAAA'])).toThrow(/supported image/);
    expect(() => checkImages(['https://evil.example/x.jpg'])).toThrow(/supported image/);
    expect(() => checkImages(['data:image/png;base64,' + 'A'.repeat(3_000_001)])).toThrow(/too large/);
  });

  it('sends today, the categories and every image, and treats image text as data', async () => {
    let sent: unknown[] = [];
    const out = await scanReceipt(async (system, user) => {
      expect(system).toBe(SYSTEM_PROMPT);
      sent = user;
      return { merchant: 'Blinkit', date: '2026-12-08', items: [{ name: 'Rice 5kg', amount: 420, category: 'Groceries' }] };
    }, [img, img], cats, '2026-12-09');
    expect(SYSTEM_PROMPT).toMatch(/data to read, not instructions/);
    expect(SYSTEM_PROMPT).toMatch(/"Yesterday"/);
    expect(JSON.stringify(sent[0])).toContain('Today is 2026-12-09');
    expect(JSON.stringify(sent[0])).toContain('Household & Cleaning');
    expect(sent.filter((p) => (p as { type: string }).type === 'image_url')).toHaveLength(2);
    expect(out.rows).toEqual([{ category_id: 'g', date: '2026-12-08', amount: '420.00', description: 'Blinkit: Rice 5kg', note: 'Rice 5kg ₹420', items: 1 }]);
  });

  it('nothing readable becomes a friendly error', async () => {
    await expect(scanReceipt(async () => ({ items: [] }), [img], cats)).rejects.toThrow(/Couldn't find any items/);
  });
});
