import type { LucideIcon } from 'lucide-react';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { cn } from '@/lib/utils';

/**
 * One block on the Security page: an icon tile, a title, an optional status badge, and the body.
 * Cards in the same row stretch to equal height; `actions` stays at the bottom, full width on phones.
 */
export function SecuritySection({ icon: Icon, title, status, children, actions, className }: {
  icon: LucideIcon;
  title: string;
  status?: React.ReactNode;
  children: React.ReactNode;
  actions?: React.ReactNode;
  className?: string;
}) {
  return (
    <Card className={cn('flex h-full flex-col', className)}>
      <CardHeader className="flex-row items-start gap-3 space-y-0 p-4 pb-2 sm:p-5 sm:pb-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-primary/10 text-primary" aria-hidden><Icon className="size-5" /></span>
        <CardTitle className="min-w-0 flex-1 self-center text-balance">{title}</CardTitle>
        {status && <span className="shrink-0 self-center">{status}</span>}
      </CardHeader>
      <CardContent className="flex flex-1 flex-col gap-3 p-4 pt-1 sm:p-5 sm:pt-2">
        <div className="flex flex-1 flex-col gap-3">{children}</div>
        {actions && <div className="flex flex-col gap-2 pt-1 sm:flex-row sm:flex-wrap [&>button]:w-full sm:[&>button]:w-auto">{actions}</div>}
      </CardContent>
    </Card>
  );
}
