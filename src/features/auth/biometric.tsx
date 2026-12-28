import { useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useTranslation } from 'react-i18next';
import { Fingerprint, ScanFace, Trash2 } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { SecuritySection } from '@/features/auth/SecuritySection';
import { useAuth } from '@/features/auth/AuthProvider';
import { BiometricError, biometricEnabledFor, biometricFlag, biometricSupported, disableBiometric, enableBiometric, signInWithBiometric } from '@/lib/biometric';
import { isNativeApp } from '@/lib/native';
import { addPasskey, forgetPasskeyFlag, passkeyAvailable, passkeyFlag, PasskeyCancelled, signInWithPasskey } from '@/lib/passkey';
import { formatDate } from '@/lib/format';
import { sb } from '@/lib/supabase';

function usePromptText() {
  const { t } = useTranslation();
  return { title: t('biometric.promptTitle'), reason: t('biometric.promptReason'), cancel: t('common.cancel') };
}

/** Security page card for the phone apps: turn fingerprint / Face login on or off for this phone. */
function PhoneCard() {
  const { t } = useTranslation();
  const { session } = useAuth();
  const text = usePromptText();
  const [supported, setSupported] = useState<boolean | null>(null);
  const [on, setOn] = useState(() => biometricEnabledFor(session?.user.id));
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void biometricSupported().then(setSupported);
  }, []);

  const turnOn = async () => {
    if (!session) return;
    setBusy(true);
    try {
      await enableBiometric(session, text);
      setOn(true);
      toast.success(t('biometric.turnedOn'));
    } catch (err) {
      // Cancelling the phone's prompt is not an error worth a message.
      if (!(err instanceof BiometricError && err.kind === 'cancelled')) {
        toast.error(supported === false ? t('biometric.noSensor') : t('biometric.failed'), { description: (err as Error)?.message });
      }
    } finally {
      setBusy(false);
    }
  };
  const turnOff = async () => {
    setBusy(true);
    await disableBiometric();
    setOn(false);
    setBusy(false);
    toast.success(t('biometric.turnedOff'));
  };

  return (
    <SecuritySection
      icon={Fingerprint}
      title={t('biometric.title')}
      status={isNativeApp && <Badge tone={on ? 'success' : 'neutral'}>{on ? t('mfa.on') : t('mfa.off')}</Badge>}
      actions={isNativeApp && (on
        ? <Button variant="outline" loading={busy} onClick={() => void turnOff()}>{t('biometric.turnOff')}</Button>
        : <Button loading={busy} onClick={() => void turnOn()}><Fingerprint />{t('biometric.turnOn')}</Button>)}
    >
      <p className="text-sm text-muted-foreground">{!isNativeApp ? t('biometric.phoneOnly') : supported === false ? t('biometric.noSensor') : on ? t('biometric.bodyOff') : t('biometric.body')}</p>
    </SecuritySection>
  );
}

/**
 * Login page (phone app): once fingerprint / Face login is on, the phone's prompt opens by itself, so
 * after signing out a touch or a look signs the person straight back in. The button retries after cancelling.
 */
function PhoneSignIn({ onError }: { onError: (message: string) => void }) {
  const { t } = useTranslation();
  const text = usePromptText();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const auto = useRef(false);

  const go = async () => {
    if (running.current) return;
    running.current = true;
    setBusy(true);
    try {
      await signInWithBiometric(text);
      // The auth listener picks up the new session and RedirectIfAuthed routes the user.
    } catch (err) {
      const e = err instanceof BiometricError ? err : null;
      if (e?.kind === 'cancelled') return;
      if (e?.kind === 'invalid') {
        setShow(false);
        onError(t('biometric.expired'));
      } else onError(t('biometric.problem', { detail: (err as Error).message }));
    } finally {
      running.current = false;
      setBusy(false);
    }
  };

  useEffect(() => {
    if (!isNativeApp || !biometricFlag()) return;
    void biometricSupported().then((ok) => {
      setShow(ok);
      if (ok && !auto.current) {
        auto.current = true;
        void go();
      }
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  if (!show) return null;
  return (
    <Button type="button" variant="outline" size="lg" className="mb-4 w-full" loading={busy} onClick={() => void go()}>
      <Fingerprint /><ScanFace />{t('biometric.signIn')}
    </Button>
  );
}

const deviceLabel = (fallback: string) => {
  const nav = navigator as Navigator & { userAgentData?: { platform?: string } };
  const platform = nav.userAgentData?.platform || navigator.platform || '';
  return platform ? `${platform}`.slice(0, 60) : fallback;
};

/** Security page card for computers: face / fingerprint (Windows Hello, Touch ID) through passkeys. */
function ComputerCard() {
  const { t, i18n } = useTranslation();
  const { session } = useAuth();
  const queryClient = useQueryClient();
  const [available, setAvailable] = useState<boolean | null>(null);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    void passkeyAvailable().then(setAvailable);
  }, []);

  const list = useQuery({
    queryKey: ['passkeys', session?.user.id],
    enabled: Boolean(session),
    queryFn: async () => {
      const { data, error } = await sb().from('passkeys').select('id, device_name, created_at, last_used_at').order('created_at');
      if (error) throw error;
      return data ?? [];
    },
  });

  const add = async () => {
    setBusy(true);
    try {
      await addPasskey(deviceLabel(t('passkey.thisComputer')));
      await queryClient.invalidateQueries({ queryKey: ['passkeys'] });
      toast.success(t('passkey.added'));
    } catch (err) {
      if (!(err instanceof PasskeyCancelled)) toast.error(t('passkey.failed'), { description: (err as Error)?.message });
    } finally {
      setBusy(false);
    }
  };
  const remove = async (id: string) => {
    const { error } = await sb().from('passkeys').delete().eq('id', id);
    if (error) return void toast.error(t('passkey.failed'));
    if ((list.data?.length ?? 0) <= 1) forgetPasskeyFlag();
    await queryClient.invalidateQueries({ queryKey: ['passkeys'] });
    toast.success(t('passkey.removed'));
  };

  const keys = list.data ?? [];
  return (
    <SecuritySection
      icon={ScanFace}
      title={t('passkey.title')}
      status={<Badge tone={keys.length ? 'success' : 'neutral'}>{keys.length ? t('mfa.on') : t('mfa.off')}</Badge>}
      actions={available !== false && (
        <Button loading={busy} onClick={() => void add()}><ScanFace />{keys.length ? t('passkey.addAnother') : t('passkey.turnOn')}</Button>
      )}
    >
        <p className="text-sm text-muted-foreground">{available === false ? t('passkey.unavailable') : t('passkey.body')}</p>
        {available !== false && <p className="text-xs text-muted-foreground">{t('passkey.manyDevices')}</p>}
        {keys.length > 0 && (
          <ul className="divide-y rounded-lg border bg-muted/30">
            {keys.map((k) => (
              <li key={k.id} className="flex items-center justify-between gap-3 px-3 py-2.5 text-sm">
                <span className="min-w-0">
                  <span className="block truncate font-medium">{k.device_name}</span>
                  <span className="block text-xs text-muted-foreground">{t('passkey.addedOn', { date: formatDate(k.created_at, i18n.language) })}{k.last_used_at ? ` · ${t('passkey.lastUsed', { date: formatDate(k.last_used_at, i18n.language) })}` : ''}</span>
                </span>
                <Button variant="ghost" size="icon-sm" aria-label={t('passkey.remove')} onClick={() => void remove(k.id)}><Trash2 /></Button>
              </li>
            ))}
          </ul>
        )}
    </SecuritySection>
  );
}

/** Login page button on computers, once this browser has a passkey. */
function ComputerSignIn({ onError }: { onError: (message: string) => void }) {
  const { t } = useTranslation();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  // Offered on every computer that can do it, not only where one was set up: passkeys that sync
  // (Google, Apple) work on a new device straight away, and the hint below covers the first time.
  useEffect(() => {
    void passkeyAvailable().then(setShow);
  }, []);
  if (!show) return null;
  const known = passkeyFlag();
  const go = async () => {
    setBusy(true);
    try {
      await signInWithPasskey();
    } catch (err) {
      if (!(err instanceof PasskeyCancelled)) onError(t((err as { code?: string }).code === 'passkey_unknown' ? 'passkey.notFound' : 'passkey.signInFailed'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mb-4">
      <Button type="button" variant="outline" size="lg" className="w-full" loading={busy} onClick={() => void go()}>
        <ScanFace /><Fingerprint />{t('passkey.signIn')}
      </Button>
      {!known && <p className="mt-1.5 text-center text-xs text-muted-foreground">{t('passkey.newDeviceHint')}</p>}
    </div>
  );
}

export const BiometricCard = () => (isNativeApp ? <PhoneCard /> : <ComputerCard />);
export const BiometricSignIn = ({ onError }: { onError: (message: string) => void }) => (isNativeApp ? <PhoneSignIn onError={onError} /> : <ComputerSignIn onError={onError} />);
