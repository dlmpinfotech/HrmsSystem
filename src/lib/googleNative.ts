import { SocialLogin } from '@capgo/capacitor-social-login';
import { Capacitor } from '@capacitor/core';
import { env } from './env';
import { sb } from './supabase';

/**
 * Google sign-in inside the iPhone / Android app. Google blocks its web sign-in page in app
 * web views, so the app uses the phone's own Google account picker, then hands the ID token
 * to Supabase (`signInWithIdToken`). See docs/MOBILE.md for the Google Cloud clients it needs.
 */
let initialized: Promise<void> | null = null;

function init(): Promise<void> {
  if (!env.googleWebClientId) return Promise.reject(new Error('google_not_configured'));
  initialized ??= SocialLogin.initialize({
    google: {
      webClientId: env.googleWebClientId,
      iOSClientId: env.googleIosClientId || undefined,
      iOSServerClientId: env.googleWebClientId,
      mode: 'online',
    },
  }).catch((err: unknown) => {
    initialized = null;
    throw err;
  });
  return initialized;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

/** Opens the native Google account picker and signs the user in to Supabase. */
export async function signInWithGoogleNative(): Promise<void> {
  await init();
  // Google receives the hashed nonce; Supabase checks the raw one against it.
  const rawNonce = crypto.randomUUID();
  const nonce = await sha256Hex(rawNonce);
  // Android's stock activity already includes email + profile and rejects a scopes list.
  const options = Capacitor.getPlatform() === 'ios' ? { scopes: ['email', 'profile'], nonce } : { nonce };
  const res = await SocialLogin.login({ provider: 'google', options });
  const idToken = res.provider === 'google' && 'idToken' in res.result ? res.result.idToken : null;
  if (!idToken) throw new Error('google_no_token');
  const { error } = await sb().auth.signInWithIdToken({ provider: 'google', token: idToken, nonce: rawNonce });
  if (error) throw error;
}
