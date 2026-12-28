import type { Config } from '@netlify/functions';
import { defineHandler } from '../lib/http';
import { flushPush, pushStatus } from '../lib/push';

/**
 * GET  /api/push — which phone-push channels the server is set up for
 * POST /api/push — "something just happened": send waiting phone notifications now instead of
 *                  waiting for the next minute. Any signed-in person may ask; it only sends what
 *                  the database already queued, so it cannot be used to message anyone.
 */
export default defineHandler({ name: 'push', methods: ['GET', 'POST'], auth: 'user', rateLimit: { max: 120, windowSec: 300 } }, async ({ req, db }) => {
  if (req.method === 'GET') return pushStatus();
  return { ok: true, ...(await flushPush(db)) };
});

export const config: Config = { path: '/api/push' };
