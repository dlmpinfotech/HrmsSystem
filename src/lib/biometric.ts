import type { Session } from '@supabase/supabase-js';
import { isNativeApp } from './native';
import { sb } from './supabase';
import { storage } from './utils';

/**
 * Fingerprint / Face login for the phone apps.
 *
 * After a normal sign-in the user can switch this on. The session's refresh token is then kept in the
 * phone's secure storage (Android Keystore / iPhone Keychain) and only read back after the phone's own
 * fingerprint / Face ID check passes. Signing in with it just asks Supabase for a fresh session from that
 * token, so everything else (roles, two-step sign-in level, RLS) behaves exactly like a password sign-in.
 * The website has no biometric option.
 */
const FLAG_KEY = 'hrms.biometric';
const SERVER = 'hrms-cloud-biometric';

interface Flag {
  userId: string;
  email: string;
}

export function biometricFlag(): Flag | null {
  const raw = storage.get(FLAG_KEY);
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<Flag>;
    return v.userId && v.email ? { userId: v.userId, email: v.email } : null;
  } catch {
    return null;
  }
}

export const biometricEnabledFor = (userId: string | null | undefined): boolean => Boolean(userId) && biometricFlag()?.userId === userId;

async function plugin() {
  return (await import('@capgo/capacitor-native-biometric')).NativeBiometric;
}

/** True only inside the phone app on a phone that has a fingerprint / face enrolled. */
export async function biometricSupported(): Promise<boolean> {
  if (!isNativeApp) return false;
  try {
    return (await (await plugin()).isAvailable({ useFallback: false })).isAvailable;
  } catch {
    return false;
  }
}

const prompt = (reasonKey: { title: string; reason: string }) => ({ reason: reasonKey.reason, title: reasonKey.title, negativeButtonText: 'Cancel', useFallback: false, maxAttempts: 3 });

/** Checks the fingerprint / face, then stores this session's token. Throws if the check fails. */
export async function enableBiometric(session: Session, text: { title: string; reason: string }): Promise<void> {
  const bio = await plugin();
  await bio.verifyIdentity(prompt(text));
  await bio.setCredentials({ username: session.user.id, password: session.refresh_token, server: SERVER });
  storage.set(FLAG_KEY, JSON.stringify({ userId: session.user.id, email: session.user.email ?? '' }));
}

export async function disableBiometric(): Promise<void> {
  storage.remove(FLAG_KEY);
  if (!isNativeApp) return;
  try {
    await (await plugin()).deleteCredentials({ server: SERVER });
  } catch {
    /* nothing stored */
  }
}

/** Supabase rotates refresh tokens, so keep the stored copy current (no prompt needed to write). */
export async function syncBiometricToken(session: Session | null): Promise<void> {
  if (!isNativeApp || !session || !biometricEnabledFor(session.user.id)) return;
  try {
    await (await plugin()).setCredentials({ username: session.user.id, password: session.refresh_token, server: SERVER });
  } catch {
    /* next refresh will retry */
  }
}

/** Fingerprint / face check → fresh session. Throws `cancelled`, or `invalid` (token no longer works). */
export async function signInWithBiometric(text: { title: string; reason: string }): Promise<void> {
  const bio = await plugin();
  try {
    await bio.verifyIdentity(prompt(text));
  } catch {
    throw new Error('cancelled');
  }
  const { password: refreshToken } = await bio.getCredentials({ server: SERVER });
  const { data, error } = await sb().auth.refreshSession({ refresh_token: refreshToken });
  if (error || !data.session) {
    await disableBiometric(); // revoked or expired elsewhere — sign in with the password once, then turn it on again
    throw new Error('invalid');
  }
  await syncBiometricToken(data.session);
}
