import { describe, expect, it } from 'vitest';
import { APP_NOTIFICATION_KINDS, notificationEntry, notificationVars, renderNotification } from '../../shared/appNotifications';
import en from '../../src/i18n/locales/en.json';
import ta from '../../src/i18n/locales/ta.json';

const dicts = { en, ta } as unknown as { en: Record<string, unknown>; ta: Record<string, unknown> };

describe('app notification text', () => {
  it('has a title and body in English and Tamil for every kind the database can raise', () => {
    for (const kind of APP_NOTIFICATION_KINDS) {
      for (const lang of ['en', 'ta'] as const) {
        const entry = notificationEntry(dicts[lang], kind);
        expect(entry?.title, `${lang} ${kind} title`).toBeTruthy();
        expect(entry?.body, `${lang} ${kind} body`).toBeTruthy();
      }
    }
  });

  it('covers every kind the migration inserts', async () => {
    const { readFileSync } = await import('node:fs');
    const sql = readFileSync('supabase/migrations/0019_app_notifications.sql', 'utf8');
    const used = new Set<string>();
    for (const m of sql.matchAll(/'([a-z]+\.[a-z_]+)'/g)) if (!m[1]!.endsWith('.sql')) used.add(m[1]!);
    // Kinds built from a prefix, e.g. 'ticket.' || status, are checked by their parts.
    for (const prefix of ['compoff', 'encashment', 'regularization']) for (const s of ['requested', 'approved', 'rejected']) used.add(`${prefix}.${s}`);
    for (const s of ['approved', 'rejected']) used.add(`document.${s}`);
    const known = new Set<string>(APP_NOTIFICATION_KINDS);
    const missing = [...used].filter((k) => /^(leave|compoff|encashment|regularization|document|ticket|payslip|asset|delegation|support|payment|invoice|lead|demo)\./.test(k) && !known.has(k));
    expect(missing).toEqual([]);
  });

  it('formats dates in IST, money in rupees and ranges', () => {
    const v = notificationVars({ from: '2030-03-04', to: '2030-03-06', amount: 2499, period: '2030-02-01', note: 'Enjoy' }, 'en');
    expect(v.range).toBe('4 Mar 2030 – 6 Mar 2030');
    expect(v.amount).toBe('₹2,499');
    expect(v.period).toBe('February 2030');
    expect(v.noteSuffix).toBe(' “Enjoy”');
    expect(notificationVars({ from: '2030-03-04', to: '2030-03-04' }, 'en').range).toBe('4 Mar 2030');
  });

  it('renders the push text in the person’s language and falls back to English', () => {
    const params = { employee: 'Ravi', type: 'Casual Leave', from: '2030-03-04', to: '2030-03-04' };
    const english = renderNotification(dicts, 'leave.requested', params, 'en');
    expect(english).toEqual({ title: 'New leave request', body: 'Ravi requested Casual Leave for 4 Mar 2030.' });
    const tamil = renderNotification(dicts, 'leave.requested', params, 'ta');
    expect(tamil.title).toBe('புதிய விடுப்பு கோரிக்கை');
    expect(tamil.body).toContain('Ravi');
    expect(renderNotification(dicts, 'leave.requested', params, 'fr').title).toBe('New leave request');
    expect(renderNotification(dicts, 'nothing.known', {}, 'en').title).toBe('Notification');
  });
});
