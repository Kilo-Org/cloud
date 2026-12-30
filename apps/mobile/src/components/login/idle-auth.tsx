/* eslint-disable max-lines -- the idle login screen owns every provider control, the SSO recovery block, the pending-link switch, and the email/OTP switch in one surface */
import { isAvailableAsync as isAppleAuthAvailableAsync } from 'expo-apple-authentication';
import { useRouter } from 'expo-router';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import { type LayoutChangeEvent, Platform, Pressable, View } from 'react-native';
import { toast } from 'sonner-native';

import { EmailOtpForm } from '@/components/login/email-otp-form';
import { PendingLinkAuth } from '@/components/login/pending-link-auth';
import { ProviderButtons } from '@/components/login/provider-buttons';
import { Button } from '@/components/ui/button';
import { Card } from '@/components/ui/card';
import { FormField } from '@/components/ui/form-field';
import { RowChevron } from '@/components/ui/row-chevron';
import { Text } from '@/components/ui/text';
import { LEGAL_LINK_BOX_CLASS, LEGAL_LINK_ROW_CLASS } from '@/lib/a11y/tap-target';
import { type PendingLinkOffer } from '@/lib/auth/native-auth-contract';
import { pendingLinkOptions } from '@/lib/auth/pending-link';
import { type EmailCodeRefusal, useNativeAuth } from '@/lib/auth/use-native-auth';
import { passkeysSupported } from '@/lib/auth/passkey-client';
import {
  beginLoginEmail,
  holdLoginEmail,
  holdSsoRecovery,
  type SsoRecoveryDraft,
} from '@/lib/login-draft';
import { type LegalDocument } from '@/lib/legal-document';
import { ltrValueTextStyle } from '@/lib/rtl-text';
import { cn } from '@/lib/utils';

/**
 * Keeps the refusal that no further code can clear: an address no account holds (`link_required`),
 * and one whose codes are stopped (`codes_stopped`). A resent code never arrives and typing another
 * cannot succeed for either, so clearing the message on a code edit or a resend would leave the
 * person with the dead end and no control naming the way out. The other refusals (a wrong code, an
 * exhausted code, a retryable failure) still retire on that step.
 */
const survivesCodeStepRetry = (refusal: EmailCodeRefusal | undefined) =>
  refusal?.deadEnd === true ? refusal : undefined;

export function IdleAuth({
  start,
  initialEmail = '',
  initialSsoRecovery = null,
  compact = false,
  header,
  onBusyChange,
  onSignInStart,
  pendingLink = null,
  pendingLinkRefused = false,
  onPendingLink,
  onClearPendingLink,
  onBelowFieldHeightChange,
}: Readonly<{
  start: (mode: 'signin' | 'sso', email?: string, pendingLinkToken?: string) => Promise<void>;
  initialEmail?: string;
  initialSsoRecovery?: SsoRecoveryDraft | null;
  /** Tightens the vertical rhythm on short viewports so the legal footer stays in view. */
  compact?: boolean;
  /** The brand lockup (and any shell notice) shown above the sign-in step. */
  header?: ReactNode;
  onBusyChange?: (busy: boolean) => void;
  /** Fires as a user-initiated sign-in attempt begins, before any request, so
   *  the shell can dismiss a stale error from the previous attempt. */
  onSignInStart?: () => void;
  /** The pending link being resolved. The shell owns it so a browser attempt cannot lose it. */
  pendingLink?: PendingLinkOffer | null;
  /** The browser sign-in route refused `pendingLink` as no longer live. */
  pendingLinkRefused?: boolean;
  /** Without it a `DIFFERENT-OAUTH` refusal stays a toast, as before pending links existed. */
  onPendingLink?: (offer: PendingLinkOffer) => void;
  onClearPendingLink?: () => void;
  /**
   * Reports the height of what the current step renders below its focused
   * field, for the shell's keyboard reserve. Zero means the step has no
   * measured block; a step change resets it.
   */
  onBelowFieldHeightChange?: (height: number) => void;
}>) {
  const {
    busy,
    emailErrorKey,
    clearEmailError,
    googleConfigured,
    signInWithApple,
    signInWithGoogle,
    signInWithPasskey,
    requestEmailCode,
    verifyEmailCode,
    ssoRecovery,
    clearSsoRecovery,
    handleSsoError,
    pendingLinkFailure,
    clearPendingLinkFailure,
  } = useNativeAuth(
    onPendingLink
      ? {
          pendingLink,
          onPendingLinkOffer: onPendingLink,
          onPendingLinkResolved: () => onClearPendingLink?.(),
        }
      : undefined
  );
  const { t } = useTranslation();
  const router = useRouter();
  // The legal documents render in their own native screen, so a reader stays in
  // the app and no store reviewer lands on the marketing site from sign-in.
  const openLegalDocument = (document: LegalDocument) => {
    router.push({ pathname: '/(auth)/legal/[document]', params: { document } });
  };
  const [view, setView] = useState<'main' | 'otp'>('main');
  /**
   * The code step's last verify refusal. A refusal without the dead-end tag is retryable, so
   * typing or a resend retires it; one tagged `deadEnd` outlives both, because the dead end it
   * reports — an address no account holds, or one whose codes are stopped — is not something
   * another code can clear. Only Back, entering the step afresh, or a pending link taking over
   * ends it.
   */
  const [verifyRefusal, setVerifyRefusal] = useState<EmailCodeRefusal | undefined>(undefined);
  // Bumps on every user step that retires a refusal (edit, resend, back), so a
  // slow refusal from an earlier attempt cannot re-appear after the user moved on.
  const verifyAttemptRef = useRef(0);
  const [appleAvailable, setAppleAvailable] = useState(false);
  const [browserAuthStarting, setBrowserAuthStarting] = useState(false);
  const emailRef = useRef(initialEmail);
  // Derived emphasis only: the field stays uncontrolled, so this boolean tracks
  // whether it holds non-whitespace text without owning its value.
  const [hasEmail, setHasEmail] = useState(/\S/.test(initialEmail));
  const browserAuthStartingRef = useRef(false);

  // The tall layout centers the brand lockup and step content between the
  // language pill and the legal footer. Once a measured height change alters
  // their size, freeze the previous centered top offset instead of
  // re-centering: the brand header and field stay anchored while the extra
  // content grows or shrinks downward in the column. Measuring the group
  // catches every height change — async provider availability, header
  // notices, inline errors, recovery cards, pending-link panels, and step
  // swaps — rather than enumerating the state behind them.
  const [tallAnchorTop, setTallAnchorTop] = useState<number | null>(null);
  const lastGroupLayoutRef = useRef<{ y: number; height: number } | null>(null);
  const rebaseNextLayoutRef = useRef(false);

  useEffect(() => {
    if (compact) {
      lastGroupLayoutRef.current = null;
      rebaseNextLayoutRef.current = false;
      setTallAnchorTop(null);
    }
  }, [compact]);

  const handleGroupLayout = useCallback(
    (event: LayoutChangeEvent) => {
      if (compact || tallAnchorTop !== null) {
        return;
      }
      const { y, height } = event.nativeEvent.layout;
      const previous = lastGroupLayoutRef.current;
      if (previous === null) {
        lastGroupLayoutRef.current = { y, height };
        if (ssoRecovery) {
          rebaseNextLayoutRef.current = false;
        }
        return;
      }
      if (Math.abs(height - previous.height) <= 0.5) {
        lastGroupLayoutRef.current = { y, height };
        return;
      }
      if (rebaseNextLayoutRef.current) {
        rebaseNextLayoutRef.current = false;
        lastGroupLayoutRef.current = { y, height };
        return;
      }
      setTallAnchorTop(Math.max(0, previous.y));
    },
    [compact, ssoRecovery, tallAnchorTop]
  );

  const reportBelowFieldHeight = useCallback(
    (height: number) => {
      onBelowFieldHeightChange?.(height);
    },
    [onBelowFieldHeightChange]
  );

  // The landing step's own frames. A message under the input lives inside the
  // field's block, so what the keyboard can cover below the input is the block
  // past the input plus the action under it; the two form gaps around that
  // content belong to the shell's reserve.
  const [emailBlockHeight, setEmailBlockHeight] = useState(0);
  const [emailInputBottom, setEmailInputBottom] = useState(0);
  const [emailActionHeight, setEmailActionHeight] = useState(0);

  // A step's measured block describes only that step: the code step's
  // refusal-and-action block must not size the reserve on the landing view after
  // Back, and the landing view's block must not size the code step. Reset on
  // every change of the rendered step; that step's own layout reports next.
  const pendingLinkTokenForReset = pendingLink?.token;
  useEffect(() => {
    reportBelowFieldHeight(0);
    setEmailBlockHeight(0);
    setEmailInputBottom(0);
    setEmailActionHeight(0);
  }, [reportBelowFieldHeight, view, pendingLinkTokenForReset]);

  useEffect(() => {
    if (view !== 'main' || emailBlockHeight === 0 || emailActionHeight === 0) {
      return;
    }
    reportBelowFieldHeight(Math.max(0, emailBlockHeight - emailInputBottom) + emailActionHeight);
  }, [emailActionHeight, emailBlockHeight, emailInputBottom, reportBelowFieldHeight, view]);

  useEffect(() => {
    let cancelled = false;
    const checkAppleAvailability = async () => {
      if (Platform.OS !== 'ios') {
        return;
      }
      try {
        const available = await isAppleAuthAvailableAsync();
        if (!cancelled) {
          setAppleAvailable(available);
        }
      } catch {
        if (!cancelled) {
          setAppleAvailable(false);
        }
      }
    };
    void checkAppleAvailability();
    return () => {
      cancelled = true;
    };
  }, []);

  // Both SSO recovery and an address rejected during resend need controls on
  // the main view, rather than leaving their feedback hidden behind OTP entry.
  useEffect(() => {
    if (ssoRecovery || emailErrorKey) {
      setView('main');
    }
  }, [emailErrorKey, ssoRecovery]);

  // A newly offered pending link takes over the screen, even from the code step
  // whose verification produced it.
  const pendingLinkToken = pendingLink?.token;
  useEffect(() => {
    if (pendingLinkToken) {
      verifyAttemptRef.current += 1;
      setVerifyRefusal(undefined);
      setView('main');
    }
  }, [pendingLinkToken]);

  // Restore an SSO-recovery banner that survived an RTL language reload.
  useEffect(() => {
    if (initialSsoRecovery) {
      rebaseNextLayoutRef.current = true;
      handleSsoError(initialSsoRecovery.email, initialSsoRecovery.ssoOrganizationId);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot restore on mount
  }, []);

  // Seed the module-level email draft so a restored email survives a second
  // RTL reload (the first reload restores it into the field, but only a
  // change event re-seeds the draft).
  useEffect(() => {
    if (initialEmail) {
      holdLoginEmail(initialEmail);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps -- one-shot seed on mount
  }, []);

  // Keep the module-level draft in sync so an RTL reload can persist it.
  useEffect(() => {
    holdSsoRecovery(ssoRecovery);
  }, [ssoRecovery]);

  const handleSendCode = async (email: string) => {
    onSignInStart?.();
    // Empty input is a field-level error: `useNativeAuth` sets the message and
    // never posts an empty address, and FormField renders it under the field so
    // the landing never looks dead. The same call clears a stale message and
    // reports a rejected address (`INVALID_REQUEST` / `INVALID_EMAIL`).
    const ok = await requestEmailCode(email);
    if (ok) {
      verifyAttemptRef.current += 1;
      setVerifyRefusal(undefined);
      setView('otp');
    }
  };

  const showApple = Platform.OS === 'ios' && appleAvailable;
  // A build whose dev client has no native passkey module exposes no control:
  // the capability is read synchronously, so the button never pops in.
  const showPasskey = passkeysSupported();
  const showDivider = showApple || googleConfigured || showPasskey;
  const authBusy = busy !== undefined || browserAuthStarting;
  // The code step for a pending link goes to the existing account's address, not the typed one.
  const otpEmail = pendingLink ? pendingLink.email : emailRef.current;

  // Report the form's busy state to the login shell so it can disable the
  // language Globe while the OTP form, the pending-link screen, or a busy auth
  // action owns the screen: the language reload would drop that state.
  const authFormBusy = view === 'otp' || authBusy || pendingLink !== null;
  useEffect(() => {
    onBusyChange?.(authFormBusy);
  }, [authFormBusy, onBusyChange]);

  const startBrowserAuth = async () => {
    if (browserAuthStartingRef.current) {
      return;
    }
    browserAuthStartingRef.current = true;
    setBrowserAuthStarting(true);
    onSignInStart?.();
    try {
      // Read the live ref at press time: typing updates emailRef without re-rendering IdleAuth.
      const currentEmail = pendingLink ? pendingLink.email : emailRef.current;
      await start('signin', currentEmail, pendingLink?.token);
    } finally {
      browserAuthStartingRef.current = false;
      setBrowserAuthStarting(false);
    }
  };

  const startSsoAuth = async (email: string) => {
    if (browserAuthStartingRef.current) {
      return;
    }
    browserAuthStartingRef.current = true;
    setBrowserAuthStarting(true);
    onSignInStart?.();
    try {
      await start('sso', email, pendingLink?.token);
    } finally {
      browserAuthStartingRef.current = false;
      setBrowserAuthStarting(false);
    }
  };

  // One shell for every step so the header stays mounted in the same wrapper
  // across step and state changes. On tall viewports the group grows to fill
  // the band and centres the brand lockup and step content between the top
  // language pill and the pinned legal footer until a measured height change
  // pins the previous centered top offset, so later height changes grow or
  // shrink downward instead of re-centering and moving the header and field.
  // `grow` keeps a content-sized basis, so a taller step (keyboard open, large
  // type, long copy) expands the scrolling content instead of clipping above
  // the top edge. Compact viewports keep the top-down scrolling flow.
  const renderStep = (content: ReactNode, footer?: ReactNode) => {
    const group = (
      <View
        className={compact ? 'gap-3' : 'gap-6'}
        onLayout={compact ? undefined : handleGroupLayout}
      >
        {header}
        {content}
      </View>
    );
    return (
      <View className={compact ? 'gap-3' : 'grow gap-6'}>
        {compact ? (
          group
        ) : (
          <View
            className={tallAnchorTop === null ? 'grow justify-center' : 'grow'}
            // eslint-disable-next-line react-native/no-inline-styles -- the measured centered top stays fixed once state changes can grow the group
            style={tallAnchorTop === null ? undefined : { paddingTop: tallAnchorTop }}
          >
            {group}
          </View>
        )}
        {footer}
      </View>
    );
  };

  if (view === 'otp') {
    const form = (
      <EmailOtpForm
        email={otpEmail.trim().toLowerCase()}
        busy={busy}
        // A resend that fails has no field to sit under here, and the pending-link options are off
        // screen, so the code step shows that refusal in its own slot. Without a pending link the
        // hook toasts it instead and this stays the verify message alone. The newest refusal wins:
        // a terminal verify refusal is kept on the step, so it must not mask a resend failure that
        // lands after it, which would make the tap look like it did nothing.
        error={pendingLinkFailure?.message ?? verifyRefusal?.message}
        // The refusal's data tag decides, never the message: every refusal whose copy
        // names the other sign-in methods — a wrong code, an address no account
        // holds, and codes stopped for an address — shows that control. The handler
        // is always passed, so a missing tag only hides it.
        recovery={verifyRefusal?.recovery}
        onAlternativeSignIn={() => void startBrowserAuth()}
        alternativeSignInStarting={browserAuthStarting}
        onVerify={code => {
          const attempt = verifyAttemptRef.current;
          void (async () => {
            const outcome = await verifyEmailCode(otpEmail, code);
            // A refusal may settle after the user has moved on — edited the
            // code (clearing the message), requested a resend, or gone back.
            // Only the attempt this refusal belongs to may write its message.
            if (!outcome.ok && attempt === verifyAttemptRef.current) {
              // The refusal is the newest word on the step, so an older resend
              // failure must not stay in the slot ahead of it.
              clearPendingLinkFailure();
              setVerifyRefusal(outcome);
            }
          })();
        }}
        onCodeChange={() => {
          // Editing the code retires a retryable refusal and disowns any verify
          // attempt still in flight for the old code; the tagged one stays, since
          // this address gets no code that typing here could make right.
          verifyAttemptRef.current += 1;
          setVerifyRefusal(survivesCodeStepRetry);
          clearPendingLinkFailure();
        }}
        onResend={async () => {
          // A resend is still only a code: it cannot clear the dead end it reports
          // for an address the OTP route silently refused, so the refusal and its
          // options control survive a failed resend and a successful one alike.
          verifyAttemptRef.current += 1;
          setVerifyRefusal(survivesCodeStepRetry);
          clearPendingLinkFailure();
          const ok = await requestEmailCode(otpEmail);
          if (ok) {
            toast.success(t('login.codeSent'));
          }
          // The code field empties only when a code was actually sent.
          return ok;
        }}
        onBack={() => {
          verifyAttemptRef.current += 1;
          setVerifyRefusal(undefined);
          clearPendingLinkFailure();
          setView('main');
        }}
        onBelowFieldHeightChange={onBelowFieldHeightChange}
      />
    );
    return header ? renderStep(form) : form;
  }

  const ssoBlock = ssoRecovery && (
    <Card>
      <Text>{t('login.organizationUsesSso')}</Text>
      <Button
        size="lg"
        disabled={authBusy}
        loading={browserAuthStarting}
        onPress={() => void startSsoAuth(ssoRecovery.email)}
        accessibilityLabel={t('login.continueWithSso')}
      >
        <Text>{t('login.continueWithSso')}</Text>
      </Button>
      <Button
        variant="ghost"
        disabled={authBusy}
        onPress={() => {
          clearSsoRecovery();
        }}
        accessibilityLabel={t('login.useDifferentEmail')}
      >
        <Text>{t('login.useDifferentEmail')}</Text>
      </Button>
    </Card>
  );

  const providerHandlers = {
    onApple: () => {
      onSignInStart?.();
      void signInWithApple();
    },
    onGoogle: () => {
      onSignInStart?.();
      void signInWithGoogle();
    },
    onPasskey: () => {
      onSignInStart?.();
      void signInWithPasskey();
    },
  };

  if (pendingLink) {
    const pendingLinkContent = (
      <View className="gap-3">
        {ssoBlock}
        <PendingLinkAuth
          key={pendingLink.token}
          offer={pendingLink}
          options={pendingLinkOptions(pendingLink, {
            apple: showApple,
            google: googleConfigured,
            passkey: showPasskey,
          })}
          busy={busy}
          browserStarting={browserAuthStarting}
          refused={pendingLinkRefused}
          // An address the code route rejects has no field here, so it reads beside the options.
          failure={
            pendingLinkFailure ??
            (emailErrorKey ? { message: t(emailErrorKey), retryable: true } : undefined)
          }
          {...providerHandlers}
          onEmailCode={() => void handleSendCode(pendingLink.email)}
          onBrowser={() => void startBrowserAuth()}
          onStartAgain={() => onClearPendingLink?.()}
        />
      </View>
    );
    return header ? renderStep(pendingLinkContent) : pendingLinkContent;
  }

  return renderStep(
    // The controls split into a tight provider section and a roomier email
    // form, with the 'or' divider between them, so the provider actions and
    // the field read as distinct steps instead of one flat stack.
    <View className={compact ? 'gap-3' : 'gap-4'}>
      {ssoBlock}

      {showDivider && (
        <View className={compact ? 'gap-2' : 'gap-2.5'}>
          <ProviderButtons
            showApple={showApple}
            showGoogle={googleConfigured}
            showPasskey={showPasskey}
            busy={busy}
            disabled={authBusy}
            {...providerHandlers}
          />
        </View>
      )}

      {showDivider && (
        // The default border token vanishes into the warm light canvas and
        // the near-black dark surface, so the rule takes a concrete neutral
        // hairline that keeps the same readable weight in both schemes.
        <View className="flex-row items-center gap-3">
          <View className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
          <Text variant="muted" className="text-xs">
            {t('login.or')}
          </Text>
          <View className="h-px flex-1 bg-neutral-300 dark:bg-neutral-700" />
        </View>
      )}

      <View className={compact ? 'gap-2' : 'gap-3'}>
        <FormField
          label={t('login.emailAddress')}
          // The hook stores a catalog key, not a message: translating here keeps
          // the inline error in the active language after the picker switches it.
          error={emailErrorKey ? t(emailErrorKey) : undefined}
          placeholder={t('login.emailPlaceholder')}
          keyboardType="email-address"
          autoCapitalize="none"
          autoCorrect={false}
          autoComplete="email"
          textContentType="emailAddress"
          // An address is written left to right even under a right-to-left
          // interface: without a pinned base direction the bidi algorithm can
          // reorder the local and domain parts around the `@`. The value still
          // sits on the label's right start edge in RTL; only its characters
          // and cursor keep LTR order.
          style={ltrValueTextStyle()}
          // Seed from the live ref, not the mount-time draft: the field remounts
          // when an address error (or SSO recovery) returns the view from OTP, and
          // an uncontrolled field reads `defaultValue` only on mount. Using the
          // ref keeps the rejected address visible under its own error instead of
          // blanking the field while `emailRef` still holds it.
          defaultValue={emailRef.current || undefined}
          // Small-phone IME (Defect B / QB-A1): the IME's Go key must submit
          // the same way the "Continue" button does, instead of only
          // dismissing the keyboard as `actionDone` previously did.
          returnKeyType="go"
          onSubmitEditing={() => {
            if (!authBusy) {
              void handleSendCode(emailRef.current);
            }
          }}
          onChangeText={value => {
            emailRef.current = value;
            setHasEmail(/\S/.test(value));
            // Clear the validation message as soon as the user starts fixing it.
            clearEmailError();
            beginLoginEmail(value);
          }}
          // The field block grows when it renders a message under the input, and
          // the input's own frame says where that message starts.
          containerOnLayout={event => {
            setEmailBlockHeight(event.nativeEvent.layout.height);
          }}
          onLayout={event => {
            const { height, y } = event.nativeEvent.layout;
            setEmailInputBottom(y + height);
          }}
          className="bg-card dark:bg-card"
        />
        {/* The action's own box, so what the keyboard can cover below the input is
            the message (the field block past the input) plus this action. The
            legal row and the remaining options stay out of it, so they never lift
            the field. */}
        <View
          onLayout={event => {
            setEmailActionHeight(event.nativeEvent.layout.height);
          }}
        >
          <Button
            // Continue keeps its primary Button role in every state. While
            // the field is empty it recedes onto the Focus disabled-primary
            // pair (bg-primary-disabled with primary-foreground ink), whose
            // fill clears WCAG AA against the background and whose label
            // stays legible in both light and dark schemes while the active
            // provider rows lead. Entering an address or starting an OTP
            // send promotes it to the full Focus primary fill (bg-primary
            // with primary-foreground ink).
            variant="default"
            size="lg"
            className={
              hasEmail || busy === 'otp-send' ? undefined : 'bg-primary-disabled shadow-none'
            }
            disabled={authBusy}
            loading={busy === 'otp-send'}
            onPress={() => void handleSendCode(emailRef.current)}
            accessibilityLabel={t('login.continueWithEmail')}
          >
            <Text
              // The empty-field state pairs the disabled-primary fill with
              // primary-foreground ink so the label stays legible in both
              // light and dark schemes without competing with the active
              // sign-in controls.
              className={hasEmail || busy === 'otp-send' ? undefined : 'text-primary-foreground'}
            >
              {t('common.continue')}
            </Text>
          </Button>
        </View>
        <Button
          // A secondary disclosure that opens the browser sign-in options.
          // A quiet borderless surface and direction-aware chevron give it
          // a tappable affordance without an underline that clips RTL
          // diacritics, while its secondary ink keeps it quieter than the
          // muted empty-state Continue fill and visually distinct from the
          // bordered provider rows. Button's default size carries the 44px
          // minimum touch target.
          variant="ghost"
          className={cn(
            // The extra top margin separates the secondary disclosure from
            // the Continue action, so it no longer shares the tight
            // field-to-submit rhythm.
            'bg-transparent active:opacity-80',
            compact ? 'mt-1' : 'mt-2'
          )}
          disabled={authBusy}
          onPress={() => {
            void startBrowserAuth();
          }}
          accessibilityLabel={t('login.moreSignInOptions')}
        >
          <Text className="text-ink2">{t('login.moreSignInOptions')}</Text>
          <RowChevron />
        </Button>
      </View>
    </View>,
    // The legal notice is its own trailing group below a hairline divider
    // that separates it from the sign-in controls, scrolling clear of the
    // form on compact screens and when the keyboard is open. On tall
    // viewports `mt-auto` grounds it at the bottom safe area while the step
    // content above stays grouped with the header.
    <View
      className={cn(
        'gap-1 border-t-[0.5px] border-neutral-300 pt-3 dark:border-neutral-700',
        !compact && 'mt-auto'
      )}
    >
      {/* A concise consent lead-in sits above the two standalone legal links,
          so the document names appear once, on the controls that open them.
          One `Text` lets the platform lay out LTR, RTL, and unspaced scripts
          in one flow, with the catalog owning the whole line. */}
      <Text variant="muted" className="text-center">
        {t('login.termsLeadIn')}
      </Text>
      {/* The two legal documents are controls of their own below the caption,
          never words split across a flex row. Each link carries the shared
          48dp legal-link box on its own accessibility node in the flow, with
          no hitSlop or negative margin to overlap neighbouring buttons, and
          each Pressable is directly focusable in reading order. The row sizes
          to its content and centres itself: a full-width row centring its
          children would leave the link labels off the form's start-aligned
          content column on wide screens, where that block is centred. */}
      <View className={cn(LEGAL_LINK_ROW_CLASS, 'justify-center self-center')}>
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={t('common.termsOfService')}
          className={cn(LEGAL_LINK_BOX_CLASS, 'active:opacity-70')}
          onPress={() => {
            openLegalDocument('terms');
          }}
        >
          <Text className="text-sm text-ink2 underline">{t('common.termsOfService')}</Text>
        </Pressable>
        <Text
          accessible={false}
          importantForAccessibility="no"
          className="text-sm text-muted-foreground"
        >
          ·
        </Text>
        <Pressable
          accessibilityRole="link"
          accessibilityLabel={t('common.privacyPolicy')}
          className={cn(LEGAL_LINK_BOX_CLASS, 'active:opacity-70')}
          onPress={() => {
            openLegalDocument('privacy');
          }}
        >
          <Text className="text-sm text-ink2 underline">{t('common.privacyPolicy')}</Text>
        </Pressable>
      </View>
    </View>
  );
}
