import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, test } from '@jest/globals';

import {
  DeviceAuthClient,
  DeviceAuthAppReturn,
  refusalMessage,
  isTerminalDeviceAuthRefusal,
  DEVICE_AUTH_TRANSPORT_ERROR_MESSAGE,
} from './DeviceAuthClient';
import {
  buildDeviceAuthVerificationUrl,
  closeDeviceAuthWindowIfAppMode,
  getDeviceAuthAppModeFromRequestUrl,
  getDeviceAuthSignInUrl,
  getDeviceAuthShellClassName,
} from './device-auth-url';

// @swc/jest compiles JSX with the classic runtime, and the component imports no
// React default, so its `React.createElement` calls need React on the global.
Object.assign(globalThis, { React });

describe('getDeviceAuthSignInUrl', () => {
  test('preserves the device auth code through sign in', () => {
    expect(getDeviceAuthSignInUrl('ABC-123')).toBe(
      '/users/sign_in?callbackPath=%2Fdevice-auth%3Fcode%3DABC-123'
    );
  });

  test('encodes code characters inside the callback path', () => {
    expect(getDeviceAuthSignInUrl('abc 123')).toBe(
      '/users/sign_in?callbackPath=%2Fdevice-auth%3Fcode%3Dabc%2B123'
    );
  });

  test('preserves app mode through sign in', () => {
    expect(getDeviceAuthSignInUrl('ABC-123', { app: true })).toBe(
      '/users/sign_in?callbackPath=%2Fdevice-auth%3Fcode%3DABC-123%26app%3D1'
    );
  });
});

describe('buildDeviceAuthVerificationUrl', () => {
  test('omits app mode by default for non-app callers', () => {
    expect(buildDeviceAuthVerificationUrl('https://app.kilo.ai', 'ABC-123')).toBe(
      'https://app.kilo.ai/device-auth?code=ABC-123'
    );
  });

  test('adds the app mode query parameter for mobile browser launches', () => {
    expect(buildDeviceAuthVerificationUrl('https://app.kilo.ai', 'ABC-123', { app: true })).toBe(
      'https://app.kilo.ai/device-auth?code=ABC-123&app=1'
    );
  });
});

describe('getDeviceAuthAppModeFromRequestUrl', () => {
  test('derives app mode from the API request URL', () => {
    expect(
      getDeviceAuthAppModeFromRequestUrl('https://app.kilo.ai/api/device-auth/codes?app=1')
    ).toBe(true);
  });

  test('leaves app mode off unless explicitly requested', () => {
    expect(getDeviceAuthAppModeFromRequestUrl('https://app.kilo.ai/api/device-auth/codes')).toBe(
      false
    );
  });
});

describe('getDeviceAuthShellClassName', () => {
  test('uses page padding by default', () => {
    expect(getDeviceAuthShellClassName(false)).toContain('p-4');
  });

  test('removes top and bottom page padding in app mode', () => {
    expect(getDeviceAuthShellClassName(true)).not.toContain('p-4');
    expect(getDeviceAuthShellClassName(true)).toContain('py-0');
    expect(getDeviceAuthShellClassName(true)).toContain('px-4');
  });

  test('uses the dynamic viewport minimum height to center app-mode authorization content', () => {
    const tokens = getDeviceAuthShellClassName(true).split(' ');
    expect(tokens).toContain('min-h-dvh');
    expect(tokens).not.toContain('h-dvh');
    expect(tokens).toContain('w-full');
    expect(tokens).toContain('items-center');
    expect(tokens).toContain('justify-center');
    expect(tokens).toContain('max-[22rem]:px-2');
  });
});

describe('DeviceAuthClient layout', () => {
  const renderClient = (user: { name: string; email: string; imageUrl: string }) =>
    renderToStaticMarkup(
      React.createElement(DeviceAuthClient, {
        code: 'ABC-123',
        viewerToken: 'v',
        isAppMode: true,
        requestingClient: null,
        pendingLink: null,
        user,
      })
    );

  test('reflows the identity row so the account identity stays visible at narrow width', () => {
    const html = renderClient({ name: 'Test User', email: 'test@example.com', imageUrl: '' });

    expect(html).toContain('min-h-dvh');
    expect(html).toContain('max-[22rem]:flex-col');
    expect(html).toContain('max-[22rem]:items-stretch');
    expect(html).toContain('class="min-w-0 flex-1"');
    expect(html).toContain('shrink-0');
    expect(html).toContain('max-[22rem]:w-full');
    expect(html).toContain('space-y-4 max-[22rem]:px-2');
    expect(html).toContain('p-3 max-[22rem]:flex-col max-[22rem]:items-stretch max-[22rem]:p-2');
    expect(html).toContain(
      'class="flex min-w-0 flex-1 items-center gap-3 max-[22rem]:flex-col max-[22rem]:items-stretch"'
    );
    expect(html).toContain('class="space-y-2 rounded-lg border p-4 max-[22rem]:p-2"');
    expect(html).toContain('class="flex gap-3 max-[22rem]:flex-col"');
    expect(html).toContain('flex-1 max-[22rem]:w-full max-[22rem]:px-2');
    expect(html).toContain('Signed in as');
    expect(html).toContain('Test User');
    expect(html).toContain('test@example.com');
  });

  test('shows the email once as the account name when the viewer has no display name', () => {
    const html = renderClient({ name: '', email: 'test@example.com', imageUrl: '' });

    expect(html.split('test@example.com')).toHaveLength(2);
  });

  test('lets the verification code wrap so it stays inside the card border at narrow width', () => {
    const html = renderClient({ name: 'Test User', email: 'test@example.com', imageUrl: '' });

    expect(html).toContain('class="text-2xl font-bold tracking-wider break-all"');
  });
});

describe('DeviceAuthClient requesting app', () => {
  const requestingClient = {
    clientId: 'client-abc',
    clientName: 'Claude Desktop',
    redirectOrigin: 'https://client.test',
  };

  const renderClient = (client: typeof requestingClient | null) =>
    renderToStaticMarkup(
      React.createElement(DeviceAuthClient, {
        code: 'ABC-123',
        viewerToken: 'v',
        isAppMode: false,
        requestingClient: client,
        pendingLink: null,
        user: { name: 'Test User', email: 'test@example.com', imageUrl: '' },
      })
    );

  /** The Authorize button is the primary action on the card. */
  const authorizeButton = (html: string): string =>
    html.slice(html.lastIndexOf('<button'), html.indexOf('</button>', html.lastIndexOf('<button')));

  test('names the app, its redirect origin, and its client id', () => {
    const html = renderClient(requestingClient);

    expect(html).toContain('Requesting app');
    expect(html).toContain('Claude Desktop');
    expect(html).toContain('Redirects to');
    expect(html).toContain('https://client.test');
    expect(html).toContain('Client ID');
    expect(html).toContain('client-abc');
    // The block reports what the requester said; it does not claim verification.
    expect(html).toContain('These details come from the app that started this request.');
    expect(html).toContain('I expect this connection and recognize the destination above.');
  });

  test('names each layout format control in the app details instead of drawing it', () => {
    const html = renderClient({
      clientId: 'client-\u2066abc',
      clientName: 'Claude\u202EDesktop',
      redirectOrigin: 'https://cli\u202Eent.test',
    });

    expect(html).toContain('Claude\\u202eDesktop');
    expect(html).toContain('https://cli\\u202eent.test');
    expect(html).toContain('client-\\u2066abc');
    // Nothing in the block draws the control, so the three details read one way.
    expect(html).not.toContain('\u202e');
    expect(html).not.toContain('\u2066');
  });

  test('keeps the approval disabled until the app is confirmed', () => {
    const html = renderClient(requestingClient);

    expect(authorizeButton(html)).toContain('disabled=""');
    expect(html).toContain('Confirm the requesting app above to authorize it.');
    expect(html).toContain('for="confirm-requesting-client"');
    expect(html).toMatch(/type="checkbox"[^>]*id="confirm-requesting-client"/);
    expect(html).not.toContain('checked=""');
  });

  test('renders the plain approval when the request names no app', () => {
    const html = renderClient(null);

    expect(html).not.toContain('Requesting app');
    expect(html).not.toContain('Confirm the requesting app');
    expect(authorizeButton(html)).not.toContain('disabled=""');
  });
});

describe('DeviceAuthClient pending link', () => {
  const renderWithPendingLink = (needsEmailedCode = true) =>
    renderToStaticMarkup(
      React.createElement(DeviceAuthClient, {
        code: 'ABC-123',
        viewerToken: 'v',
        isAppMode: false,
        requestingClient: null,
        pendingLink: {
          provider: 'github',
          email: 'octo@example.com',
          displayName: 'octocat',
          needsEmailedCode,
        },
        user: { name: 'Test User', email: 'test@example.com', imageUrl: '' },
      })
    );

  const authorizeButton = (html: string): string =>
    html.slice(html.lastIndexOf('<button'), html.indexOf('</button>', html.lastIndexOf('<button')));

  test('names the pending identity and offers two explicit authorize actions', () => {
    const html = renderWithPendingLink();

    expect(html).toContain('This app also asks to add GitHub (octocat) to your account');
    expect(html).toContain('Authorize and add GitHub');
    expect(html).toContain('Authorize without adding');
    // No undefaulted radio stands between the reader and the choice: each
    // button posts its own add_pending_link answer.
    expect(html).not.toContain('pending-link-add');
    expect(html).not.toContain('pending-link-skip');
    expect(html).not.toContain('type="radio"');
    expect(authorizeButton(html)).not.toContain('disabled=""');
  });

  test('says that adding a link to the existing account needs the emailed code', () => {
    expect(renderWithPendingLink()).toContain(
      'To add it, enter the code we email to test@example.com.'
    );
    expect(renderWithPendingLink(false)).not.toContain('enter the code we email');
  });
});

describe('refusalMessage', () => {
  test('prefers the shared copy for a known code over the message the route sent', () => {
    expect(
      refusalMessage({ code: 'REQUEST_NOT_PENDING', message: 'server sentence' }, 'fallback')
    ).toBe('This sign-in request can no longer be used. Start the sign-in again.');
  });

  test('keeps the sentence of a route that answers prose without a code', () => {
    // The deny route answers its 429 and expired-viewer-token 403 this way.
    expect(refusalMessage({ code: 'Invalid or expired viewer token' }, 'fallback')).toBe(
      'Invalid or expired viewer token'
    );
  });

  test('falls back when the refusal carries nothing', () => {
    expect(refusalMessage({}, 'Failed to deny device')).toBe('Failed to deny device');
  });

  test('explains sign-in rate limiting is unavailable without showing the raw code', () => {
    expect(refusalMessage({ code: 'RATE_LIMIT_UNAVAILABLE' }, 'fallback')).toBe(
      "We couldn't check sign-in requests right now. Try again in a moment."
    );
  });
});

describe('device-auth error recovery classification', () => {
  test.each([
    'REQUEST_EXPIRED',
    'REQUEST_NOT_FOUND',
    'REQUEST_NOT_PENDING',
    'LEGACY_CREDENTIAL_ISSUANCE_RETIRED',
  ])('treats %s as terminal: retrying the same code cannot succeed', code => {
    expect(isTerminalDeviceAuthRefusal(code)).toBe(true);
  });

  test.each([
    undefined,
    '',
    'RATE_LIMITED',
    'RATE_LIMIT_UNAVAILABLE',
    'REQUEST_PENDING',
    'constructor',
    '__proto__',
  ])('treats %j as retryable', code => {
    expect(isTerminalDeviceAuthRefusal(code)).toBe(false);
  });

  test('names the transport failure with a retry instruction', () => {
    expect(DEVICE_AUTH_TRANSPORT_ERROR_MESSAGE).toContain('try again');
  });
});

describe('DeviceAuthAppReturn', () => {
  const renderReturn = () => renderToStaticMarkup(React.createElement(DeviceAuthAppReturn, {}));

  test('names the app as the destination of the control', () => {
    const html = renderReturn();

    expect(html).toContain('Return to the app');
    expect(html).toContain('You can close this window');
  });

  test('offers the return control as a button, not a link that leaves the page', () => {
    const html = renderReturn();

    expect(html).toContain('<button');
    expect(html).not.toContain('<a ');
  });
});

describe('closeDeviceAuthWindowIfAppMode', () => {
  test('attempts to close the window in app mode', () => {
    let closeCount = 0;

    closeDeviceAuthWindowIfAppMode(true, () => {
      closeCount++;
    });

    expect(closeCount).toBe(1);
  });

  test('does not close the window outside app mode', () => {
    let closeCount = 0;

    closeDeviceAuthWindowIfAppMode(false, () => {
      closeCount++;
    });

    expect(closeCount).toBe(0);
  });
});
