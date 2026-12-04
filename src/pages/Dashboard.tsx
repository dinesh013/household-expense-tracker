import { useEffect, useMemo, useRef, useState, type Ref } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { useApp } from '../lib/session';
import { hasUnknownPeople, payerFilterOptions } from '../lib/members';
import { useMonthData, useSelectedMonth, useStartMonth } from '../lib/useMonth';
import { addMonths, compareMonths, currentMonth, dayLabel, formatPaise, istToday, monthKey, monthLabel, monthRange, toPaise, type YearMonth } from '../lib/format';
import type { Expense, MonthSummary, Payment } from '../lib/types';
import { isSettled } from '../lib/settlement';
import { describeSplit } from '../lib/split';
import { rpc } from '../lib/api';
import { categoryColour, EmptyState, Icon, MonthSwitcher, Spinner, StatusBadge, initials } from '../components/ui';
import { BarChart, CategoryDonut, TransferLine, type Bar, type Slice } from '../components/charts';
import { AiInsightCard } from '../components/AiInsightCard';
import { PersonAnalysis } from '../components/PersonAnalysis';
import { supabase } from '../lib/supabase';

/** What the expense list is narrowed to. Charts and cards set these by tapping. */
interface Filters { person: string; category: string; day: string; q: string }
const NO_FILTERS: Filters = { person: '', category: '', day: '', q: '' };
const toggle = (cur: string, v: string) => (cur === v ? '' : v);

export default function Dashboard() {
  const app = useApp();
  const ym = useSelectedMonth();
  const startMonth = useStartMonth();
  const { summary, expenses, loading, error } = useMonthData(app.household!.id, ym);
  const { members, revalidate } = app;
  const [filters, setFilters] = useState<Filters>(NO_FILTERS);
  const listRef = useRef<HTMLElement>(null);
  const pendingRequests = usePendingRequests(app.isOwner ? app.household!.id : null);

  // Pick up people who joined since the list was loaded: on every visit, and straight away when an
  // expense names someone the list doesn't have yet.
  useEffect(() => { revalidate(); }, [revalidate]);
  useEffect(() => {
    if (hasUnknownPeople(members, expenses)) revalidate();
  }, [members, expenses, revalidate]);
  // A new month starts unfiltered, except the chosen person (so you can follow one person month to month).
  useEffect(() => { setFilters((f) => ({ ...NO_FILTERS, person: f.person })); }, [ym.year, ym.month]);

  // Tapping anywhere except a chart mark, a person card, the By person card or the list clears the selection
  // (the search text stays). Controls that select carry data-keeps-filter.
  const selecting = Boolean(filters.person || filters.category || filters.day);
  useEffect(() => {
    if (!selecting) return;
    const onClick = (e: MouseEvent) => {
      const t = e.target as Element | null;
      if (t?.closest?.('[data-keeps-filter]')) return;
      setFilters((f) => ({ ...NO_FILTERS, q: f.q }));
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [selecting]);

  const set = (patch: Partial<Filters>) => setFilters((f) => ({ ...f, ...patch }));
  const showList = () => listRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });

  const locked = summary?.status === 'closed';
  const newHref = summary && !summary.is_current ? `/expenses/new?date=${lastDayOf(ym)}` : '/expenses/new';

  return (
    <>
      <MonthSwitcher value={ym} basePath="/" min={startMonth} badge={summary && <StatusBadge status={summary.status} isCurrent={summary.is_current} />} />
      {error && <div className="alert error" role="alert">{error}</div>}
      {pendingRequests > 0 && (
        <Link to="/settings/activity" className="alert warn banner-link">
          {pendingRequests === 1 ? '1 change request is' : `${pendingRequests} change requests are`} waiting for you. Review →
        </Link>
      )}
      {loading || !summary ? <Spinner /> : (
        <>
          <SummaryCards summary={summary} person={filters.person} onPerson={(id) => set({ person: toggle(filters.person, id) })} />
          <SettlementCard summary={summary} ymKey={monthKey(ym)} />
          {summary.people.length > 0 && (
            <PersonAnalysis ym={ym} summary={summary} expenses={expenses} person={filters.person} startMonth={startMonth}
              onPerson={(id) => set({ person: toggle(filters.person, id) })} />
          )}
          {expenses.length > 0 && (
            <BreakdownCard expenses={expenses} filters={filters} onCategory={(id) => set({ category: toggle(filters.category, id) })} onShow={showList} />
          )}
          {expenses.length > 0 && <DailyCard ym={ym} expenses={expenses} filters={filters} onDay={(d) => set({ day: toggle(filters.day, d) })} onShow={showList} />}
          <TrendCard ym={ym} total={summary.total_paise} />
          {expenses.length > 0 && <AiInsightCard ym={ym} />}
          <ExpenseList ref={listRef} expenses={expenses} filters={filters} onFilters={set} monthName={monthLabel(ym)}
            isCurrent={summary.is_current} canAdd={app.canWrite && !locked} />
        </>
      )}
      {app.canWrite && !locked && summary && (
        <>
          {/* Room to scroll the last expense clear of the floating button. */}
          <div className="fab-spacer" aria-hidden="true" />
          <Link className="fab" to={newHref}>
            {Icon.plus}<span>Add expense</span>
          </Link>
        </>
      )}
    </>
  );
}

/** How many change requests wait for the Owner (0 for everyone else). */
function usePendingRequests(householdId: string | null) {
  const [n, setN] = useState(0);
  useEffect(() => {
    if (!householdId) return;
    let cancelled = false;
    supabase.from('change_requests').select('id').eq('household_id', householdId).eq('status', 'pending')
      .then(({ data }) => { if (!cancelled) setN(data?.length ?? 0); });
    return () => { cancelled = true; };
  }, [householdId]);
  return n;
}

function lastDayOf(ym: { year: number; month: number }) {
  const today = istToday();
  const last = new Date(Date.UTC(ym.year, ym.month, 0)).toISOString().slice(0, 10);
  return last < today ? last : today;
}

function SummaryCards({ summary, person, onPerson }: { summary: MonthSummary; person: string; onPerson: (id: string) => void }) {
  const people = summary.people;
  const equal = summary.equal_split_paise ?? summary.total_paise;
  const uneven = summary.total_paise - equal;
  return (
    <section className="grid-cards" aria-label="Month summary">
      <div className="card stat wide">
        <div className="stat-label">Total spent</div>
        <div className="big num">{formatPaise(summary.total_paise)}</div>
        <div className="stat-sub">
          {summary.participant_count === 0 ? 'No one to split with yet'
            : uneven > 0
              ? `${formatPaise(equal)} split equally between ${summary.participant_count} · ${formatPaise(uneven)} split unevenly`
              : `Split equally between ${summary.participant_count} ${summary.participant_count === 1 ? 'person' : 'people'}`}
        </div>
      </div>
      {people.map((p) => (
        <button key={p.user_id} type="button" data-keeps-filter className={`card stat stat-btn${person === p.user_id ? ' on' : ''}`} aria-pressed={person === p.user_id}
          aria-label={`${p.display_name}: paid ${formatPaise(p.paid_paise)}, share ${formatPaise(p.share_paise)}. ${person === p.user_id ? 'Showing only what they paid; tap to show everyone' : 'Tap to see only what they paid'}`}
          onClick={() => onPerson(p.user_id)} title={person === p.user_id ? 'Showing what they paid. Tap to show everyone.' : 'Tap to see only what they paid'}>
          <div className="stat-label truncate">{p.display_name}{!p.is_participant && ' (not in split)'}</div>
          <div className="stat-value num">{formatPaise(p.paid_paise)}</div>
          <div className="stat-sub">paid · share {formatPaise(p.share_paise)}</div>
          <div className={`tiny num ${p.balance_paise > 0 ? 'positive' : p.balance_paise < 0 ? 'negative' : 'muted'}`} style={{ marginTop: 4, fontWeight: 600 }}>
            {p.balance_paise > 0 ? `Gets back ${formatPaise(p.balance_paise)}` : p.balance_paise < 0 ? `Owes ${formatPaise(-p.balance_paise)}` : 'All square'}
          </div>
        </button>
      ))}
    </section>
  );
}

function SettlementCard({ summary, ymKey }: { summary: MonthSummary; ymKey: string }) {
  const { nameOf } = useApp();
  const closed = summary.status === 'closed';
  const lines = closed ? summary.payments.filter((p) => p.amount_paise > 0) : summary.transfers;
  const settledCount = closed ? lines.filter((p) => isSettled(p as Payment)).length : 0;
  const href = summary.is_current ? '/settlement' : `/settlement?m=${ymKey}`;
  return (
    <section className="card" aria-labelledby="settle-h">
      <div className="card-head">
        <h2 id="settle-h">{closed ? 'Final settlement' : 'Interim settlement'}</h2>
        {closed
          ? <span className="badge closed">Month closed</span>
          : <span className="badge warn">{summary.is_current ? 'Interim — month in progress' : summary.status === 'reopened' ? 'Interim — reopened' : 'Interim — waiting for Owner to close'}</span>}
      </div>
      {lines.length === 0 ? (
        <p className="muted small">{summary.total_paise === 0 ? 'Nothing to settle yet.' : 'Everyone is square — no payments needed. 🎉'}</p>
      ) : (
        lines.map((t, i) => <TransferLine key={i} from={nameOf(t.from)} to={nameOf(t.to)} paise={t.amount_paise} />)
      )}
      {(summary.interim_payments ?? []).length > 0 && (
        <p className="tiny muted" style={{ margin: '6px 0 0' }}>
          {formatPaise((summary.interim_payments ?? []).reduce((a, p) => a + p.amount_paise, 0))} already paid back this month
          {closed ? ' (counted above)' : '; the amounts above are what is still owed'}.
        </p>
      )}
      <div className="row" style={{ marginTop: 8 }}>
        {closed && lines.length > 0 && <span className="small muted">{settledCount} of {lines.length} settled</span>}
        <span className="spacer" />
        <Link to={href} className="btn ghost sm">Details <span style={{ width: 16, height: 16, display: 'inline-flex' }}>{Icon.right}</span></Link>
      </div>
    </section>
  );
}

/** "Showing … below ↓" with a jump to the list, under a chart that has set a filter. */
function ShowBelow({ text, onShow, onClear }: { text: string; onShow: () => void; onClear: () => void }) {
  return (
    <div className="row wrap filter-note" data-keeps-filter>
      <button type="button" className="btn ghost sm" onClick={onShow}>{text} ↓</button>
      <button type="button" className="btn ghost sm" onClick={onClear}>Show all</button>
    </div>
  );
}

function BreakdownCard({ expenses, filters, onCategory, onShow }: {
  expenses: Expense[]; filters: Filters; onCategory: (id: string) => void; onShow: () => void;
}) {
  const { categories } = useApp();
  // Person and day filters narrow the donut too; the category filter only highlights.
  const rows = expenses.filter((e) => (!filters.person || e.paid_by === filters.person) && (!filters.day || e.expense_date === filters.day));
  const slices = useMemo<Slice[]>(() => {
    const byCat = new Map<string, number>();
    for (const e of rows) byCat.set(e.category_id, (byCat.get(e.category_id) ?? 0) + toPaise(e.amount));
    // Budgets compare against the whole month, so only show them when not narrowed by person/day.
    const whole = !filters.person && !filters.day;
    return categories
      .map((c, i) => ({
        id: c.id, label: c.name, paise: byCat.get(c.id) ?? 0, colour: categoryColour(i),
        budgetPaise: whole && c.monthly_budget ? toPaise(c.monthly_budget) : null,
      }))
      .filter((s) => s.paise > 0 || s.budgetPaise)
      .sort((a, b) => b.paise - a.paise);
  }, [rows, categories, filters.person, filters.day]);
  const sel = slices.find((s) => s.id === filters.category);
  return (
    <section className="card" aria-labelledby="cat-h">
      <div className="card-head">
        <h2 id="cat-h">By category</h2>
        <span className="tiny muted">Tap a category to filter</span>
      </div>
      <CategoryDonut slices={slices} selected={filters.category} onSelect={onCategory} />
      {sel && <ShowBelow text={`Showing ${sel.label} below`} onShow={onShow} onClear={() => onCategory(sel.id)} />}
    </section>
  );
}

function DailyCard({ ym, expenses, filters, onDay, onShow }: {
  ym: YearMonth; expenses: Expense[]; filters: Filters; onDay: (d: string) => void; onShow: () => void;
}) {
  const today = istToday();
  const rows = expenses.filter((e) => (!filters.person || e.paid_by === filters.person) && (!filters.category || e.category_id === filters.category));
  const days = new Date(Date.UTC(ym.year, ym.month, 0)).getUTCDate();
  const byDay = new Map<string, { paise: number; n: number }>();
  for (const e of rows) {
    const d = byDay.get(e.expense_date) ?? { paise: 0, n: 0 };
    byDay.set(e.expense_date, { paise: d.paise + toPaise(e.amount), n: d.n + 1 });
  }
  const bars: Bar[] = Array.from({ length: days }, (_, i) => {
    const date = `${monthKey(ym)}-${String(i + 1).padStart(2, '0')}`;
    return {
      key: date, label: String(i + 1), title: dayLabel(date, today), paise: byDay.get(date)?.paise ?? 0,
      showLabel: i === 0 || (i + 1) % 5 === 0 || i === days - 1, disabled: date > today,
    };
  });
  const elapsed = Math.max(1, bars.filter((b) => !b.disabled).length);
  const total = bars.reduce((a, b) => a + b.paise, 0);
  const top = bars.reduce((a, b) => (b.paise > a.paise ? b : a), bars[0]);
  const sel = filters.day ? { bar: bars.find((b) => b.key === filters.day)!, n: byDay.get(filters.day)?.n ?? 0 } : null;
  // One huge day (rent) would flatten the rest: scale to the next-biggest day and mark that bar as cut off.
  const sorted = bars.map((b) => b.paise).sort((a, b) => b - a);
  const cap = sorted[1] > 0 && sorted[0] > 3 * sorted[1] ? Math.round(sorted[1] * 1.2) : undefined;

  return (
    <section className="card" aria-labelledby="daily-h">
      <div className="card-head">
        <h2 id="daily-h">Daily spending</h2>
        <span className="tiny muted">Tap a day</span>
      </div>
      <p className="small chart-readout" aria-live="polite">
        {sel ? <><strong>{sel.bar.title}</strong> · {formatPaise(sel.bar.paise)} · {sel.n} {sel.n === 1 ? 'expense' : 'expenses'}</>
          : total === 0 ? 'Nothing spent yet.'
          : <>Average <strong className="num">{formatPaise(Math.round(total / elapsed))}</strong> a day · Highest {top.title} <span className="num">{formatPaise(top.paise)}</span></>}
      </p>
      <BarChart bars={bars} selected={filters.day} onSelect={onDay} cap={cap} label={`Spending per day in ${monthLabel(ym)}`} />
      {cap && <p className="tiny muted" style={{ margin: '6px 0 0' }}>The bar for {top.title} ({formatPaise(top.paise)}) is cut off so the other days stay readable.</p>}
      {sel && <ShowBelow text={`Showing ${sel.bar.title} below`} onShow={onShow} onClear={() => onDay(filters.day)} />}
    </section>
  );
}

/** Totals for the 6 months up to the one shown (from the household's start month). Tap a month to open it. */
function TrendCard({ ym, total }: { ym: YearMonth; total: number }) {
  const { household } = useApp();
  const navigate = useNavigate();
  const [rows, setRows] = useState<{ year: number; month: number; total_paise: number }[] | null>(null);
  const hid = household!.id;

  useEffect(() => {
    let cancelled = false;
    const from = monthRange(addMonths(ym, -5)).from;
    rpc<{ year: number; month: number; total_paise: number | string }[]>('month_totals', { p_household: hid, p_from: from, p_to: monthRange(ym).from })
      .then((r) => { if (!cancelled) setRows(r.map((x) => ({ ...x, total_paise: Number(x.total_paise) }))); })
      .catch(() => { if (!cancelled) setRows([]); });
    return () => { cancelled = true; };
  }, [hid, ym, total]); // total: refresh after this month's figures change

  if (!rows || rows.length < 2) return null; // a trend needs at least two months
  const key = monthKey(ym);
  const now = currentMonth();
  const bars: Bar[] = rows.map((r) => {
    const m = { year: r.year, month: r.month };
    return { key: monthKey(m), label: monthLabel(m).slice(0, 3), title: monthLabel(m), paise: r.total_paise, showLabel: true };
  });
  // Completed months with spending (an empty month before you started logging would drag it down).
  const past = bars.filter((b) => b.key !== monthKey(now) && b.paise > 0);
  const avg = past.length ? Math.round(past.reduce((a, b) => a + b.paise, 0) / past.length) : 0;

  return (
    <section className="card" aria-labelledby="trend-h">
      <div className="card-head">
        <h2 id="trend-h">Monthly trend</h2>
        <span className="tiny muted">Tap a month to open it</span>
      </div>
      <p className="small chart-readout">
        {avg > 0 ? <>Average <strong className="num">{formatPaise(avg)}</strong> a month (completed months)</> : 'First full month in progress.'}
      </p>
      <BarChart bars={bars} selected={key} height={100} label="Total spent per month"
        onSelect={(k) => { if (k !== key) navigate(compareMonths(parseKey(k), now) === 0 ? '/' : `/?m=${k}`); }} />
    </section>
  );
}

const parseKey = (k: string): YearMonth => ({ year: Number(k.slice(0, 4)), month: Number(k.slice(5, 7)) });

const ExpenseList = ({ ref, expenses, filters, onFilters, monthName, isCurrent, canAdd }: {
  ref: Ref<HTMLElement>;
  expenses: Expense[]; filters: Filters; onFilters: (f: Partial<Filters>) => void; monthName: string; isCurrent: boolean; canAdd: boolean;
}) => {
  const { categories, members, nameOf } = useApp();
  const { person, category, day, q } = filters;

  const catIndex = useMemo(() => new Map(categories.map((c, i) => [c.id, i])), [categories]);
  const catName = (id: string) => categories.find((c) => c.id === id)?.name ?? 'Other';
  const payers = useMemo(() => payerFilterOptions(members, expenses), [expenses, members]);

  const filtered = expenses.filter((e) =>
    (!person || e.paid_by === person) &&
    (!category || e.category_id === category) &&
    (!day || e.expense_date === day) &&
    (!q.trim() || e.description.toLowerCase().includes(q.trim().toLowerCase())));

  const groups = useMemo(() => {
    const m = new Map<string, Expense[]>();
    for (const e of filtered) m.set(e.expense_date, [...(m.get(e.expense_date) ?? []), e]);
    return [...m.entries()];
  }, [filtered]);

  if (expenses.length === 0) {
    return (
      <section className="card" ref={ref}>
        <EmptyState title={isCurrent ? 'No expenses yet this month' : `No expenses in ${monthName}`}>
          {canAdd && <p className="small">{isCurrent ? 'Add your first one — it takes a few seconds.' : 'Nothing was logged for this month.'}</p>}
        </EmptyState>
      </section>
    );
  }

  const today = istToday();
  const filtering = person || category || day || q.trim();
  return (
    <section aria-labelledby="exp-h" className="stack list-anchor" ref={ref} data-keeps-filter>
      <div className="row"><h2 id="exp-h">Expenses</h2><span className="badge">{filtered.length}</span></div>
      <div className="filters">
        <label className="sr-only" htmlFor="f-q">Search descriptions</label>
        <input id="f-q" className="input search" type="search" placeholder="Search descriptions" value={q} onChange={(e) => onFilters({ q: e.target.value })} />
        <label className="sr-only" htmlFor="f-person">Filter by who paid</label>
        <select id="f-person" className="input" value={person} onChange={(e) => onFilters({ person: e.target.value })}>
          <option value="">Anyone paid</option>
          {payers.map((m) => <option key={m.user_id} value={m.user_id}>Paid by {m.profile?.display_name}</option>)}
        </select>
        <label className="sr-only" htmlFor="f-cat">Filter by category</label>
        <select id="f-cat" className="input" value={category} onChange={(e) => onFilters({ category: e.target.value })}>
          <option value="">All categories</option>
          {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
        </select>
      </div>
      {day && (
        <div className="row wrap">
          <span className="badge accent">Day: {dayLabel(day, today)}</span>
          <button type="button" className="btn ghost sm" onClick={() => onFilters({ day: '' })}>Any day</button>
        </div>
      )}
      {filtered.length === 0 ? (
        <div className="card"><EmptyState icon="🔍" title="No matching expenses">
          {filtering && <button className="btn ghost sm" onClick={() => onFilters(NO_FILTERS)}>Clear filters</button>}
        </EmptyState></div>
      ) : groups.map(([date, rows]) => (
        <div key={date} className="day-group">
          <div className="day-head">
            <span>{dayLabel(date, today)}</span>
            <span className="num">{formatPaise(rows.reduce((a, e) => a + toPaise(e.amount), 0))}</span>
          </div>
          <ul className="expense-list">
            {rows.map((e) => {
              const cName = catName(e.category_id);
              const paidBy = nameOf(e.paid_by);
              const loggedBy = nameOf(e.logged_by);
              return (
                <li key={e.id}>
                  <Link to={`/expenses/${e.id}`} className="expense-row">
                    <span className="cat-dot" style={{ background: categoryColour(catIndex.get(e.category_id) ?? 0) }} aria-hidden="true">{initials(cName)}</span>
                    <div className="expense-main">
                      <div className="expense-title">{e.description}</div>
                      <div className="expense-meta">{cName}</div>
                      <div className="expense-meta wrap">
                        Paid by {paidBy}{loggedBy !== paidBy ? ` · Logged by ${loggedBy}` : ''}
                      </div>
                      {e.split && <div className="expense-meta wrap">Split: {describeSplit(e.split, nameOf)}</div>}
                    </div>
                    <div className="expense-amount num">{formatPaise(toPaise(e.amount))}</div>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
};
