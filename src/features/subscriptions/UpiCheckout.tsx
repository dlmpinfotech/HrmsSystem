import { useEffect, useState } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { CreditCard, Repeat, Smartphone } from 'lucide-react';
import QRCode from 'qrcode';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { SelectField, TextField } from '@/components/shared/Field';
import { useAllPlans, useCompanySubscription } from '@/features/subscriptions/billing';
import { api, errorKey } from '@/lib/api';
import { openRazorpay } from '@/lib/razorpay';
import { formatCurrency, formatDate } from '@/lib/format';
import { periodAmount, type Frequency } from '@shared/billing';
import { BILLING_FREQUENCIES, GST_RATE } from '@shared/constants';

interface Checkout {
  invoice_id: string;
  invoice_number: string;
  total: number;
  upi: { payee: string; vpa: string; link: string } | null;
  razorpay: boolean;
}

/** Buy or renew a plan: Razorpay (confirmed automatically), or a direct UPI transfer that staff check. */
export function UpiCheckout({ companyId }: { companyId: string }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const queryClient = useQueryClient();
  const plans = useAllPlans();
  const sub = useCompanySubscription(companyId).data?.current;
  const [planId, setPlanId] = useState('');
  const [frequency, setFrequency] = useState<Frequency>('monthly');
  const [order, setOrder] = useState<Checkout | null>(null);
  const [qr, setQr] = useState('');
  const [utr, setUtr] = useState('');
  const [sent, setSent] = useState<'upi' | 'razorpay' | null>(null);

  const paying = sub?.status === 'active' || sub?.status === 'past_due';
  const options = (plans.data ?? []).filter((p) => p.is_active && p.is_public && periodAmount(p, 'monthly') > 0);
  const chosen = paying ? sub.plan_id : planId || (options.some((p) => p.id === sub?.plan_id) ? sub!.plan_id : options[0]?.id ?? '');
  const every = paying ? (sub.billing_frequency as Frequency) : frequency;
  const plan = options.find((p) => p.id === chosen);
  const price = paying ? Number(sub.amount) : plan ? periodAmount(plan, every) : 0;

  useEffect(() => {
    setQr('');
    if (order?.upi) void QRCode.toDataURL(order.upi.link, { width: 440, margin: 1 }).then(setQr);
  }, [order]);

  const onError = (err: unknown) => toast.error(t(errorKey(err), { defaultValue: t('errors.generic') }));
  const checkout = useMutation({
    mutationFn: () => api<Checkout>('/upi', { method: 'POST', body: { action: 'checkout', company_id: companyId, plan_id: chosen, billing_frequency: every } }),
    onSuccess: async (data) => {
      setOrder(data);
      await queryClient.invalidateQueries({ queryKey: ['billing', companyId] });
    },
    onError,
  });
  const submit = useMutation({
    mutationFn: () => api('/upi', { method: 'POST', body: { action: 'submit', invoice_id: order!.invoice_id, reference: utr } }),
    onSuccess: async () => {
      setSent('upi');
      await queryClient.invalidateQueries({ queryKey: ['billing', companyId] });
    },
    onError,
  });

  const online = useMutation({
    mutationFn: async () => {
      const gateway = await api<{ order_id: string; amount: number; currency: string; key_id: string }>('/razorpay', { method: 'POST', body: { invoice_id: order!.invoice_id } });
      return openRazorpay({ ...gateway, description: order!.invoice_number });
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
  if (paying && price === 0) return null;

  return (
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2"><Smartphone className="size-4 text-primary" aria-hidden />{t('upi.title')}</CardTitle>
      </CardHeader>
      <CardContent className="space-y-4">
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
          <>
            <div className="grid gap-3 sm:grid-cols-2">
              <SelectField label={t('subs.plan')} value={chosen} disabled={paying} onChange={(e) => setPlanId(e.target.value)}>
                {options.map((p) => <option key={p.id} value={p.id}>{p.name}</option>)}
              </SelectField>
              <SelectField label={t('subs.billing')} value={every} disabled={paying} onChange={(e) => setFrequency(e.target.value as Frequency)}>
                {BILLING_FREQUENCIES.filter((f) => !plan || plan.billing_frequencies.includes(f)).map((f) => <option key={f} value={f}>{t(`billing.${f}`)}</option>)}
              </SelectField>
            </div>
            {price > 0 && <p className="text-sm">{t('billing.total')}: <strong className="text-lg tabular">{formatCurrency(price * (1 + GST_RATE), lang)}</strong> <span className="text-muted-foreground">{t('upi.inclGst')}</span></p>}
            <div className="flex flex-wrap gap-2">
              <Button disabled={!chosen} loading={checkout.isPending} onClick={() => checkout.mutate()}>{t('upi.pay')}</Button>
              {autopay.data?.available && <Button variant="outline" disabled={!chosen} loading={startAutopay.isPending} onClick={() => startAutopay.mutate()}><Repeat />{t('autopay.turnOn')}</Button>}
            </div>
            {autopay.data?.available && <p className="text-xs text-muted-foreground">{t('autopay.hint')}</p>}
          </>
        ) : (
          <>
            {order.razorpay && (
              <div className="space-y-2">
                <p className="text-sm">{t('billing.total')}: <strong className="text-lg tabular">{formatCurrency(order.total, lang)}</strong></p>
                <Button className="w-full" loading={online.isPending} onClick={() => online.mutate()}><CreditCard />{t('upi.online')}</Button>
                {!order.upi && <Button variant="ghost" onClick={() => setOrder(null)}>{t('common.cancel')}</Button>}
              </div>
            )}
            {order.upi && <>
            <div className="flex flex-col items-center gap-2 text-center">
              {qr && <img src={qr} alt={t('upi.qrAlt')} className="size-56 rounded-xl border bg-card p-2" />}
              <p className="text-2xl font-bold tabular">{formatCurrency(order.total, lang)}</p>
              <p className="text-sm text-muted-foreground">{order.upi.payee} · {order.upi.vpa} · {order.invoice_number}</p>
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
  );
}
