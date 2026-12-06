import { FunctionsFetchError, FunctionsHttpError, FunctionsRelayError } from '@supabase/supabase-js';
import { errorText } from './api';

/**
 * Why an Edge Function said no, from its JSON body ({ code, message }).
 * code "not_configured" means the AI key isn't set up (or the function was never deployed).
 */
export async function functionError(err: unknown, feature: string): Promise<{ code: string; message: string }> {
  if (err instanceof FunctionsHttpError) {
    const res = err.context as Response;
    // 404: the function was never deployed. Same as "not switched on".
    if (res.status === 404) return { code: 'not_configured', message: '' };
    try {
      const body = await res.json();
      if (body && typeof body.message === 'string') return { code: String(body.code ?? ''), message: body.message };
    } catch { /* fall through */ }
    return { code: '', message: `${feature} failed. Try again in a minute.` };
  }
  if (err instanceof FunctionsFetchError || err instanceof FunctionsRelayError) {
    return { code: '', message: `Couldn't reach ${feature}. Check your connection, or ask the Owner whether it has been set up.` };
  }
  return { code: '', message: errorText(err) };
}
