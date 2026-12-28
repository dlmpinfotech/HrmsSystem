import { useEffect } from 'react';
import { Capacitor } from '@capacitor/core';
import { useQueryClient } from '@tanstack/react-query';
import { useNavigate } from 'react-router-dom';
import { useAuth } from '@/features/auth/AuthProvider';
import { isNativeApp } from './native';
import { sb } from './supabase';
import { PUSH_TOKEN_KEY } from './pushToken';
import { storage } from './utils';

/**
 * Phone push (Android and iPhone apps). After sign-in the app asks permission, gets this phone's
 * push token and registers it for the signed-in person; the server (netlify/lib/push.ts) then sends
 * every notification the database raises. Tapping one opens the right screen.
 * Signing out removes the token so the next person is not shown the previous person's alerts.
 */
async function plugin() {
  return (await import('@capacitor/push-notifications')).PushNotifications;
}

/** Mounted once, inside the router and auth provider. Does nothing in a browser. */
export function PushRegistrar() {
  const { user } = useAuth();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const userId = user?.id;

  useEffect(() => {
    if (!isNativeApp || !userId) return;
    let cancelled = false;
    const handles: { remove: () => Promise<void> }[] = [];

    void (async () => {
      try {
        const push = await plugin();
        let permission = await push.checkPermissions();
        if (permission.receive === 'prompt' || permission.receive === 'prompt-with-rationale') permission = await push.requestPermissions();
        if (permission.receive !== 'granted' || cancelled) return;

        handles.push(
          await push.addListener('registration', ({ value }) => {
            storage.set(PUSH_TOKEN_KEY, value);
            void sb().rpc('register_device', { p_token: value, p_platform: Capacitor.getPlatform() === 'ios' ? 'ios' : 'android' });
          }),
          // A notification arrived while the app is open: refresh the bell (the in-app toast comes from Realtime).
          await push.addListener('pushNotificationReceived', () => {
            void queryClient.invalidateQueries({ queryKey: ['inbox'] });
            void queryClient.invalidateQueries({ queryKey: ['inbox-unread'] });
          }),
          await push.addListener('pushNotificationActionPerformed', ({ notification }) => {
            const link = (notification.data as { link?: string } | undefined)?.link;
            // Only paths inside the app; never an address from outside.
            if (link && link.startsWith('/') && !link.startsWith('//')) navigate(link);
          }),
          await push.addListener('registrationError', () => undefined),
        );
        if (Capacitor.getPlatform() === 'android') await push.createChannel({ id: 'default', name: 'HRMS notifications', importance: 4, visibility: 1 });
        await push.register();
      } catch {
        /* no push on this phone (e.g. iPhone app built without the Push capability): the in-app bell still works */
      }
    })();

    return () => {
      cancelled = true;
      for (const h of handles) void h.remove();
    };
  }, [userId, navigate, queryClient]);

  return null;
}
