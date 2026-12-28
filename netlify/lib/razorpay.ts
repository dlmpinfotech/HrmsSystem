import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Razorpay adapter (optional). Online payments are verified ONLY by the signed
 * webhook — a browser "success" callback is never trusted on its own.
 */
export function razorpayConfigured(): boolean {
  return Boolean(process.env.RAZORPAY_KEY_ID && process.env.RAZORPAY_KEY_SECRET && process.env.RAZORPAY_WEBHOOK_SECRET);
}

export function verifyRazorpaySignature(rawBody: string, signature: string | null, secret: string | undefined): boolean {
  if (!secret || !signature || !/^[0-9a-f]+$/i.test(signature)) return false;
  const expected = createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  if (signature.length !== expected.length) return false;
  return timingSafeEqual(Buffer.from(signature, 'hex'), Buffer.from(expected, 'hex'));
}

export async function createRazorpayOrder(amountInr: number, receipt: string, notes: Record<string, string>): Promise<{ id: string; amount: number; currency: string }> {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) throw new Error('razorpay_not_configured');
  const res = await fetch('https://api.razorpay.com/v1/orders', {
    method: 'POST',
    headers: {
      Authorization: 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64'),
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ amount: Math.round(amountInr * 100), currency: 'INR', receipt: receipt.slice(0, 40), notes }),
  });
  const data = (await res.json().catch(() => ({}))) as { id?: string; amount?: number; currency?: string; error?: { description?: string } };
  if (!res.ok || !data.id) throw new Error(`razorpay_error_${res.status}: ${data.error?.description ?? 'order failed'}`);
  return { id: data.id, amount: data.amount ?? 0, currency: data.currency ?? 'INR' };
}

// ── Auto-pay (Razorpay Subscriptions) ─────────────────────────────────

/** States in which Razorpay will still take money on its own. */
export const AUTOPAY_LIVE = ['authenticated', 'active', 'pending', 'halted'];

async function razorpayApi<T>(path: string, body?: unknown): Promise<T> {
  const keyId = process.env.RAZORPAY_KEY_ID;
  const keySecret = process.env.RAZORPAY_KEY_SECRET;
  if (!keyId || !keySecret) throw new Error('razorpay_not_configured');
  const res = await fetch(`https://api.razorpay.com/v1${path}`, {
    method: body === undefined ? 'GET' : 'POST',
    headers: { Authorization: 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64'), 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const data = (await res.json().catch(() => ({}))) as T & { error?: { description?: string } };
  if (!res.ok) throw new Error(`razorpay_error_${res.status}: ${data.error?.description ?? path}`);
  return data;
}

export interface RazorpaySubscription {
  id: string;
  status: string;
  charge_at?: number | null;
}

/** A mandate that charges `totalInr` every period, starting at `startAt` (or now). */
export async function createAutopay(input: { name: string; totalInr: number; frequency: 'monthly' | 'quarterly' | 'yearly'; startAt: Date | null; notes: Record<string, string> }): Promise<RazorpaySubscription> {
  const yearly = input.frequency === 'yearly';
  const plan = await razorpayApi<{ id: string }>('/plans', {
    period: yearly ? 'yearly' : 'monthly',
    interval: input.frequency === 'quarterly' ? 3 : 1,
    item: { name: input.name, amount: Math.round(input.totalInr * 100), currency: 'INR' },
  });
  return razorpayApi<RazorpaySubscription>('/subscriptions', {
    plan_id: plan.id,
    // Razorpay needs an end: ten years of charges.
    total_count: yearly ? 10 : input.frequency === 'quarterly' ? 40 : 120,
    customer_notify: 1,
    ...(input.startAt ? { start_at: Math.floor(input.startAt.getTime() / 1000) } : {}),
    notes: input.notes,
  });
}

export const fetchRazorpayOrder = (id: string) => razorpayApi<{ id: string; amount: number; notes?: Record<string, string> }>(`/orders/${encodeURIComponent(id)}`);

export const fetchAutopay = (id: string) => razorpayApi<RazorpaySubscription>(`/subscriptions/${encodeURIComponent(id)}`);

/** Stops all future charges now. Access already paid for is not touched. */
export const cancelAutopay = (id: string) => razorpayApi<RazorpaySubscription>(`/subscriptions/${encodeURIComponent(id)}/cancel`, { cancel_at_cycle_end: 0 });
