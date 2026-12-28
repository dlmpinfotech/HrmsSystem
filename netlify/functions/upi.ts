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
 *  • checkout: the server prices the plan and raises the invoice (the browser never sends an amount).
 *  • submit:   the buyer reports the UPI transaction number; the payment is saved as "pending".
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

    if (body.action === 'submit') {
      if (!vpa) throw new HttpError(503, 'upi_not_configured');
      const { data: invoice } = await db.from('invoices').select('id, company_id, subscription_id, total, status').eq('id', body.invoice_id).maybeSingle();
      if (!invoice) throw new HttpError(404, 'invoice_closed');
      await requireAdmin(invoice.company_id);
      if (!['issued', 'overdue'].includes(invoice.status)) throw new HttpError(409, 'invoice_closed', 'This invoice is already settled.');
      if (await hasPendingPayment(invoice.company_id)) throw new HttpError(409, 'payment_pending', 'A payment is already waiting to be checked.');
      // One UPI transaction number pays once.
      const { count: used } = await db.from('payments').select('id', { count: 'exact', head: true }).eq('reference', body.reference).neq('status', 'failed');
      if (used) throw new HttpError(409, 'reference_used', 'That transaction number was already submitted.');
      assertDb(
        await db
          .from('payments')
          .insert({
            company_id: invoice.company_id,
            invoice_id: invoice.id,
            subscription_id: invoice.subscription_id,
            amount: invoice.total,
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
      await audit(db, { actor: user!.id, action: 'upi_payment_submitted', entity: 'invoices', entityId: invoice.id, companyId: invoice.company_id });
      return { ok: true };
    }

    await requireAdmin(body.company_id);
    const frequency: Frequency = body.billing_frequency;
    if (await hasPendingPayment(body.company_id)) throw new HttpError(409, 'payment_pending', 'A payment is already waiting to be checked.');
    const { sub, planName, amount, paidUntil } = await preparePurchase(db, body.company_id, body.plan_id, frequency);
    // Paying by hand while a mandate is running would charge twice.
    if (razorpayConfigured() && sub.razorpay_subscription_id && AUTOPAY_LIVE.includes((await fetchAutopay(sub.razorpay_subscription_id)).status)) {
      throw new HttpError(409, 'autopay_exists', 'Auto-pay is already on.');
    }

    const tax = Math.round(amount * GST_RATE * 100) / 100;
    const total = Math.round((amount + tax) * 100) / 100;
    const start = paidUntil ?? new Date();

    // Replace this person's earlier unpaid checkout instead of piling up invoices.
    await db.from('invoices').update({ status: 'void' }).eq('subscription_id', sub.id).eq('created_by', user!.id).eq('status', 'issued');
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
          due_at: new Date(Date.now() + 7 * 86_400_000).toISOString(),
          period_start: start.toISOString(),
          period_end: addPeriod(start, frequency).toISOString(),
          created_by: user!.id,
        })
        .select('id, invoice_number')
        .single(),
      'create invoice',
    );
    const upi = vpa ? { payee, vpa, link: upiLink({ vpa, payee, amount: total, note: invoice.invoice_number }) } : null;
    return { invoice_id: invoice.id, invoice_number: invoice.invoice_number, total, upi, razorpay: razorpayConfigured() };
  },
);

export const config: Config = { path: '/api/upi' };
