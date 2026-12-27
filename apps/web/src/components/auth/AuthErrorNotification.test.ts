import { describe, expect, test } from '@jest/globals';
import { AUTH_ERROR_CODES } from '@kilocode/app-shared/auth';
import React, { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { MAGIC_LINK_EMAIL_ERRORS } from '@/lib/schemas/email';
import { AuthErrorNotification, MAGIC_LINK_EMAIL_ERROR_COPY } from './AuthErrorNotification';

// The component's JSX compiles to `React.createElement`, and Next supplies the
// binding its own build; here it comes from the test.
Object.assign(globalThis, { React });

describe('AuthErrorNotification', () => {
  test('links support from the full web app', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'SIGNUP-RATE-LIMITED' })
    );

    expect(html).toContain('href="https://kilo.ai/support"');
  });

  // The app shell renders no link out of itself, and the sign-in error text is
  // the one place this component would otherwise send the user to marketing.
  test.each(['SIGNUP-RATE-LIMITED', 'EMAIL-ALREADY-USED'])(
    '%s mentions support without a link inside the app shell',
    error => {
      const html = renderToStaticMarkup(
        createElement(AuthErrorNotification, { error, shell: true })
      );

      expect(html).toContain('contact support');
      expect(html).not.toContain('<a');
      expect(html).not.toContain('href=');
    }
  );

  test('the blocked-account notice renders no link inside the app shell', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'BLOCKED', shell: true })
    );

    expect(html).toContain('Account Blocked');
    expect(html).not.toContain('<a');
    expect(html).not.toContain('href=');
  });

  test('offers a new sign-in for a session that must sign in again', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'SIGN-IN-METHOD-REAUTH-REQUIRED' })
    );

    expect(html).toContain('Sign In Again');
    expect(html).toContain('Sign in again to change your sign-in methods.');
    expect(html).toContain('>Sign in again</button>');
  });

  test('names the new sign-in without an action inside the app shell', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, {
        error: 'SIGN-IN-METHOD-REAUTH-REQUIRED',
        shell: true,
      })
    );

    expect(html).toContain('Sign in again to change your sign-in methods.');
    expect(html).not.toContain('>Sign in again</button>');
  });

  test.each(AUTH_ERROR_CODES.filter(code => code !== 'BLOCKED'))(
    'renders specific copy for shared auth error %s',
    error => {
      const html = renderToStaticMarkup(createElement(AuthErrorNotification, { error }));

      expect(html).not.toContain('Oops! Something went wrong trying to log in.');
    }
  );

  test('explains when an organization requires single sign-on', () => {
    const html = renderToStaticMarkup(createElement(AuthErrorNotification, { error: 'SSO_ERROR' }));

    expect(html).toContain('Single Sign-on Required');
    expect(html).toContain('single sign-on');
  });

  test('does not tell a web sign-in to sign in on the web when device verification fails', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'ADMISSION_REQUIRED' })
    );

    expect(html).toContain('Device Verification Required');
    expect(html).toContain('another device');
    expect(html).not.toContain('on the web');
  });

  test('points the app shell to a web browser on another device when device verification fails', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'ADMISSION_REQUIRED', shell: true })
    );

    expect(html).toContain('web browser');
    expect(html).toContain('another device');
  });

  test.each([
    'OAuthSignin',
    'OAuthCallback',
    'Callback',
    'OAuthAccountNotLinked',
    'AccessDenied',
    'access_denied',
    'OAuthCreateAccount',
    'EmailCreateAccount',
    'EmailSignin',
    'Verification',
    'Configuration',
    'SessionRequired',
  ])('renders specific copy for standard OAuth error %s', error => {
    const html = renderToStaticMarkup(createElement(AuthErrorNotification, { error }));

    expect(html).not.toContain('Oops! Something went wrong trying to log in.');
  });

  test('mentions support without a link for configuration errors inside the app shell', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'Configuration', shell: true })
    );

    expect(html).toContain('Sign-In Unavailable');
    expect(html).toContain('contact support');
    expect(html).not.toContain('<a');
    expect(html).not.toContain('href=');
  });

  test('links support for configuration errors outside the app shell', () => {
    const html = renderToStaticMarkup(
      createElement(AuthErrorNotification, { error: 'Configuration' })
    );

    expect(html).toContain('Sign-in is currently unavailable. Please try again later, or');
    expect(html).toContain('contact support');
    expect(html).toContain('href="https://kilo.ai/support"');
  });

  test('keys magic-link email error copy by every canonical code', () => {
    expect(Object.keys(MAGIC_LINK_EMAIL_ERROR_COPY).sort()).toEqual(
      Object.values(MAGIC_LINK_EMAIL_ERRORS).sort()
    );
  });

  test.each(Object.values(MAGIC_LINK_EMAIL_ERRORS))(
    'renders the invalid-email notice for %s',
    error => {
      const html = renderToStaticMarkup(createElement(AuthErrorNotification, { error }));

      expect(html).toContain('Invalid Email');
      expect(html).not.toContain('Oops! Something went wrong trying to log in.');
    }
  );

  test.each([
    ['SIGN-OUT-REQUIRED', 'Error'],
    ['different_browser_account', 'Error'],
    ['LINKING-FAILED', 'Account Linking Failed'],
  ])('does not turn the raw %s error into a sign-out action', (error, expectedTitle) => {
    const html = renderToStaticMarkup(createElement(AuthErrorNotification, { error }));

    expect(html).toContain(expectedTitle);
    expect(html).not.toContain('Signed In to Another Account');
    expect(html).not.toContain('>Sign out</button>');
  });
});
