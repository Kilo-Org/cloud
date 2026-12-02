import { useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { View } from 'react-native';

import logo from '@/../assets/images/logo.png';
import { CenteredState } from '@/components/centered-state';
import { Button } from '@/components/ui/button';
import { Image } from '@/components/ui/image';
import { Text } from '@/components/ui/text';
import { useAuth } from '@/lib/auth/auth-context';
import { MobileUtsError } from '@/lib/auth/uts-error';

type ReadyPhase = { kind: 'idle' } | { kind: 'session-ended' };
type SignInPhase =
  | ReadyPhase
  | { kind: 'signing-in'; controller: AbortController }
  | { kind: 'failed'; message: string };

export function UtsLogin() {
  const { sessionEnded, reconnectRequired } = useAuth();
  const initial: ReadyPhase = sessionEnded ? { kind: 'session-ended' } : { kind: 'idle' };
  return <UtsLoginForm key={`${initial.kind}:${reconnectRequired}`} initial={initial} />;
}

function UtsLoginForm({ initial }: { readonly initial: ReadyPhase }) {
  const { t } = useTranslation();
  const { signInWithUts, reconnectWithUts, reconnectRequired } = useAuth();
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
      await (reconnectRequired ? reconnectWithUts : signInWithUts)(controller.signal);
      if (!controller.signal.aborted) {
        publish(initial);
      }
    } catch (error) {
      if (!controller.signal.aborted) {
        publish({
          kind: 'failed',
          message:
            error instanceof MobileUtsError && error.code === 'account_mismatch'
              ? t('login.reconnectWrongAccount')
              : t('login.couldNotCompleteSignIn'),
        });
      }
    }
  }

  let buttonLabel: string;
  if (phase.kind === 'signing-in') {
    buttonLabel = t('login.startingSignIn');
  } else if (reconnectRequired) {
    buttonLabel = t('login.reconnectThisAccount');
  } else {
    buttonLabel = t('login.openSignInPageInBrowser');
  }

  return (
    <CenteredState className="flex-1 bg-background">
      <View className="w-full max-w-sm items-center gap-3">
        <Image source={logo} className="h-16 w-16" accessibilityLabel={t('login.logo')} />
        <Text variant="h3">{t('login.welcome')}</Text>
        {phase.kind === 'failed' || phase.kind === 'session-ended' ? (
          <Text accessibilityRole="alert" className="text-center text-destructive">
            {phase.kind === 'failed' ? phase.message : t('login.sessionEnded')}
          </Text>
        ) : null}
        <Button disabled={phase.kind === 'signing-in'} onPress={signIn}>
          <Text>
            {buttonLabel}
          </Text>
        </Button>
      </View>
    </CenteredState>
  );
}
