import { formatPaise } from '../lib/format';
import { evenShares, splitProgress, type SplitDraft, type SplitMode } from '../lib/split';

const MODES: { mode: SplitMode; label: string }[] = [
  { mode: 'equal', label: 'Equally' },
  { mode: 'percent', label: 'By %' },
  { mode: 'amount', label: 'By ₹' },
];

const show = (h: number, mode: SplitMode) => (mode === 'percent' ? `${(h / 100).toFixed(h % 100 ? 2 : 0)}%` : formatPaise(h));

/**
 * How an expense is shared. "Equally" keeps the usual rule (everyone in that month's split);
 * "By %" / "By ₹" sets each person's share. Starts evenly when switched on.
 */
export function SplitEditor({ id, draft, onChange, people, amountText, disabled, error }: {
  id: string;
  draft: SplitDraft;
  onChange: (d: SplitDraft) => void;
  people: { id: string; name: string }[];
  amountText: string;
  disabled?: boolean;
  error?: string;
}) {
  const pick = (mode: SplitMode) => {
    if (mode === draft.mode) return;
    onChange(mode === 'equal' ? { mode, shares: {} } : { mode, shares: evenShares(mode, people.map((p) => p.id), amountText) });
  };
  const { assigned, target, valid } = splitProgress(draft, amountText);
  const left = target === null ? null : target - assigned;

  return (
    <fieldset id={id} className="split" disabled={disabled} aria-describedby={error ? `${id}-err` : undefined}>
      <legend>Split</legend>
      <div className="segmented sm" role="radiogroup" aria-label="How to split">
        {MODES.map((m) => (
          <button key={m.mode} type="button" role="radio" aria-checked={draft.mode === m.mode}
            className={draft.mode === m.mode ? 'on' : ''} onClick={() => pick(m.mode)}>{m.label}</button>
        ))}
      </div>

      {draft.mode === 'equal' ? (
        <p className="tiny muted">Shared equally by everyone in this month's split.</p>
      ) : (
        <>
          <ul className="split-list">
            {people.map((p) => (
              <li key={p.id}>
                <label htmlFor={`${id}-${p.id}`} className="grow truncate">{p.name}</label>
                <span className="split-input">
                  {draft.mode === 'amount' && <span aria-hidden="true">₹</span>}
                  <input id={`${id}-${p.id}`} className="input num" inputMode="decimal" autoComplete="off" placeholder="0"
                    value={draft.shares[p.id] ?? ''}
                    onChange={(e) => onChange({ ...draft, shares: { ...draft.shares, [p.id]: e.target.value } })} />
                  {draft.mode === 'percent' && <span aria-hidden="true">%</span>}
                </span>
              </li>
            ))}
          </ul>
          <div className="row small" aria-live="polite">
            {!valid ? <span className="negative">Use numbers with up to 2 decimals.</span>
              : left === null ? <span className="muted">Enter the amount to check the split.</span>
              : left === 0 ? <span className="positive">✓ Adds up to {show(target!, draft.mode)}</span>
              : left > 0 ? <span className="warn-text">{show(left, draft.mode)} left to assign</span>
              : <span className="negative">{show(-left, draft.mode)} too much</span>}
            <span className="spacer" />
            <button type="button" className="btn ghost sm" onClick={() => onChange({ ...draft, shares: evenShares(draft.mode as 'percent' | 'amount', people.map((p) => p.id), amountText) })}>
              Split evenly
            </button>
          </div>
        </>
      )}
      {error && <span id={`${id}-err`} className="field-error">{error}</span>}
    </fieldset>
  );
}
