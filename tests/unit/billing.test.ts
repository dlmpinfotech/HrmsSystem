import { describe, expect, it } from 'vitest';
import { addPeriod, periodAmount, upiLink } from '../../shared/billing';
import { upiActionSchema } from '../../shared/schemas';

describe('plan pricing and UPI', () => {
  it('prices each billing period', () => {
    const plan = { price_monthly: 1000, price_yearly: 9990 };
    expect([periodAmount(plan, 'monthly'), periodAmount(plan, 'quarterly'), periodAmount(plan, 'yearly')]).toEqual([1000, 3000, 9990]);
    expect(addPeriod(new Date('2026-01-15T00:00:00Z'), 'quarterly').toISOString()).toBe('2026-04-15T00:00:00.000Z');
  });

  it('builds a UPI link the payee cannot be injected into', () => {
    expect(upiLink({ vpa: 'shop@okaxis', payee: 'A&am=1', amount: 2948.82, note: 'INV-1' })).toBe('upi://pay?pa=shop@okaxis&pn=A%26am%3D1&am=2948.82&cu=INR&tn=INV-1');
  });

  it('accepts only a 12-digit transaction number', () => {
    const id = '00000000-0000-0000-0000-000000000001';
    expect(upiActionSchema.safeParse({ action: 'submit', company_id: id, plan_id: id, billing_frequency: 'monthly', reference: '123456789012' }).success).toBe(true);
    expect(upiActionSchema.safeParse({ action: 'submit', company_id: id, plan_id: id, billing_frequency: 'monthly', reference: 'paid' }).success).toBe(false);
  });
});
