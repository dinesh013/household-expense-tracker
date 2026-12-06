import { useCallback, useEffect, useRef, useState, type ChangeEvent } from 'react';
import { supabase } from '../lib/supabase';
import { errorText, rpc } from '../lib/api';
import { functionError } from '../lib/functions';
import { useApp } from '../lib/session';
import { MAX_SCAN_IMAGES, SCAN_DAILY_LIMIT, shrinkImage } from '../lib/receipt';
import type { ScanResult } from '../lib/types';
import { Icon } from './ui';

interface Picked { key: number; url: string }
let nextKey = 1;

/** Phones and tablets get a "Take photo" button that opens the camera; desktops just pick files. */
const touch = () => typeof window !== 'undefined' && window.matchMedia?.('(pointer: coarse)').matches;

/**
 * "Read a receipt": a bill photo or order screenshots go to the receipt-scan Edge Function, which suggests
 * expense rows. Nothing is saved here: the rows land in the form below for the person to check and save.
 */
export function ReceiptScanner({ onResult }: { onResult: (r: ScanResult) => void }) {
  const { household } = useApp();
  const hid = household!.id;
  const [images, setImages] = useState<Picked[]>([]);
  const [busy, setBusy] = useState<'preparing' | 'reading' | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  const [used, setUsed] = useState<number | null>(null);
  const camera = useRef<HTMLInputElement>(null);
  const files = useRef<HTMLInputElement>(null);

  const loadUsed = useCallback(() => {
    rpc<number>('receipt_scans_used_today', { p_household: hid }).then(setUsed, () => setUsed(null));
  }, [hid]);
  useEffect(loadUsed, [loadUsed]);

  async function add(e: ChangeEvent<HTMLInputElement>) {
    const chosen = [...(e.target.files ?? [])];
    e.target.value = ''; // picking the same file again still fires change
    if (chosen.length === 0) return;
    setError(null);
    const room = MAX_SCAN_IMAGES - images.length;
    if (chosen.length > room) setError(`Up to ${MAX_SCAN_IMAGES} images per receipt: the first ${Math.max(room, 0)} were added.`);
    setBusy('preparing');
    try {
      const urls = await Promise.all(chosen.slice(0, Math.max(room, 0)).map(shrinkImage));
      setImages((xs) => [...xs, ...urls.map((url) => ({ key: nextKey++, url }))]);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(null);
    }
  }

  async function read() {
    setBusy('reading');
    setError(null);
    try {
      const { data, error: err } = await supabase.functions.invoke<ScanResult>('receipt-scan', {
        body: { household_id: hid, images: images.map((i) => i.url) },
      });
      if (err) {
        const f = await functionError(err, 'Receipt reading');
        if (f.code === 'not_configured') setOff(true);
        else setError(f.message);
      } else if (data) {
        setImages([]);
        onResult(data);
      }
    } catch (e) {
      setError(errorText(e));
    } finally {
      setBusy(null);
      loadUsed();
    }
  }

  const left = used === null ? null : Math.max(0, SCAN_DAILY_LIMIT - used);
  const full = images.length >= MAX_SCAN_IMAGES;

  return (
    <section className="card stack receipt-card" aria-labelledby="receipt-h" aria-busy={busy !== null}>
      <div className="card-head">
        <h2 id="receipt-h"><span aria-hidden="true">🧾 </span>Read a receipt</h2>
        {left !== null && !off && <span className="tiny muted">{left} of {SCAN_DAILY_LIMIT} left today</span>}
      </div>

      {off ? (
        <div className="alert info">Receipt reading isn't switched on yet. The Owner needs to add the AI key (see the README). You can still add expenses below.</div>
      ) : (
        <>
          <p className="small muted">Snap a bill or add screenshots of an order. The AI fills in the expenses below; nothing is saved until you check them and tap Save.</p>

          <input ref={camera} type="file" accept="image/*" capture="environment" hidden onChange={add} />
          <input ref={files} type="file" accept="image/*" multiple hidden onChange={add} />
          <div className="row wrap">
            {touch() && (
              <button type="button" className="btn secondary" disabled={busy !== null || full} onClick={() => camera.current?.click()}>
                <span aria-hidden="true">📷</span> Take photo
              </button>
            )}
            <button type="button" className="btn secondary" disabled={busy !== null || full} onClick={() => files.current?.click()}>
              <span aria-hidden="true">🖼️</span> {images.length ? 'Add another image' : 'Add screenshots'}
            </button>
          </div>

          {images.length > 0 && (
            <ul className="receipt-thumbs" aria-label="Images to read">
              {images.map((im, i) => (
                <li key={im.key}>
                  <img src={im.url} alt={`Receipt image ${i + 1}`} />
                  <button type="button" className="icon-btn sm" onClick={() => setImages((xs) => xs.filter((x) => x.key !== im.key))}
                    aria-label={`Remove image ${i + 1}`} disabled={busy !== null}>{Icon.close}</button>
                </li>
              ))}
            </ul>
          )}

          {error && <div className="alert error" role="alert">{error}</div>}

          {images.length > 0 && (
            <div className="row wrap">
              <button type="button" className="btn" disabled={busy !== null || left === 0} onClick={read}>
                {busy === 'reading' ? 'Reading receipt…' : images.length === 1 ? 'Read receipt' : `Read ${images.length} images`}
              </button>
              {busy === 'reading' && <span className="tiny muted">Free AI models can take up to a minute.</span>}
              {left === 0 && busy === null && <span className="tiny muted">Daily limit reached. Add the expenses by hand, or try tomorrow.</span>}
            </div>
          )}
          {busy === 'preparing' && <p className="tiny muted" role="status">Preparing images…</p>}

          <p className="tiny muted">The images go to a free AI model to be read and aren't stored. Crop out anything private (address, phone, card details) if you'd rather not send it.</p>
        </>
      )}
    </section>
  );
}
