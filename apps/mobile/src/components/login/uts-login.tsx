import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import logo from '@/../assets/images/logo.png';
import { CenteredState } from '@/components/centered-state';
import { Button } from '@/components/ui/button';
import { Image } from '@/components/ui/image';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';

type ReadyPhase = { kind: 'idle' } | { kind: 'session-ended' };
type SignInPhase =
  | ReadyPhase
  | { kind: 'signing-in'; controller: AbortController }
  | { kind: 'failed' };

export function UtsLogin() {
  const { sessionEnded } = useAuth();
  const initial: ReadyPhase = sessionEnded ? { kind: 'session-ended' } : { kind: 'idle' };
  return <UtsLoginForm key={initial.kind} initial={initial} />;
}

function UtsLoginForm({ initial }: { readonly initial: ReadyPhase }) {
  const { t } = useTranslation();
  const { signInWithUts } = useAuth();
  const [phase, setPhase] = useState<SignInPhase>(initial);
  const current = useRef<SignInPhase>(initial);
  useEffect(
    () => () => {
      if (current.current.kind === 'signing-in') {
        current.current.controller.abort();
      }
    },
    []
  );

  function publish(next: SignInPhase) {
    current.current = next;
    setPhase(next);
  }

  async function signIn() {
    if (current.current.kind === 'signing-in') {
      return;
    }
    const controller = new AbortController();
    publish({ kind: 'signing-in', controller });
    try {
      await signInWithUts(controller.signal);
      if (!controller.signal.aborted) {
        publish(initial);
      }
    } catch {
      if (!controller.signal.aborted) {
        publish({ kind: 'failed' });
      }
    }
  }

  return (
    <CenteredState className="flex-1 bg-background">
      <View className="w-full max-w-sm items-center gap-3">
        <Image source={logo} className="h-16 w-16" accessibilityLabel={t('login.logo')} />
        <Text variant="h3">{t('login.welcome')}</Text>
        {phase.kind === 'failed' || phase.kind === 'session-ended' ? (
          <Text accessibilityRole="alert" className="text-center text-destructive">
            {phase.kind === 'failed' ? t('login.couldNotCompleteSignIn') : t('login.sessionEnded')}
          </Text>
        ) : null}
        <Button disabled={phase.kind === 'signing-in'} onPress={signIn}>
          <Text>
            {phase.kind === 'signing-in'
              ? t('login.startingSignIn')
              : t('login.openSignInPageInBrowser')}
          </Text>
        </Button>
      </View>
    </CenteredState>
  );
}
