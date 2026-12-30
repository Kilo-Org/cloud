/* eslint-disable max-lines -- the login screen keeps its native sign-in form, browser fallback, and language picker together. */
import { type Href } from 'expo-router';
import { ChevronDown, Globe } from '@/components/ui/icons';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { Pressable, useWindowDimensions, View } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';

import logo from '@/../assets/images/logo.png';
import { BootstrapLoadingSurface } from '@/components/bootstrap-loading-surface';
import { IdleAuth } from '@/components/login/idle-auth';
import {
  browserSignInHint,
  resolveBottomChromePadding,
  resolveFieldActionReserve,
  resolveLanguagePillLabel,
} from '@/components/login-screen-state';
import { Image } from '@/components/ui/image';
import { Text } from '@/components/ui/text';
import { announcingToast } from '@/lib/a11y/announcing-toast';
import { TOUCH_TARGET_CLASS } from '@/lib/a11y/tap-target';
import { cn } from '@/lib/utils';
import { SCREEN_BODY_CLASS, SCREEN_GUTTER_CLASS } from '@/lib/layout';
import { useAuth } from '@/lib/auth/auth-context';
import { type AuthErrorMessageKey, nativeRefusalKey } from '@/lib/auth/auth-error-messages';
import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { MobileUtsError } from '@/lib/auth/uts-error';
import { readPendingLinkOffer, setPendingLinkOffer } from '@/lib/auth/pending-link-state';
import { useLiveFontScale } from '@/lib/font-scale/system-font-scale-context';
import { useSinglePushRoute } from '@/lib/hooks/use-single-push-route';
import { useThemeColors } from '@/lib/hooks/use-theme-colors';
import {
  persistLoginDrafts,
  restoreLoginDrafts,
  retireLoginAttempt,
  type SsoRecoveryDraft,
} from '@/lib/login-draft';
import { setLanguagePickerBridge } from '@/lib/picker-bridge';
import { useScreenInsets, useSideInsetStyle } from '@/lib/screen-insets';

type SignInPhase =
  | { kind: 'idle' }
  | { kind: 'starting' }
  | { kind: 'failed'; messageKey: AuthErrorMessageKey | 'login.couldNotCompleteSignIn' };

export function LoginScreen() {
  const { isLoading, sessionEnded, signInWithUts, utsUserId } = useAuth();
  const pushOnce = useSinglePushRoute();
  const colors = useThemeColors();
  const insets = useScreenInsets();
  const sideInsetStyle = useSideInsetStyle();
  const { t, i18n } = useTranslation();
  const { height: windowHeight } = useWindowDimensions();
  const compactViewport = windowHeight <= 700;
  const fontScale = useLiveFontScale();
  const [belowFieldHeight, setBelowFieldHeight] = useState(0);
  const fieldActionReserve = resolveFieldActionReserve({ fontScale, belowFieldHeight });
  const [authFormBusy, setAuthFormBusy] = useState(false);
  const [draft, setDraft] = useState<{
    email: string;
    ssoRecovery: SsoRecoveryDraft | null;
  } | null>(null);
  const [pendingLink, setPendingLink] = useState<PendingLinkOffer | null>(readPendingLinkOffer);
  const [phase, setPhase] = useState<SignInPhase>({ kind: 'idle' });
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
    async (mode?: 'signin' | 'sso', email?: string) => {
      if (signingIn.current) {
        return;
      }
      signingIn.current = true;
      setPhase({ kind: 'starting' });
      // The browser handoff supersedes any native sheet still open.
      const { abortPendingNativeSignIn } = await import('@/lib/auth/use-native-auth');
      abortPendingNativeSignIn();
      const controller = new AbortController();
      const hint = browserSignInHint(mode, email);
      try {
        await signInWithUts(controller.signal, hint);
        if (!controller.signal.aborted) {
          signedInRef.current = true;
          setPhase({ kind: 'idle' });
        }
      } catch (error) {
        if (!controller.signal.aborted) {
          const messageKey =
            (error instanceof MobileUtsError ? nativeRefusalKey(error.code) : undefined) ??
            'login.couldNotCompleteSignIn';
          setPhase({ kind: 'failed', messageKey });
        }
      } finally {
        signingIn.current = false;
      }
    },
    [signInWithUts]
  );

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

  if (phase.kind === 'starting') {
    return <BootstrapLoadingSurface />;
  }

  const bottomPadding = resolveBottomChromePadding({ bottomInset: insets.bottom });
  const globeDisabled = isLoading || authFormBusy;
  const languagePillLabel = resolveLanguagePillLabel(i18n.resolvedLanguage ?? i18n.language);
  const headerRowStyle = {
    paddingTop: insets.top + (compactViewport ? 4 : 8),
  } as const;
  const restoredDraft = draft !== null && (draft.email !== '' || draft.ssoRecovery !== null);

  return (
    <View
      className="flex-1 bg-background"
      // eslint-disable-next-line react-native/no-inline-styles -- dynamic chrome and safe-area padding
      style={{ paddingBottom: bottomPadding, ...sideInsetStyle }}
    >
      <View className={cn(SCREEN_GUTTER_CLASS, 'items-center')} style={headerRowStyle}>
        <View className="w-full max-w-sm flex-row justify-end">
          <Pressable
            onPress={() => {
              setLanguagePickerBridge({ beforeReload: persistLoginDrafts });
              pushOnce('/(auth)/language-picker' as Href);
            }}
            disabled={globeDisabled}
            accessibilityRole="button"
            accessibilityLabel={t('common.language')}
            accessibilityValue={{ text: languagePillLabel }}
            accessibilityState={{ disabled: globeDisabled }}
            className={cn(
              TOUCH_TARGET_CLASS,
              'flex-row items-center justify-center gap-1.5 rounded-full border border-border bg-secondary px-3 active:opacity-70 disabled:opacity-50'
            )}
          >
            <Globe size={16} color={colors.foreground} />
            <Text variant="mono" className="text-foreground" numberOfLines={1}>
              {languagePillLabel}
            </Text>
            <ChevronDown size={14} color={colors.mutedForeground} />
          </Pressable>
        </View>
      </View>
      <KeyboardAwareScrollView
        className="flex-1 bg-background"
        contentContainerClassName={cn(
          SCREEN_BODY_CLASS,
          'flex-grow items-center',
          compactViewport ? 'gap-2 pt-1 pb-1' : 'gap-5 pt-6 pb-4'
        )}
        keyboardShouldPersistTaps="handled"
        bottomOffset={fieldActionReserve}
        mode="layout"
      >
        <View className={compactViewport ? 'w-full max-w-sm gap-3' : 'w-full max-w-sm gap-3 grow'}>
          <IdleAuth
            key={restoredDraft ? 'restored-draft' : 'blank-draft'}
            compact={compactViewport}
            header={
              <>
                <View
                  className={
                    compactViewport
                      ? 'w-full max-w-sm items-center gap-2'
                      : 'w-full max-w-sm items-center gap-3 pt-2'
                  }
                >
                  <Image
                    source={logo}
                    className={compactViewport ? 'size-12' : 'size-14'}
                    transition={0}
                    accessibilityLabel={t('login.logo')}
                  />
                  <Text variant="h3" className="text-center">
                    {t('login.welcome')}
                  </Text>
                  <Text variant="muted" className="text-center">
                    {t('login.subtitle')}
                  </Text>
                </View>
                {phase.kind === 'failed' && (
                  <Text
                    className="text-center text-sm text-destructive"
                    accessibilityLiveRegion="polite"
                  >
                    {t(phase.messageKey)}
                  </Text>
                )}
              </>
            }
            start={start}
            initialEmail={draft?.email ?? ''}
            initialSsoRecovery={draft?.ssoRecovery ?? null}
            onBusyChange={setAuthFormBusy}
            onBelowFieldHeightChange={setBelowFieldHeight}
            onSignInStart={() => {
              setPhase({ kind: 'idle' });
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
