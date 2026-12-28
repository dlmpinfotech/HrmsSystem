import type { SupabaseClient } from '@supabase/supabase-js';
import { addPeriod, type Frequency } from '../../shared/billing';
import { istDateString } from '../../shared/slots';
import { assertDb, HttpError } from './http';

/** What the buyer agreed to, stored by our server on the Razorpay order. */
export interface PlanOrder {
  company_id: string;
  subscription_id: string;
  plan_id: string;
  billing_frequency: Frequency;
  plan_name: string;
  /** Price before GST. */
  amount: string;
  user_id: string;
}

/**
 * Money for a plan has arrived (signed webhook): only now raise the invoice, record the payment and verify it.
 * Razorpay re-sends webhooks, so every step picks up where an earlier attempt stopped.
 */
export async function recordPlanCharge(db: SupabaseClient, order: PlanOrder, charge: { orderId: string; paymentId: string; paise: number }) {
  let { data: payment } = await db.from('payments').select('id, status').eq('razorpay_payment_id', charge.paymentId).maybeSingle();
  if (payment && payment.status !== 'pending') return { ok: true, duplicate: true };

  if (!payment) {
    const { data: sub } = await db.from('subscriptions').select('id, status, trial_end, current_period_end').eq('id', order.subscription_id).eq('company_id', order.company_id).maybeSingle();
    if (!sub) return { ok: true, ignored: true };

    const total = charge.paise / 100;
    const amount = Number(order.amount);
    // Days already granted are kept: the paid period starts when they run out.
    const until = sub.status === 'trialing' ? sub.trial_end : ['active', 'past_due'].includes(sub.status) ? sub.current_period_end : null;
    const start = until && new Date(until).getTime() > Date.now() ? new Date(until) : new Date();
    const description = `${order.plan_name} plan — ${order.billing_frequency} (${charge.paymentId})`;

    let { data: invoice } = await db.from('invoices').select('id').eq('subscription_id', sub.id).eq('description', description).maybeSingle();
    invoice ??= assertDb(
      await db
        .from('invoices')
        .insert({
          company_id: order.company_id,
          subscription_id: sub.id,
          description,
          amount,
          tax_amount: Math.round((total - amount) * 100) / 100,
          total,
          status: 'issued',
          due_at: new Date().toISOString(),
          period_start: start.toISOString(),
          period_end: addPeriod(start, order.billing_frequency).toISOString(),
          plan_id: order.plan_id,
          billing_frequency: order.billing_frequency,
          created_by: order.user_id,
        })
        .select('id')
        .single(),
      'plan invoice',
    );
    payment = assertDb(
      await db
        .from('payments')
        .insert({
          company_id: order.company_id,
          invoice_id: invoice!.id,
          subscription_id: sub.id,
          amount: total,
          method: 'razorpay',
          status: 'pending',
          razorpay_order_id: charge.orderId,
          razorpay_payment_id: charge.paymentId,
          recorded_by: order.user_id,
          paid_on: istDateString(new Date()),
        })
        .select('id, status')
        .single(),
      'plan payment',
    );
  }

  const { error } = await db.rpc('verify_payment', { p_payment: payment!.id, p_actor: null, p_source: 'razorpay_webhook' });
  if (error) {
    console.error('[razorpay] verify_payment failed', error.message);
    throw new HttpError(500, 'verification_failed');
  }
  return { ok: true, verified: true };
}
