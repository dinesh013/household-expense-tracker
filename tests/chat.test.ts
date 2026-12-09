import { describe, expect, it } from 'vitest';
import { AiError, aiConfig, chatJson, DEFAULT_BASE_URL, httpErrorText, parseJsonObject, type AiConfig } from '../supabase/functions/_shared/chat.ts';

const cfg: AiConfig = { baseUrl: DEFAULT_BASE_URL, apiKey: 'test-key', models: ['some/model:free'] };
const reply = (content: unknown, status = 200, finish = 'stop') =>
  new Response(JSON.stringify({ choices: [{ message: { content }, finish_reason: finish }] }), { status });
const req = { system: 'sys', user: 'hi', maxTokens: 100, title: 'Test' };

describe('AI config', () => {
  it('needs a key and a model; base URL defaults to OpenRouter; models split on commas', () => {
    expect(aiConfig(() => undefined)).toBeNull();
    expect(aiConfig((k) => ({ AI_API_KEY: 'k' } as Record<string, string>)[k])).toBeNull();
    expect(aiConfig((k) => ({ AI_API_KEY: 'k', AI_MODEL: ' a:free , b:free ,', AI_BASE_URL: 'https://x.example/v1/' } as Record<string, string>)[k]))
      .toEqual({ apiKey: 'k', models: ['a:free', 'b:free'], baseUrl: 'https://x.example/v1', appUrl: undefined, names: { key: 'AI_API_KEY', model: 'AI_MODEL' } });
    expect(aiConfig((k) => ({ AI_API_KEY: 'k', AI_MODEL: 'a' } as Record<string, string>)[k])?.baseUrl).toBe(DEFAULT_BASE_URL);
  });

  const env = (vars: Record<string, string>) => (k: string) => vars[k];
  const shared = { AI_API_KEY: 'shared-key', AI_MODEL: 'text:free' };

  it('receipts use the shared settings when no RECEIPT_AI_* secret is set', () => {
    expect(aiConfig(env(shared), 'RECEIPT')).toMatchObject({ apiKey: 'shared-key', models: ['text:free'], baseUrl: DEFAULT_BASE_URL, names: { key: 'AI_API_KEY', model: 'AI_MODEL' } });
  });

  it('a receipt model on the same provider reuses the shared key', () => {
    const c = aiConfig(env({ ...shared, RECEIPT_AI_MODEL: 'vision:free' }), 'RECEIPT');
    expect(c).toMatchObject({ apiKey: 'shared-key', models: ['vision:free'], baseUrl: DEFAULT_BASE_URL, names: { key: 'AI_API_KEY', model: 'RECEIPT_AI_MODEL' } });
    // AI Insight (no prefix) is untouched.
    expect(aiConfig(env({ ...shared, RECEIPT_AI_MODEL: 'vision:free' }))?.models).toEqual(['text:free']);
  });

  it('a different receipt provider needs its own key and model: the shared ones are never sent there', () => {
    const other = { ...shared, RECEIPT_AI_BASE_URL: 'https://other.example/v1/' };
    expect(aiConfig(env(other), 'RECEIPT')).toBeNull();
    expect(aiConfig(env({ ...other, RECEIPT_AI_API_KEY: 'other-key' }), 'RECEIPT')).toBeNull();
    expect(aiConfig(env({ ...other, RECEIPT_AI_MODEL: 'vision' }), 'RECEIPT')).toBeNull();
    expect(aiConfig(env({ ...other, RECEIPT_AI_API_KEY: 'other-key', RECEIPT_AI_MODEL: 'vision' }), 'RECEIPT'))
      .toMatchObject({ apiKey: 'other-key', models: ['vision'], baseUrl: 'https://other.example/v1', names: { key: 'RECEIPT_AI_API_KEY', model: 'RECEIPT_AI_MODEL' } });
    // Receipts can run on their own even with no shared AI_* secrets at all.
    expect(aiConfig(env({ RECEIPT_AI_BASE_URL: 'https://other.example/v1', RECEIPT_AI_API_KEY: 'k', RECEIPT_AI_MODEL: 'v' }), 'RECEIPT')?.apiKey).toBe('k');
    expect(aiConfig(env({ RECEIPT_AI_BASE_URL: 'https://other.example/v1', RECEIPT_AI_API_KEY: 'k', RECEIPT_AI_MODEL: 'v' }))).toBeNull();
  });
});

describe('reading the reply', () => {
  it('finds the JSON object inside fences, prose or think blocks', () => {
    expect(parseJsonObject('```json\n{"a":1}\n```')).toEqual({ a: 1 });
    expect(parseJsonObject('<think>maybe {"no":1}</think>Sure! {"a":{"b":2}} hope that helps')).toEqual({ a: { b: 2 } });
    expect(parseJsonObject('[1,2]')).toBeNull();
    expect(parseJsonObject('no json here')).toBeNull();
    expect(parseJsonObject('{broken')).toBeNull();
  });

  it('turns provider errors into plain English without leaking details', () => {
    expect(httpErrorText(401, 'x')).toMatch(/AI_API_KEY/);
    expect(httpErrorText(429, 'x')).toMatch(/free limit/);
    expect(httpErrorText(404, 'x')).toMatch(/AI_MODEL/);
    expect(httpErrorText(400, 'model foo is not a valid model ID')).toMatch(/AI_MODEL/);
    expect(httpErrorText(503, 'x')).toMatch(/Try again shortly/);
    const names = { key: 'RECEIPT_AI_API_KEY', model: 'RECEIPT_AI_MODEL' };
    expect(httpErrorText(401, 'x', names)).toMatch(/RECEIPT_AI_API_KEY/);
    expect(httpErrorText(404, 'x', names)).toMatch(/RECEIPT_AI_MODEL/);
  });
});

describe('chatJson', () => {
  it('posts an OpenAI-style request with the key, model fallbacks and JSON mode', async () => {
    let url = '';
    let init: RequestInit = {};
    const out = await chatJson({ ...cfg, models: ['a', 'b'], appUrl: 'https://app.example' }, req, async (u, i) => { url = u; init = i; return reply('{"ok":true}'); });
    expect(out).toEqual({ ok: true });
    expect(url).toBe(`${DEFAULT_BASE_URL}/chat/completions`);
    const h = init.headers as Record<string, string>;
    expect([h.Authorization, h['HTTP-Referer'], h['X-Title']]).toEqual(['Bearer test-key', 'https://app.example', 'Test']);
    const body = JSON.parse(String(init.body));
    expect([body.model, body.models, body.response_format, body.messages[0]]).toEqual(['a', ['a', 'b'], { type: 'json_object' }, { role: 'system', content: 'sys' }]);
  });

  it('retries once when the reply is not JSON', async () => {
    const replies = [reply('I cannot do JSON today'), reply([{ type: 'text', text: '{"ok":' }, { type: 'text', text: '1}' }])];
    let n = 0;
    expect(await chatJson(cfg, req, async () => { n++; return replies.shift()!; })).toEqual({ ok: 1 });
    expect(n).toBe(2);
    await expect(chatJson(cfg, req, async () => reply('nope'))).rejects.toThrow(/couldn't be read/);
  });

  it('HTTP errors, 200-with-error bodies and network failures become AiError', async () => {
    await expect(chatJson(cfg, req, async () => new Response('{"error":{"message":"bad key"}}', { status: 401 }))).rejects.toThrow(/AI_API_KEY/);
    await expect(chatJson(cfg, req, async () => new Response('{"error":{"code":429,"message":"rate"}}', { status: 200 }))).rejects.toThrow(/free limit/);
    await expect(chatJson(cfg, req, async () => { throw new TypeError('fetch failed'); })).rejects.toBeInstanceOf(AiError);
    await expect(chatJson(cfg, req, async () => reply('{"half":', 200, 'length'))).rejects.toThrow(/cut short/);
  });
});
