import type { Config } from '@netlify/functions';
import { addPeriod, upiLink, type Frequency } from '../../shared/billing';
import { GST_RATE } from '../../shared/constants';
import { upiActionSchema } from '../../shared/schemas';
import { istDateString } from '../../shared/slots';
import { isCompanyAdmin } from '../lib/auth';
import { assertDb, defineHandler, HttpError } from '../lib/http';
import { preparePurchase } from '../lib/checkout';
import { AUTOPAY_LIVE, fetchAutopay, razorpayConfigured } from '../lib/razorpay';
import { audit } from '../lib/settings';

/**
 * POST /api/upi — a company admin buys or renews a plan (Razorpay, or a direct Google Pay / UPI transfer).
 *  • checkout: the server prices the plan (the browser never sends an amount). Nothing is billed yet.
 *  • submit:   the buyer reports the UPI transaction number; only then are the invoice and "pending" payment saved.
 * A UPI transfer cannot confirm itself, so staff check the bank and verify it (verify_payment()).
 */
export default defineHandler(
  { name: 'upi', methods: ['POST'], auth: 'user', schema: upiActionSchema, rateLimit: { max: 20, windowSec: 600 } },
  async ({ db, body, user }) => {
    const vpa = process.env.UPI_ID?.trim();
    if (!vpa && !razorpayConfigured()) throw new HttpError(503, 'upi_not_configured', 'Online payments are not set up yet.');
    const payee = process.env.UPI_PAYEE_NAME?.trim() || 'HRMS Cloud';

    const requireAdmin = async (companyId: string) => {
      if (!(await isCompanyAdmin(db, user!.id, companyId))) throw new HttpError(403, 'forbidden');
    };
    // A Razorpay row stays "pending" if its window was closed unpaid, so it must not block another try.
    const hasPendingPayment = async (companyId: string) => {
      const { count } = await db.from('payments').select('id', { count: 'exact', head: true }).eq('company_id', companyId).eq('status', 'pending').neq('method', 'razorpay');
      return Boolean(count);
    };

    await requireAdmin(body.company_id);
    if (await hasPendingPayment(body.company_id)) throw new HttpError(409, 'payment_pending', 'A payment is already waiting to be checked.');
    const frequency: Frequency = body.billing_frequency;
    const { sub, planName, amount, paidUntil } = await preparePurchase(db, body.company_id, body.plan_id, frequency);
    // Paying by hand while a mandate is running would charge twice.
    if (razorpayConfigured() && sub.razorpay_subscription_id && AUTOPAY_LIVE.includes((await fetchAutopay(sub.razorpay_subscription_id)).status)) {
      throw new HttpError(409, 'autopay_exists', 'Auto-pay is already on.');
    }
    const tax = Math.round(amount * GST_RATE * 100) / 100;
    const total = Math.round((amount + tax) * 100) / 100;

    if (body.action === 'checkout') {
      // A price and a QR code only: no invoice until the buyer says they have paid.
      const upi = vpa ? { payee, vpa, link: upiLink({ vpa, payee, amount: total, note: `${planName} plan` }) } : null;
      return { total, upi, razorpay: razorpayConfigured() };
    }

    if (!vpa) throw new HttpError(503, 'upi_not_configured');
    // One UPI transaction number pays once.
    const { count: used } = await db.from('payments').select('id', { count: 'exact', head: true }).eq('reference', body.reference).neq('status', 'failed');
    if (used) throw new HttpError(409, 'reference_used', 'That transaction number was already submitted.');
    const start = paidUntil ?? new Date();
    const invoice = assertDb(
      await db
        .from('invoices')
        .insert({
          company_id: body.company_id,
          subscription_id: sub.id,
          description: `${planName} plan — ${frequency}`,
          amount,
          tax_amount: tax,
          total,
          status: 'issued',
          due_at: new Date().toISOString(),
          period_start: start.toISOString(),
          period_end: addPeriod(start, frequency).toISOString(),
          plan_id: body.plan_id,
          billing_frequency: frequency,
          created_by: user!.id,
        })
        .select('id')
        .single(),
      'create invoice',
    );
    assertDb(
      await db
        .from('payments')
        .insert({
          company_id: body.company_id,
          invoice_id: invoice.id,
          subscription_id: sub.id,
          amount: total,
          method: 'upi',
          reference: body.reference,
          paid_on: istDateString(new Date()),
          status: 'pending',
          recorded_by: user!.id,
        })
        .select('id')
        .single(),
      'record upi payment',
    );
    await audit(db, { actor: user!.id, action: 'upi_payment_submitted', entity: 'invoices', entityId: invoice.id, companyId: body.company_id });
    return { ok: true };
  },
);

export const config: Config = { path: '/api/upi' };
