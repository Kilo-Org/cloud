'use client';

import { MagicLinkSentConfirmation } from '@/components/auth/MagicLinkSentConfirmation';
import { SsoAccountMismatchNotice } from '@/components/auth/SsoAccountMismatchNotice';
import { useSignInFlow } from '@/hooks/useSignInFlow';
import { TurnstileView } from '@/components/auth/sign-in/TurnstileView';
import { ProviderSelectView } from '@/components/auth/sign-in/ProviderSelectView';
import { EmailInputForm } from '@/components/auth/sign-in/EmailInputForm';
import { AuthProviderButtons } from '@/components/auth/sign-in/AuthProviderButtons';
import { PasskeySignInButton } from '@/components/auth/sign-in/PasskeySignInButton';
import { useBrowserSessionMode } from '@/lib/auth/browser-sign-out';
import { SignInButton } from '@/components/auth/SigninButton';
import { Separator } from '@/components/ui/separator';
import { FakeLoginForm } from '@/components/auth/FakeLoginForm';
import { AuthErrorNotification } from '@/components/auth/AuthErrorNotification';
import { INLINE_LINK_TOUCH_TARGET } from '@/components/auth/touch-targets';
import { AnimatedLogoMark } from '@/components/AnimatedLogoMark';
import Link from 'next/link';
import { SquareUserRound } from 'lucide-react';
import React from 'react';
import type { SignInFormInitialState } from '@/hooks/useSignInFlow';
import { OAuthProviderIds } from '@/lib/auth/provider-metadata';
import { useClaudeSignInConfigured } from '@/lib/auth/claude/use-claude-sign-in-configured';
import { buildEnterpriseSsoHref, buildNormalSignInHref } from '@/lib/auth/sign-in-navigation';
import { SIGNUP_STEP_UP_METHODS_PARAM } from '@/lib/auth/redirect-urls';
import type { SsoAccountMismatch } from '@/lib/auth/sso-account-mismatch';
import getSignInCallbackUrl from '@/lib/getSignInCallbackUrl';

type SignInFormProps = {
  searchParams: Record<string, string>;
  error?: string;
  isSignUp?: boolean;
  allowFakeLogin?: boolean;
  title?: string;
  subtitle?: string;
  emailOnly?: boolean; // If true, only show email input (for SSO page)
  ssoMode?: boolean; // If true, triggers SSO-specific messaging and email input view
  accountMismatch?: SsoAccountMismatch; // SSO request for a different account than the session
  checkPasskeyBrowserSession?: boolean;
  guidedPreviousSignIn?: boolean;
  storybookInitialState?: SignInFormInitialState;
  /**
   * True inside the app shell, which may not link to any page outside it: the
   * "back to sign in options" link is the one exit this form renders.
   */
  shell?: boolean;
};

export function SignInForm({
  searchParams,
  error: initialError,
  isSignUp = false,
  allowFakeLogin = false,
  title,
  subtitle,
  emailOnly = false,
  ssoMode = false,
  accountMismatch,
  checkPasskeyBrowserSession,
  guidedPreviousSignIn = false,
  storybookInitialState,
  shell = false,
}: SignInFormProps) {
  const browserMode = useBrowserSessionMode();
  const scopedPasskey = checkPasskeyBrowserSession || browserMode === 'uts';
  const flow = useSignInFlow({
    searchParams,
    error: initialError,
    ssoMode,
    isSignUp,
    storybookInitialState,
  });
  const claudeConfigured = useClaudeSignInConfigured();
  const offeredOAuthProviderIds = OAuthProviderIds.filter(
    id => id !== 'claude' || claudeConfigured
  );

  // An Enterprise SSO request for a different address than the signed-in
  // session cannot proceed; offer the one-tap switch before any normal
  // sign-in UI renders (including the returning-user hint loading state).
  if (accountMismatch) {
    return <SsoAccountMismatchNotice mismatch={accountMismatch} searchParams={searchParams} />;
  }

  // Show minimal loading state while checking localStorage for returning user hint
  // This prevents flash of "new user" UI before switching to "returning user" UI
  if (!flow.isHintLoaded) {
    return (
      <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
        <AnimatedLogoMark size={56} className="mb-6 opacity-0" />
        {title && (
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight opacity-0 transition-opacity duration-300">
            {title}
          </h1>
        )}
      </div>
    );
  }

  const errorNotification = flow.error ? (
    <AuthErrorNotification
      error={flow.error}
      stepUpMethods={searchParams[SIGNUP_STEP_UP_METHODS_PARAM]}
      shell={shell}
    />
  ) : null;

  // Turnstile overlay
  if (flow.showTurnstile) {
    return (
      <TurnstileView
        email={flow.email}
        pendingSignIn={flow.pendingSignIn}
        turnstileError={flow.turnstileError}
        isVerifying={flow.isVerifying}
        isDeliveringMagicLink={flow.isDeliveringMagicLink}
        attemptId={flow.turnstileAttemptId}
        onSuccess={flow.handleTurnstileSuccess}
        onError={flow.handleTurnstileError}
        onBack={flow.handleBack}
        onRetry={flow.handleRetryTurnstile}
        backButtonText={'sign in options'}
      />
    );
  }

  // Magic link sent confirmation state
  if (flow.flowState === 'magic-link-sent') {
    return (
      <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
        <AnimatedLogoMark size={56} className="mb-6" />
        {title && (
          <h1 className="text-foreground mb-8 text-3xl font-bold tracking-tight">{title}</h1>
        )}
        <MagicLinkSentConfirmation email={flow.email} onBack={flow.handleBack} />
      </div>
    );
  }

  // Redirecting state
  if (flow.flowState === 'redirecting') {
    return (
      <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
        <AnimatedLogoMark size={56} className="mb-6" />
        <h1 className="text-foreground mb-3 text-3xl font-bold tracking-tight">Redirecting…</h1>
        <p className="text-muted-foreground text-sm">Taking you to your sign-in page…</p>
      </div>
    );
  }

  // Provider select state (after email lookup)
  if (flow.flowState === 'provider-select') {
    return (
      <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
        <AnimatedLogoMark size={56} className="mb-6" />
        {title && (
          <h1 className="text-foreground mb-8 text-3xl font-bold tracking-tight">{title}</h1>
        )}
        {errorNotification}
        <ProviderSelectView
          email={flow.email}
          providers={flow.availableProviders}
          onProviderSelect={flow.handleProviderSelect}
          onBack={flow.handleBack}
          purpose={flow.isNewUser ? 'sign-up' : 'sign-in'}
        />
      </div>
    );
  }

  // Landing state - render based on tier
  // ────────────────────────────────────

  // A passkey sign-in lands where the other providers land.
  const passkeyCallbackUrl = getSignInCallbackUrl(searchParams);

  return (
    <>
      {allowFakeLogin && <FakeLoginForm searchParams={searchParams} />}
      <div className="mx-auto flex w-full max-w-sm flex-col items-center text-center">
        <AnimatedLogoMark size={56} className="mb-6" />

        {title && (
          <h1 className="text-foreground mb-2 text-3xl font-bold tracking-tight transition-all duration-300 ease-in-out">
            {title}
          </h1>
        )}

        {subtitle && !flow?.hint && (
          <p className="text-muted-foreground mb-8 text-sm leading-relaxed">{subtitle}</p>
        )}

        {errorNotification}

        {/* Content area with min-height to prevent layout shift */}
        <div className="min-h-[200px] transition-all duration-300">
          {/* Tier 1: Returning User (hide if showing email input) */}
          {flow.tier === 'returning' && flow.hint && !flow.showEmailInput && (
            <>
              {/* Show welcome message with email if available */}
              {flow.hint.lastEmail ? (
                <>
                  <p className="text-muted-foreground mb-1 text-lg">Welcome back</p>
                  <p className="text-foreground mb-2 text-xl font-medium">{flow.hint.lastEmail}</p>
                  <button
                    onClick={flow.handleClearHint}
                    className="text-muted-foreground mb-8 cursor-pointer text-sm hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center"
                  >
                    Not you? Use a different account
                  </button>
                </>
              ) : (
                /* Partial hint - no email, just show welcome without email */
                <p className="text-muted-foreground mb-8 text-lg">Welcome back</p>
              )}

              {(() => {
                const hint = flow.hint;
                const lastAuthMethod = hint.lastAuthMethod;

                if (lastAuthMethod === 'workos' && hint.orgId) {
                  // SSO user - no "other methods" discovery, so the SSO button is
                  // the whole list of remembered methods; a passkey the user
                  // registered is offered beside it rather than behind a link.
                  const orgId = hint.orgId;
                  return (
                    <div className="mx-auto max-w-md space-y-4">
                      <SignInButton onClick={() => flow.handleSSOContinue(orgId)}>
                        Sign in with Enterprise SSO
                      </SignInButton>
                      <PasskeySignInButton
                        callbackUrl={passkeyCallbackUrl}
                        checkBrowserSession={scopedPasskey}
                      />
                    </div>
                  );
                }

                // Non-SSO user - show preferred provider with optional "other methods"
                // If email provider and we have their email, show "Email me a magic link" instead
                const emailCustomLabel =
                  lastAuthMethod === 'email' && hint.lastEmail
                    ? { email: 'Email me a magic link' }
                    : undefined;

                // The remembered provider is the whole list; "see other
                // sign-in methods" below opens the full group.
                const displayedProviders =
                  lastAuthMethod === 'claude' && !claudeConfigured ? [] : [lastAuthMethod];

                return (
                  <div className="mx-auto max-w-md space-y-4">
                    {/* A passkey sits beside the remembered provider, never replacing it */}
                    <PasskeySignInButton
                      callbackUrl={passkeyCallbackUrl}
                      checkBrowserSession={scopedPasskey}
                    />

                    {/* Preferred provider button only */}
                    <AuthProviderButtons
                      providers={displayedProviders}
                      onProviderClick={flow.handleOAuthClick}
                      customLabels={emailCustomLabel}
                    />

                    <button
                      onClick={flow.handleClearHint}
                      className="text-muted-foreground text-sm hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center"
                    >
                      or see other sign-in methods
                    </button>
                  </div>
                );
              })()}
            </>
          )}

          {/* Email input for returning user who clicked "Continue with Email" but has no email saved */}
          {flow.tier === 'returning' && flow.showEmailInput && (
            <>
              <EmailInputForm
                email={flow.email}
                emailValidation={flow.emailValidation}
                onSubmit={flow.handleEmailSubmit}
                onEmailChange={flow.handleEmailChange}
                placeholder="you@example.com"
                autoFocus={true}
                isLoading={flow.showTurnstile || flow.isVerifying}
              />
              {guidedPreviousSignIn && !ssoMode && (
                <div className="mt-4">
                  <PasskeySignInButton
                    callbackUrl={passkeyCallbackUrl}
                    checkBrowserSession={scopedPasskey}
                  />
                </div>
              )}
              <button
                onClick={flow.handleBack}
                className="text-muted-foreground mt-6 text-sm hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center"
              >
                ← Back to sign in options
              </button>
            </>
          )}

          {/* Tier 3: Invite */}
          {flow.tier === 'invite' &&
            flow.inviteOrgId &&
            (() => {
              const inviteOrgId = flow.inviteOrgId;
              return (
                <>
                  <p className="text-muted-foreground mb-1 text-lg">Signing you in to</p>
                  <p className="text-foreground mb-8 text-xl font-medium">
                    {flow.inviteOrgName || inviteOrgId}
                  </p>
                  <div className="mx-auto max-w-md space-y-4">
                    <SignInButton onClick={() => flow.handleSSOContinue(inviteOrgId)}>
                      Continue to Single Sign-On
                    </SignInButton>
                  </div>
                  <button
                    onClick={flow.handleClearInvite}
                    className="text-muted-foreground mt-6 cursor-pointer text-sm hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center"
                  >
                    Use a different account
                  </button>
                </>
              );
            })()}

          {/* Tier 2: New User (default) */}
          {flow.tier === 'new' && (
            <>
              {!isSignUp || emailOnly || ssoMode || flow.showEmailInput ? (
                // Email input view (shown after clicking "Continue with Email" or in emailOnly/SSO mode)
                <>
                  <EmailInputForm
                    email={flow.email}
                    emailValidation={flow.emailValidation}
                    onSubmit={flow.handleEmailSubmit}
                    onEmailChange={flow.handleEmailChange}
                    placeholder="you@example.com"
                    autoFocus={true}
                    isLoading={flow.showTurnstile || flow.isVerifying}
                    submitLabel={
                      !isSignUp && !emailOnly && !ssoMode ? 'Continue with Email' : undefined
                    }
                  />

                  {ssoMode ? (
                    // In SSO mode, show a link back to the main sign-in page,
                    // except inside the app shell, which has no page to go back to.
                    shell ? null : (
                      <Link
                        href={buildNormalSignInHref(searchParams)}
                        className="text-muted-foreground mt-6 inline-block text-sm hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center"
                      >
                        ← Back to sign in options
                      </Link>
                    )
                  ) : !emailOnly && isSignUp ? (
                    // In regular email input mode (not emailOnly), show back button
                    <button
                      onClick={flow.handleBack}
                      className="text-muted-foreground mt-6 text-sm hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center"
                    >
                      ← Back to sign in options
                    </button>
                  ) : null}
                  {!isSignUp && !emailOnly && !ssoMode && (
                    <>
                      {/* The sign-in page keeps the email prompt first, but the
                          OAuth providers (including 'Sign in with ChatGPT') are
                          offered beside it, as they are on sign-up. ChatGPT is a
                          plain provider here: the access flag gates the BYOK
                          connection, not this option. */}
                      <div className="my-6 flex items-center gap-3">
                        <Separator className="flex-1" />
                        <span className="text-muted-foreground text-xs font-medium">or</span>
                        <Separator className="flex-1" />
                      </div>
                      <div className="space-y-2">
                        {guidedPreviousSignIn && (
                          <PasskeySignInButton
                            callbackUrl={passkeyCallbackUrl}
                            checkBrowserSession={scopedPasskey}
                          />
                        )}
                        <AuthProviderButtons
                          providers={offeredOAuthProviderIds}
                          onProviderClick={flow.handleOAuthClick}
                        />
                      </div>
                      <p className="text-muted-foreground mt-4 text-xs leading-relaxed">
                        By continuing, you are agreeing to the{' '}
                        <a
                          href="https://kilo.ai/terms"
                          target="_blank"
                          rel="noopener noreferrer"
                          className={`hover:text-foreground underline underline-offset-4 transition-colors ${INLINE_LINK_TOUCH_TARGET}`}
                        >
                          Terms &amp; Conditions
                        </a>
                      </p>
                    </>
                  )}
                </>
              ) : (
                // Provider buttons view (initial state)
                <>
                  <div className="space-y-2">
                    {/* Passkey sign-in sits above the OAuth providers; none of them move */}
                    <PasskeySignInButton
                      callbackUrl={passkeyCallbackUrl}
                      checkBrowserSession={scopedPasskey}
                    />
                    {/* OAuth provider buttons - Google first */}
                    <AuthProviderButtons
                      providers={offeredOAuthProviderIds}
                      onProviderClick={flow.handleOAuthClick}
                    />
                    <SignInButton onClick={flow.handleShowEmailInput}>
                      Continue with Email
                    </SignInButton>
                  </div>

                  <p className="text-muted-foreground mt-4 text-xs leading-relaxed">
                    By continuing, you are agreeing to the{' '}
                    <a
                      href="https://kilo.ai/terms"
                      target="_blank"
                      rel="noopener noreferrer"
                      className={`hover:text-foreground underline underline-offset-4 transition-colors ${INLINE_LINK_TOUCH_TARGET}`}
                    >
                      Terms &amp; Conditions
                    </a>
                  </p>
                </>
              )}
            </>
          )}

          {/* Keep Enterprise SSO available for normal sign-in; the install link belongs to one footer only. */}
          {!emailOnly && !ssoMode && flow.tier === 'new' && !isSignUp && (
            <div className="border-border mt-8 flex flex-col items-center gap-3 border-t pt-6">
              <Link
                href={buildEnterpriseSsoHref(searchParams)}
                className="w-full flex h-10 items-center justify-center rounded-md border border-border bg-card px-4 py-2.5 text-sm font-medium text-foreground hover:bg-accent hover:text-accent-foreground transition-colors focus-visible:ring-ring focus-visible:ring-2 focus-visible:ring-offset-2 focus-visible:ring-offset-background focus-visible:outline-none [&_svg]:size-4 [&_svg]:shrink-0 pointer-coarse:min-h-11"
              >
                <SquareUserRound className="size-4" />
                Enterprise SSO
              </Link>
              {!flow.showEmailInput && (
                <Link
                  href="/get-started"
                  className="mt-4 inline-block text-center text-brand-primary text-sm font-medium underline-offset-4 hover:underline pointer-coarse:min-h-11 pointer-coarse:content-center"
                >
                  Install Kilo Code
                </Link>
              )}
            </div>
          )}

          {/* Sign-up mode footer - keep original treatment for now */}
          {!emailOnly && !ssoMode && isSignUp && (
            <>
              <div className="mx-auto mt-8 max-w-md">
                <p className="text-muted-foreground text-sm">
                  Already have an account?{' '}
                  <Link
                    href={buildNormalSignInHref(searchParams)}
                    className={`text-brand-primary font-medium underline-offset-4 hover:underline ${INLINE_LINK_TOUCH_TARGET}`}
                  >
                    Sign in
                  </Link>
                </p>
              </div>
              <p className="text-muted-foreground mt-8 mb-12 text-sm">
                We&rsquo;ll email on occasion. Unsubscribe with one click.
              </p>
            </>
          )}

          {/* Other tiers (returning, invite, email-input, etc.) keep original "Get started" / "Sign in" link */}
          {!emailOnly && !ssoMode && !isSignUp && (flow.tier !== 'new' || flow.showEmailInput) && (
            <div className="mx-auto mt-8 max-w-md">
              <p className="text-muted-foreground text-sm">
                <Link
                  href="/get-started"
                  className="text-brand-primary font-medium underline-offset-4 hover:underline pointer-coarse:inline-block pointer-coarse:min-h-11 pointer-coarse:content-center"
                >
                  Install Kilo Code
                </Link>
              </p>
            </div>
          )}
        </div>
        {/* End min-height content area */}
      </div>
    </>
  );
}
