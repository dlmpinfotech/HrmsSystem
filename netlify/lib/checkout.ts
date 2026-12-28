import type { SupabaseClient } from '@supabase/supabase-js';
import { periodAmount, type Frequency } from '../../shared/billing';
import { assertDb, HttpError } from './http';

export interface Purchase {
  sub: { id: string; plan_id: string; status: string; trial_end: string | null; current_period_end: string | null; razorpay_subscription_id: string | null };
  planName: string;
  /** Price of one period, before GST. */
  amount: number;
  /** When the time already granted (trial or paid period) runs out, if it has not yet. */
  paidUntil: Date | null;
  /** Set when a running plan is being switched: written on the invoice, applied once it is paid. */
  change: { plan_id: string; billing_frequency: Frequency } | null;
}

/**
 * What a company pays to buy or renew `planId`, and the subscription row the money will go to.
 * The price always comes from the database, never from the browser.
 */
export async function preparePurchase(db: SupabaseClient, companyId: string, planId: string, frequency: Frequency): Promise<Purchase> {
  const columns = 'id, plan_id, status, amount, billing_frequency, trial_end, current_period_end, razorpay_subscription_id';
  const [{ data: company }, { data: plan }, { data: subs }] = await Promise.all([
    db.from('companies').select('status').eq('id', companyId).maybeSingle(),
    db.from('plans').select('id, name, price_monthly, price_yearly, billing_frequencies, employee_limit, is_active, is_public').eq('id', planId).maybeSingle(),
    db.from('subscriptions').select(columns).eq('company_id', companyId).order('created_at', { ascending: false }).limit(10),
  ]);
  if (!company || company.status === 'cancelled') throw new HttpError(409, 'company_inactive');

  // The current subscription, else the last lapsed one. A cancelled one is never revived.
  let sub = subs?.find((s) => ['trialing', 'active', 'past_due'].includes(s.status)) ?? subs?.find((s) => s.status === 'expired');
  const paying = sub?.status === 'active' || sub?.status === 'past_due';
  const changing = paying && (sub!.plan_id !== planId || sub!.billing_frequency !== frequency);

  // A running plan renews at the price agreed for it; anything else is priced from the plan list.
  const renewing = paying && !changing;
  if (!renewing && (!plan || !plan.is_active || !plan.is_public || !plan.billing_frequencies.includes(frequency))) throw new HttpError(422, 'plan_unavailable');
  const amount = renewing ? Number(sub!.amount) : periodAmount(plan!, frequency);
  if (!(amount > 0)) throw new HttpError(422, 'plan_unavailable', 'Contact us for a price.');

  // A smaller plan must still fit the people already on it.
  if (!renewing && plan!.employee_limit) {
    const { count } = await db.from('employees').select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('status', 'active');
    if ((count ?? 0) > plan!.employee_limit) throw new HttpError(409, 'plan_too_small', 'You have more active employees than this plan allows.');
  }

  if (!sub) {
    sub = assertDb(
      await db.from('subscriptions').insert({ company_id: companyId, plan_id: planId, status: 'expired', billing_frequency: frequency, amount }).select(columns).single(),
      'create subscription',
    );
  }

  const until = sub!.status === 'trialing' ? sub!.trial_end : paying ? sub!.current_period_end : null;
  return {
    sub: sub!, planName: plan?.name ?? 'Subscription', amount, paidUntil: until && new Date(until).getTime() > Date.now() ? new Date(until) : null,
    change: changing ? { plan_id: planId, billing_frequency: frequency } : null,
  };
}
