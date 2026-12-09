// One small client for any OpenAI-compatible chat API (OpenRouter by default), shared by the AI Edge Functions,
// the unit tests and the offline fake server. No runtime dependencies: plain fetch.
//
// Secrets (Supabase → Edge Functions → Secrets):
//   AI_API_KEY   the provider key (OpenRouter: openrouter.ai → Keys). Required.
//   AI_MODEL     model id, e.g. a free one ending in ":free". Several, comma-separated, = fallbacks in order. Required.
//                Receipt reading needs a model that accepts images.
//   AI_BASE_URL  optional, default https://openrouter.ai/api/v1 (any OpenAI-compatible /chat/completions API works).
//   APP_URL      optional, sent as HTTP-Referer so the provider shows which app made the call.
//
// Receipt reading can use its own provider/model (e.g. a free vision model elsewhere while AI Insight stays on
// OpenRouter): RECEIPT_AI_API_KEY, RECEIPT_AI_MODEL, RECEIPT_AI_BASE_URL. Each one unset falls back to the AI_* value,
// except that a different provider (RECEIPT_AI_BASE_URL) never gets the shared key or model: it needs its own.

export const DEFAULT_BASE_URL = 'https://openrouter.ai/api/v1';

/** Secret names to point the Owner at when the key or model is wrong. */
export interface SecretNames { key: string; model: string }
const SHARED_NAMES: SecretNames = { key: 'AI_API_KEY', model: 'AI_MODEL' };

export interface AiConfig { baseUrl: string; apiKey: string; models: string[]; appUrl?: string; names?: SecretNames }

/**
 * Reads the secrets; null when the Owner hasn't set them up yet. With a prefix (e.g. 'RECEIPT'), the prefixed
 * secrets win and the shared AI_* ones fill the gaps, but only for the same provider: the shared key is never
 * sent to a different base URL.
 */
export function aiConfig(get: (key: string) => string | undefined, prefix?: string): AiConfig | null {
  const val = (k: string) => get(k)?.trim() || undefined;
  const url = (v: string | undefined) => (v || DEFAULT_BASE_URL).replace(/\/+$/, '');
  const list = (v: string | undefined) => (v ?? '').split(',').map((m) => m.trim()).filter(Boolean);
  const p = prefix ? `${prefix}_` : '';

  const sharedUrl = url(val('AI_BASE_URL'));
  const ownUrl = p ? val(`${p}AI_BASE_URL`) : undefined;
  const baseUrl = ownUrl ? url(ownUrl) : sharedUrl;
  const sameProvider = baseUrl === sharedUrl;

  const ownKey = p ? val(`${p}AI_API_KEY`) : undefined;
  const ownModels = p ? list(val(`${p}AI_MODEL`)) : [];
  const apiKey = ownKey ?? (sameProvider ? val('AI_API_KEY') : undefined);
  const models = ownModels.length ? ownModels : sameProvider ? list(val('AI_MODEL')) : [];
  if (!apiKey || models.length === 0) return null;
  return {
    baseUrl, apiKey, models, appUrl: val('APP_URL'),
    names: { key: ownKey ? `${p}AI_API_KEY` : SHARED_NAMES.key, model: ownModels.length ? `${p}AI_MODEL` : SHARED_NAMES.model },
  };
}

/** A failure whose message is safe to show to the person who asked. */
export class AiError extends Error {}

export type Part = { type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } };

export interface ChatRequest {
  system: string;
  user: string | Part[];
  maxTokens: number;
  /** Shown in the provider's dashboard (OpenRouter X-Title). */
  title: string;
}

type Fetch = (url: string, init: RequestInit) => Promise<Response>;

/** Plain-English message for an HTTP error from the provider. Details go to the function log only. */
export function httpErrorText(status: number, detail: string, names: SecretNames = SHARED_NAMES): string {
  if (status === 401 || status === 403) return `The AI key was rejected. The Owner needs to check the ${names.key} secret.`;
  if (status === 402) return 'The AI account has run out of free credit. Try again tomorrow, or the Owner can check the account.';
  if (status === 429) return "The free AI is busy or today's free limit is used up. Try again in a while.";
  if (status === 404 || (status === 400 && /model/i.test(detail))) {
    return `The AI model isn't available any more. The Owner needs to pick another one in the ${names.model} secret.`;
  }
  if (status === 413) return 'The images are too large. Try fewer or smaller screenshots.';
  if (status >= 500) return 'The AI service had a problem. Try again shortly.';
  return 'The AI service refused the request. Try again.';
}

/**
 * The JSON object in a model reply. Free models often wrap it in ```json fences, prose or <think> blocks,
 * so this takes the outermost {...}. Returns null if there isn't a valid object.
 */
export function parseJsonObject(text: string): Record<string, unknown> | null {
  const s = text.replace(/<think>[\s\S]*?<\/think>/gi, '');
  const start = s.indexOf('{');
  const end = s.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(s.slice(start, end + 1));
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/** The text of the first choice, from a string or a list of text parts. */
function replyText(body: unknown): { text: string; finish: string } {
  const choice = (body as { choices?: { message?: { content?: unknown }; finish_reason?: unknown }[] })?.choices?.[0];
  const c = choice?.message?.content;
  const text = typeof c === 'string' ? c
    : Array.isArray(c) ? c.map((p) => (p && typeof p === 'object' && typeof (p as { text?: unknown }).text === 'string' ? (p as { text: string }).text : '')).join('')
    : '';
  return { text, finish: String(choice?.finish_reason ?? '') };
}

/**
 * Asks for a JSON object and returns it parsed. One retry when the reply isn't valid JSON
 * (common with small free models). Throws AiError with a friendly message on any failure.
 * 55s per attempt keeps two attempts inside the Edge Function time limit.
 */
export async function chatJson(cfg: AiConfig, req: ChatRequest, fetchImpl: Fetch = fetch, timeoutMs = 55_000): Promise<Record<string, unknown>> {
  const headers: Record<string, string> = {
    Authorization: `Bearer ${cfg.apiKey}`,
    'Content-Type': 'application/json',
    'X-Title': req.title,
  };
  if (cfg.appUrl) headers['HTTP-Referer'] = cfg.appUrl;
  const body = {
    model: cfg.models[0],
    // OpenRouter tries these in order when one is down or rate-limited.
    ...(cfg.models.length > 1 ? { models: cfg.models } : {}),
    messages: [{ role: 'system', content: req.system }, { role: 'user', content: req.user }],
    max_tokens: req.maxTokens,
    temperature: 0.2,
    response_format: { type: 'json_object' },
  };

  for (let attempt = 1; attempt <= 2; attempt++) {
    let res: Response;
    try {
      res = await fetchImpl(`${cfg.baseUrl}/chat/completions`, {
        method: 'POST', headers, body: JSON.stringify(body), signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (e) {
      console.error('ai: request failed', e instanceof Error ? e.message : e);
      throw new AiError("Couldn't reach the AI service. Try again.");
    }
    const raw = await res.text();
    let json: unknown = null;
    try { json = JSON.parse(raw); } catch { /* not JSON */ }
    // OpenRouter can also answer 200 with { error } when the upstream model failed.
    const err = (json as { error?: { code?: unknown; message?: unknown } } | null)?.error;
    if (!res.ok || err) {
      const status = !res.ok ? res.status : Number(err?.code) || 502;
      const detail = String(err?.message ?? raw).slice(0, 300);
      console.error(`ai: HTTP ${status}`, detail);
      throw new AiError(httpErrorText(status, detail, cfg.names));
    }
    const { text, finish } = replyText(json);
    const parsed = parseJsonObject(text);
    if (parsed) return parsed;
    console.error(`ai: reply was not JSON (attempt ${attempt}, finish ${finish})`, text.slice(0, 200));
    if (finish === 'length') throw new AiError('The AI reply was cut short. Try again, or with fewer images.');
  }
  throw new AiError("The AI's answer couldn't be read. Try again.");
}
