import { formatPaise } from '../lib/format';
import { Avatar, Icon } from './ui';

export interface Slice {
  /** Category id: what a tap filters by. */
  id: string;
  label: string;
  paise: number;
  colour: string;
  /** Monthly budget in paise, if the Owner set one. */
  budgetPaise?: number | null;
}

/** How a budget is going: used share and a text label (never colour alone). */
export function budgetState(spent: number, budget: number): { pct: number; level: 'ok' | 'near' | 'over'; label: string } {
  const pct = budget > 0 ? spent / budget : 0;
  if (spent > budget) return { pct, level: 'over', label: `Over by ${formatPaise(spent - budget)}` };
  if (pct >= 0.8) return { pct, level: 'near', label: `${Math.round(pct * 100)}% used` };
  return { pct, level: 'ok', label: `${formatPaise(budget - spent)} left` };
}

/**
 * Donut of category spend with a legend that carries the numbers. Tapping a slice or a legend row
 * selects that category (tap again to clear); budgets show as a progress bar under the row.
 */
export function CategoryDonut({ slices, selected, onSelect }: { slices: Slice[]; selected?: string; onSelect?: (id: string) => void }) {
  const total = slices.reduce((a, s) => a + s.paise, 0);
  const r = 52;
  const c = 2 * Math.PI * r;
  const drawn = slices.filter((s) => s.paise > 0);
  const gap = drawn.length > 1 ? 2 : 0;
  const sel = selected ? slices.find((s) => s.id === selected) : undefined;
  let offset = 0;
  return (
    <div className="chart">
      <svg viewBox="0 0 140 140" width="140" height="140" aria-hidden="true">
        <circle cx="70" cy="70" r={r} fill="none" stroke="var(--surface-2)" strokeWidth="18" />
        {total > 0 && drawn.map((s) => {
          const len = (s.paise / total) * c;
          const el = (
            <circle key={s.id} cx="70" cy="70" r={r} fill="none" stroke={s.colour} strokeWidth={s.id === selected ? 22 : 18}
              strokeDasharray={`${Math.max(len - gap, 0.5)} ${c}`} strokeDashoffset={-offset}
              opacity={selected && s.id !== selected ? 0.3 : 1}
              transform="rotate(-90 70 70)" style={{ cursor: onSelect ? 'pointer' : undefined }} data-keeps-filter
              onClick={onSelect && (() => onSelect(s.id))} />
          );
          offset += len;
          return el;
        })}
        <text x="70" y="66" textAnchor="middle" fontSize="11" fill="var(--muted)">{sel ? sel.label.slice(0, 16) : 'Total'}</text>
        <text x="70" y="84" textAnchor="middle" fontSize="13" fontWeight="700" fill="var(--text)">
          {formatPaise(sel ? sel.paise : total).replace(/\.00$/, '')}
        </text>
      </svg>
      <ul className="legend">
        {slices.map((s) => {
          const b = s.budgetPaise ? budgetState(s.paise, s.budgetPaise) : null;
          const body = (
            <>
              <span className="legend-line">
                <span className="swatch" style={{ background: s.colour }} aria-hidden="true" />
                <span className="lname">{s.label}</span>
                <span className="num lamount">{formatPaise(s.paise)}</span>
                <span className="tiny muted num lpct">{total ? Math.round((s.paise / total) * 100) : 0}%</span>
              </span>
              {b && (
                <span className="budget">
                  <span className="budget-track" aria-hidden="true">
                    <span className={`budget-fill ${b.level}`} style={{ width: `${Math.min(100, b.pct * 100)}%` }} />
                  </span>
                  <span className={`tiny budget-text ${b.level}`}>
                    {b.level === 'over' ? '⚠ ' : ''}{b.label} · budget {formatPaise(s.budgetPaise!)}
                  </span>
                </span>
              )}
            </>
          );
          return (
            <li key={s.id} className={selected && s.id !== selected ? 'dim' : ''}>
              {onSelect ? (
                <button type="button" className="legend-btn" data-keeps-filter aria-pressed={s.id === selected} onClick={() => onSelect(s.id)}
                  aria-label={`${s.label}: ${formatPaise(s.paise)}${b ? `, ${b.label}` : ''}. ${s.id === selected ? 'Showing only this category; tap to show all' : 'Tap to show only this category'}`}>
                  {body}
                </button>
              ) : body}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

export interface Bar {
  key: string;
  /** Short axis label ("1", "Oct"). Shown only where `showLabel` is set. */
  label: string;
  /** Full label for the readout and screen readers ("Tue, 18 Nov"). */
  title: string;
  paise: number;
  showLabel?: boolean;
  disabled?: boolean;
}

/**
 * One-series bar chart (single hue, no legend). Each bar is a button: tap to select it.
 * Bars start at a shared baseline; the tallest fills the plot.
 */
export function BarChart({ bars, selected, onSelect, label, height = 120, cap }: {
  bars: Bar[]; selected?: string; onSelect: (key: string) => void; label: string; height?: number;
  /** Scale top. Bars above it are drawn full height with a cut-off mark (their value is in the readout). */
  cap?: number;
}) {
  const max = cap ?? Math.max(1, ...bars.map((b) => b.paise));
  return (
    <div className="bars" role="group" aria-label={label}>
      <div className="bars-plot" style={{ height }}>
        {bars.map((b) => (
          <button key={b.key} type="button" data-keeps-filter className={`bar${b.key === selected ? ' on' : ''}${selected && b.key !== selected ? ' dim' : ''}${b.paise > max ? ' clipped' : ''}`}
            disabled={b.disabled} aria-pressed={b.key === selected} title={`${b.title}: ${formatPaise(b.paise)}`}
            aria-label={`${b.title}: ${formatPaise(b.paise)}`} onClick={() => onSelect(b.key)}>
            <span className="bar-fill" style={{ height: b.paise > 0 ? `max(3px, ${Math.min(1, b.paise / max) * 100}%)` : 0 }} />
          </button>
        ))}
      </div>
      <div className="bars-axis" aria-hidden="true">
        {bars.map((b) => <span key={b.key}>{b.showLabel ? b.label : ''}</span>)}
      </div>
    </div>
  );
}

export function TransferLine({ from, to, paise, children, verb = 'pays' }: { from: string; to: string; paise: number; children?: React.ReactNode; verb?: string }) {
  return (
    <div className="settle-line">
      <Avatar name={from} />
      <div className="grow" style={{ flex: 1, minWidth: 0 }}>
        <div><strong>{from}</strong> {verb} <strong>{to}</strong></div>
        {children}
      </div>
      <span className="settle-arrow" style={{ width: 18, height: 18, display: 'inline-flex' }} aria-hidden="true">{Icon.arrow}</span>
      <strong className="num">{formatPaise(paise)}</strong>
    </div>
  );
}
