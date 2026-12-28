import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** The signed webhook turns one automatic charge into an invoice and a verified payment, once. */
const state = vi.hoisted(() => ({ payment: null as null | { id: string; status: string }, inserts: [] as { table: string; row: Record<string, unknown> }[] }));
const rpc = vi.hoisted(() => vi.fn(async () => ({ data: {}, error: null })));

vi.mock('../../netlify/lib/supabase', () => ({
  getAdminClient: () => ({
    rpc,
    from: (table: string) => {
      let inserted: Record<string, unknown> | null = null;
      const q = {
        select: () => q,
        eq: () => q,
        insert: (row: Record<string, unknown>) => {
          inserted = row;
          state.inserts.push({ table, row });
          return q;
        },
        single: async () => ({ data: { id: `${table}-1`, ...inserted }, error: null }),
        maybeSingle: async () => ({
          data: table === 'subscriptions' ? { id: 's1', company_id: 'c1', status: 'expired', billing_frequency: 'monthly', cancel_at_period_end: false, plans: { name: 'Business' } } : table === 'payments' ? state.payment : null,
          error: null,
        }),
      };
      return q;
    },
  }),
  getAnonClient: () => ({}),
}));

const body = JSON.stringify({ event: 'subscription.charged', payload: { subscription: { entity: { id: 'sub_1' } }, payment: { entity: { id: 'pay_1', amount: 294882 } } } });

async function send(signature = createHmac('sha256', 'whsec').update(body).digest('hex')) {
  const { default: handler } = await import('../../netlify/functions/razorpay');
  return handler(new Request('https://hrms.example.test/api/razorpay?webhook=1', { method: 'POST', body, headers: { 'x-razorpay-signature': signature } }));
}

beforeEach(() => {
  state.payment = null;
  state.inserts.length = 0;
  rpc.mockClear();
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', RAZORPAY_WEBHOOK_SECRET: 'whsec' });
});

describe('auto-pay charge', () => {
  it('raises the invoice with GST split out and verifies the payment', async () => {
    expect((await send()).status).toBe(200);
    expect(state.inserts.find((i) => i.table === 'invoices')?.row).toMatchObject({ amount: 2499, tax_amount: 449.82, total: 2948.82 });
    expect(state.inserts.find((i) => i.table === 'payments')?.row).toMatchObject({ status: 'pending', razorpay_payment_id: 'pay_1' });
    expect(rpc).toHaveBeenCalledWith('verify_payment', { p_payment: 'payments-1', p_actor: null, p_source: 'razorpay_webhook' });
  });

  it('does nothing when Razorpay sends the same charge again', async () => {
    state.payment = { id: 'p1', status: 'verified' };
    await send();
    expect(state.inserts).toHaveLength(0);
    expect(rpc).not.toHaveBeenCalledWith('verify_payment', expect.anything());
  });

  it('rejects a forged webhook', async () => {
    expect((await send('00')).status).toBe(401);
    expect(state.inserts).toHaveLength(0);
  });
});
