import type { Config } from '@netlify/functions';
import { GST_RATE } from '../../shared/constants';
import { autopayActionSchema } from '../../shared/schemas';
import { isCompanyAdmin } from '../lib/auth';
import { preparePurchase } from '../lib/checkout';
import { assertDb, defineHandler, HttpError } from '../lib/http';
import { AUTOPAY_LIVE, cancelAutopay, createAutopay, fetchAutopay, razorpayConfigured } from '../lib/razorpay';
import { audit } from '../lib/settings';

/**
 * POST /api/autopay — a company admin's Razorpay mandate.
 *  • status: whether money will be taken automatically, and when next.
 *  • start:  create the mandate; the buyer approves it in Razorpay's window.
 *  • cancel: stop future charges (time already paid for stays).
 * Charges themselves arrive on the signed webhook in razorpay.ts.
 */
export default defineHandler(
  { name: 'autopay', methods: ['POST'], auth: 'user', schema: autopayActionSchema, rateLimit: { max: 30, windowSec: 600 } },
  async ({ db, body, user }) => {
    if (!(await isCompanyAdmin(db, user!.id, body.company_id))) throw new HttpError(403, 'forbidden');
    if (!razorpayConfigured()) {
      if (body.action === 'status') return { available: false, test: false, active: false, next_charge: null };
      throw new HttpError(503, 'upi_not_configured', 'Online payments are not set up yet.');
    }
    const test = process.env.RAZORPAY_KEY_ID!.startsWith('rzp_test_');
    const current = async () => {
      const { data } = await db
        .from('subscriptions')
        .select('id, razorpay_subscription_id')
        .eq('company_id', body.company_id)
        .not('razorpay_subscription_id', 'is', null)
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      return data;
    };

    const existing = await current();
    const mandate = existing ? await fetchAutopay(existing.razorpay_subscription_id!) : null;
    const live = Boolean(mandate && AUTOPAY_LIVE.includes(mandate.status));

    if (body.action === 'status') {
      return { available: true, test, active: live, next_charge: live && mandate!.charge_at ? new Date(mandate!.charge_at * 1000).toISOString() : null };
    }

    if (body.action === 'cancel') {
      if (!existing) return { ok: true };
      if (live || mandate!.status === 'created') await cancelAutopay(mandate!.id);
      assertDb(await db.from('subscriptions').update({ razorpay_subscription_id: null }).eq('id', existing.id).select('id').single(), 'stop auto-pay');
      await audit(db, { actor: user!.id, action: 'autopay_cancelled', entity: 'subscriptions', entityId: existing.id, companyId: body.company_id });
      return { ok: true };
    }

    if (live) throw new HttpError(409, 'autopay_exists', 'Auto-pay is already on.');
    // An abandoned, never-approved mandate is replaced.
    if (mandate?.status === 'created') await cancelAutopay(mandate.id);
    const { sub, planName, amount, paidUntil, change } = await preparePurchase(db, body.company_id, body.plan_id, body.billing_frequency);
    // A mandate cannot carry a plan change: pay for the new plan once first.
    if (change) throw new HttpError(409, 'plan_change');
    if (sub.status !== 'active' && sub.status !== 'past_due') {
      assertDb(await db.from('subscriptions').update({ plan_id: body.plan_id, billing_frequency: body.billing_frequency, amount }).eq('id', sub.id).select('id').single(), 'update subscription');
    }
    const total = Math.round(amount * (1 + GST_RATE) * 100) / 100;
    const created = await createAutopay({
      name: `${planName} plan`,
      totalInr: total,
      frequency: body.billing_frequency,
      // Nothing is taken until the trial or paid period ends.
      startAt: paidUntil,
      notes: { company_id: body.company_id, subscription_id: sub.id },
    });
    assertDb(await db.from('subscriptions').update({ razorpay_subscription_id: created.id }).eq('id', sub.id).select('id').single(), 'save auto-pay');
    await audit(db, { actor: user!.id, action: 'autopay_started', entity: 'subscriptions', entityId: sub.id, companyId: body.company_id });
    return { subscription_id: created.id, key_id: process.env.RAZORPAY_KEY_ID!, description: `${planName} plan`, total, starts_on: paidUntil?.toISOString() ?? null };
  },
);

export const config: Config = { path: '/api/autopay' };
