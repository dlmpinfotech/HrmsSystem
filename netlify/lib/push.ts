import type { SupabaseClient } from '@supabase/supabase-js';
import { createPrivateKey, createSign } from 'node:crypto';
import { connect } from 'node:http2';
import { renderNotification, type NotificationParams } from '../../shared/appNotifications';
import en from '../../src/i18n/locales/en.json';
import ta from '../../src/i18n/locales/ta.json';

/**
 * Phone push for the in-app notifications (app_notifications, migration 0019).
 *
 *   Android → Firebase Cloud Messaging (HTTP v1)   needs FCM_SERVICE_ACCOUNT_JSON
 *   iPhone  → Apple Push Notification service      needs APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY, APNS_BUNDLE_ID
 *
 * With neither set, notifications still appear in the app's bell; push is simply skipped.
 * Each notification is claimed before sending, so overlapping runs never send one twice.
 */
const DICTS = { en, ta } as unknown as { en: Record<string, unknown>; ta: Record<string, unknown> };
const FRESH_MS = 6 * 3_600_000; // never push something that is hours old (e.g. after an outage)
const STUCK_MS = 5 * 60_000;
const MAX_ATTEMPTS = 3;

export interface PushStatus {
  android: boolean;
  ios: boolean;
}

interface Fcm {
  project_id: string;
  client_email: string;
  private_key: string;
}

function fcmAccount(): Fcm | null {
  const raw = process.env.FCM_SERVICE_ACCOUNT_JSON;
  if (!raw) return null;
  try {
    const json = JSON.parse(raw.trim().startsWith('{') ? raw : Buffer.from(raw, 'base64').toString('utf8')) as Partial<Fcm>;
    return json.project_id && json.client_email && json.private_key ? (json as Fcm) : null;
  } catch {
    return null;
  }
}

const apnsKey = () => (process.env.APNS_PRIVATE_KEY ?? '').replace(/\\n/g, '\n').trim();
const apnsReady = () => Boolean(process.env.APNS_KEY_ID && process.env.APNS_TEAM_ID && process.env.APNS_BUNDLE_ID && apnsKey());

export const pushStatus = (): PushStatus => ({ android: Boolean(fcmAccount()), ios: apnsReady() });

const b64u = (v: string | Buffer) => Buffer.from(v).toString('base64url');

// ── Android: Firebase Cloud Messaging ───────────────────────────────
let fcmToken: { value: string; exp: number } | null = null;

async function fcmAccessToken(acct: Fcm): Promise<string> {
  if (fcmToken && fcmToken.exp > Date.now() + 60_000) return fcmToken.value;
  const now = Math.floor(Date.now() / 1000);
  const claim = b64u(JSON.stringify({ iss: acct.client_email, scope: 'https://www.googleapis.com/auth/firebase.messaging', aud: 'https://oauth2.googleapis.com/token', iat: now, exp: now + 3600 }));
  const head = b64u(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
  const signature = createSign('RSA-SHA256').update(`${head}.${claim}`).sign(acct.private_key.replace(/\\n/g, '\n'));
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer', assertion: `${head}.${claim}.${b64u(signature)}` }),
  });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; expires_in?: number };
  if (!res.ok || !json.access_token) throw new Error(`fcm_auth_${res.status}`);
  fcmToken = { value: json.access_token, exp: Date.now() + (json.expires_in ?? 3000) * 1000 };
  return json.access_token;
}

type SendResult = 'sent' | 'dead' | 'failed';
interface Message {
  title: string;
  body: string;
  link: string | null;
  badge: number;
  id: string;
}

async function sendFcm(acct: Fcm, token: string, m: Message): Promise<SendResult> {
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${acct.project_id}/messages:send`, {
    method: 'POST',
    headers: { Authorization: `Bearer ${await fcmAccessToken(acct)}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: m.title, body: m.body },
        data: { link: m.link ?? '', id: m.id },
        android: { priority: 'HIGH', collapse_key: m.id, notification: { channel_id: 'default', notification_count: m.badge, tag: m.id } },
      },
    }),
  });
  if (res.ok) return 'sent';
  const text = await res.text();
  // UNREGISTERED / INVALID_ARGUMENT for the token: the app was uninstalled or the token rotated.
  return res.status === 404 || /UNREGISTERED|registration-token-not-registered/.test(text) || (res.status === 400 && /registration token/i.test(text)) ? 'dead' : 'failed';
}

// ── iPhone: Apple Push Notification service ─────────────────────────
let apnsJwt: { value: string; at: number } | null = null;

function apnsAuth(): string {
  if (apnsJwt && Date.now() - apnsJwt.at < 40 * 60_000) return apnsJwt.value;
  const head = b64u(JSON.stringify({ alg: 'ES256', kid: process.env.APNS_KEY_ID }));
  const claim = b64u(JSON.stringify({ iss: process.env.APNS_TEAM_ID, iat: Math.floor(Date.now() / 1000) }));
  const sig = createSign('SHA256').update(`${head}.${claim}`).sign({ key: createPrivateKey(apnsKey()), dsaEncoding: 'ieee-p1363' });
  apnsJwt = { value: `${head}.${claim}.${b64u(sig)}`, at: Date.now() };
  return apnsJwt.value;
}

function sendApns(tokens: { token: string; m: Message }[]): Promise<SendResult[]> {
  const host = process.env.APNS_PRODUCTION === 'false' ? 'https://api.sandbox.push.apple.com' : 'https://api.push.apple.com';
  const client = connect(host);
  const jwt = apnsAuth();
  const one = ({ token, m }: { token: string; m: Message }) =>
    new Promise<SendResult>((resolve) => {
      const req = client.request({
        ':method': 'POST',
        ':path': `/3/device/${token}`,
        authorization: `bearer ${jwt}`,
        'apns-topic': process.env.APNS_BUNDLE_ID,
        'apns-push-type': 'alert',
        'apns-priority': '10',
        'apns-collapse-id': m.id.slice(0, 64),
      });
      let status = 0;
      let text = '';
      req.on('response', (h) => (status = Number(h[':status'])));
      req.on('data', (c) => (text += c));
      req.on('end', () => resolve(status === 200 ? 'sent' : status === 410 || /Unregistered/.test(text) ? 'dead' : 'failed'));
      req.on('error', () => resolve('failed'));
      req.setTimeout(10_000, () => {
        req.close();
        resolve('failed');
      });
      req.end(JSON.stringify({ aps: { alert: { title: m.title, body: m.body }, sound: 'default', badge: m.badge }, link: m.link ?? '' }));
    });
  client.on('error', () => undefined);
  return Promise.all(tokens.map(one)).finally(() => client.close());
}

// ── The queue ───────────────────────────────────────────────────────
interface Row {
  id: string;
  user_id: string;
  kind: string;
  params: NotificationParams;
  link: string | null;
  created_at: string;
  push_attempts: number;
}

/**
 * Sends every notification that is waiting. Safe to call from anywhere, any number of times.
 * Returns counts for the scheduled-function log.
 */
export async function flushPush(db: SupabaseClient, limit = 100): Promise<{ sent: number; skipped: number; failed: number; retry: number }> {
  const out = { sent: 0, skipped: 0, failed: 0, retry: 0 };

  // A run that died half-way leaves rows 'sending': give them back (or give up on them).
  const stuck = new Date(Date.now() - STUCK_MS).toISOString();
  await db.from('app_notifications').update({ push_status: 'pending' }).eq('push_status', 'sending').lt('push_claimed_at', stuck).lt('push_attempts', MAX_ATTEMPTS);
  await db.from('app_notifications').update({ push_status: 'failed' }).eq('push_status', 'sending').lt('push_claimed_at', stuck).gte('push_attempts', MAX_ATTEMPTS);

  const { data: waiting } = await db.from('app_notifications').select('id, push_attempts').eq('push_status', 'pending').order('created_at').limit(limit);
  if (!waiting?.length) return out;

  // Claim them: only rows still 'pending' come back, so a parallel run gets the others.
  const claimedAt = new Date().toISOString();
  const attempts = new Map(waiting.map((w) => [w.id, w.push_attempts as number]));
  const { data: claimed } = await db
    .from('app_notifications')
    .update({ push_status: 'sending', push_claimed_at: claimedAt })
    .in('id', waiting.map((w) => w.id))
    .eq('push_status', 'pending')
    .select('id, user_id, kind, params, link, created_at, push_attempts');
  const rows = (claimed ?? []) as Row[];
  if (!rows.length) return out;

  const finish = async (ids: string[], status: 'sent' | 'skipped' | 'failed' | 'pending') => {
    if (!ids.length) return;
    await db
      .from('app_notifications')
      .update({ push_status: status, push_claimed_at: null, ...(status === 'sent' ? { pushed_at: new Date().toISOString() } : {}), ...(status === 'pending' ? { push_attempts: (attempts.get(ids[0]!) ?? 0) + 1 } : {}) })
      .in('id', ids);
  };

  const status = pushStatus();
  const userIds = [...new Set(rows.map((r) => r.user_id))];
  const [{ data: tokenRows }, { data: profiles }, unread] = await Promise.all([
    db.from('device_tokens').select('user_id, token, platform').in('user_id', userIds),
    db.from('profiles').select('id, preferred_language').in('id', userIds),
    Promise.all(userIds.map(async (id) => [id, (await db.from('app_notifications').select('id', { count: 'exact', head: true }).eq('user_id', id).is('read_at', null)).count ?? 0] as const)),
  ]);
  const lang = new Map((profiles ?? []).map((p) => [p.id as string, (p.preferred_language as string | null) ?? 'en']));
  const badge = new Map(unread);

  const deadTokens: string[] = [];
  for (const row of rows) {
    const mine = (tokenRows ?? []).filter((t) => t.user_id === row.user_id && ((t.platform === 'android' && status.android) || (t.platform === 'ios' && status.ios)));
    if (!mine.length || Date.now() - new Date(row.created_at).getTime() > FRESH_MS) {
      await finish([row.id], 'skipped');
      out.skipped++;
      continue;
    }
    const text = renderNotification(DICTS, row.kind, row.params, lang.get(row.user_id) ?? 'en');
    const m: Message = { ...text, link: row.link, badge: badge.get(row.user_id) ?? 1, id: row.id };
    const android = mine.filter((t) => t.platform === 'android');
    const ios = mine.filter((t) => t.platform === 'ios');
    const acct = fcmAccount();
    const results: { token: string; result: SendResult }[] = [];
    if (acct) for (const t of android) results.push({ token: t.token as string, result: await sendFcm(acct, t.token as string, m).catch(() => 'failed' as SendResult) });
    if (ios.length) {
      const r = await sendApns(ios.map((t) => ({ token: t.token as string, m }))).catch(() => ios.map(() => 'failed' as SendResult));
      ios.forEach((t, i) => results.push({ token: t.token as string, result: r[i]! }));
    }
    for (const r of results) if (r.result === 'dead') deadTokens.push(r.token);

    if (results.some((r) => r.result === 'sent')) {
      await finish([row.id], 'sent');
      out.sent++;
    } else if (results.every((r) => r.result === 'dead')) {
      await finish([row.id], 'skipped');
      out.skipped++;
    } else if (row.push_attempts + 1 >= MAX_ATTEMPTS) {
      await finish([row.id], 'failed');
      out.failed++;
    } else {
      attempts.set(row.id, row.push_attempts);
      await finish([row.id], 'pending');
      out.retry++;
    }
  }
  if (deadTokens.length) await db.from('device_tokens').delete().in('token', deadTokens);
  return out;
}
