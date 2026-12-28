import { useEffect } from 'react';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Link, useLocation, useNavigate } from 'react-router-dom';
import { Bell, BellOff, CheckCheck, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { Tooltip } from '@/components/ui/primitives';
import { QueryState } from '@/components/shared/states';
import { PageHeader } from '@/components/shared/widgets';
import { HEADER_BUTTON } from '@/components/layout/AppShell';
import { useAuth } from '@/features/auth/AuthProvider';
import { formatRelative } from '@/lib/format';
import { sb, unwrap } from '@/lib/supabase';
import { cn } from '@/lib/utils';
import { notificationVars } from '@shared/appNotifications';

export interface AppNotification {
  id: string;
  kind: string;
  params: Record<string, unknown>;
  link: string | null;
  read_at: string | null;
  created_at: string;
}

const COLUMNS = 'id, kind, params, link, read_at, created_at';
const PREVIEW = 12;

/** Title and body for a notification, in the current language (same text the phone push shows). */
export function useNotificationText() {
  const { t, i18n } = useTranslation();
  return (n: Pick<AppNotification, 'kind' | 'params'>) => {
    const vars = notificationVars(n.params, i18n.language);
    return {
      title: t(`inbox.kind.${n.kind}.title`, { ...vars, defaultValue: t('inbox.title') }),
      body: t(`inbox.kind.${n.kind}.body`, { ...vars, defaultValue: '' }),
    };
  };
}

/** Unread count and the latest notifications, kept live (Realtime) with a slow poll as the safety net. */
export function useInbox(limit = PREVIEW, enabled = true) {
  const { user } = useAuth();
  const { t } = useTranslation();
  const text = useNotificationText();
  const queryClient = useQueryClient();
  const userId = user?.id;
  const on = enabled && Boolean(userId);

  const unread = useQuery({
    queryKey: ['inbox-unread', userId],
    enabled: on,
    refetchInterval: 60_000,
    queryFn: async () => {
      const { count, error } = await sb().from('app_notifications').select('id', { count: 'exact', head: true }).is('read_at', null);
      if (error) throw error;
      return count ?? 0;
    },
  });

  const items = useQuery({
    queryKey: ['inbox', userId, limit],
    enabled: on,
    refetchInterval: 120_000,
    queryFn: async () => unwrap(await sb().from('app_notifications').select(COLUMNS).order('created_at', { ascending: false }).limit(limit)) as AppNotification[],
  });

  useEffect(() => {
    if (!on) return;
    const channel = sb()
      .channel(`inbox:${userId}`)
      .on('postgres_changes', { event: '*', schema: 'public', table: 'app_notifications', filter: `user_id=eq.${userId}` }, (payload) => {
        void queryClient.invalidateQueries({ queryKey: ['inbox-unread', userId] });
        void queryClient.invalidateQueries({ queryKey: ['inbox', userId] });
        if (payload.eventType === 'INSERT') {
          const n = payload.new as AppNotification;
          const msg = text(n);
          toast(msg.title, { description: msg.body || undefined, icon: <Bell className="size-4" aria-hidden />, duration: 6000 });
        }
      })
      .subscribe();
    return () => void sb().removeChannel(channel);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [on, userId, queryClient, t]);

  return { unread: unread.data ?? 0, items, enabled: on };
}

function useInboxActions() {
  const queryClient = useQueryClient();
  const refresh = () => {
    void queryClient.invalidateQueries({ queryKey: ['inbox'] });
    void queryClient.invalidateQueries({ queryKey: ['inbox-unread'] });
  };
  const read = useMutation({
    mutationFn: async (ids: string[] | null) => unwrap(await sb().rpc('mark_notifications_read', { p_ids: ids })),
    onSuccess: refresh,
  });
  const remove = useMutation({
    mutationFn: async (id: string) => {
      const { error } = await sb().from('app_notifications').delete().eq('id', id);
      if (error) throw error;
    },
    onSuccess: refresh,
  });
  return { read, remove };
}

function Row({ n, onOpen, onDelete }: { n: AppNotification; onOpen: (n: AppNotification) => void; onDelete?: (n: AppNotification) => void }) {
  const { t, i18n } = useTranslation();
  const msg = useNotificationText()(n);
  const unread = !n.read_at;
  return (
    <div className={cn('group flex items-start gap-3 px-4 py-3 transition-colors hover:bg-muted/60', unread && 'bg-primary/5')}>
      <button type="button" onClick={() => onOpen(n)} className="flex min-w-0 flex-1 items-start gap-3 text-left">
        <span aria-hidden className={cn('mt-1.5 size-2 shrink-0 rounded-full', unread ? 'bg-primary' : 'bg-transparent')} />
        <span className="min-w-0 flex-1">
          <span className={cn('block text-sm', unread ? 'font-semibold' : 'font-medium')}>{msg.title}</span>
          {msg.body && <span className="mt-0.5 block text-sm text-muted-foreground">{msg.body}</span>}
          <time dateTime={n.created_at} className="mt-1 block text-xs text-muted-foreground">{formatRelative(n.created_at, i18n.language)}</time>
        </span>
        {unread && <span className="sr-only">{t('inbox.unread', { count: 1 })}</span>}
      </button>
      {onDelete && (
        <Button variant="ghost" size="icon-sm" className="opacity-60 hover:opacity-100 sm:opacity-0 sm:group-hover:opacity-100 sm:focus-visible:opacity-100" aria-label={t('inbox.delete')} onClick={() => onDelete(n)}>
          <Trash2 />
        </Button>
      )}
    </div>
  );
}

/** Opens the notification's screen and marks it read. */
function useOpen() {
  const navigate = useNavigate();
  const { read } = useInboxActions();
  return (n: AppNotification) => {
    if (!n.read_at) read.mutate([n.id]);
    if (n.link) navigate(n.link);
  };
}

/** The bell in the top bar: unread badge and the latest notifications. Everyone signed in has one. */
export function NotificationBell() {
  const { t } = useTranslation();
  const location = useLocation();
  const { unread, items, enabled } = useInbox();
  const { read } = useInboxActions();
  const open = useOpen();
  if (!enabled) return null;
  const label = unread ? `${t('inbox.open')} — ${t('inbox.unread', { count: unread })}` : t('inbox.open');
  const all = location.pathname.startsWith('/admin') ? '/admin/inbox' : '/portal/inbox';
  const list = items.data ?? [];

  return (
    <DropdownMenu>
      <Tooltip label={t('inbox.open')}>
        <DropdownMenuTrigger asChild>
          <Button variant="ghost" size="icon-sm" aria-label={label} className={cn('relative', HEADER_BUTTON)}>
            <Bell />
            {unread > 0 && (
              <span className="absolute -right-0.5 -top-0.5 inline-flex min-w-[18px] items-center justify-center rounded-full bg-destructive px-1 text-[10px] font-bold text-destructive-foreground">{unread > 99 ? '99+' : unread}</span>
            )}
          </Button>
        </DropdownMenuTrigger>
      </Tooltip>
      <DropdownMenuContent align="end" className="w-[min(92vw,24rem)] p-0">
        <div className="flex items-center justify-between gap-2 border-b px-4 py-3">
          <p className="text-sm font-semibold">{t('inbox.title')}</p>
          {unread > 0 && (
            <Button variant="ghost" size="sm" onClick={() => read.mutate(null)}><CheckCheck />{t('inbox.markAll')}</Button>
          )}
        </div>
        <div className="max-h-[min(70vh,26rem)] overflow-y-auto divide-y">
          {items.isLoading ? (
            <p className="px-4 py-8 text-center text-sm text-muted-foreground">{t('common.loading')}</p>
          ) : list.length === 0 ? (
            <div className="flex flex-col items-center gap-2 px-6 py-10 text-center">
              <BellOff className="size-6 text-muted-foreground" aria-hidden />
              <p className="text-sm font-medium">{t('inbox.empty')}</p>
              <p className="text-xs text-muted-foreground">{t('inbox.emptyHint')}</p>
            </div>
          ) : (
            list.map((n) => <Row key={n.id} n={n} onOpen={open} />)
          )}
        </div>
        <div className="border-t p-2">
          <Button variant="ghost" size="sm" className="w-full" asChild><Link to={all}>{t('inbox.viewAll')}</Link></Button>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

const PAGE = 30;

/** Full list (/portal/inbox and /admin/inbox). */
export function InboxPage() {
  const { t } = useTranslation();
  const { unread, items } = useInbox(PAGE * 4);
  const { read, remove } = useInboxActions();
  const open = useOpen();
  return (
    <div className="mx-auto max-w-3xl">
      <PageHeader
        title={t('inbox.title')}
        description={unread ? t('inbox.unread', { count: unread }) : t('inbox.empty')}
        actions={unread > 0 ? <Button variant="outline" onClick={() => read.mutate(null)}><CheckCheck />{t('inbox.markAll')}</Button> : undefined}
      />
      <QueryState query={items}>
        {(rows) =>
          rows.length === 0 ? (
            <div className="flex flex-col items-center gap-2 rounded-xl border bg-card px-6 py-14 text-center">
              <BellOff className="size-7 text-muted-foreground" aria-hidden />
              <p className="font-medium">{t('inbox.empty')}</p>
              <p className="text-sm text-muted-foreground">{t('inbox.emptyHint')}</p>
            </div>
          ) : (
            <div className="divide-y overflow-hidden rounded-xl border bg-card">
              {rows.map((n) => (
                <Row key={n.id} n={n} onOpen={open} onDelete={(x) => remove.mutate(x.id, { onSuccess: () => toast.success(t('inbox.deleted')) })} />
              ))}
            </div>
          )
        }
      </QueryState>
    </div>
  );
}
