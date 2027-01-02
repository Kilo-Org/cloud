/* eslint-disable max-lines -- the routing decision and the three surfaces it gates are one contract; their cases stay in one file so a change to either is checked against the other. */
import { describe, expect, it } from 'vitest';

import {
  isBootstrapShellReady,
  resolveBootstrapDecision,
  shouldAnnounceContentReady,
  shouldShowBootstrapLoading,
  shouldShowBootstrapLoadingSurface,
} from './bootstrap-decision';

// The settled, signed-in, consent-granted, app-ready state: every guard passes
// and the decision falls through to `settle-app`.
const ready = {
  isLoading: false,
  updateRequired: false,
  inForceUpdate: false,
  inAuthGroup: false,
  hasToken: true,
  userIdLoading: false,
  userIdError: false,
  consentCheckError: false,
  consentChecked: true,
  needsConsent: false,
  onConsentRoute: false,
  onConsentReviewRoute: false,
  onLegalRoute: false,
  languageReloadFailed: false,
  restoreFailed: false,
} as const;

describe('resolveBootstrapDecision tag', () => {
  it('waits while loading', () => {
    expect(resolveBootstrapDecision({ ...ready, isLoading: true }).tag).toBe('wait-loading');
  });

  it('redirects to force-update when an update is required off the route', () => {
    expect(resolveBootstrapDecision({ ...ready, updateRequired: true }).tag).toBe(
      'redirect-force-update'
    );
  });

  it('settles force-update when an update is required on the route', () => {
    expect(
      resolveBootstrapDecision({ ...ready, updateRequired: true, inForceUpdate: true }).tag
    ).toBe('settle-force-update');
  });

  it('exits force-update when the route is stale', () => {
    expect(resolveBootstrapDecision({ ...ready, inForceUpdate: true }).tag).toBe(
      'exit-force-update'
    );
  });

  it('settles login without a token in the auth group', () => {
    expect(resolveBootstrapDecision({ ...ready, hasToken: false, inAuthGroup: true }).tag).toBe(
      'settle-login'
    );
  });

  it('redirects to login without a token outside the auth group', () => {
    expect(resolveBootstrapDecision({ ...ready, hasToken: false }).tag).toBe('redirect-login');
  });

  it('settles the user error when the user id failed', () => {
    expect(resolveBootstrapDecision({ ...ready, userIdError: true }).tag).toBe('settle-user-error');
  });

  it('settles the consent error when the consent check failed', () => {
    expect(resolveBootstrapDecision({ ...ready, consentCheckError: true }).tag).toBe(
      'settle-consent-error'
    );
  });

  it('waits while the user id is loading', () => {
    expect(resolveBootstrapDecision({ ...ready, userIdLoading: true }).tag).toBe(
      'wait-user-consent'
    );
  });

  it('waits before consent is checked', () => {
    expect(resolveBootstrapDecision({ ...ready, consentChecked: false }).tag).toBe(
      'wait-user-consent'
    );
  });

  it('settles consent when needed on the consent route', () => {
    expect(
      resolveBootstrapDecision({ ...ready, needsConsent: true, onConsentRoute: true }).tag
    ).toBe('settle-consent');
  });

  it('redirects to consent when needed off the consent route', () => {
    expect(resolveBootstrapDecision({ ...ready, needsConsent: true }).tag).toBe('redirect-consent');
  });

  it('settles consent on a legal document opened from the consent card', () => {
    expect(resolveBootstrapDecision({ ...ready, needsConsent: true, onLegalRoute: true }).tag).toBe(
      'settle-consent'
    );
  });

  it('keeps the tree visible on a legal document while consent is needed', () => {
    expect(
      resolveBootstrapDecision({ ...ready, needsConsent: true, onLegalRoute: true }).hidden
    ).toBe(false);
  });

  it('redirects to the app on a non-review consent route', () => {
    expect(
      resolveBootstrapDecision({ ...ready, onConsentRoute: true, onConsentReviewRoute: false }).tag
    ).toBe('redirect-app');
  });

  it('redirects to the app in the auth group', () => {
    expect(resolveBootstrapDecision({ ...ready, inAuthGroup: true }).tag).toBe('redirect-app');
  });

  it('settles the app on the success tail', () => {
    expect(resolveBootstrapDecision(ready).tag).toBe('settle-app');
  });

  it('settles the restore error when the startup credential read failed', () => {
    expect(resolveBootstrapDecision({ ...ready, restoreFailed: true }).tag).toBe(
      'settle-restore-error'
    );
  });

  it('suppresses redirect-login while the restore error is up', () => {
    // The failed read leaves no token, but the session is not known to be
    // gone: routing to login would be the silent sign-out this branch exists
    // to prevent.
    expect(resolveBootstrapDecision({ ...ready, restoreFailed: true, hasToken: false }).tag).toBe(
      'settle-restore-error'
    );
    expect(
      resolveBootstrapDecision({
        ...ready,
        restoreFailed: true,
        hasToken: false,
        inAuthGroup: true,
      }).tag
    ).toBe('settle-restore-error');
  });

  it('keeps the force-update branches ahead of the restore error', () => {
    expect(
      resolveBootstrapDecision({ ...ready, restoreFailed: true, updateRequired: true }).tag
    ).toBe('redirect-force-update');
    expect(
      resolveBootstrapDecision({
        ...ready,
        restoreFailed: true,
        updateRequired: true,
        inForceUpdate: true,
      }).tag
    ).toBe('settle-force-update');
  });

  it('waits while loading rather than settling the restore error', () => {
    // Retry sets `isLoading` back to true, so the error surface is replaced by
    // the startup gate instead of flickering back to itself.
    expect(resolveBootstrapDecision({ ...ready, restoreFailed: true, isLoading: true }).tag).toBe(
      'wait-loading'
    );
  });

  it('settles the language error first, before loading, when the RTL reload failed', () => {
    expect(
      resolveBootstrapDecision({ ...ready, languageReloadFailed: true, isLoading: true }).tag
    ).toBe('settle-language-error');
  });

  it('settles the language error for a signed-out cold start', () => {
    expect(
      resolveBootstrapDecision({ ...ready, hasToken: false, languageReloadFailed: true }).tag
    ).toBe('settle-language-error');
  });

  it('settles the language error for a signed-in cold start', () => {
    expect(resolveBootstrapDecision({ ...ready, languageReloadFailed: true }).tag).toBe(
      'settle-language-error'
    );
  });
});

describe('isBootstrapShellReady', () => {
  it('is true only when the decision settles the app', () => {
    expect(isBootstrapShellReady(ready)).toBe(true);
  });

  it('is false for every earlier bootstrap branch', () => {
    const notReady = [
      { languageReloadFailed: true },
      { isLoading: true },
      { updateRequired: true },
      { updateRequired: true, inForceUpdate: true },
      { inForceUpdate: true },
      { restoreFailed: true },
      { hasToken: false },
      { hasToken: false, inAuthGroup: true },
      { userIdError: true },
      { consentCheckError: true },
      { userIdLoading: true },
      { consentChecked: false },
      { needsConsent: true },
      { needsConsent: true, onConsentRoute: true },
      { needsConsent: true, onLegalRoute: true },
      { onConsentRoute: true, onConsentReviewRoute: false },
      { inAuthGroup: true },
    ];
    for (const input of notReady) {
      expect(isBootstrapShellReady({ ...ready, ...input })).toBe(false);
    }
  });
});

describe('resolveBootstrapDecision errorSurface', () => {
  it('is null unless a startup error flag is set', () => {
    expect(resolveBootstrapDecision(ready).errorSurface).toBe(null);
    expect(
      resolveBootstrapDecision({ ...ready, userIdError: true, hasToken: false }).errorSurface
    ).toBe(null);
    expect(
      resolveBootstrapDecision({ ...ready, consentCheckError: true, hasToken: false }).errorSurface
    ).toBe(null);
  });

  it('selects each single error surface', () => {
    expect(resolveBootstrapDecision({ ...ready, languageReloadFailed: true }).errorSurface).toBe(
      'language'
    );
    expect(resolveBootstrapDecision({ ...ready, restoreFailed: true }).errorSurface).toBe(
      'restore'
    );
    expect(resolveBootstrapDecision({ ...ready, userIdError: true }).errorSurface).toBe('user');
    expect(resolveBootstrapDecision({ ...ready, consentCheckError: true }).errorSurface).toBe(
      'consent'
    );
  });

  it('follows language > restore > user > consent precedence when flags co-occur', () => {
    expect(
      resolveBootstrapDecision({
        ...ready,
        languageReloadFailed: true,
        restoreFailed: true,
        userIdError: true,
        consentCheckError: true,
      }).errorSurface
    ).toBe('language');
    expect(
      resolveBootstrapDecision({
        ...ready,
        restoreFailed: true,
        userIdError: true,
        consentCheckError: true,
      }).errorSurface
    ).toBe('restore');
    expect(
      resolveBootstrapDecision({ ...ready, userIdError: true, consentCheckError: true })
        .errorSurface
    ).toBe('user');
  });

  it('keeps the error surface independent of loading and force-update state', () => {
    expect(
      resolveBootstrapDecision({
        ...ready,
        restoreFailed: true,
        isLoading: true,
        updateRequired: true,
      }).errorSurface
    ).toBe('restore');
    expect(
      resolveBootstrapDecision({
        ...ready,
        languageReloadFailed: true,
        isLoading: true,
        updateRequired: true,
        inForceUpdate: true,
      }).errorSurface
    ).toBe('language');
  });

  it('keeps hasBootstrapError and hidden consistent with errorSurface', () => {
    const inputs = [
      ready,
      { ...ready, languageReloadFailed: true },
      { ...ready, restoreFailed: true, isLoading: true },
      { ...ready, userIdError: true },
      { ...ready, consentCheckError: true },
    ];
    for (const input of inputs) {
      const decision = resolveBootstrapDecision(input);
      expect(decision.hasBootstrapError).toBe(decision.errorSurface !== null);
      if (decision.errorSurface !== null) {
        expect(decision.hidden).toBe(false);
      }
    }
  });
});

describe('resolveBootstrapDecision derivations', () => {
  it('derives hasUserBootstrapError from token and user error', () => {
    expect(resolveBootstrapDecision(ready).hasUserBootstrapError).toBe(false);
    expect(resolveBootstrapDecision({ ...ready, userIdError: true }).hasUserBootstrapError).toBe(
      true
    );
    expect(
      resolveBootstrapDecision({ ...ready, userIdError: true, hasToken: false })
        .hasUserBootstrapError
    ).toBe(false);
  });

  it('derives hasConsentBootstrapError from token and consent error', () => {
    expect(resolveBootstrapDecision(ready).hasConsentBootstrapError).toBe(false);
    expect(
      resolveBootstrapDecision({ ...ready, consentCheckError: true }).hasConsentBootstrapError
    ).toBe(true);
    expect(
      resolveBootstrapDecision({ ...ready, consentCheckError: true, hasToken: false })
        .hasConsentBootstrapError
    ).toBe(false);
  });

  it('derives hasBootstrapError as the union of both error flags', () => {
    expect(resolveBootstrapDecision(ready).hasBootstrapError).toBe(false);
    expect(resolveBootstrapDecision({ ...ready, userIdError: true }).hasBootstrapError).toBe(true);
    expect(resolveBootstrapDecision({ ...ready, consentCheckError: true }).hasBootstrapError).toBe(
      true
    );
  });

  it('derives hasLanguageReloadError only from languageReloadFailed', () => {
    expect(resolveBootstrapDecision(ready).hasLanguageReloadError).toBe(false);
    expect(
      resolveBootstrapDecision({ ...ready, languageReloadFailed: true }).hasLanguageReloadError
    ).toBe(true);
    expect(
      resolveBootstrapDecision({ ...ready, hasToken: false, languageReloadFailed: true })
        .hasLanguageReloadError
    ).toBe(true);
  });

  it('includes the language reload error in hasBootstrapError', () => {
    expect(
      resolveBootstrapDecision({ ...ready, languageReloadFailed: true }).hasBootstrapError
    ).toBe(true);
  });

  it('derives hasRestoreError only from restoreFailed', () => {
    expect(resolveBootstrapDecision(ready).hasRestoreError).toBe(false);
    expect(resolveBootstrapDecision({ ...ready, restoreFailed: true }).hasRestoreError).toBe(true);
    expect(
      resolveBootstrapDecision({ ...ready, hasToken: false, restoreFailed: true }).hasRestoreError
    ).toBe(true);
    // The surface stays up while a retry is loading: `hasRestoreError` is
    // independent of `isLoading`, so the settled error screen is never hidden
    // behind the loading gate mid-retry (the tag already waits, above).
    expect(
      resolveBootstrapDecision({ ...ready, restoreFailed: true, isLoading: true }).hasRestoreError
    ).toBe(true);
  });

  it('includes the restore error in hasBootstrapError', () => {
    expect(resolveBootstrapDecision({ ...ready, restoreFailed: true }).hasBootstrapError).toBe(
      true
    );
  });

  it('derives hidden from loading, redirect, or consent loading, unless a bootstrap error shows', () => {
    expect(resolveBootstrapDecision(ready).hidden).toBe(false);
    expect(resolveBootstrapDecision({ ...ready, isLoading: true }).hidden).toBe(true);
    expect(resolveBootstrapDecision({ ...ready, needsConsent: true }).hidden).toBe(true);
    expect(resolveBootstrapDecision({ ...ready, consentChecked: false }).hidden).toBe(true);
    expect(resolveBootstrapDecision({ ...ready, userIdError: true }).hidden).toBe(false);
    expect(resolveBootstrapDecision({ ...ready, consentCheckError: true }).hidden).toBe(false);
    expect(resolveBootstrapDecision({ ...ready, languageReloadFailed: true }).hidden).toBe(false);
    expect(
      resolveBootstrapDecision({ ...ready, languageReloadFailed: true, isLoading: true }).hidden
    ).toBe(false);
    // The restore error is a settled surface: the tree stays visible instead
    // of hiding behind the redirect that the missing token would imply.
    expect(
      resolveBootstrapDecision({ ...ready, restoreFailed: true, hasToken: false }).hidden
    ).toBe(false);
  });
});

describe('shouldShowBootstrapLoading', () => {
  it('paints the loading surface only for a hidden tree after startup settled', () => {
    expect(
      shouldShowBootstrapLoading({ startupFinished: true, hidden: true, signingOut: false })
    ).toBe(true);
  });

  it('stays off while the splash covers the initial launch', () => {
    expect(
      shouldShowBootstrapLoading({ startupFinished: false, hidden: true, signingOut: false })
    ).toBe(false);
  });

  it('stays off when the tree is visible', () => {
    expect(
      shouldShowBootstrapLoading({ startupFinished: true, hidden: false, signingOut: false })
    ).toBe(false);
    expect(
      shouldShowBootstrapLoading({ startupFinished: false, hidden: false, signingOut: false })
    ).toBe(false);
  });

  // The teardown window: the session revoke and credential deletes run before
  // the token clears, so `hidden` is still false while the profile behind the
  // surface is already stale (explorer signout-loading).
  it('covers the sign-out teardown, before the redirect hides the tree', () => {
    expect(
      shouldShowBootstrapLoading({ startupFinished: true, hidden: false, signingOut: true })
    ).toBe(true);
  });

  it('stays off while the splash still covers a pre-startup sign-out', () => {
    expect(
      shouldShowBootstrapLoading({ startupFinished: false, hidden: false, signingOut: true })
    ).toBe(false);
  });

  it('covers the post-sign-in window: settled startup, hidden tree', () => {
    // The explorer capture (app-blank-after-oauth): the login screen has
    // completed startup, the token is published, and the redirect + consent
    // check hide the tree with no splash over it.
    const decision = resolveBootstrapDecision({ ...ready, consentChecked: false });
    expect(decision.hidden).toBe(true);
    expect(
      shouldShowBootstrapLoading({
        startupFinished: true,
        hidden: decision.hidden,
        signingOut: false,
      })
    ).toBe(true);
  });
});

describe('shouldShowBootstrapLoadingSurface', () => {
  it('mounts the wait surface when no opaque surface owns the screen', () => {
    expect(
      shouldShowBootstrapLoadingSurface({
        showBootstrapLoading: true,
        showRestoreError: false,
        showBlockedAccountError: false,
      })
    ).toBe(true);
  });

  it('stays off when the wait surface was not requested', () => {
    expect(
      shouldShowBootstrapLoadingSurface({
        showBootstrapLoading: false,
        showRestoreError: false,
        showBlockedAccountError: false,
      })
    ).toBe(false);
  });

  it('stays off under the held restore surface', () => {
    expect(
      shouldShowBootstrapLoadingSurface({
        showBootstrapLoading: true,
        showRestoreError: true,
        showBlockedAccountError: false,
      })
    ).toBe(false);
  });

  // The refresh-path refusal clears the token while the tree is still hidden,
  // so the wait surface is requested at the same moment the blocked overlay
  // owns the screen: only the overlay may paint.
  it('stays off under the blocked-account overlay', () => {
    expect(
      shouldShowBootstrapLoadingSurface({
        showBootstrapLoading: true,
        showRestoreError: false,
        showBlockedAccountError: true,
      })
    ).toBe(false);
  });
});

describe('shouldAnnounceContentReady', () => {
  it('announces the revealed tree after a hidden window', () => {
    expect(
      shouldAnnounceContentReady({
        wasHidden: true,
        wrapperObscured: false,
        hasBootstrapError: false,
        showBlockedAccountError: false,
      })
    ).toBe(true);
  });

  it('stays off when the tree was not hidden', () => {
    expect(
      shouldAnnounceContentReady({
        wasHidden: false,
        wrapperObscured: false,
        hasBootstrapError: false,
        showBlockedAccountError: false,
      })
    ).toBe(false);
  });

  it('stays off while the wrapper is still obscured', () => {
    expect(
      shouldAnnounceContentReady({
        wasHidden: true,
        wrapperObscured: true,
        hasBootstrapError: false,
        showBlockedAccountError: false,
      })
    ).toBe(false);
  });

  it('stays off while a bootstrap error replaces the wrapper', () => {
    expect(
      shouldAnnounceContentReady({
        wasHidden: true,
        wrapperObscured: false,
        hasBootstrapError: true,
        showBlockedAccountError: false,
      })
    ).toBe(false);
  });

  // The blocked overlay owns the screen while the wrapper stays out of both
  // accessibility trees, so announcing it would announce an unreachable tree.
  it('stays off while the blocked-account overlay owns the screen', () => {
    expect(
      shouldAnnounceContentReady({
        wasHidden: true,
        wrapperObscured: false,
        hasBootstrapError: false,
        showBlockedAccountError: true,
      })
    ).toBe(false);
  });
});
