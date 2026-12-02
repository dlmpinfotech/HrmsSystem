import type { Config } from '@netlify/functions';
import { companySetupSchema } from '../../shared/schemas';
import { toE164Digits } from '../../shared/phone';
import { formatIst } from '../../shared/slots';
import { defineHandler, HttpError } from '../lib/http';
import { notify } from '../lib/notifications';
import { audit } from '../lib/settings';

/**
 * POST /api/onboarding/company — "Sign up with Google/Microsoft".
 * The person is already signed in (the provider confirmed the email) but belongs to no
 * company. This creates their company and free trial exactly like the email sign-up
 * (public.provision_trial), with them as the company admin.
 */
export default defineHandler(
  { name: 'onboarding-company', methods: ['POST'], auth: 'user', schema: companySetupSchema, rateLimit: { max: 5, windowSec: 3600 } },
  async ({ db, body, user, ipHash, siteUrl }) => {
    const me = user!;
    if (!me.email) throw new HttpError(400, 'email_required', 'Your sign-in has no email address.');

    // Only for logins with no access at all: not staff, not in a company, not an employee.
    const [{ data: profile }, { count: roles }, { count: memberships }, { count: employees }] = await Promise.all([
      db.from('profiles').select('is_active').eq('id', me.id).maybeSingle(),
      db.from('user_roles').select('user_id', { count: 'exact', head: true }).eq('user_id', me.id),
      db.from('company_memberships').select('id', { count: 'exact', head: true }).eq('user_id', me.id),
      db.from('employees').select('id', { count: 'exact', head: true }).eq('user_id', me.id),
    ]);
    if (profile && profile.is_active === false) throw new HttpError(403, 'forbidden');
    if ((roles ?? 0) + (memberships ?? 0) + (employees ?? 0) > 0) {
      throw new HttpError(409, 'already_has_access', 'This account already has access.');
    }

    const { data: companyId, error } = await db.rpc('provision_trial', {
      p_user: me.id,
      p_company_name: body.company_name,
      p_contact_name: body.contact_name,
      p_phone: body.phone,
      p_email: me.email,
      p_city: body.city ?? null,
      p_industry: body.industry ?? null,
      p_employee_count: body.employee_count ?? null,
      p_plan_key: body.plan_key,
      p_language: body.language,
      p_consent: body.consent,
    });
    if (error || !companyId) {
      console.error('[onboarding-company] provisioning failed', error?.message);
      if (error?.code === '23505') throw new HttpError(409, 'already_has_access', 'This account already has access.');
      throw new HttpError(500, 'provisioning_failed', 'We could not set up your trial. Please try again or contact us.');
    }

    if (body.whatsapp_opt_in) {
      await db.from('communication_consents').insert({
        phone: toE164Digits(body.phone), email: me.email, channel: 'whatsapp', granted: true,
        source: 'free_trial', ip_hash: ipHash, wording: 'Opted in to WhatsApp updates',
      });
    }

    const { data: sub } = await db.from('subscriptions').select('trial_end, plans(name)').eq('company_id', companyId).maybeSingle();
    const plan = sub?.plans as { name?: string } | { name?: string }[] | null | undefined;
    await notify(db, {
      key: 'trial_activation',
      email: me.email,
      phone: body.phone,
      whatsappConsent: body.whatsapp_opt_in,
      language: body.language,
      vars: {
        name: body.contact_name,
        company: body.company_name,
        plan: (Array.isArray(plan) ? plan[0]?.name : plan?.name) ?? '',
        trial_end: sub?.trial_end ? formatIst(sub.trial_end, body.language === 'ta' ? 'ta-IN' : 'en-IN').date : '',
        portal_url: `${siteUrl}/login`,
      },
      companyId,
      dedupeKey: `trial-activation:${companyId}`,
    });
    await audit(db, { actor: me.id, action: 'trial_signup', entity: 'companies', entityId: companyId, companyId, ipHash });

    return { ok: true, company_id: companyId };
  },
);

export const config: Config = { path: '/api/onboarding/company' };
