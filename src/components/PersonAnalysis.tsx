import { useEffect, useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useApp } from '../lib/session';
import { rpc } from '../lib/api';
import { addMonths, compareMonths, currentMonth, formatPaise, monthKey, monthLabel, type YearMonth } from '../lib/format';
import { personBreakdown } from '../lib/personStats';
import type { Expense, MonthSummary } from '../lib/types';
import { BarChart, type Bar } from './charts';
import { categoryColour } from './ui';

/**
 * "By person": everyone's paid vs share side by side, or one person's month in detail
 * (share by category, what they paid and logged, and their last 6 months).
 * Picking a person here is the same filter as tapping their card above.
 */
export function PersonAnalysis({ ym, summary, expenses, person, onPerson, startMonth }: {
  ym: YearMonth; summary: MonthSummary; expenses: Expense[]; person: string; onPerson: (id: string) => void; startMonth: YearMonth | null;
}) {
  const people = summary.people;
  const selected = people.find((p) => p.user_id === person);
  return (
    <section className="card stack" aria-labelledby="person-h" data-keeps-filter>
      <div className="card-head">
        <h2 id="person-h">By person</h2>
        <span className="tiny muted">{selected ? 'Tap the name again to compare everyone' : 'Tap a name for details'}</span>
      </div>
      <div className="chips" role="group" aria-label="Choose a person">
        {people.map((p) => (
          <button key={p.user_id} type="button" className={`chip${p.user_id === person ? ' on' : ''}`} aria-pressed={p.user_id === person}
            onClick={() => onPerson(p.user_id)}>{p.display_name}</button>
        ))}
      </div>
      {selected ? (
        <PersonDetail ym={ym} summary={summary} expenses={expenses} userId={selected.user_id} startMonth={startMonth} />
      ) : (
        <Compare summary={summary} onPerson={onPerson} />
      )}
    </section>
  );
}

/** Paid vs share for everyone, on one scale. */
function Compare({ summary, onPerson }: { summary: MonthSummary; onPerson: (id: string) => void }) {
  const max = Math.max(1, ...summary.people.flatMap((p) => [p.paid_paise, p.share_paise]));
  const w = (v: number) => `${(v / max) * 100}%`;
  return (
    <>
      <div className="row tiny muted" aria-hidden="true">
        <span className="key paid" /> Paid <span className="key share" style={{ marginLeft: 12 }} /> Share (what they owe for)
      </div>
      <ul className="compare">
        {summary.people.map((p) => (
          <li key={p.user_id}>
            <button type="button" className="compare-btn" onClick={() => onPerson(p.user_id)}
              aria-label={`${p.display_name}: paid ${formatPaise(p.paid_paise)}, share ${formatPaise(p.share_paise)}. Show details`}>
              <span className="compare-name">{p.display_name}</span>
              <span className="compare-bars">
                <span className="hbar"><span className="hbar-fill paid" style={{ width: w(p.paid_paise) }} /></span>
                <span className="tiny num">{formatPaise(p.paid_paise)}</span>
                <span className="hbar"><span className="hbar-fill share" style={{ width: w(p.share_paise) }} /></span>
                <span className="tiny num">{formatPaise(p.share_paise)}</span>
              </span>
            </button>
          </li>
        ))}
      </ul>
    </>
  );
}

function PersonDetail({ ym, summary, expenses, userId, startMonth }: {
  ym: YearMonth; summary: MonthSummary; expenses: Expense[]; userId: string; startMonth: YearMonth | null;
}) {
  const { categories } = useApp();
  const p = summary.people.find((x) => x.user_id === userId)!;
  const b = useMemo(() => personBreakdown(expenses, summary, userId), [expenses, summary, userId]);
  const catIndex = new Map(categories.map((c, i) => [c.id, i]));
  const catName = (id: string) => categories.find((c) => c.id === id)?.name ?? 'Other';
  const maxShare = Math.max(1, ...b.byCategory.map((l) => l.sharePaise));

  return (
    <div className="stack">
      <div className="person-stats">
        <div><div className="stat-label">Paid</div><div className="stat-value num">{formatPaise(p.paid_paise)}</div><div className="tiny muted">{b.paidCount} {b.paidCount === 1 ? 'expense' : 'expenses'}</div></div>
        <div><div className="stat-label">Share</div><div className="stat-value num">{formatPaise(p.share_paise)}</div><div className="tiny muted">what they owe for</div></div>
        <div>
          <div className="stat-label">Balance</div>
          <div className={`stat-value num ${p.balance_paise > 0 ? 'positive' : p.balance_paise < 0 ? 'negative' : ''}`}>{formatPaise(Math.abs(p.balance_paise))}</div>
          <div className="tiny muted">{p.balance_paise > 0 ? 'gets back' : p.balance_paise < 0 ? 'owes' : 'all square'}</div>
        </div>
      </div>
      <p className="small muted" style={{ margin: 0 }}>
        Logged {b.loggedCount} {b.loggedCount === 1 ? 'expense' : 'expenses'}
        {b.biggest && <> · Biggest payment: {b.biggest.description} <span className="num">{formatPaise(Math.round(Number(b.biggest.amount) * 100))}</span></>}
      </p>

      {b.byCategory.length > 0 && (
        <table className="person-table">
          <caption className="sr-only">{p.display_name}'s share and payments by category</caption>
          <thead><tr><th scope="col">Category</th><th scope="col">Share</th><th scope="col">Paid</th></tr></thead>
          <tbody>
            {b.byCategory.map((l) => (
              <tr key={l.categoryId}>
                <th scope="row">
                  <span className="row" style={{ gap: 8, flexWrap: 'nowrap' }}>
                    <span className="swatch" style={{ background: categoryColour(catIndex.get(l.categoryId) ?? 0) }} aria-hidden="true" />
                    <span className="truncate">{catName(l.categoryId)}</span>
                  </span>
                  <span className="hbar thin" aria-hidden="true"><span className="hbar-fill share" style={{ width: `${(l.sharePaise / maxShare) * 100}%` }} /></span>
                </th>
                <td className="num">{formatPaise(l.sharePaise)}</td>
                <td className="num muted">{l.paidPaise ? formatPaise(l.paidPaise) : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}

      <PersonTrend ym={ym} summary={summary} userId={userId} name={p.display_name} startMonth={startMonth} />
    </div>
  );
}

/** The person's share over the last 6 months (from the start month). Tap a month to open it. */
function PersonTrend({ ym, summary, userId, name, startMonth }: {
  ym: YearMonth; summary: MonthSummary; userId: string; name: string; startMonth: YearMonth | null;
}) {
  const { household } = useApp();
  const navigate = useNavigate();
  const [months, setMonths] = useState<{ ym: YearMonth; summary: MonthSummary }[] | null>(null);
  const hid = household!.id;

  useEffect(() => {
    let cancelled = false;
    const list: YearMonth[] = [];
    for (let i = 5; i >= 1; i--) {
      const m = addMonths(ym, -i);
      if (!startMonth || compareMonths(m, startMonth) >= 0) list.push(m);
    }
    Promise.all(list.map((m) => rpc<MonthSummary>('get_month_summary', { p_household: hid, p_year: m.year, p_month: m.month })
      .then((s) => ({ ym: m, summary: s }))))
      .then((rows) => { if (!cancelled) setMonths([...rows, { ym, summary }]); })
      .catch(() => { if (!cancelled) setMonths([{ ym, summary }]); });
    return () => { cancelled = true; };
  }, [hid, ym, summary, startMonth]);

  if (!months || months.length < 2) return null;
  const now = currentMonth();
  const shareOf = (s: MonthSummary) => s.people.find((x) => x.user_id === userId)?.share_paise ?? 0;
  const bars: Bar[] = months.map((m) => ({
    key: monthKey(m.ym), label: monthLabel(m.ym).slice(0, 3), title: monthLabel(m.ym), paise: shareOf(m.summary), showLabel: true,
  }));
  const done = bars.filter((b) => b.key !== monthKey(now) && b.paise > 0);
  const avg = done.length ? Math.round(done.reduce((a, b) => a + b.paise, 0) / done.length) : 0;
  return (
    <div>
      <h3 className="small" style={{ margin: '4px 0' }}>{name}'s share by month</h3>
      <p className="small chart-readout">{avg > 0 ? <>Average <strong className="num">{formatPaise(avg)}</strong> a month (completed months)</> : 'No completed months yet.'}</p>
      <BarChart bars={bars} selected={monthKey(ym)} height={90} label={`${name}'s share per month`}
        onSelect={(k) => { if (k !== monthKey(ym)) navigate(k === monthKey(now) ? '/' : `/?m=${k}`); }} />
    </div>
  );
}
