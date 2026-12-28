import { api } from './api';
import { isNativeApp } from './native';
import { sb, supabase } from './supabase';
import { storage } from './utils';

/** Kept apart from lib/push.tsx so the auth provider can use it without importing itself back. */
export const PUSH_TOKEN_KEY = 'hrms.push-token';

/** Called before sign-out, while the session still works. Never blocks sign-out for long. */
export async function forgetPushToken(): Promise<void> {
  const token = storage.get(PUSH_TOKEN_KEY);
  if (!isNativeApp || !token || !supabase) return;
  storage.remove(PUSH_TOKEN_KEY);
  try {
    await Promise.race([sb().rpc('unregister_device', { p_token: token }), new Promise((resolve) => setTimeout(resolve, 4000))]);
  } catch {
    /* the server also drops tokens the phone no longer accepts */
  }
}

let nudgeTimer: ReturnType<typeof setTimeout> | undefined;

/** "Something changed": ask the server to send waiting phone notifications now (debounced). */
export function nudgePush(): void {
  if (!supabase) return;
  clearTimeout(nudgeTimer);
  nudgeTimer = setTimeout(() => {
    void supabase?.auth.getSession().then(({ data }) => {
      if (data.session) void api('/push', { method: 'POST' }).catch(() => undefined);
    });
  }, 2000);
}
