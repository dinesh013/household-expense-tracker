# Household Expense Tracker: project context

Mobile-first shared household expense tracker: React 19 + TS + Vite frontend talking **directly** to
Supabase (anon key + RLS). There is no app server. Business rules live in Postgres.

## Layout
- `supabase/migrations/*.sql`: the whole backend, applied in filename order.
  - `0001` tables · `0002` role helpers, validation trigger (`expenses_guard`), edit-history trigger
  - `0003` `compute_settlement` (paise maths), `get_month_summary`, Owner-only close/reopen (Paid marks kept and
    carried over on re-close), mark-paid, household + invite-link RPCs (`create_invite`, `get_invite`, `accept_invite`)
  - `0004` RLS policies + column-scoped grants + EXECUTE grants. No scheduled job: only the Owner closes months.
  - `0005` Owner-only `reorder_categories`, `delete_category` (moves expenses, refused for closed months), `category_usage`.
  - `0006` activity log: `expense_history` keeps entries after an expense is deleted (FK dropped), adds `deleted`
    entries, a `snapshot` of the expense per entry and a `seq` identity for exact order (sort by `seq`, not `changed_at`).
  - `0007` expense update/delete Owner-only (RLS); `change_requests` + `request_expense_change`, `cancel_change_request`,
    `decide_change_request` (approve applies the edit/delete as the Owner; reject needs a reason).
  - `0008` `ai_insights` + `claim_ai_insight` / `complete_ai_insight` (5 a day per household, IST).
  - `0009` `expenses.split` (`normalise_split` in `expenses_guard` → stores exact `paise`; `compute_settlement` = equal pool
    + split shares, adds `equal_split_paise`), `households.start_month` (existing = 2026-10-01; guard + `close_month`
    refuse earlier), `categories.monthly_budget`, `month_totals()`. Ends with a SELECT counting expenses before the start.
  - `0010` `interim_payments` + `record_interim_payment` / `delete_interim_payment` (payer, receiver or Owner; not in closed
    months). `compute_settlement` adds `sent_paise`/`received_paise`, balance = paid − share + sent − received, and `interim_payments`.
  - `0011` (`20261206074001_receipt_scans`, first one applied by the migrator) `receipt_scans` usage log +
    `claim_receipt_scan` (Owner/Member, 20/day/household IST) / `complete_receipt_scan` / `receipt_scans_used_today`.
- `supabase/functions/_shared/chat.ts`: one OpenAI-compatible chat client (plain fetch, OpenRouter by default) used by both
  functions: `aiConfig(get, prefix?)` (secrets `AI_API_KEY`, `AI_MODEL` = comma-separated fallbacks, optional `AI_BASE_URL`, `APP_URL`;
  receipt-scan passes prefix `RECEIPT` so `RECEIPT_AI_*` override per secret, but a different base URL never inherits the shared
  key or model; `names` makes error messages point at the right secret),
  `chatJson` (JSON mode, tolerant parse of fenced/`<think>` replies, one retry, `AiError` with friendly messages).
- `supabase/functions/ai-insight/`: Edge Function (Deno). `index.ts` = IO; `insight.ts` = pure logic (prompt, validation)
  shared with `tests/insight.test.ts` and the fake server. No web search: figures are the model's rough estimates.
- `supabase/functions/receipt-scan/`: `index.ts` = IO (claim → AI → complete); `receipt.ts` = pure logic: prompt, `validateScan`,
  `groupRows` (one row per category **and date**: items may carry their own date for chats; fees/discounts spread exactly, whole
  rupees when they're whole, total-mismatch warning), `realDate` (ISO or day-first DD/MM/YYYY), dedupe of identical lines with a
  warning, total lines dropped / GST lines moved to fees, `describe` ≤60 chars (3 short names). The prompt gets today's IST date.
  `checkImages` (1–4 JPEG/PNG/WebP data URLs). Shared with `tests/receipt.test.ts` and the fake server. Functions are typechecked
  via `tsconfig.functions.json`; Deno resolves imports via each `deno.json`.
- `src/lib/`: `supabase.ts` client, `session.tsx` (auth + household context: `useApp()`), `useMonth.ts`
  (month from `?m=YYYY-MM` + summary/expenses), `format.ts` (₹ en-IN formatting, amount parsing, client
  validation, IST dates), `api.ts` (`must`/`rpc` + friendly errors), `types.ts`.
- `src/pages/`: Dashboard, AddExpenses (`/expenses/new`, one or several rows in one insert; helpers in `lib/expenseRows.ts`),
  ExpenseForm (edit/history, split editor for the Owner), Settlement, `settings/Activity` (audit log, pages by `seq`; helpers in `lib/activity.ts`), Login (password only, no email features),
  Welcome (join via stored/pasted invite link, or create household), Join (`/join/:token`), `settings/` (Access, Categories, Activity, Profile).
- `src/lib/receipt.ts` (`shrinkImage` to ~1600px JPEG, `receiptDate`, `rowsFromScan`, `mergeRows`) + `components/ReceiptScanner.tsx`
  (top of Add expenses; camera button on touch devices). `src/lib/functions.ts` = `functionError` for Edge Function errors.
- `src/lib/split.ts` (split draft/validation/description) + `components/SplitEditor.tsx`; `components/charts.tsx`
  (tappable donut with budget bars, `BarChart` with `cap` for one outlier day). Dashboard filters live in `Dashboard`;
  a document click outside `[data-keeps-filter]` clears them. Hover styles sit in `@media (hover: hover)` (sticky on touch).
  `components/PersonAnalysis.tsx` + `lib/personStats.ts` (per-person share by category, mirrors the settlement maths).
- `src/lib/invite.ts`: invite token parsing + localStorage hand-off from `/join/:token` through sign-up.
- `tests/sql.test.mjs`: scenario tests on PGlite with `tests/supabase_stub.sql` (fake `auth` schema/roles).
- `tests/fake-supabase.mjs`: dev-only fake Supabase (auth + PostgREST subset) over PGlite with seed data.

## Rules
- **After any change run:** `npm run typecheck && npm test && npm run test:sql && npm run build`. All must be green.
- Any new table needs RLS enabled, policies, and explicit grants in a **new** migration file. Don't edit
  applied migrations once a real project exists.
- **New migration:** `npm run migration:new -- name` (adds the file + Drizzle journal entry). Production Vercel builds
  run `scripts/migrate.mjs` first (needs server-only `DATABASE_URL`, Session pooler URI; never `VITE_`). `0001`–`0010`
  were hand-run: `INITIAL` in `scripts/migrate-lib.mjs` baselines them by marker object. Never add later ones there.
  `tests/migrate.test.mjs` runs the real migrator on PGlite (parameterless queries via `exec`, like postgres.js).
- New client-callable functions must be `security definer set search_path = public`, check the caller's role
  themselves, and be added to the `grant execute` list. Internal helpers stay revoked.
- Money: integer paise in settlement JSON (`*_paise`), `numeric(12,2)` in tables. Format only via `format.ts`.
- Month boundaries and "today" are always Asia/Kolkata (`ist_today()` in SQL, `istToday()` in TS).
- Never put the service_role key in the frontend or `.env`. Only `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY`.

## Dev
- Real backend: `.env` from `.env.example`, then `npm run dev` (port 5174). Supabase "Confirm email" must be OFF.
- Offline: `npm run fake-supabase` + `npm run dev:fake` (uses `.env.fake`). Seed users are in the fake server file.
- The fake server supports only the PostgREST features the app uses (eq/gte/lt/is filters, order, limit/offset, one-level
  embed, insert/update/delete, rpc) plus canned `/functions/v1/ai-insight` and `/functions/v1/receipt-scan` (real grouping code on a canned reading; `FAKE_AI=off`
  mimics "not set up", `FAKE_SCAN=fail` an unreadable receipt, `FAKE_SCAN=chat` a WhatsApp chat over several days). Extend it if you add new query shapes.

## Product decisions (from the user, 2026-11-18)
- The Owner (the user) is the only admin: invite links, roles, removal, categories, close/reopen are Owner-only.
- Invites are links the Owner shares manually. No emails anywhere (no magic link, no confirmation, no invite email).
- No month-end job. Months close only when the Owner clicks Close.
- Reopening must not clear Paid marks.
- Mark-as-paid is allowed for the payer, the receiver and the Owner (confirmed by the user).
- (2026-11-19) Adding several expenses at once: Owner and Members. Reorder/delete categories: Owner only.
  Deleting a used category moves its expenses to one the Owner picks; refused while any is in a closed month.
- (2026-11-19) Activity log (who added/edited/deleted which expense, when, how much, for which date) under
  Settings → Activity, readable by everyone in the household (Viewers too).
- (2026-11-20) Members can add but not edit/delete expenses; they raise change requests. Owner approve = applied
  automatically; reject needs a reason.
- (2026-11-30) Uneven split by % or ₹ per expense; equal stays the default. App starts October 2026 (nothing before).
  "Add another expense" rows start fresh (Groceries, today, signed-in payer). Dashboard: tap-to-filter, daily chart,
  6-month trend, Owner-set category budgets.
- (2026-12-03) Interim settlements: record a payment during the month; it comes off what's still owed.
- (2026-12-01) By person analysis; tap a selection again or anywhere outside the charts to clear it.
- (2026-11-20) AI Insight: anyone in the household, 5/day/household. The user chose **no paid API for now**: the
  function is built but off until the Owner adds the AI secrets + deploys (README "AI features"); until then the card says so.
  Locality is fixed to Velachery, Chennai (`LOCALITY` in insight.ts).
- (2026-12-06) **AI runs on OpenRouter free models, not Claude** (user's choice: free API). AI Insight moved too; it lost live
  web search, so the card says figures are rough estimates. Read a receipt: photo (camera) or up to 4 screenshots → one row per
  category, items in the note, payer = signed-in person (changeable), nothing saved until they tap Save. Images are never stored.
  20 scans/day/household, Owner + Members. Needs `AI_API_KEY` + `AI_MODEL` (image-capable free model) and both functions deployed.
- (2026-12-09) Live on **Groq `qwen/qwen3.8-27b`** for both features (`AI_BASE_URL` = Groq). User feedback fixed: chat screenshots
  got today's date (model wasn't told today; now per-item dates), PDF invoices duplicated lines (dedupe + prompt), descriptions too long.
- (2026-12-07) User found no free image-capable model on OpenRouter, so receipts can use their own provider/model via
  `RECEIPT_AI_API_KEY` / `RECEIPT_AI_MODEL` / `RECEIPT_AI_BASE_URL` (e.g. Gemini AI Studio or Groq) while Insight stays on OpenRouter.

## Status (2026-11-18)
- Verified offline: 55 SQL scenario tests, 45 unit tests, build, and a browser walkthrough on the fake backend
  (link sign-up → join, reused link refused, link creation, mark paid → reopen → edit → re-close with carried mark).

## Status (2026-11-19): live
- Running on a real Supabase project, hosted on Vercel. Vercel auto-deploys every push to `main`
  (GitHub `dinesh013/household-expense-tracker`). Env vars `VITE_SUPABASE_URL` / `VITE_SUPABASE_ANON_KEY` are set in Vercel.
- The migrations are applied to the real project: **never edit `0001`–`0005`** (0005 applied 2026-11-19). `0006` applied 2026-11-19. `0007` + `0008` applied 2026-11-20. `0009` applied 2026-12-01. From `0010` on, the production build applies migrations (once `DATABASE_URL` is set in Vercel; until then, still the SQL Editor). Schema changes go in a new
  migration file, run in the Supabase SQL Editor **before** pushing frontend code that depends on it.
- Vercel Hobby only deploys commits whose author email it can match to `dinesh013`. If a deploy shows
  "Blocked", check the commit email (`git log -1 --format=%ae`) is linked to that GitHub account.
