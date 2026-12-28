/** Subscription price maths and the UPI (Google Pay) payment link, used by the app and the functions. */
export type Frequency = 'monthly' | 'quarterly' | 'yearly';
export interface PlanPrices {
  price_monthly: number | null;
  price_yearly: number | null;
}

export function periodAmount(plan: PlanPrices, frequency: Frequency): number {
  if (frequency === 'yearly') return plan.price_yearly ?? (plan.price_monthly ?? 0) * 12;
  if (frequency === 'quarterly') return (plan.price_monthly ?? 0) * 3;
  return plan.price_monthly ?? 0;
}

export function addPeriod(start: Date, frequency: Frequency): Date {
  const d = new Date(start);
  d.setUTCMonth(d.getUTCMonth() + (frequency === 'yearly' ? 12 : frequency === 'quarterly' ? 3 : 1));
  return d;
}

/** `upi://pay` opens Google Pay (or any UPI app) with the payee and amount filled in. */
export function upiLink({ vpa, payee, amount, note }: { vpa: string; payee: string; amount: number; note: string }): string {
  const q = [
    ['pa', vpa],
    ['pn', payee],
    ['am', amount.toFixed(2)],
    ['cu', 'INR'],
    ['tn', note],
  ];
  return `upi://pay?${q.map(([k, v]) => `${k}=${encodeURIComponent(v).replace(/%40/g, '@')}`).join('&')}`;
}
