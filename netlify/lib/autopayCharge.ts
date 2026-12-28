import type { SupabaseClient } from '@supabase/supabase-js';
import { addPeriod, type Frequency } from '../../shared/billing';
import { GST_RATE } from '../../shared/constants';
import { istDateString } from '../../shared/slots';
import { assertDb, HttpError } from './http';
import { cancelAutopay } from './razorpay';

export interface Charge {
  autopayId: string;
  paymentId: string;
  /** Paise actually collected. */
  paise: number;
  periodStart?: number | null;
  periodEnd?: number | null;
}

/**
 * Records one automatic charge reported by the signed webhook: invoice, payment, then verify_payment().
 * Razorpay re-sends webhooks, so every step picks up where an earlier attempt stopped.
 */
export async function recordAutopayCharge(db: SupabaseClient, charge: Charge) {
  const { data: sub } = await db
    .from('subscriptions')
    .select('id, company_id, status, billing_frequency, cancel_at_period_end, plans(name)')
    .eq('razorpay_subscription_id', charge.autopayId)
    .maybeSingle();
  if (!sub) return { ok: true, ignored: true };

  let { data: payment } = await db.from('payments').select('id, status').eq('razorpay_payment_id', charge.paymentId).maybeSingle();
  if (payment && payment.status !== 'pending') return { ok: true, duplicate: true };

  if (!payment) {
    const plan = sub.plans as { name?: string } | { name?: string }[] | null;
    const planName = (Array.isArray(plan) ? plan[0]?.name : plan?.name) ?? 'Subscription';
    const description = `Auto-pay: ${planName} plan (${charge.paymentId})`;
    const total = charge.paise / 100;
    const amount = Math.round((total / (1 + GST_RATE)) * 100) / 100;
    const start = charge.periodStart ? new Date(charge.periodStart * 1000) : new Date();
    const end = charge.periodEnd ? new Date(charge.periodEnd * 1000) : addPeriod(start, sub.billing_frequency as Frequency);

    let { data: invoice } = await db.from('invoices').select('id').eq('subscription_id', sub.id).eq('description', description).maybeSingle();
    invoice ??= assertDb(
      await db
        .from('invoices')
        .insert({
          company_id: sub.company_id,
          subscription_id: sub.id,
          description,
          amount,
          tax_amount: Math.round((total - amount) * 100) / 100,
          total,
          status: 'issued',
          due_at: new Date().toISOString(),
          period_start: start.toISOString(),
          period_end: end.toISOString(),
        })
        .select('id')
        .single(),
      'auto-pay invoice',
    );
    payment = assertDb(
      await db
        .from('payments')
        .insert({
          company_id: sub.company_id,
          invoice_id: invoice!.id,
          subscription_id: sub.id,
          amount: total,
          method: 'razorpay',
          status: 'pending',
          razorpay_payment_id: charge.paymentId,
          paid_on: istDateString(new Date()),
        })
        .select('id, status')
        .single(),
      'auto-pay payment',
    );
  }

  const { error } = await db.rpc('verify_payment', { p_payment: payment!.id, p_actor: null, p_source: 'razorpay_webhook' });
  if (error) {
    console.error('[razorpay] verify_payment failed', error.message);
    throw new HttpError(500, 'verification_failed');
  }
  // Cancelled in the admin screens but still being charged: keep the record and stop the mandate.
  if (sub.status === 'cancelled' || sub.cancel_at_period_end) {
    await cancelAutopay(charge.autopayId).catch((err) => console.error('[razorpay] could not stop auto-pay', (err as Error).message));
  }
  return { ok: true, verified: true };
}
