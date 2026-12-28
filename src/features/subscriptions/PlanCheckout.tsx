import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Check, CreditCard, Repeat, ShieldCheck, Smartphone } from 'lucide-react';
import QRCode from 'qrcode';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { WhatsAppButton } from '@/components/shared/brand';
import { TextField } from '@/components/shared/Field';
import { useAllPlans, useCompanySubscription } from '@/features/subscriptions/billing';
import { api, errorKey } from '@/lib/api';
import { openRazorpay } from '@/lib/razorpay';
import { planFeatureText } from '@/features/subscriptions/plans';
import { cn } from '@/lib/utils';
import { formatCurrency, formatDate } from '@/lib/format';
import { periodAmount, type Frequency } from '@shared/billing';
import { BILLING_FREQUENCIES, GST_RATE } from '@shared/constants';

interface Checkout {
  total: number;
  upi: { payee: string; vpa: string; link: string } | null;
  razorpay: boolean;
}

/** Buy or renew a plan: Razorpay (confirmed automatically), or a direct UPI transfer that staff check. */
export function PlanCheckout({ companyId }: { companyId: string }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const queryClient = useQueryClient();
  const plans = useAllPlans();
  const sub = useCompanySubscription(companyId).data?.current;
  const [planId, setPlanId] = useState('');
  const [frequency, setFrequency] = useState<Frequency | null>(null);
  const [order, setOrder] = useState<Checkout | null>(null);
  const [qr, setQr] = useState('');
  const [utr, setUtr] = useState('');
  const [sent, setSent] = useState<'upi' | 'razorpay' | null>(null);

  const paying = sub?.status === 'active' || sub?.status === 'past_due';
  const options = (plans.data ?? []).filter((p) => p.is_active && p.is_public && periodAmount(p, 'monthly') > 0);
  const chosen = planId || (options.some((p) => p.id === sub?.plan_id) ? sub!.plan_id : options[0]?.id ?? '');
  const every = frequency ?? (paying ? (sub.billing_frequency as Frequency) : 'monthly');
  const plan = options.find((p) => p.id === chosen);
  // Renewing keeps the agreed price; anything else is priced from the plan list (the server decides).
  const renewing = paying && chosen === sub.plan_id && every === sub.billing_frequency;
  const price = renewing ? Number(sub.amount) : plan ? periodAmount(plan, every) : 0;

  useEffect(() => {
    setQr('');
    if (order?.upi) void QRCode.toDataURL(order.upi.link, { width: 440, margin: 1 }).then(setQr);
  }, [order]);

  const onError = (err: unknown) => toast.error(t(errorKey(err), { defaultValue: t('errors.generic') }));
  const checkout = useMutation({
    mutationFn: () => api<Checkout>('/upi', { method: 'POST', body: { action: 'checkout', company_id: companyId, plan_id: chosen, billing_frequency: every } }),
    onSuccess: async (data) => {
      setOrder(data);
      if (data.razorpay && !data.upi) online.mutate();
    },
    onError,
  });
  const submit = useMutation({
    mutationFn: () => api('/upi', { method: 'POST', body: { action: 'submit', company_id: companyId, plan_id: chosen, billing_frequency: every, reference: utr } }),
    onSuccess: async () => {
      setSent('upi');
      await queryClient.invalidateQueries({ queryKey: ['billing', companyId] });
    },
    onError,
  });

  const online = useMutation({
    mutationFn: async () => {
      const gateway = await api<{ order_id: string; amount: number; currency: string; key_id: string }>('/razorpay', { method: 'POST', body: { company_id: companyId, plan_id: chosen, billing_frequency: every } });
      return openRazorpay({ ...gateway, description: 'HRMS Cloud' });
    },
    onSuccess: async (paid) => {
      if (paid) setSent('razorpay');
      await queryClient.invalidateQueries({ queryKey: ['billing', companyId] });
    },
    onError,
  });

  const autopay = useQuery({
    queryKey: ['autopay', companyId],
    queryFn: () => api<{ available: boolean; test: boolean; active: boolean; next_charge: string | null }>('/autopay', { method: 'POST', body: { action: 'status', company_id: companyId } }),
  });
  // Razorpay reports the mandate a moment after its window closes, so look again shortly.
  const recheck = () => {
    void queryClient.invalidateQueries({ queryKey: ['autopay', companyId] });
    window.setTimeout(() => void queryClient.invalidateQueries({ queryKey: ['autopay', companyId] }), 4000);
  };
  const startAutopay = useMutation({
    mutationFn: async () => {
      const mandate = await api<{ subscription_id: string; key_id: string; description: string }>('/autopay', { method: 'POST', body: { action: 'start', company_id: companyId, plan_id: chosen, billing_frequency: every } });
      return openRazorpay(mandate);
    },
    onSuccess: (approved) => {
      if (approved) toast.success(t('autopay.started'));
      recheck();
    },
    onError,
  });
  const stopAutopay = useMutation({
    mutationFn: () => api('/autopay', { method: 'POST', body: { action: 'cancel', company_id: companyId } }),
    onSuccess: () => {
      toast.success(t('autopay.stopped'));
      recheck();
    },
    onError,
  });

  // A free plan has nothing to pay.
  if (paying && Number(sub.amount) === 0) return null;

  const contactOnly = (plans.data ?? []).filter((p) => p.is_active && p.is_public && !(periodAmount(p, 'monthly') > 0));
  const offered = BILLING_FREQUENCIES.filter((f) => options.some((p) => p.billing_frequencies.includes(f)));
  const months = { monthly: 1, quarterly: 3, yearly: 12 } as const;
  const saving = plan?.price_monthly && plan.price_yearly ? Math.round((1 - plan.price_yearly / (plan.price_monthly * 12)) * 100) : 0;
  const gst = Math.round(price * GST_RATE * 100) / 100;
  const locked = Boolean(order) || Boolean(autopay.data?.active);

  return (
    <section className="space-y-5" aria-labelledby="choose-plan">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <h2 id="choose-plan" className="font-display text-xl font-bold">{t(renewing ? 'checkout.renew' : 'checkout.choose')}</h2>
          <div role="group" aria-label={t('subs.billing')} className="inline-flex flex-wrap self-start rounded-xl border bg-card p-1 shadow-sm">
            {offered.map((f) => (
              <button
                key={f}
                type="button"
                aria-pressed={every === f}
                disabled={locked}
                onClick={() => setFrequency(f)}
                className={cn('flex min-h-9 items-center gap-2 rounded-lg px-4 text-sm font-semibold transition-colors disabled:opacity-60', every === f ? 'bg-primary text-primary-foreground shadow' : 'text-muted-foreground hover:text-foreground')}
              >
                {t(`billing.${f}`)}
                {f === 'yearly' && saving > 0 && <span className={cn('rounded-full px-1.5 text-[11px]', every === f ? 'bg-primary-foreground/20' : 'bg-success/15 text-success')}>{t('checkout.save', { percent: saving })}</span>}
              </button>
            ))}
          </div>
      </div>

      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {options.map((p) => {
          const selected = p.id === chosen;
          const available = p.billing_frequencies.includes(every);
          const amount = paying && p.id === sub.plan_id && every === sub.billing_frequency ? Number(sub.amount) : periodAmount(p, every);
          return (
            <button
              key={p.id}
              type="button"
              aria-pressed={selected}
              disabled={locked || !available}
              onClick={() => setPlanId(p.id)}
              className={cn(
                'relative flex flex-col rounded-2xl border-2 bg-card p-5 text-left transition hover:-translate-y-0.5 hover:shadow-lg focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:pointer-events-none',
                selected ? 'border-primary shadow-lg ring-4 ring-primary/10' : 'border-border',
                !available && 'opacity-50',
              )}
            >
              {p.is_featured && <span className="absolute -top-3 left-5 rounded-full bg-primary px-3 py-0.5 text-xs font-bold text-primary-foreground">{t('checkout.popular')}</span>}
              <span className="flex items-center justify-between gap-2">
                <span className="font-display text-lg font-bold">{p.name}</span>
                <span className={cn('flex size-6 shrink-0 items-center justify-center rounded-full border-2', selected ? 'border-primary bg-primary text-primary-foreground' : 'border-border')} aria-hidden>
                  {selected && <Check className="size-3.5" />}
                </span>
              </span>
              <span className="mt-3 block">
                <span className="text-3xl font-extrabold tabular">{formatCurrency(Math.round(amount / months[every]), lang)}</span>
                <span className="text-sm text-muted-foreground"> {t('checkout.perMonth')}</span>
              </span>
              <span className="text-xs text-muted-foreground">{every === 'monthly' ? t('pricing.plusGst') : t('checkout.billedAs', { amount: formatCurrency(amount, lang) })}</span>
              {sub?.plan_id === p.id && <Badge tone="primary" className="mt-2 self-start">{t('checkout.current')}</Badge>}
              <ul className="mt-4 space-y-2 border-t pt-4 text-sm">
                {p.features.map((f, i) => (
                  <li key={i} className="flex gap-2"><Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />{planFeatureText(f, lang)}</li>
                ))}
              </ul>
            </button>
          );
        })}
        {contactOnly.map((p) => (
          <div key={p.id} className="flex flex-col rounded-2xl border-2 border-dashed bg-muted/30 p-5">
            <p className="font-display text-lg font-bold">{p.name}</p>
            <p className="mt-3 text-2xl font-extrabold">{t('checkout.custom')}</p>
            <ul className="my-4 space-y-2 border-t pt-4 text-sm">
              {p.features.map((f, i) => (
                <li key={i} className="flex gap-2"><Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />{planFeatureText(f, lang)}</li>
              ))}
            </ul>
            <div className="mt-auto"><WhatsAppButton intent="sales_support" size="default">{t('checkout.talk')}</WhatsAppButton></div>
          </div>
        ))}
      </div>

      <Card className="overflow-hidden">
        <CardHeader className="border-b bg-muted/40 py-4">
          <CardTitle className="flex items-center gap-2"><CreditCard className="size-4 text-primary" aria-hidden />{t('checkout.summary')}</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4 pt-5">
        {autopay.data?.test && <p className="rounded-lg bg-warning/10 p-3 text-sm text-warning">{t('autopay.testMode')}</p>}
        {autopay.data?.active ? (
          <div className="space-y-3">
            <p role="status" className="rounded-lg bg-success/10 p-3 text-sm text-success">
              {autopay.data.next_charge ? t('autopay.onNext', { date: formatDate(autopay.data.next_charge, lang) }) : t('autopay.on')}
            </p>
            <Button variant="outline" loading={stopAutopay.isPending} onClick={() => stopAutopay.mutate()}>{t('autopay.stop')}</Button>
          </div>
        ) : sent ? (
          <p role="status" className="rounded-lg bg-success/10 p-3 text-sm text-success">{t(sent === 'razorpay' ? 'upi.sentOnline' : 'upi.sent')}</p>
) : !order ? (
          <div className="grid gap-6 lg:grid-cols-[1fr_22rem]">
            <div>
              <div className="flex flex-wrap items-center gap-2">
                <p className="font-display text-lg font-bold">{plan?.name ?? '—'}</p>
                <Badge tone="primary">{t(`billing.${every}`)}</Badge>
              </div>
              <p className="mt-4 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{t('checkout.youGet')}</p>
              <ul className="mt-2 grid gap-2 text-sm sm:grid-cols-2">
                {plan?.features.map((f, i) => (
                  <li key={i} className="flex gap-2"><Check className="mt-0.5 size-4 shrink-0 text-success" aria-hidden />{planFeatureText(f, lang)}</li>
                ))}
              </ul>
              {paying && !renewing && <p className="mt-4 rounded-lg bg-primary/10 p-3 text-sm">{t('checkout.changeNote')}</p>}
            </div>
            <div className="space-y-4 rounded-2xl border bg-muted/40 p-5">
              <dl className="space-y-2 text-sm">
                <div className="flex justify-between gap-4"><dt className="text-muted-foreground">{t('subs.amount')}</dt><dd className="tabular">{formatCurrency(price, lang)}</dd></div>
                <div className="flex justify-between gap-4"><dt className="text-muted-foreground">{t('checkout.gst', { rate: GST_RATE * 100 })}</dt><dd className="tabular">{formatCurrency(gst, lang)}</dd></div>
                <div className="flex flex-wrap items-baseline justify-between gap-x-4 border-t border-dashed pt-3"><dt className="font-semibold">{t('billing.total')}</dt><dd className="text-3xl font-extrabold tabular">{formatCurrency(price + gst, lang)}</dd></div>
              </dl>
              <Button size="lg" className="w-full" disabled={!chosen || !(price > 0)} loading={checkout.isPending} onClick={() => checkout.mutate()}><CreditCard />{t('upi.pay')}</Button>
              {autopay.data?.available && (!paying || renewing) && <Button size="lg" variant="outline" className="w-full" disabled={!chosen} loading={startAutopay.isPending} onClick={() => startAutopay.mutate()}><Repeat />{t('autopay.turnOn')}</Button>}
              <p className="flex items-start gap-1.5 text-xs text-muted-foreground"><ShieldCheck className="size-4 shrink-0 text-success" aria-hidden />{t('checkout.secure')}</p>
              {autopay.data?.available && (!paying || renewing) && <p className="text-xs text-muted-foreground">{t('autopay.hint')}</p>}
            </div>
          </div>
        ) : (
          <>
            {order.razorpay && (
              <div className="space-y-2">
                <p className="text-sm">{t('billing.total')}: <strong className="text-lg tabular">{formatCurrency(order.total, lang)}</strong></p>
                <Button className="w-full" loading={online.isPending} onClick={() => online.mutate()}><CreditCard />{t('upi.online')}</Button>
                {!order.upi && <Button variant="outline" className="w-full" onClick={() => setOrder(null)}>{t('checkout.back')}</Button>}
              </div>
            )}
            {order.upi && <>
            <div className="flex flex-col items-center gap-2 text-center">
              {qr && <img src={qr} alt={t('upi.qrAlt')} className="size-56 rounded-xl border bg-card p-2" />}
              <p className="text-2xl font-bold tabular">{formatCurrency(order.total, lang)}</p>
              <p className="text-sm text-muted-foreground">{order.upi.payee} · {order.upi.vpa}</p>
              <p className="text-sm">{t('upi.scan')}</p>
              <Button asChild variant="outline" className="md:hidden"><a href={order.upi.link}><Smartphone />{t('upi.openApp')}</a></Button>
            </div>
            <form className="space-y-3 border-t pt-4" onSubmit={(e) => { e.preventDefault(); submit.mutate(); }}>
              <TextField label={t('upi.utr')} hint={t('upi.utrHint')} inputMode="numeric" maxLength={12} value={utr} onChange={(e) => setUtr(e.target.value.replace(/\D/g, ''))} />
              <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={utr.length !== 12} loading={submit.isPending}>{t('upi.confirm')}</Button>
                <Button type="button" variant="ghost" onClick={() => setOrder(null)}>{t('common.cancel')}</Button>
              </div>
            </form>
            </>}
          </>
        )}
      </CardContent>
    </Card>
    </section>
  );
}
