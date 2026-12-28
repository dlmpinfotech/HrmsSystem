import { browserSupportsWebAuthn, platformAuthenticatorIsAvailable, startAuthentication, startRegistration } from '@simplewebauthn/browser';
import type { PublicKeyCredentialCreationOptionsJSON, PublicKeyCredentialRequestOptionsJSON } from '@simplewebauthn/browser';
import { api } from './api';
import { isNativeApp } from './native';
import { sb } from './supabase';
import { storage } from './utils';

/**
 * Face / fingerprint sign-in on computers, using passkeys: the computer's own Windows Hello
 * (face camera, fingerprint reader or PIN), Touch ID, or the phone's browser. The face or fingerprint
 * never leaves the device — the server only stores a public key and checks a signature
 * (netlify/functions/passkey.ts). The phone apps use lib/biometric.ts instead.
 */
const FLAG_KEY = 'hrms.passkey';

/** Set after this browser registered a passkey, so the login page offers the button. */
export const passkeyFlag = (): boolean => storage.get(FLAG_KEY) === '1';

export async function passkeyAvailable(): Promise<boolean> {
  if (isNativeApp) return false;
  try {
    return browserSupportsWebAuthn() && (await platformAuthenticatorIsAvailable());
  } catch {
    return false;
  }
}

export class PasskeyCancelled extends Error {}

/** Closing the Windows Hello / Touch ID window is not an error. */
function rethrow(err: unknown): never {
  const name = (err as { name?: string })?.name;
  if (name === 'NotAllowedError' || name === 'AbortError') throw new PasskeyCancelled();
  throw err;
}

export async function addPasskey(deviceName: string): Promise<void> {
  const { options, state } = await api<{ options: PublicKeyCredentialCreationOptionsJSON; state: string }>('/passkey', { method: 'POST', body: { action: 'register_options' } });
  let response;
  try {
    response = await startRegistration({ optionsJSON: options });
  } catch (err) {
    rethrow(err);
  }
  await api('/passkey', { method: 'POST', body: { action: 'register_verify', state, response, name: deviceName } });
  storage.set(FLAG_KEY, '1');
}

export async function signInWithPasskey(): Promise<void> {
  const { options, state } = await api<{ options: PublicKeyCredentialRequestOptionsJSON; state: string }>('/passkey', { method: 'POST', auth: false, body: { action: 'login_options' } });
  let response;
  try {
    response = await startAuthentication({ optionsJSON: options });
  } catch (err) {
    rethrow(err);
  }
  const { token_hash } = await api<{ token_hash: string }>('/passkey', { method: 'POST', auth: false, body: { action: 'login_verify', state, response } });
  const { error } = await sb().auth.verifyOtp({ token_hash, type: 'magiclink' });
  if (error) throw error;
  // The auth listener picks up the new session and RedirectIfAuthed routes the user.
}

export const forgetPasskeyFlag = () => storage.remove(FLAG_KEY);
