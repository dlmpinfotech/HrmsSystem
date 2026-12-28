import { useTranslation } from 'react-i18next';
import { CalendarClock, Users, UserCog } from 'lucide-react';
import { StatusBadge } from '@/components/shared/widgets';
import { useCompanySubscription } from '@/features/subscriptions/billing';
import { daysUntil, formatCurrency, formatDate } from '@/lib/format';

/** The current plan at a glance: price, what is left of the trial or period, and the limits. */
export function PlanHero({ companyId }: { companyId: string }) {
  const { t, i18n } = useTranslation();
  const lang = i18n.language;
  const sub = useCompanySubscription(companyId).data?.current;
  if (!sub) return null;

  const trial = sub.status === 'trialing';
  const start = trial ? sub.trial_start : sub.current_period_start;
  const end = trial ? sub.trial_end : sub.current_period_end;
  const left = Math.max(daysUntil(end) ?? 0, 0);
  const span = start && end ? Math.max(1, Math.round((new Date(end).getTime() - new Date(start).getTime()) / 86_400_000)) : 0;
  const used = span ? Math.min(100, Math.max(0, ((span - left) / span) * 100)) : 0;
  const limits = [
    { icon: Users, label: t('subs.employeeLimit'), value: sub.plans?.employee_limit ?? t('subs.unlimited') },
    { icon: UserCog, label: t('subs.userLimit'), value: sub.plans?.user_limit ?? t('subs.unlimited') },
  ];

  return (
    <div className="overflow-hidden rounded-2xl border bg-gradient-to-br from-primary/15 via-card to-brand-2/10 p-6 shadow-sm">
      <div className="flex flex-col gap-6 lg:flex-row lg:items-center lg:justify-between">
        <div>
          <div className="flex items-center gap-2 text-sm text-muted-foreground">{t('subs.plan')} <StatusBadge value={sub.status} /></div>
          <p className="mt-1 font-display text-3xl font-extrabold">{sub.plans?.name}</p>
          <p className="mt-1 text-sm">
            {Number(sub.amount) > 0 ? (
              <><strong className="text-lg tabular">{formatCurrency(sub.amount, lang)}</strong> <span className="text-muted-foreground">{t('pricing.plusGst')} · {t(`billing.${sub.billing_frequency}`)}</span></>
            ) : (
              <strong>{t('checkout.free')}</strong>
            )}
          </p>
        </div>
        {end && (
          <div className="w-full lg:max-w-xs">
            <p className="flex items-center gap-2 text-sm font-semibold"><CalendarClock className="size-4 shrink-0 text-primary" aria-hidden />{t('checkout.daysLeft', { count: left })}</p>
            {span > 0 && (
              <div className="mt-2 h-2 overflow-hidden rounded-full bg-muted" role="progressbar" aria-valuenow={Math.round(used)} aria-valuemin={0} aria-valuemax={100} aria-label={t('checkout.daysLeft', { count: left })}>
                <div className="h-full rounded-full bg-primary" style={{ width: `${used}%` }} />
              </div>
            )}
            <p className="mt-1.5 text-xs text-muted-foreground">{t(trial ? 'subs.trialEnds' : sub.cancel_at_period_end ? 'subs.endsOn' : 'subs.renewsOn')}: {formatDate(end, lang)}</p>
          </div>
        )}
        <dl className="flex gap-3">
          {limits.map((l) => (
            <div key={l.label} className="min-w-32 rounded-xl border bg-card/80 px-4 py-3">
              <dt className="flex items-center gap-1.5 text-xs text-muted-foreground"><l.icon className="size-3.5 shrink-0" aria-hidden />{l.label}</dt>
              <dd className="mt-1 text-xl font-bold tabular">{l.value}</dd>
            </div>
          ))}
        </dl>
      </div>
      {sub.cancel_at_period_end && <p className="mt-4 rounded-lg bg-warning/10 p-3 text-sm text-warning">{t('subs.cancelScheduled')}</p>}
    </div>
  );
}
