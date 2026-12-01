import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import logo from '@/../assets/images/logo.png';
import { CenteredState } from '@/components/centered-state';
import { Button } from '@/components/ui/button';
import { Image } from '@/components/ui/image';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';

type SignInPhase = 'idle' | 'signing-in' | 'failed';

export function UtsLogin() {
  const { t } = useTranslation();
  const { signInWithUts, sessionEnded } = useAuth();
  const [phase, setPhase] = useState<SignInPhase>('idle');
  const attempt = useRef<AbortController | null>(null);
  useEffect(() => () => attempt.current?.abort(), []);

  async function signIn() {
    if (attempt.current !== null) {
      return;
    }
    const controller = new AbortController();
    attempt.current = controller;
    setPhase('signing-in');
    try {
      await signInWithUts(controller.signal);
      if (!controller.signal.aborted) {
        setPhase('idle');
      }
    } catch {
      if (!controller.signal.aborted) {
        setPhase('failed');
      }
    } finally {
      attempt.current = null;
    }
  }

  return (
    <CenteredState className="flex-1 bg-background">
      <View className="w-full max-w-sm items-center gap-3">
        <Image source={logo} className="h-16 w-16" accessibilityLabel={t('login.logo')} />
        <Text variant="h3">{t('login.welcome')}</Text>
        {phase === 'failed' || (phase === 'idle' && sessionEnded) ? (
          <Text accessibilityRole="alert" className="text-center text-destructive">
            {phase === 'failed' ? t('login.couldNotCompleteSignIn') : t('login.sessionEnded')}
          </Text>
        ) : null}
        <Button disabled={phase === 'signing-in'} onPress={signIn}>
          <Text>
            {phase === 'signing-in'
              ? t('login.startingSignIn')
              : t('login.openSignInPageInBrowser')}
          </Text>
        </Button>
      </View>
    </CenteredState>
  );
}
