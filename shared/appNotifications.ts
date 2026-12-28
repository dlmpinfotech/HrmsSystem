import { TIMEZONE } from './constants';
import { renderTemplate } from './templates';

/**
 * Every in-app / push notification the database can raise (supabase/migrations/0019).
 * The text lives in the translation files under `inbox.kind.<group>.<name>.{title,body}`:
 * the app renders it with t(), and the push sender reads the same files, so the bell and
 * the phone always say the same thing, in the person's language.
 */
export const APP_NOTIFICATION_KINDS = [
  'leave.requested', 'leave.logged_for_you', 'leave.awaiting_hr', 'leave.manager_approved', 'leave.approved', 'leave.rejected',
  'leave.cancelled', 'leave.cancelled_by_hr',
  'compoff.requested', 'compoff.approved', 'compoff.rejected',
  'encashment.requested', 'encashment.approved', 'encashment.rejected',
  'regularization.requested', 'regularization.approved', 'regularization.rejected',
  'document.uploaded', 'document.approved', 'document.rejected',
  'ticket.created', 'ticket.opened_for_you', 'ticket.assigned', 'ticket.resolved', 'ticket.closed', 'ticket.reply', 'ticket.employee_reply',
  'payslip.ready', 'asset.assigned', 'asset.returned', 'delegation.assigned',
  'support.created', 'support.assigned', 'support.status', 'support.reply', 'support.customer_reply',
  'payment.submitted', 'payment.verified', 'payment.failed', 'invoice.issued',
  'lead.assigned', 'lead.new', 'demo.booked', 'demo.cancelled', 'demo.rescheduled',
] as const;
export type AppNotificationKind = (typeof APP_NOTIFICATION_KINDS)[number];

export type NotificationParams = Record<string, unknown>;
type Vars = Record<string, string | number>;

const locale = (lang: string) => (lang === 'ta' ? 'ta-IN' : 'en-IN');
const text = (v: unknown) => (v === null || v === undefined ? '' : String(v));

function date(v: unknown, lang: string, withTime = false, monthOnly = false): string {
  if (!v) return '';
  const d = new Date(typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? `${v}T00:00:00+05:30` : String(v));
  if (Number.isNaN(d.getTime())) return text(v);
  const opts: Intl.DateTimeFormatOptions = monthOnly
    ? { month: 'long', year: 'numeric' }
    : withTime
      ? { day: 'numeric', month: 'short', year: 'numeric', hour: 'numeric', minute: '2-digit', hour12: true }
      : { day: 'numeric', month: 'short', year: 'numeric' };
  return new Intl.DateTimeFormat(locale(lang), { timeZone: TIMEZONE, ...opts }).format(d);
}

function money(v: unknown, lang: string, currency: unknown): string {
  const n = Number(v);
  if (v === null || v === undefined || Number.isNaN(n)) return '';
  return new Intl.NumberFormat(locale(lang), { style: 'currency', currency: text(currency) || 'INR', maximumFractionDigits: n % 1 === 0 ? 0 : 2 }).format(n);
}

/**
 * Turns the raw values stored with a notification into display text: dates in IST,
 * money in rupees, and the ready-made `range` ("4 Mar 2030 – 6 Mar 2030") and `noteSuffix`.
 */
export function notificationVars(params: NotificationParams, lang: string): Vars {
  const p = params ?? {};
  const from = date(p.from, lang);
  const to = date(p.to, lang);
  const hours = Number(p.hours);
  const out: Vars = {
    employee: text(p.employee), type: text(p.type), company: text(p.company), contact: text(p.contact), manager: text(p.manager),
    asset: text(p.asset), title: text(p.title), no: text(p.no), number: text(p.number), year: text(p.year),
    status: text(p.status).replace(/_/g, ' '),
    days: text(p.days), hours: Number.isFinite(hours) && hours > 0 ? hours : '',
    from, to, range: !to || from === to ? from : `${from} – ${to}`,
    date: date(p.date, lang), at: date(p.at, lang, true), period: date(p.period, lang, false, true),
    amount: money(p.amount, lang, p.currency), net: money(p.net, lang, 'INR'),
    noteSuffix: text(p.note) ? ` “${text(p.note)}”` : '',
  };
  return out;
}

type Dict = Record<string, unknown>;

/** Looks up `inbox.kind.<group>.<name>` in a translation file's JSON. */
export function notificationEntry(dict: Dict, kind: string): { title: string; body: string } | null {
  const [group, name] = kind.split('.');
  const kinds = ((dict.inbox as Dict | undefined)?.kind ?? {}) as Dict;
  const entry = (kinds[group] as Dict | undefined)?.[name] as { title?: unknown; body?: unknown } | undefined;
  if (!entry || typeof entry.title !== 'string') return null;
  return { title: entry.title, body: typeof entry.body === 'string' ? entry.body : '' };
}

/** Server-side rendering (push). The app itself uses t() with the same keys and variables. */
export function renderNotification(dicts: { en: Dict; ta: Dict }, kind: string, params: NotificationParams, lang: string): { title: string; body: string } {
  const entry = notificationEntry(lang === 'ta' ? dicts.ta : dicts.en, kind) ?? notificationEntry(dicts.en, kind);
  if (!entry) return { title: 'Notification', body: '' };
  const vars = notificationVars(params, lang);
  return { title: renderTemplate(entry.title, vars), body: renderTemplate(entry.body, vars) };
}
