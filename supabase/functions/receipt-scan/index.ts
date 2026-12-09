// Supabase Edge Function: POST { household_id, images: [data URL, ...] } -> ScanResult (suggested expense rows).
// Runs with the caller's own login (their JWT), so RLS decides which categories it sees.
// Nothing is saved here except a usage record: the person reviews the rows and saves them as normal expenses.
// The images are sent to the AI once and never stored.
// Needs an image-capable model: RECEIPT_AI_* secrets if set, else the shared AI_API_KEY / AI_MODEL (see _shared/chat.ts).
import { createClient } from '@supabase/supabase-js';
import { AiError, aiConfig, chatJson } from '../_shared/chat.ts';
import { checkImages, scanReceipt, ScanError } from './receipt.ts';

const CORS = {
  // Bearer-token auth (no cookies), so any origin is safe; set ALLOWED_ORIGIN to lock it to the app's URL.
  'Access-Control-Allow-Origin': Deno.env.get('ALLOWED_ORIGIN') ?? '*',
  'Access-Control-Allow-Headers': 'authorization, x-client-info, apikey, content-type',
  'Access-Control-Allow-Methods': 'POST, OPTIONS',
};
const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { ...CORS, 'Content-Type': 'application/json' } });
const fail = (status: number, code: string, message: string) => json(status, { code, message });

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req) => {
  if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
  if (req.method !== 'POST') return fail(405, 'method', 'Use POST.');

  const ai = aiConfig((k) => Deno.env.get(k), 'RECEIPT');
  if (!ai) return fail(503, 'not_configured', "Receipt reading isn't switched on yet. The Owner needs to add the AI key.");

  const auth = req.headers.get('Authorization');
  if (!auth?.startsWith('Bearer ')) return fail(401, 'auth', 'Please sign in again.');

  let householdId: string;
  let images: string[];
  try {
    const b = await req.json();
    householdId = String(b.household_id ?? '');
    if (!UUID.test(householdId)) throw new ScanError('Invalid request.');
    images = checkImages(b.images);
  } catch (e) {
    return fail(400, 'bad_request', e instanceof ScanError ? e.message : 'Invalid request.');
  }

  const db = createClient(Deno.env.get('SUPABASE_URL')!, Deno.env.get('SUPABASE_ANON_KEY')!, {
    global: { headers: { Authorization: auth } },
    auth: { persistSession: false },
  });

  // Reserve one of today's scans first, so a failed or slow call can't be used to bypass the limit.
  const claim = await db.rpc('claim_receipt_scan', { p_household: householdId });
  if (claim.error) {
    const limit = /receipt scans/.test(claim.error.message);
    return fail(limit ? 429 : 403, limit ? 'limit' : 'forbidden', limit ? claim.error.message : 'Only the Owner and Members can add expenses.');
  }
  const scanId = claim.data as string;

  try {
    const cats = await db.from('categories').select('id, name').eq('household_id', householdId).order('sort_order');
    if (cats.error) throw new Error(`load failed: ${cats.error.message}`);
    const result = await scanReceipt(
      (system, user) => chatJson(ai, { system, user, maxTokens: 4000, title: 'Household receipt scan' }),
      images, cats.data,
    );
    await db.rpc('complete_receipt_scan', { p_id: scanId, p_item_count: result.item_count, p_error: null });
    return json(200, result);
  } catch (err) {
    console.error('receipt-scan failed', err instanceof Error ? err.message : err);
    const message = err instanceof ScanError || err instanceof AiError ? err.message : 'Something went wrong while reading the receipt.';
    await db.rpc('complete_receipt_scan', { p_id: scanId, p_item_count: null, p_error: message });
    return fail(502, 'failed', message);
  }
});
