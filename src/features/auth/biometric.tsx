import { useEffect, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Fingerprint } from 'lucide-react';
import { toast } from 'sonner';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { useAuth } from '@/features/auth/AuthProvider';
import { biometricEnabledFor, biometricFlag, biometricSupported, disableBiometric, enableBiometric, signInWithBiometric } from '@/lib/biometric';
import { isNativeApp } from '@/lib/native';

function usePromptText() {
  const { t } = useTranslation();
  return { title: t('biometric.promptTitle'), reason: t('biometric.promptReason') };
}

/** Security page card: turn fingerprint / Face login on or off for this phone. */
export function BiometricCard() {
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
      const reason = (err as { message?: string })?.message;
      toast.error(supported === false ? t('biometric.noSensor') : t('biometric.failed'), { description: reason });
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
    <Card>
      <CardHeader className="flex-row items-center justify-between gap-2 space-y-0">
        <CardTitle>{t('biometric.title')}</CardTitle>
        {isNativeApp && <Badge tone={on ? 'success' : 'neutral'}>{on ? t('mfa.on') : t('mfa.off')}</Badge>}
      </CardHeader>
      <CardContent className="flex flex-col gap-3">
        <p className="text-sm text-muted-foreground">{!isNativeApp ? t('biometric.phoneOnly') : supported === false ? t('biometric.noSensor') : on ? t('biometric.bodyOff') : t('biometric.body')}</p>
        {isNativeApp && (on
          ? <Button variant="outline" className="self-start" loading={busy} onClick={() => void turnOff()}>{t('biometric.turnOff')}</Button>
          : <Button className="self-start" loading={busy} onClick={() => void turnOn()}><Fingerprint />{t('biometric.turnOn')}</Button>)}
      </CardContent>
    </Card>
  );
}

/** Login page button, shown on the phone app once the user has turned the feature on. */
export function BiometricSignIn({ onError }: { onError: (message: string) => void }) {
  const { t } = useTranslation();
  const text = usePromptText();
  const [show, setShow] = useState(false);
  const [busy, setBusy] = useState(false);
  useEffect(() => {
    if (isNativeApp && biometricFlag()) void biometricSupported().then(setShow);
  }, []);
  if (!show) return null;
  const go = async () => {
    setBusy(true);
    try {
      await signInWithBiometric(text);
      // The auth listener picks up the new session and RedirectIfAuthed routes the user.
    } catch (err) {
      const reason = (err as Error).message;
      if (reason === 'invalid') {
        setShow(false);
        onError(t('biometric.expired'));
      } else onError(t('biometric.tryAgain'));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button type="button" variant="outline" size="lg" className="mb-4 w-full" loading={busy} onClick={() => void go()}>
      <Fingerprint />{t('biometric.signIn')}
    </Button>
  );
}
