import type { Config } from '@netlify/functions';
import { flushPush } from '../lib/push';
import { getAdminClient } from '../lib/supabase';

/** Every minute: send the phone push for notifications the database has raised (a safety net — the app also nudges /api/push). */
export default async () => {
  try {
    const summary = await flushPush(getAdminClient());
    if (summary.sent || summary.failed || summary.retry) console.log('[push-flush]', JSON.stringify(summary));
  } catch (err) {
    console.error('[push-flush] failed', err);
  }
  return new Response(null, { status: 204 });
};

export const config: Config = { schedule: '* * * * *' };
