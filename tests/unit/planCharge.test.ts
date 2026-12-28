import { createHmac } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/** A one-off plan payment is billed only when the signed webhook says the money arrived. */
const state = vi.hoisted(() => ({ payment: null as null | { id: string; status: string }, inserts: [] as { table: string; row: Record<string, unknown> }[] }));
const order = vi.hoisted(() => ({ notes: {} as Record<string, string> }));
vi.mock('../../netlify/lib/razorpay', async (original) => ({
  ...(await original<typeof import('../../netlify/lib/razorpay')>()),
  fetchRazorpayOrder: async () => ({ id: 'order_1', amount: 589882, notes: order.notes }),
}));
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

const body = JSON.stringify({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_1', order_id: 'order_1', amount: 589882 } } } });

async function send() {
  const { default: handler } = await import('../../netlify/functions/razorpay');
  const signature = createHmac('sha256', 'whsec').update(body).digest('hex');
  return handler(new Request('https://hrms.example.test/api/razorpay?webhook=1', { method: 'POST', body, headers: { 'x-razorpay-signature': signature } }));
}

beforeEach(() => {
  state.payment = null;
  state.inserts.length = 0;
  order.notes = { kind: 'plan', company_id: 'c1', subscription_id: 's1', plan_id: 'growth', billing_frequency: 'monthly', plan_name: 'Growth', amount: '4999', user_id: 'u1' };
  rpc.mockClear();
  Object.assign(process.env, { RAZORPAY_KEY_ID: 'rzp_test_x', RAZORPAY_KEY_SECRET: 'x', RAZORPAY_WEBHOOK_SECRET: 'whsec' });
});

describe('plan payment', () => {
  it('raises the invoice for the plan paid for, then verifies it', async () => {
    expect((await send()).status).toBe(200);
    expect(state.inserts.find((i) => i.table === 'invoices')?.row).toMatchObject({ plan_id: 'growth', amount: 4999, tax_amount: 899.82, total: 5898.82 });
    expect(rpc).toHaveBeenCalledWith('verify_payment', { p_payment: 'payments-1', p_actor: null, p_source: 'razorpay_webhook' });
  });

  it('ignores an order this app did not create for a plan', async () => {
    order.notes = {};
    await send();
    expect(state.inserts).toHaveLength(0);
  });
});
