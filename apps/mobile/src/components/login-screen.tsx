/* eslint-disable max-lines -- the login screen keeps its native sign-in form, browser fallback, and language picker together. */
import { type Href } from 'expo-router';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

import { LANGUAGE_ENDONYMS } from '@/i18n/languages';
import { ChevronDown, Globe } from '@/components/ui/icons';

import logo from '@/../assets/images/logo.png';
import { BootstrapLoadingSurface } from '@/components/bootstrap-loading-surface';
import { IdleAuth } from '@/components/login/idle-auth';
import {
  resolveBottomChromePadding,
  resolveFieldActionReserve,
  resolveLoginScreenLayout,
  ssoSignInHint,
} from '@/components/login-screen-state';
import { Image } from '@/components/ui/image';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { TAB_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { cn } from '@/lib/utils';
import { useAuth } from '@/lib/auth/auth-context';
import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { announcePendingLinkOutcome } from '@/lib/auth/pending-link';
import {
  readPendingLinkOffer,
  setPendingLinkOffer,
  takePendingLinkOutcome,
} from '@/lib/auth/pending-link-state';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { getResolvedLanguage } from '@/lib/hooks/use-language-preference';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  persistLoginDrafts,
  restoreLoginDrafts,
  retireLoginAttempt,
  type SsoRecoveryDraft,
} from '@/lib/login-draft';
import { setLanguagePickerBridge } from '@/lib/picker-bridge';
import { useScreenInsets, useSideInsetStyle } from '@/lib/screen-insets';

type SignInPhase = 'idle' | 'starting' | 'failed';

export function LoginScreen() {
  const { isLoading, sessionEnded, signInWithUts, utsUserId } = useAuth();
  const pushOnce = useSinglePushRoute();
  const colors = useThemeColors();
  const insets = useScreenInsets();
  const sideInsetStyle = useSideInsetStyle();
  const { t } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const localeLabel = LANGUAGE_ENDONYMS[getResolvedLanguage()];
  const fontScale = useLiveFontScale();
  const [belowFieldHeight, setBelowFieldHeight] = useState(0);
  const fieldActionReserve = resolveFieldActionReserve({ fontScale, belowFieldHeight });
  const [authFormBusy, setAuthFormBusy] = useState(false);
  const [draft, setDraft] = useState<{
    email: string;
    ssoRecovery: SsoRecoveryDraft | null;
  } | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingLinkOffer | null>(readPendingLinkOffer);
  const [phase, setPhase] = useState<SignInPhase>('idle');
  const signedInRef = useRef(false);
  const signingIn = useRef(false);

  // A native or browser sign-in publishes the account through the context, so a
  // completed sign-in retires the drafts even when this screen did not start it. The
  // grant holds no single bearer, so the account id is the transition to key on.
  useEffect(() => {
    if (utsUserId != null) {
      signedInRef.current = true;
      // The attempt is complete: retire its persisted draft so the next signed-out mount starts
      // blank instead of restoring the address that just signed in.
      void (async () => {
        try {
          await retireLoginAttempt();
        } catch {
          // Retirement is best-effort: an in-memory retirement still hides the draft.
        }
      })();
    }
  }, [utsUserId]);

  const updatePendingLink = useCallback((offer: PendingLinkOffer | null) => {
    setPendingLinkOffer(offer);
    setPendingLink(offer);
  }, []);

  // One browser sign-in serves the SSO handoff and every provider the native
  // endpoints do not own.
  const start = useCallback(
    async (mode?: 'signin' | 'sso', ssoEmail?: string) => {
      if (signingIn.current) {
        return;
      }
      signingIn.current = true;
      setPhase('starting');
      // The browser handoff supersedes any native sheet still open.
      const { abortPendingNativeSignIn } = await import('@/lib/auth/use-native-auth');
      abortPendingNativeSignIn();
      const controller = new AbortController();
      const hint = mode === 'sso' ? ssoSignInHint(ssoEmail) : undefined;
      try {
        await signInWithUts(controller.signal, hint);
        if (!controller.signal.aborted) {
          signedInRef.current = true;
          setPhase('idle');
        }
      } catch {
        if (!controller.signal.aborted) {
          setPhase('failed');
        }
      } finally {
        signingIn.current = false;
      }
    },
    [signInWithUts]
  );

  useEffect(() => {
    const offer = readPendingLinkOffer();
    const outcome = takePendingLinkOutcome();
    if (!offer || Date.now() < offer.expiresAt) {
      announcePendingLinkOutcome(outcome, offer);
    }
  }, []);

  useEffect(() => {
    if (sessionEnded) {
      announcingToast.warning(t('login.sessionEnded'), { id: 'session-ended' });
    }
  }, [sessionEnded, t]);

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const restored = await restoreLoginDrafts();
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the cleanup sets this flag after the read resolves
        if (!cancelled) {
          setDraft(restored);
        }
      } catch {
        // oxlint-disable-next-line typescript/no-unnecessary-condition -- the cleanup sets this flag after the read settles
        if (!cancelled) {
          setDraft({ email: '', ssoRecovery: null });
        }
      }
    })();
    return () => {
      cancelled = true;
      if (signedInRef.current) {
        return;
      }
      void (async () => {
        try {
          await persistLoginDrafts();
        } catch {
          // Drafts are best-effort: a failed save must not surface from a cleanup.
        }
      })();
    };
  }, []);

  if (phase === 'starting') {
    return <BootstrapLoadingSurface />;
  }

  const bottomPadding = resolveBottomChromePadding({ bottomInset: insets.bottom });
  const layout = resolveLoginScreenLayout({ windowHeight, topInset: insets.top });
  const localeDisabled = isLoading || authFormBusy;
  const headerRowStyle = { paddingTop: layout.headerPaddingTop, paddingEnd: 16 } as const;
  const restoredDraft = draft !== null && (draft.email !== '' || draft.ssoRecovery !== null);

  return (
    <View
      className="flex-1 bg-background"
      // eslint-disable-next-line react-native/no-inline-styles -- dynamic chrome and safe-area padding
      style={{ paddingBottom: bottomPadding, ...sideInsetStyle }}
    >
      <View className="flex-row justify-end" style={headerRowStyle}>
        <Pressable
          onPress={() => {
            setLanguagePickerBridge({ beforeReload: persistLoginDrafts });
            pushOnce('/(auth)/language-picker' as Href);
          }}
          disabled={localeDisabled}
          accessibilityRole="button"
          accessibilityLabel={t('common.language')}
          accessibilityValue={{ text: localeLabel }}
          accessibilityState={{ disabled: localeDisabled }}
          className={cn(
            TAB_TARGET_CLASS,
            'flex-row items-center justify-center gap-2 rounded-full border border-border bg-secondary px-3.5 active:opacity-70 disabled:opacity-50'
          )}
        >
          <Globe size={18} color={colors.foreground} />
          <Text className="text-sm">{localeLabel}</Text>
          <ChevronDown size={16} color={colors.mutedForeground} />
        </Pressable>
      </View>
      <KeyboardAwareScrollView
        className="flex-1 bg-background"
        contentContainerClassName={layout.scrollContentClassName}
        keyboardShouldPersistTaps="handled"
        bottomOffset={fieldActionReserve}
        mode="layout"
      >
        <View className="w-full max-w-sm items-center gap-1">
          <View
            className={cn('w-full flex-row items-center justify-center', layout.heroGapClassName)}
          >
            <Image
              source={logo}
              className={layout.heroLogoClassName}
              transition={0}
              accessibilityLabel={t('login.logo')}
            />
            <Text variant="h3" className="shrink text-center">
              {t('login.welcome')}
            </Text>
          </View>
          <Text variant="muted" className="text-center">
            {t('login.subtitle')}
          </Text>
        </View>

        <View className="w-full max-w-sm grow gap-3">
          {phase === 'failed' && (
            <View className="w-full rounded-md border border-danger-tile-border bg-danger-tile-bg px-3 py-2">
              <Text
                className="text-center text-sm text-destructive"
                accessibilityLiveRegion="polite"
              >
                {t('login.couldNotCompleteSignIn')}
              </Text>
            </View>
          )}

          <IdleAuth
            key={restoredDraft ? 'restored-draft' : 'blank-draft'}
            start={start}
            initialEmail={draft?.email ?? ''}
            initialSsoRecovery={draft?.ssoRecovery ?? null}
            onBusyChange={setAuthFormBusy}
            onBelowFieldHeightChange={setBelowFieldHeight}
            onSignInStart={() => {
              setPhase('idle');
            }}
            pendingLink={pendingLink}
            pendingLinkRefused={false}
            onPendingLink={updatePendingLink}
            onClearPendingLink={() => {
              updatePendingLink(null);
            }}
          />
        </View>
      </KeyboardAwareScrollView>
    </View>
  );
}
