import type { Config } from '@netlify/functions';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { createHmac, timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { authenticate } from '../lib/auth';
import { allowedOrigins, defineHandler, HttpError, NATIVE_APP_ORIGINS } from '../lib/http';
import { getBrand } from '../lib/settings';

/**
 * Passkeys: sign in with the computer's own face / fingerprint (Windows Hello, Touch ID, …).
 * The browser asks the operating system to sign a one-time challenge; we only store the public key.
 *
 *   register_options / register_verify   signed in → add this computer
 *   login_options    / login_verify      signed out → prove it is you, get a one-time sign-in token
 *
 * Challenges are not kept in a table: each is signed with a key only the server knows and expires in
 * three minutes, so it cannot be forged, reused for another purpose or used for another person.
 */
const CHALLENGE_TTL_MS = 3 * 60_000;

const bodySchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('register_options') }),
  z.object({ action: z.literal('register_verify'), state: z.string().max(2000), response: z.record(z.string(), z.unknown()), name: z.string().trim().min(1).max(80).default('This device') }),
  z.object({ action: z.literal('login_options') }),
  z.object({ action: z.literal('login_verify'), state: z.string().max(2000), response: z.record(z.string(), z.unknown()) }),
]);

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');
const fromB64 = (s: string) => new Uint8Array(Buffer.from(s, 'base64url'));

function key(): string {
  const secret = process.env.SUPABASE_SERVICE_ROLE_KEY;
  if (!secret) throw new HttpError(503, 'not_configured', 'The server is not configured yet.');
  return `passkey-challenge:${secret}`;
}

interface State {
  c: string; // challenge
  p: 'register' | 'login';
  u: string | null; // user the challenge was made for (registration)
  e: number; // expires (ms)
}

function sign(state: State): string {
  const payload = b64(JSON.stringify(state));
  return `${payload}.${createHmac('sha256', key()).update(payload).digest('base64url')}`;
}

function open(token: string, purpose: State['p']): State {
  const [payload, mac] = token.split('.');
  const expected = createHmac('sha256', key()).update(payload ?? '').digest('base64url');
  if (!payload || !mac || mac.length !== expected.length || !timingSafeEqual(Buffer.from(mac), Buffer.from(expected))) throw new HttpError(400, 'invalid_challenge');
  const state = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8')) as State;
  if (state.p !== purpose || state.e < Date.now()) throw new HttpError(400, 'challenge_expired');
  return state;
}

/** The website the person is on. Passkeys are tied to it, so a look-alike site cannot use them. */
function relyingParty(req: Request, url: URL): { origin: string; rpID: string } {
  const origin = req.headers.get('origin') ?? '';
  if (!origin || NATIVE_APP_ORIGINS.includes(origin) || !allowedOrigins(url).has(origin)) throw new HttpError(403, 'origin_not_allowed');
  return { origin, rpID: new URL(origin).hostname };
}

export default defineHandler({ name: 'passkey', methods: ['POST'], schema: bodySchema, rateLimit: { max: 40, windowSec: 300 } }, async ({ req, url, db, body }) => {
  const { origin, rpID } = relyingParty(req, url);

  if (body.action === 'register_options') {
    const user = await authenticate(req, db);
    const [{ data: existing }, brand] = await Promise.all([db.from('passkeys').select('credential_id, transports').eq('user_id', user.id), getBrand(db)]);
    const options = await generateRegistrationOptions({
      rpName: brand.name,
      rpID,
      userName: user.email,
      userDisplayName: user.fullName || user.email,
      userID: new TextEncoder().encode(user.id),
      attestationType: 'none',
      excludeCredentials: (existing ?? []).map((p) => ({ id: p.credential_id, transports: p.transports })),
      // Only the computer's own face / fingerprint / PIN screen (not a USB key), and it must be verified.
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    return { options, state: sign({ c: options.challenge, p: 'register', u: user.id, e: Date.now() + CHALLENGE_TTL_MS }) };
  }

  if (body.action === 'register_verify') {
    const user = await authenticate(req, db);
    const state = open(body.state, 'register');
    if (state.u !== user.id) throw new HttpError(400, 'invalid_challenge');
    const result = await verifyRegistrationResponse({
      response: body.response as unknown as RegistrationResponseJSON,
      expectedChallenge: state.c,
      expectedOrigin: origin,
      expectedRPID: rpID,
      requireUserVerification: true,
    }).catch(() => null);
    if (!result?.verified) throw new HttpError(400, 'passkey_not_verified');
    const { credential } = result.registrationInfo;
    const { error } = await db.from('passkeys').insert({
      user_id: user.id,
      credential_id: credential.id,
      public_key: b64(Buffer.from(credential.publicKey)),
      counter: credential.counter,
      transports: credential.transports ?? [],
      device_name: body.name,
    });
    if (error) throw new HttpError(error.code === '23505' ? 409 : 500, error.code === '23505' ? 'passkey_exists' : 'passkey_save_failed');
    return { ok: true };
  }

  if (body.action === 'login_options') {
    // No username: the computer offers the passkeys it holds for this site.
    const options = await generateAuthenticationOptions({ rpID, userVerification: 'required' });
    return { options, state: sign({ c: options.challenge, p: 'login', u: null, e: Date.now() + CHALLENGE_TTL_MS }) };
  }

  // login_verify
  const state = open(body.state, 'login');
  const response = body.response as unknown as AuthenticationResponseJSON;
  const { data: passkey } = await db.from('passkeys').select('id, user_id, credential_id, public_key, counter, transports').eq('credential_id', response.id).maybeSingle();
  if (!passkey) throw new HttpError(401, 'passkey_unknown');

  const result = await verifyAuthenticationResponse({
    response,
    expectedChallenge: state.c,
    expectedOrigin: origin,
    expectedRPID: rpID,
    requireUserVerification: true,
    credential: { id: passkey.credential_id, publicKey: fromB64(passkey.public_key), counter: Number(passkey.counter), transports: passkey.transports },
  }).catch(() => null);
  if (!result?.verified) throw new HttpError(401, 'passkey_not_verified');

  const { data: profile } = await db.from('profiles').select('email, is_active').eq('id', passkey.user_id).maybeSingle();
  if (!profile || !profile.is_active) throw new HttpError(403, 'account_disabled', 'This account is disabled.');

  await db.from('passkeys').update({ counter: result.authenticationInfo.newCounter, last_used_at: new Date().toISOString() }).eq('id', passkey.id);

  // A one-time token the browser exchanges for a normal session (nothing is emailed).
  const { data: link, error } = await db.auth.admin.generateLink({ type: 'magiclink', email: profile.email });
  if (error || !link?.properties?.hashed_token) throw new HttpError(500, 'session_failed');
  return { token_hash: link.properties.hashed_token };
});

export const config: Config = { path: '/api/passkey' };
