import type { Session } from '@supabase/supabase-js';
import { isNativeApp } from './native';
import { sb } from './supabase';
import { storage } from './utils';

/**
 * Fingerprint / Face login for the phone apps.
 *
 * After a normal sign-in the user can switch this on. The session's refresh token is then kept in the
 * phone's secure storage (Android Keystore / iPhone Keychain), locked so that the phone itself releases it
 * only after a fingerprint / Face ID check. Only strong biometrics count: Face ID, Touch ID and Android
 * "Class 3" sensors, which must resist photos and fake fingers. Liveness is checked by the phone, not here.
 * Signing in with the token just asks Supabase for a fresh session, so everything else (roles, two-step sign-in level, RLS) behaves exactly like a password sign-in.
 * The website uses passkeys instead (Windows Hello, Touch ID, …) — see lib/passkey.ts.
 */
const FLAG_KEY = 'hrms.biometric.v2';
const TOKEN_KEY = 'hrms-cloud-refresh-token';
/** Earlier builds stored the token without a biometric lock. Removed on sight; the user turns it on again. */
const OLD_FLAG_KEY = 'hrms.biometric';
const OLD_SERVER = 'hrms-cloud-biometric';

/** Nothing here may wait forever: a stuck native call must end in a readable error, not a spinner. */
const LIMITS = { verify: 60_000, storage: 12_000, refresh: 25_000 } as const;

interface Flag {
  userId: string;
  email: string;
}

/** `cancelled` and `invalid` have their own messages in the UI; everything else shows `stage: reason`. */
export class BiometricError extends Error {
  constructor(
    public kind: 'cancelled' | 'invalid' | 'timeout' | 'failed',
    public stage: 'check' | 'store' | 'read' | 'session',
    detail?: string,
  ) {
    super(detail ? `${stage}: ${detail}` : `${stage}: ${kind}`);
  }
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

/**
 * Returns the module, never the plugin object itself: Capacitor's plugin proxy answers to `.then`, so
 * resolving a promise with it would wait forever.
 */
const load = () => import('@capgo/capacitor-native-biometric');

function withLimit<T>(work: Promise<T>, ms: number, stage: BiometricError['stage']): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new BiometricError('timeout', stage)), ms);
    work.then(
      (v) => {
        clearTimeout(timer);
        resolve(v);
      },
      (e) => {
        clearTimeout(timer);
        reject(e);
      },
    );
  });
}

/** The plugin rejects with { code, message }. 16 = user cancelled, 13 = pressed Cancel, 10 = no match. */
function classify(err: unknown, stage: BiometricError['stage']): BiometricError {
  if (err instanceof BiometricError) return err;
  const e = err as { code?: string | number; message?: string };
  const code = String(e?.code ?? '');
  const message = e?.message ?? '';
  if (['16', '13', '10', '4'].includes(code) || /cancel|user_cancel|negative/i.test(message)) return new BiometricError('cancelled', stage, message);
  return new BiometricError('failed', stage, [code, message].filter(Boolean).join(' ') || 'unknown error');
}

async function dropOldToken(): Promise<void> {
  if (!storage.get(OLD_FLAG_KEY)) return;
  try {
    const { NativeBiometric } = await load();
    await withLimit(NativeBiometric.deleteCredentials({ server: OLD_SERVER }), LIMITS.storage, 'store');
    storage.remove(OLD_FLAG_KEY);
  } catch {
    /* try again next time */
  }
}

/** True only inside the phone app on a phone that has a strong fingerprint / face enrolled. */
export async function biometricSupported(): Promise<boolean> {
  if (!isNativeApp) return false;
  await dropOldToken();
  try {
    const { NativeBiometric } = await load();
    return (await withLimit(NativeBiometric.isAvailable({ useFallback: false }), LIMITS.storage, 'check')).strongBiometryIsAvailable;
  } catch {
    return false;
  }
}

export interface PromptText {
  title: string;
  reason: string;
  cancel?: string;
}

async function verify(text: PromptText): Promise<void> {
  const { NativeBiometric, BiometryType } = await load();
  try {
    await withLimit(
      NativeBiometric.verifyIdentity({
        reason: text.reason,
        title: text.title,
        subtitle: text.reason,
        negativeButtonText: text.cancel ?? 'Cancel',
        useFallback: false,
        maxAttempts: 3,
        // Android: asking for fingerprint alone is what limits the prompt to strong (Class 3) biometrics.
        allowedBiometryTypes: [BiometryType.FINGERPRINT],
      }),
      LIMITS.verify,
      'check',
    );
  } catch (err) {
    throw classify(err, 'check');
  }
}

/** Writing needs no prompt; reading the value back does. A newly enrolled finger or face voids it. */
async function storeToken(token: string): Promise<void> {
  const { NativeBiometric, AccessControl } = await load();
  await withLimit(NativeBiometric.setData({ key: TOKEN_KEY, value: token, accessControl: AccessControl.BIOMETRY_CURRENT_SET }), LIMITS.storage, 'store');
}

/** Checks the fingerprint / face, then stores this session's token. Throws if the check fails. */
export async function enableBiometric(session: Session, text: PromptText): Promise<void> {
  await verify(text);
  try {
    await storeToken(session.refresh_token);
  } catch (err) {
    throw classify(err, 'store');
  }
  storage.set(FLAG_KEY, JSON.stringify({ userId: session.user.id, email: session.user.email ?? '' }));
}

export async function disableBiometric(): Promise<void> {
  storage.remove(FLAG_KEY);
  if (!isNativeApp) return;
  await dropOldToken();
  try {
    const { NativeBiometric } = await load();
    await withLimit(NativeBiometric.deleteData({ key: TOKEN_KEY }), LIMITS.storage, 'store');
  } catch {
    /* nothing stored */
  }
}

/** Supabase rotates refresh tokens, so keep the stored copy current (no prompt needed to write). */
export async function syncBiometricToken(session: Session | null): Promise<void> {
  if (!isNativeApp || !session || !biometricEnabledFor(session.user.id)) return;
  try {
    await storeToken(session.refresh_token);
  } catch {
    /* next refresh will retry */
  }
}

/** The stored token is gone for good: nothing saved (21), or the phone's enrolled biometrics changed. */
function storedTokenLost(err: unknown): boolean {
  const e = err as { code?: string | number; message?: string };
  return String(e?.code ?? '') === '21' || /enrollment changed|key not found/i.test(e?.message ?? '');
}

/** Only a refused token means "turn it off"; a missing network or a slow server must not. */
function tokenIsDead(error: { status?: number; message?: string; name?: string }): boolean {
  if (error.status === 400 || error.status === 401 || error.status === 403) return true;
  return /refresh.?token|invalid.?grant|session.?(not.?found|expired)/i.test(error.message ?? '');
}

/**
 * Fingerprint / face check → fresh session.
 * Throws BiometricError: `cancelled` (nothing to show), `invalid` (token revoked — sign in with the
 * password once and turn it on again), or `failed` / `timeout` with the stage that went wrong.
 */
export async function signInWithBiometric(text: PromptText): Promise<void> {
  const { NativeBiometric } = await load();

  // One prompt: the phone releases the token only if the fingerprint / face check passes.
  let refreshToken: string;
  try {
    refreshToken = (
      await withLimit(
        NativeBiometric.getSecureData({ key: TOKEN_KEY, reason: text.reason, title: text.title, subtitle: text.reason, negativeButtonText: text.cancel ?? 'Cancel', maxAttempts: 3 }),
        LIMITS.verify,
        'read',
      )
    ).value;
  } catch (err) {
    // A cancel, lockout or timeout leaves it switched on; only a token that can never be read turns it off.
    if (!storedTokenLost(err)) throw classify(err, 'read');
    await disableBiometric();
    throw new BiometricError('invalid', 'read', (err as { message?: string }).message);
  }

  try {
    const { data, error } = await withLimit(sb().auth.refreshSession({ refresh_token: refreshToken }), LIMITS.refresh, 'session');
    if (error || !data.session) {
      if (error && !tokenIsDead(error)) throw new BiometricError('failed', 'session', error.message);
      await disableBiometric();
      throw new BiometricError('invalid', 'session', error?.message);
    }
    await syncBiometricToken(data.session);
  } catch (err) {
    throw classify(err, 'session');
  }
}
