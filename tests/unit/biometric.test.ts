// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@supabase/supabase-js';

const native = vi.hoisted(() => ({
  isAvailable: vi.fn(),
  verifyIdentity: vi.fn(),
  setData: vi.fn(),
  getSecureData: vi.fn(),
  deleteData: vi.fn(),
  deleteCredentials: vi.fn(),
}));
const refreshSession = vi.hoisted(() => vi.fn());

// Like Capacitor's real proxy, this answers to `.then` and never settles: awaiting it would hang.
vi.mock('@capgo/capacitor-native-biometric', () => ({
  NativeBiometric: { ...native, then: () => undefined },
  BiometryType: { FINGERPRINT: 3 },
  AccessControl: { BIOMETRY_CURRENT_SET: 1 },
}));
vi.mock('@/lib/native', () => ({ isNativeApp: true }));
vi.mock('@/lib/supabase', () => ({ sb: () => ({ auth: { refreshSession } }) }));

import { biometricEnabledFor, biometricSupported, enableBiometric, signInWithBiometric } from '@/lib/biometric';

const session = { refresh_token: 'token-1', user: { id: 'u1', email: 'a@example.com' } } as unknown as Session;
const text = { title: 'T', reason: 'R' };

beforeEach(() => {
  localStorage.clear();
  vi.resetAllMocks();
  for (const fn of Object.values(native)) fn.mockResolvedValue(undefined);
});

describe('phone fingerprint / face login', () => {
  it('rejects phones that only have weak face unlock', async () => {
    native.isAvailable.mockResolvedValue({ isAvailable: true, strongBiometryIsAvailable: false });
    expect(await biometricSupported()).toBe(false);
  });

  it('asks for a strong biometric and stores the token behind a biometric lock', async () => {
    await enableBiometric(session, text);
    expect(native.verifyIdentity).toHaveBeenCalledWith(expect.objectContaining({ allowedBiometryTypes: [3], useFallback: false }));
    expect(native.setData).toHaveBeenCalledWith({ key: expect.any(String), value: 'token-1', accessControl: 1 });
    expect(biometricEnabledFor('u1')).toBe(true);
  });

  it('signs in with the token the phone releases', async () => {
    await enableBiometric(session, text);
    native.getSecureData.mockResolvedValue({ value: 'token-1' });
    refreshSession.mockResolvedValue({ data: { session }, error: null });
    await signInWithBiometric(text);
    expect(refreshSession).toHaveBeenCalledWith({ refresh_token: 'token-1' });
  });

  it('stays on when the user cancels', async () => {
    await enableBiometric(session, text);
    native.getSecureData.mockRejectedValue({ code: '16', message: 'User canceled' });
    await expect(signInWithBiometric(text)).rejects.toMatchObject({ kind: 'cancelled' });
    expect(biometricEnabledFor('u1')).toBe(true);
  });

  it('turns off when the enrolled fingerprints changed', async () => {
    await enableBiometric(session, text);
    native.getSecureData.mockRejectedValue({ code: '0', message: 'Biometric enrollment changed' });
    await expect(signInWithBiometric(text)).rejects.toMatchObject({ kind: 'invalid' });
    expect(biometricEnabledFor('u1')).toBe(false);
  });

  it('deletes the unlocked token left by earlier builds', async () => {
    localStorage.setItem('hrms.biometric', '{"userId":"u1","email":"a@example.com"}');
    native.isAvailable.mockResolvedValue({ strongBiometryIsAvailable: true });
    await biometricSupported();
    expect(native.deleteCredentials).toHaveBeenCalled();
    expect(localStorage.getItem('hrms.biometric')).toBeNull();
    expect(biometricEnabledFor('u1')).toBe(false);
  });
});
