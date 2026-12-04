import { useState, type FormEvent } from 'react';
import { errorText, rpc } from '../lib/api';
import { activePayers, useApp } from '../lib/session';
import { formatPaise, istToday, monthRange, parseAmount, shortDate, type YearMonth } from '../lib/format';
import type { MonthSummary } from '../lib/types';
import { TransferLine } from './charts';
import { useToast } from './ui';

export interface PaymentPrefill { from: string; to: string; amountPaise: number }

/** Can the signed-in person record a payment between these two? (payer, receiver or Owner; never a Viewer) */
export function useCanRecord() {
  const { profile, isOwner, canWrite } = useApp();
  return (from: string, to: string) => canWrite && (isOwner || profile?.id === from || profile?.id === to);
}

/**
 * Payments made during the month (interim settlements), and the form to record one.
 * Each one moves money off what is still owed, so "who pays whom" shrinks as people pay.
 */
export function InterimPaymentsCard({ summary, ym, prefill, onPrefillDone, onChanged }: {
  summary: MonthSummary; ym: YearMonth; prefill: PaymentPrefill | null; onPrefillDone: () => void; onChanged: () => Promise<void>;
}) {
  const { nameOf, profile, isOwner, canWrite } = useApp();
  const toast = useToast();
  const [open, setOpen] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const closed = summary.status === 'closed';
  const list = summary.interim_payments ?? [];
  const total = list.reduce((a, p) => a + p.amount_paise, 0);
  const showForm = !closed && canWrite && (open || prefill !== null);

  async function remove(id: string) {
    if (!confirm('Remove this payment? What is owed goes back up by this amount.')) return;
    setBusyId(id);
    setError(null);
    try {
      await rpc('delete_interim_payment', { p_id: id });
      toast('Payment removed');
      await onChanged();
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusyId(null);
    }
  }

  if (list.length === 0 && !showForm && (closed || !canWrite)) return null;

  return (
    <section className="card stack" aria-labelledby="ip-h" id="interim-payments">
      <div className="card-head">
        <h2 id="ip-h">Paid during the month</h2>
        {list.length > 0 && <span className="small muted num">{formatPaise(total)}</span>}
      </div>
      {list.length === 0 ? (
        <p className="small muted">Paid someone back before the month ends? Record it here and it comes off what's still owed.</p>
      ) : (
        list.map((p) => (
          <TransferLine key={p.id} from={nameOf(p.from)} to={nameOf(p.to)} paise={p.amount_paise} verb="paid">
            <div className="row wrap small">
              <span className="badge accent">Paid {shortDate(p.paid_on)}</span>
              {p.note && <span className="tiny muted">“{p.note}”</span>}
              <span className="tiny muted">recorded by {nameOf(p.recorded_by)}</span>
              {!closed && (isOwner || p.recorded_by === profile?.id) && (
                <button type="button" className="btn ghost sm" disabled={busyId === p.id} onClick={() => remove(p.id)}>Remove</button>
              )}
            </div>
          </TransferLine>
        ))
      )}
      {error && <div className="alert error" role="alert">{error}</div>}
      {closed && list.length > 0 && <p className="tiny muted">Counted in the final settlement above.</p>}
      {showForm ? (
        <RecordPaymentForm key={prefill ? `${prefill.from}-${prefill.to}-${prefill.amountPaise}` : 'blank'} summary={summary} ym={ym} prefill={prefill}
          onDone={async () => { setOpen(false); onPrefillDone(); await onChanged(); }}
          onCancel={() => { setOpen(false); onPrefillDone(); }} />
      ) : !closed && canWrite && (
        <div><button type="button" className="btn secondary" onClick={() => setOpen(true)}>Record a payment</button></div>
      )}
    </section>
  );
}

function RecordPaymentForm({ summary, ym, prefill, onDone, onCancel }: {
  summary: MonthSummary; ym: YearMonth; prefill: PaymentPrefill | null; onDone: () => Promise<void>; onCancel: () => void;
}) {
  const { household, members, profile, nameOf } = useApp();
  const toast = useToast();
  const canRecord = useCanRecord();
  const today = istToday();
  const { from: monthStart, to: nextMonth } = monthRange(ym);
  const lastDay = new Date(Date.parse(nextMonth) - 86_400_000).toISOString().slice(0, 10);
  const defaultDate = lastDay < today ? lastDay : today;

  // Everyone who can owe or be owed this month: people in the month's figures plus current Owners/Members.
  const ids = [...new Set([...summary.people.map((p) => p.user_id), ...activePayers(members).map((m) => m.user_id)])];
  const owesMe = summary.transfers.find((t) => t.from === profile?.id);
  const start = prefill ?? (owesMe ? { from: owesMe.from, to: owesMe.to, amountPaise: owesMe.amount_paise } : null);

  const [from, setFrom] = useState(start?.from ?? profile?.id ?? ids[0] ?? '');
  const [to, setTo] = useState(start?.to ?? ids.find((i) => i !== (start?.from ?? profile?.id)) ?? '');
  const [amount, setAmount] = useState(start ? (start.amountPaise / 100).toFixed(2) : '');
  const [date, setDate] = useState(defaultDate);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const stillOwed = summary.transfers.filter((t) => t.from === from && t.to === to).reduce((a, t) => a + t.amount_paise, 0);
  const a = parseAmount(amount);
  const over = a.ok && stillOwed > 0 && Math.round(Number(a.value) * 100) > stillOwed;

  async function submit(e: FormEvent) {
    e.preventDefault();
    setError(null);
    if (!from || !to || from === to) return setError('Choose two different people.');
    if (!canRecord(from, to)) return setError('You can only record payments you made or received. The Owner can record any.');
    if (!a.ok) return setError(a.error);
    if (date < monthStart || date > today) return setError('Pick a date between the start of that month and today.');
    setBusy(true);
    try {
      await rpc('record_interim_payment', {
        p_household: household!.id, p_year: ym.year, p_month: ym.month, p_from: from, p_to: to,
        p_amount: a.value, p_paid_on: date, p_note: note.trim() || null,
      });
      toast('Payment recorded');
      await onDone();
    } catch (err) {
      setError(errorText(err));
      setBusy(false);
    }
  }

  return (
    <form className="stack cr-compose" onSubmit={submit} noValidate aria-label="Record a payment">
      <div className="form-grid two">
        <div className="field">
          <label htmlFor="ip-from">Who paid</label>
          <select id="ip-from" className="input" value={from} onChange={(e) => setFrom(e.target.value)}>
            {ids.map((id) => <option key={id} value={id}>{nameOf(id)}{id === profile?.id ? ' (you)' : ''}</option>)}
          </select>
        </div>
        <div className="field">
          <label htmlFor="ip-to">Paid to</label>
          <select id="ip-to" className="input" value={to} onChange={(e) => setTo(e.target.value)}>
            {ids.map((id) => <option key={id} value={id}>{nameOf(id)}{id === profile?.id ? ' (you)' : ''}</option>)}
          </select>
        </div>
      </div>
      <div className="form-grid two">
        <div className="field">
          <label htmlFor="ip-amount">Amount</label>
          <div className="amount-input compact">
            <span aria-hidden="true">₹</span>
            <input id="ip-amount" className="input num" inputMode="decimal" autoComplete="off" placeholder="0.00" value={amount} onChange={(e) => setAmount(e.target.value)} />
          </div>
          {stillOwed > 0 && <span className="tiny muted">Still owed: {formatPaise(stillOwed)}{' '}
            <button type="button" className="link-btn" onClick={() => setAmount((stillOwed / 100).toFixed(2))}>Pay it all</button></span>}
        </div>
        <div className="field">
          <label htmlFor="ip-date">Paid on</label>
          <input id="ip-date" type="date" className="input" min={monthStart} max={today < lastDay ? today : lastDay} value={date} onChange={(e) => setDate(e.target.value)} />
        </div>
      </div>
      <div className="field">
        <label htmlFor="ip-note">Note <span className="muted">(optional)</span></label>
        <input id="ip-note" className="input" maxLength={200} placeholder="e.g. UPI" value={note} onChange={(e) => setNote(e.target.value)} />
      </div>
      {over && <div className="alert warn">That's more than is owed ({formatPaise(stillOwed)}). The extra will show as owed back the other way.</div>}
      {error && <div className="alert error" role="alert">{error}</div>}
      <div className="row wrap">
        <button className="btn" disabled={busy}>{busy ? 'Saving…' : 'Record payment'}</button>
        <button type="button" className="btn ghost" disabled={busy} onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}
