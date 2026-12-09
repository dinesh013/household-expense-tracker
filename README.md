# Household Expense Tracker

A mobile-first web app for a small household (usually 2 people) to log shared expenses and see,
at any time, who owes whom. Once a calendar month (Asia/Kolkata) has ended, the Owner closes it: the
final settlement is frozen and the month's expenses are locked.

- **Frontend:** React 19 + TypeScript + Vite (static site, no server of its own)
- **Backend:** Supabase: Auth (email + password), Postgres with Row Level Security, and RPC functions
- **Money:** Indian Rupees, formatted `₹1,25,000.00`; all settlement maths runs in integer paise

## Screens

| Screen | What it does |
| --- | --- |
| **Dashboard** (`/`) | Month selector, total spent, each person's paid/share/balance, interim (or final) settlement, category donut with **budget bars**, **daily spending** bars, a **6-month trend**, **AI Insight** (optional, see below), and an expense list grouped by day with search and person/category filters. **By person**: everyone's paid vs share, or one person's month (paid, share, balance, share by category, what they logged, and their share over 6 months). **Interactive:** tap a category, a day or a person to filter the list; tap it again, or anywhere outside the charts, to clear; tap a month in a trend to open it. Floating **Add expense** button. The Owner sees a banner when change requests are waiting. |
| **Add expenses** | **Read a receipt** (optional, see AI features): snap a bill or add order screenshots and the AI fills in the rows for you to check. One expense, or several in one save (**Add another expense**, up to 20). Every row starts fresh: Groceries, today, paid by you. Each row can be split **Equally** (default), **By %** or **By ₹**. Blank extra rows are skipped; if any row is invalid nothing is saved. Owner and Members. |
| **Expense** (`/expenses/:id`) | Amount, description, category, date, paid by, optional note. Shows **Logged by** and **Paid by** separately, plus the edit history. **Only the Owner edits or deletes.** Members see it read-only with **Request a change** (correct the fields + reason) and **Request deletion**; the Owner approves or rejects right there. Read-only for Viewers and closed months. |
| **Settlement** (`/settlement`) | Who pays whom, **Record a payment** made during the month (interim settlement: it comes off what's still owed), a per-person breakdown, **Mark as paid** (with date) on the final settlement, and Owner-only **Close** / **Reopen**. |
| **Settings** | **Access** (create/share invite links, set roles, remove, pending links), **Categories** (Owner adds, renames, reorders and deletes, and sets optional **monthly budgets**), **Activity** (change requests waiting for the Owner and recent decisions, then the audit log: who added, edited or deleted which expense and when, with the amount and date; filter by person and type; everyone in the household can see it), **Profile** (name, household name, sign out, leave). |

## Set up Supabase (one time)

1. Create a project at supabase.com. Pick the Mumbai region (`ap-south-1`) for Indian users.
2. Run the migrations **in order** in the SQL Editor, or use `supabase db push` with the Supabase CLI:
   ```
   supabase/migrations/20261118000001_schema.sql
   supabase/migrations/20261118000002_helpers_triggers.sql
   supabase/migrations/20261118000003_settlement_rpc.sql
   supabase/migrations/20261118000004_rls.sql
   supabase/migrations/20261119000005_category_order_delete.sql
   supabase/migrations/20261119000006_activity_log.sql
   supabase/migrations/20261120000007_change_requests.sql
   supabase/migrations/20261120000008_ai_insights.sql
   supabase/migrations/20261130000009_split_start_budgets.sql
   supabase/migrations/20261203000010_interim_payments.sql
   ```
3. **Authentication → Sign In / Providers → Email:** keep Email enabled and switch **"Confirm email" off**. The app
   doesn't use email at all (no magic links, no confirmations), so with confirmation on, new people couldn't
   finish signing up.
4. **Authentication → URL Configuration:** set **Site URL** to where the app is hosted (e.g. `http://localhost:5174`
   in dev). Invite links are built from the address you open the app at, so share links from the deployed URL.
5. Sign up in the app yourself first and create the household. That makes you the Owner.

## Run the app

```bash
cp .env.example .env    # then fill in VITE_SUPABASE_URL and VITE_SUPABASE_ANON_KEY (Project Settings → API)
npm install
npm run dev             # http://localhost:5174
```

Only the **anon / publishable** key goes in `.env`. It is meant to be public, and RLS protects the data.
**Never** put the `service_role` / secret key in the frontend or commit `.env`.

### Try it offline (no Supabase account needed)

`tests/fake-supabase.mjs` is a dev-only stand-in. It runs the **real migrations** in an in-process Postgres
(PGlite) with RLS enforced, and answers the auth and REST calls the app makes. It also seeds a household
with two months of data.

```bash
npm run fake-supabase   # terminal 1: 127.0.0.1:54329
npm run dev:fake        # terminal 2: http://localhost:5174
```

Seed accounts: `arun@` (Owner), `priya@` (Member), `vik@` (Viewer) and `newbie@` (not in a household yet), all
`@example.com`. The server prints a ready-to-use invite link on start-up. The shared password is `SEED_PASSWORD` in that file. Data resets on restart. Tokens are
unsigned, so never expose this server. The AI features answer with canned samples (no API calls); run the server
with `FAKE_AI=off` to see the "not switched on" state, or `FAKE_SCAN=fail` for a receipt the AI can't read.

## Tests

```bash
npm test              # unit tests: ₹ formatting, amount parsing, validation, IST month maths,
                      # change requests, AI Insight + receipt logic (with a fake AI client, no API calls)
npm run test:sql      # 56 scenario tests against the real migrations: RLS, roles, validation,
                      # settlement maths, close/lock/reopen, kept Paid marks, invite links, activity log,
                      # Members add-only + change requests, AI Insight and receipt-scan daily limits,
                      # uneven splits (exact paise), start month, budgets, month totals, interim payments
                      # + 6 automatic-migration tests (Drizzle: fresh, hand-made, partial, new, failing)
npm run typecheck     # the app and the Edge Functions
npm run build
```

## Deploy

`npm run build` produces a static site in `dist/`. Host it on Vercel, Netlify, Cloudflare Pages or S3 +
CloudFront. Set the two `VITE_` variables in the host's environment settings, and add an **SPA fallback**
(serve `index.html` for unknown paths) so deep links like `/settlement?m=2026-10` work. Then add the
deployed URL to Supabase's Site URL.

### Automatic migrations (one-time setup)

Production deploys on Vercel run `npm run migrate && npm run build`. `scripts/migrate.mjs` (Drizzle migrator)
applies any new SQL migration in `supabase/migrations/` **before** the new site goes live, so you no longer run
them in the SQL Editor.

1. Supabase → **Connect** → copy the **Session pooler** connection string (works over IPv4; the direct
   `db.…supabase.co` host is IPv6-only). Put your database password in place of `[YOUR-PASSWORD]`
   (Project Settings → Database lets you reset it if you don't know it).
2. Vercel → your project → **Settings → Environment Variables** → add `DATABASE_URL` with that value, for
   **Production** only. It is a server-only secret: never prefix it with `VITE_`, never put it in `.env` or Git.
3. Redeploy. The build log shows `migrate: existing database detected, marked as applied: …` the first time
   (migrations you already ran by hand are recognised by what they created and are not re-run), then
   `applied N migration(s)` or `database is up to date`.

- All pending migrations run in **one transaction**. If one fails, the build fails and the old site stays live.
- Preview deploys never touch the database. Without `DATABASE_URL`, migrations are skipped with a warning.
- **New schema change:** `npm run migration:new -- add_something` creates the file and registers it in the
  Drizzle journal (`supabase/migrations/meta/_journal.json`). Never edit a migration that has been deployed.

## How the settlement works

**Uneven splits.** An expense can be split **By %** or **By ₹** between chosen Owners/Members instead of equally.
The database checks the shares add up (100%, or the exact amount) and stores each person's exact share in paise
(percentages use largest-remainder rounding, so no paisa is lost). Each person's share for the month = their equal
share of the equally-split expenses (rule below) + their exact shares of the split ones. Changing an expense's
amount re-spreads a % split; a ₹ split must then be corrected. Members' change requests don't cover the split:
they mention it in the reason and the Owner edits it.

**Interim settlements.** Someone can pay back part or all of what they owe before the month is closed. The payer,
the receiver or the Owner records it (Settlement → Record a payment); it moves that amount off what's still owed, and
the final settlement at close is worked out after it. Whoever recorded it, or the Owner, can remove it until the
month is closed.

**How many people?** There's no fixed limit: the settlement works for any number of Owners/Members and needs at most
(people − 1) payments. The screens are designed for a household of about 2–8.

**Start month.** The household's records start in **October 2026**. Earlier months are hidden, can't get
expenses and can't be closed. (New households start in the month they are created.)

Calculated in Postgres (`compute_settlement`), so every user sees the same result:

1. **Participants** are Owner and Member accounts active at any point in that month. Viewers are excluded.
2. **Total** is the sum of the month's expenses, in paise.
3. **Fair share** is Total ÷ participants. Leftover paise after integer division go 1 paisa each to the
   earliest-joined participants, so shares always add up to the exact total.
4. **Balance** is what a person paid minus their fair share. Positive means they get money back.
5. **Payments:** the largest debtor pays the largest creditor, repeated until everyone is settled. This uses
   at most *people − 1* payments, and exactly one for two people.

**Month end:** nothing happens automatically. After a month ends it shows "Waiting for Owner to close". When the
Owner closes it, the settlement is frozen, its payment rows are created, and the database rejects edits to that
month. The Owner can **reopen** a month to fix something and **close** it again to recalculate. **Paid marks are
kept**: on re-close each mark is matched to the same payer → receiver pair with the amount actually paid. If the
new figure differs, the app shows what is still to pay or what should be returned.

## AI features (optional, free API)

Two features use an AI model through **OpenRouter's free models**. Both stay off until the Owner sets them up; until
then they say *"isn't switched on yet"* and everything else works as normal.

- **✨ AI Insight** (dashboard): the category you overspend on most this month, 2–3 short tips, and a light-hearted
  line comparing you with a typical Velachery (Chennai) household. Free models have no web search, so the local
  figures are the model's rough estimates, and the card says so.
  - Anyone in the household, up to **5 a day per household** (IST). The latest insight for the month is shown to everyone.
  - Sends only category totals (this month and the last 3), the month, and how many people share them. No names or notes.
- **🧾 Read a receipt** (Add expense): take a photo of a bill (phones open the camera) or add up to 4 screenshots of
  one order. The AI reads the products and prices; the app groups them into **one row per category** (items listed
  in each row's note), shares delivery fees and discounts across the rows so they add up to what was paid, and
  warns if that doesn't match the total on the receipt. The rows land in the form, paid by whoever is adding,
  dated from the receipt. **Nothing is saved until the person checks the rows and taps Save**, so they can
  change the payer, split, category or amounts first.
  - Works on invoices (PDF screenshots), order screenshots, payment screenshots and **chat screenshots** (e.g. a WhatsApp
    group where people post what they paid). Chats get one row per category **and day**, each dated from the chat's
    "Today" / "Yesterday" / date headers (the AI is told today's date in India).
  - A line read twice (overlapping screenshots, an invoice's tax table) counts once, with a note saying so. Reading the
    same receipt again doesn't add its rows twice. Descriptions stay short (up to three product names); the full
    item list is in the note.
  - Owners and Members only, up to **20 scans a day per household**. Failed scans don't count.
  - Images are shrunk in the browser (about 1600px JPEG), sent to the AI once, and **never stored**. Only a usage
    record (who, when, how many items) is kept, for the daily limit.

Both Edge Functions (`supabase/functions/ai-insight`, `supabase/functions/receipt-scan`) call any OpenAI-compatible
chat API through `supabase/functions/_shared/chat.ts`, OpenRouter by default, so switching provider later is just a
change of secrets.

To switch them on:

1. Make sure the latest migrations are applied (production deploys do this automatically; `0011` adds the scan limit).
2. Create a free account at <https://openrouter.ai>, then **Keys → Create key**. You can give the key a credit
   limit of 0 so it can only ever use free models.
3. Pick a free model that **accepts images** (receipt reading needs it): <https://openrouter.ai/models>, filter
   *Prices: Free* and *Input modalities: Image*, and copy its id (it ends in `:free`). Free models come and go,
   so check it is still listed when you set it up. You can give two or three ids, comma-separated: OpenRouter
   tries the next one when the first is busy.
4. Supabase Dashboard → **Edge Functions → Secrets**, add:
   - `AI_API_KEY`: the OpenRouter key.
   - `AI_MODEL`: the model id(s) from step 3.
   - Optional: `APP_URL` (your Vercel URL, shown in OpenRouter's activity page) and `ALLOWED_ORIGIN` (the same
     URL, to accept calls only from the app).
5. Deploy both functions from the project folder (needs the Supabase CLI login once):
   ```bash
   npx supabase login
   npx supabase functions deploy ai-insight --project-ref <your-project-ref>
   npx supabase functions deploy receipt-scan --project-ref <your-project-ref>
   ```
   The project ref is the `xxxx` in `https://xxxx.supabase.co`. Never put the API key in `.env`, Vercel or the frontend.

**No free model on OpenRouter that reads images?** Receipt reading can use its own provider and model while AI
Insight stays on the OpenRouter free text model. Add any of these secrets; each one you leave out falls back to the
`AI_*` value above:

- `RECEIPT_AI_MODEL`: a model that reads images (comma-separated fallbacks, like `AI_MODEL`).
- `RECEIPT_AI_BASE_URL`: another OpenAI-compatible service, for example Google AI Studio
  (`https://generativelanguage.googleapis.com/v1beta/openai`) or Groq (`https://api.groq.com/openai/v1`).
- `RECEIPT_AI_API_KEY`: that service's key.

When `RECEIPT_AI_BASE_URL` points at a different service, `RECEIPT_AI_API_KEY` and `RECEIPT_AI_MODEL` are both
required: the OpenRouter key and model are never sent there. Redeploy `receipt-scan` after changing secrets if the new
values don't take effect. Check that service's own free-tier limits and data policy (some free tiers may use what you
send to improve their models).

To list OpenRouter's free models that accept images today:

```bash
curl -s https://openrouter.ai/api/v1/models | python3 -c "import json,sys; [print(m['id']) for m in json.load(sys.stdin)['data'] if m.get('pricing',{}).get('prompt')=='0' and 'image' in m.get('architecture',{}).get('input_modalities',[])]"
```

**Free-tier limits and privacy (check OpenRouter's current terms):** free models have a small daily request cap per
OpenRouter account (about 50 a day without credit at the time of writing), shared by both features. When it runs
out, the app says the free AI is busy and you add expenses by hand. Some free models are served by providers that
may log or train on what you send; if OpenRouter refuses free models with a data-policy error, its **Privacy**
settings control this. Receipts can show an address, phone number or card digits: crop them out if that matters.

## Security

- RLS is enabled on **every** table. Members read only their household's data. Expense writes need the Owner
  or Member role.
- **Members add, never edit or delete.** Editing and deleting expenses is Owner-only in RLS, so a Member's direct
  API call changes nothing. Members raise a change request instead; only the Owner can approve (which applies it,
  through the same validation and closed-month lock) or reject it (with a reason).
- **AI features** run with the caller's own login, so they read only data RLS allows. The API key lives only in
  Supabase's Edge Function secrets. A household member could save an insight text of their own via the RPC; it is
  always shown with their name. Receipt scans only suggest rows: saving them is a normal expense insert with all the
  usual checks. Receipt images are never stored, the function accepts only 1–4 JPEG/PNG/WebP data URLs of limited
  size, and the prompt treats text in the image as data, not instructions.
- **Owner-only (admin) actions:** create/cancel invite links, change roles, remove people, add/rename/reorder/delete categories,
  edit/delete expenses, approve/reject change requests,
  rename the household, and close/reopen months. Each goes through a `security definer` RPC or an RLS policy
  that checks the caller is the Owner, so the database itself enforces it, not just the UI.
- Invite links carry a 64-hex-character random token. They work **once**, expire after **7 days**, and can be
  cancelled. Only the Owner can read tokens. Anyone holding a valid link can join with the role it grants, so
  share links privately.
- Writes are restricted to specific columns: clients cannot set `logged_by`, `household_id` on update, or any
  settlement data.
- Validation happens in both places. The client gives instant feedback, and the database re-checks with
  constraints and triggers: amount > 0 and ≤ ₹1 crore, description required, no future dates, category must
  belong to the household, payer must be an active Owner/Member, and closed months are locked.
- Internal functions (`compute_settlement`, `close_month_internal`, `expense_snapshot`) are not callable by clients.
- The activity log (`expense_history`) is written only by a database trigger. Clients can read their household's
  log but can't insert, change or delete entries, so it can't be edited after the fact.

## Design decisions and assumptions

- **One household per person.** Each account belongs to one household at a time, which keeps every screen
  simple. A Member can leave and then join another household. The Owner can't leave.
- **Invites are links you share yourself.** No emails are sent. The person opens the link, creates an account
  (or signs in) and taps **Join**. They can also paste the link on the welcome screen.
- **Marking a payment as paid** can be done by the payer, the receiver or the Owner.
- **Deleting a category** moves its expenses to a category the Owner picks (each move shows in that expense's edit
  history). It is refused while any of those expenses is in a closed month, so a final settlement never changes; reopen
  the month first or rename the category instead. The last category can't be deleted.
- **Activity log** lives under Settings and is visible to every member, Viewers included, so the household can see
  who logged what. It records adds, edits and deletes of expenses. Each entry keeps a snapshot of the expense at that
  moment (amount, date, category, payer, note), so a deleted expense still shows what was removed.
- **Role changes apply to open months.** Promoting a Viewer to Member includes them in the current month's
  split. Closed months keep their frozen snapshot.
- **Removed members** are soft-removed. They lose access straight away but stay in the split for months they
  were active in, and their past expenses remain.
- **Expense dates can't be in the future.** Expenses backdated to before anyone joined are split among the
  household's founding Owner/Members (those who joined in its first month). People who join later are never
  added to earlier months.
- **No password reset.** It would need email. If someone forgets their password, reset it from the Supabase
  dashboard (Authentication → Users).
- **Out of scope** (as requested): unequal splits, multiple currencies, receipt scanning, bank integrations,
  and payment processing.
