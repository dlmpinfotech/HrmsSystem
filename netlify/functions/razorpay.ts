import type { Config } from '@netlify/functions';
import { z } from 'zod';
import { GST_RATE } from '../../shared/constants';
import { defineHandler, HttpError } from '../lib/http';
import { authenticate, isCompanyAdmin } from '../lib/auth';
import { recordAutopayCharge } from '../lib/autopayCharge';
import { preparePurchase } from '../lib/checkout';
import { recordPlanCharge, type PlanOrder } from '../lib/planCharge';
import { AUTOPAY_LIVE, createRazorpayOrder, fetchAutopay, fetchRazorpayOrder, razorpayConfigured, verifyRazorpaySignature } from '../lib/razorpay';
import { getAdminClient } from '../lib/supabase';

const orderSchema = z.object({ company_id: z.string().uuid(), plan_id: z.string().uuid(), billing_frequency: z.enum(['monthly', 'quarterly', 'yearly']) });

interface RazorpayEvent {
  event?: string;
  payload?: {
    payment?: { entity?: { id?: string; order_id?: string; amount?: number; status?: string } };
    subscription?: { entity?: { id?: string; current_start?: number | null; current_end?: number | null } };
  };
}

/**
 * Razorpay integration (optional — inactive until RAZORPAY_* variables are set).
 *  GET  /api/razorpay          → { configured }
 *  POST /api/razorpay          → customer admin creates an order for a plan (nothing is written until it is paid)
 *  POST /api/razorpay?webhook=1 → signed webhook; the only path that verifies an online payment
 */
export default defineHandler({ name: 'razorpay', methods: ['GET', 'POST'], webhook: true, noDb: true }, async ({ req, url, raw }) => {
  if (req.method === 'GET') return { configured: razorpayConfigured(), key_id: razorpayConfigured() ? process.env.RAZORPAY_KEY_ID : null };
  if (!razorpayConfigured()) throw new HttpError(503, 'not_configured', 'Online payments are not enabled.');
  const db = getAdminClient();

  if (url.searchParams.get('webhook') === '1') {
    if (!verifyRazorpaySignature(raw, req.headers.get('x-razorpay-signature'), process.env.RAZORPAY_WEBHOOK_SECRET)) {
      throw new HttpError(401, 'invalid_signature');
    }
    const event = JSON.parse(raw) as RazorpayEvent;
    const entity = event.payload?.payment?.entity;
    if (event.event === 'subscription.charged') {
      const mandate = event.payload?.subscription?.entity;
      if (!mandate?.id || !entity?.id || !entity.amount) return { ok: true, ignored: true };
      return recordAutopayCharge(db, { autopayId: mandate.id, paymentId: entity.id, paise: entity.amount, periodStart: mandate.current_start, periodEnd: mandate.current_end });
    }
    if (event.event !== 'payment.captured' || !entity?.id || !entity.order_id) return { ok: true, ignored: true };

    const { data: payment } = await db.from('payments').select('id, amount, status').eq('razorpay_order_id', entity.order_id).maybeSingle();
    if (!payment) {
      const order = await fetchRazorpayOrder(entity.order_id);
      // Auto-pay orders carry no such note; subscription.charged handles those.
      if (order.notes?.kind !== 'plan') return { ok: true, ignored: true };
      if (order.amount !== entity.amount) {
        console.error('[razorpay] amount mismatch for order', entity.order_id);
        return { ok: true, mismatch: true };
      }
      return recordPlanCharge(db, order.notes as unknown as PlanOrder, { orderId: entity.order_id, paymentId: entity.id, paise: order.amount });
    }
    if (payment.status !== 'pending') return { ok: true, duplicate: true }; // webhook redelivery
    if (Math.round(Number(payment.amount) * 100) !== entity.amount) {
      console.error('[razorpay] amount mismatch for order', entity.order_id);
      await db.from('payments').update({ status: 'failed', notes: 'Amount mismatch reported by gateway' }).eq('id', payment.id);
      return { ok: true, mismatch: true };
    }
    await db.from('payments').update({ razorpay_payment_id: entity.id }).eq('id', payment.id);
    const { error } = await db.rpc('verify_payment', { p_payment: payment.id, p_actor: null, p_source: 'razorpay_webhook' });
    if (error) {
      console.error('[razorpay] verify_payment failed', error.message);
      throw new HttpError(500, 'verification_failed');
    }
    return { ok: true, verified: true };
  }

  // Order creation — browser-initiated, so it needs a real session.
  const user = await authenticate(req, db);
  const body = orderSchema.parse(raw ? JSON.parse(raw) : {});
  if (!(await isCompanyAdmin(db, user.id, body.company_id))) throw new HttpError(403, 'forbidden');
  const { sub, planName, amount } = await preparePurchase(db, body.company_id, body.plan_id, body.billing_frequency);
  // Paying by hand while a mandate is running would charge twice.
  if (sub.razorpay_subscription_id && AUTOPAY_LIVE.includes((await fetchAutopay(sub.razorpay_subscription_id)).status)) {
    throw new HttpError(409, 'autopay_exists', 'Auto-pay is already on.');
  }
  const total = Math.round(amount * (1 + GST_RATE) * 100) / 100;
  const notes: PlanOrder & { kind: string } = { kind: 'plan', company_id: body.company_id, subscription_id: sub.id, plan_id: body.plan_id, billing_frequency: body.billing_frequency, plan_name: planName, amount: String(amount), user_id: user.id };
  const order = await createRazorpayOrder(total, `plan-${Date.now()}`, { ...notes });
  return { ok: true, order_id: order.id, amount: order.amount, currency: order.currency, key_id: process.env.RAZORPAY_KEY_ID };
});

export const config: Config = { path: '/api/razorpay' };
