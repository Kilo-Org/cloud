import { describe, expect, test } from '@jest/globals';
import { browserSessionResponse } from './browser-session';
import {
  assertSafeHtmlUrl,
  escapeHtml,
  renderUtsHandoffPage,
  renderUtsHtmlPage,
  utsHandoffContentSecurityPolicy,
  utsHtmlContentSecurityPolicy,
} from './html-page';

describe('escapeHtml', () => {
  test('escapes markup-significant characters', () => {
    expect(escapeHtml(`<script>"x" & 'y'</script>`)).toBe(
      '&lt;script&gt;&quot;x&quot; &amp; &#39;y&#39;&lt;/script&gt;'
    );
  });
});

describe('assertSafeHtmlUrl', () => {
  test.each([
    '/users/sign_in',
    '/api/auth/uts/callback?code=x&state=y',
    'https://issuer.example.test/authorize?x=1',
    'http://localhost:3000/profile',
  ])('allows %s', url => {
    expect(assertSafeHtmlUrl(url)).toBe(url);
  });

  test.each([
    'javascript:alert(1)',
    'data:text/html,<script>alert(1)</script>',
    '//evil.example/path',
    '/\\evil.example',
    'users/sign_in',
    '/ok\u0001path',
    'https://issuer.example.test/\u007f',
    'vbscript:msgbox',
  ])('rejects %s', url => {
    expect(() => assertSafeHtmlUrl(url)).toThrow();
  });

  test('renderUtsHtmlPage rejects an unsafe href and action', () => {
    expect(() =>
      renderUtsHtmlPage({
        title: 'T',
        message: 'M',
        primaryAction: { kind: 'link', label: 'Go', href: 'javascript:alert(1)' },
      })
    ).toThrow();
    expect(() =>
      renderUtsHtmlPage({
        title: 'T',
        message: 'M',
        primaryAction: { kind: 'post', label: 'Go', action: '//evil.example/x' },
      })
    ).toThrow();
  });
});

describe('renderUtsHandoffPage', () => {
  test('renders meta refresh and Continue fallback with the strict handoff CSP', async () => {
    const html = renderUtsHandoffPage({
      title: 'Continue to Kilo',
      destination: 'https://issuer.example.test/authorize?a=1&b=2',
    });
    expect(html).toContain(
      '<meta http-equiv="refresh" content="0;url=https://issuer.example.test/authorize?a=1&amp;b=2">'
    );
    expect(html).toContain(
      '<a class="button" href="https://issuer.example.test/authorize?a=1&amp;b=2">Continue</a>'
    );
    expect(html).toContain('class="card"');
    expect(utsHandoffContentSecurityPolicy()).toBe(
      `default-src 'none'; style-src 'unsafe-inline'; img-src 'self' data:; base-uri 'none'; frame-ancestors 'none'`
    );
    const response = browserSessionResponse({
      status: 200,
      setCookies: ['a=1'],
      handoff: { title: 'Continue to Kilo', destination: '/profile' },
    });
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('x-frame-options')).toBe('DENY');
    expect(response.headers.get('x-content-type-options')).toBe('nosniff');
    expect(response.headers.get('content-security-policy')).toBe(utsHandoffContentSecurityPolicy());
    expect(response.headers.getSetCookie()).toEqual(['a=1']);
    expect(await response.text()).toContain('content="0;url=/profile"');
    expect(() =>
      renderUtsHandoffPage({ title: 'T', destination: 'javascript:alert(1)' })
    ).toThrow();
  });
});

describe('renderUtsHtmlPage', () => {
  test('renders the dark Kilo card with escaped title and message and no external loads', () => {
    const html = renderUtsHtmlPage({
      title: 'Sign in <b>to</b> Kilo',
      message: 'Finish <script>alert(1)</script> signing in.',
      tone: 'warning',
      primaryAction: { kind: 'link', label: 'Try again', href: '/retry?a=1&b=2' },
      secondaryAction: { label: 'Return to Kilo', href: '/' },
    });
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('class="auth-shell"');
    expect(html).toContain('class="brand"');
    expect(html).toContain(
      'd="M0,0v100h100V0H0ZM92.5925926,92.5925926H7.4074074V7.4074074h85.1851852v85.1851852ZM61.1111044'
    );
    expect(html).toContain('h-9.2592593v-7.4074074h11.6402116');
    expect(html).not.toContain('h9.2592593v-7.4074074h11.6402116');
    expect(html).toContain('<span>Kilo</span>');
    expect(html).toContain('class="card"');
    expect(html).toContain('<h1 id="page-title">Sign in &lt;b&gt;to&lt;/b&gt; Kilo</h1>');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).toContain('notice notice-warning');
    expect(html).toContain('--primary: #ffdd00');
    expect(html).toContain('--background: #151515');
    expect(html).toContain('min(100%, 28rem)');
    expect(html).toContain('@media (max-width: 30rem)');
    expect(html).toContain('outline: 2px solid var(--primary)');
    expect(html).toContain('href="/retry?a=1&amp;b=2"');
    expect(html).toContain('href="/"');
    expect(html).not.toContain('<script');
    expect(html).not.toContain('fonts.googleapis');
    expect(html).not.toContain('http://');
    expect(html).not.toContain('https://');
  });

  test('error tone uses notice-error and a POST primary renders a form', () => {
    const html = renderUtsHtmlPage({
      title: 'Sign in to Kilo.',
      message: 'Finish signing in from this page.',
      tone: 'error',
      primaryAction: {
        kind: 'post',
        label: 'Continue to Kilo',
        action: 'http://localhost:3000/api/auth/uts/start?callbackPath=%2Fprofile&mode=signup',
      },
    });
    expect(html).toContain('notice notice-error');
    expect(html).toContain(
      '<form method="post" action="http://localhost:3000/api/auth/uts/start?callbackPath=%2Fprofile&amp;mode=signup">'
    );
    expect(html).toContain('<button type="submit">Continue to Kilo</button>');
  });

  test('retryAfterSeconds adds wait guidance when no detail is given', () => {
    const html = renderUtsHtmlPage({
      title: 'Try later',
      message: 'Not yet.',
      retryAfterSeconds: 7,
    });
    expect(html).toContain('Wait 7 seconds, then try again.');
  });

  test('info tone uses role status while warning and error use role alert', () => {
    const info = renderUtsHtmlPage({ title: 'T', message: 'M', tone: 'info' });
    expect(info).toContain('<p class="notice" role="status">M</p>');
    const warning = renderUtsHtmlPage({ title: 'T', message: 'M', tone: 'warning' });
    expect(warning).toContain('<p class="notice notice-warning" role="alert">M</p>');
    const error = renderUtsHtmlPage({ title: 'T', message: 'M', tone: 'error' });
    expect(error).toContain('<p class="notice notice-error" role="alert">M</p>');
  });
});

describe('browserSessionResponse html', () => {
  test('sets strict headers, Retry-After and cookies', () => {
    const response = browserSessionResponse({
      status: 503,
      retryAfterSeconds: 7,
      setCookies: ['a=1', 'b=2'],
      html: {
        title: 'Sign-in could not finish yet',
        message: 'The sign-in could not finish yet. Reload this page to try again.',
        tone: 'warning',
        primaryAction: { kind: 'link', label: 'Try again', href: '/api/auth/uts/callback?x=1' },
        appOrigin: 'https://app.example.test',
      },
    });
    expect(response.status).toBe(503);
    expect(response.headers.get('Content-Type')).toBe('text/html; charset=utf-8');
    expect(response.headers.get('Cache-Control')).toBe('no-store');
    expect(response.headers.get('X-Frame-Options')).toBe('DENY');
    expect(response.headers.get('X-Content-Type-Options')).toBe('nosniff');
    expect(response.headers.get('Referrer-Policy')).toBe('no-referrer');
    expect(response.headers.get('Retry-After')).toBe('7');
    expect(response.headers.getSetCookie()).toEqual(['a=1', 'b=2']);
    expect(response.headers.get('Content-Security-Policy')).toBe(
      utsHtmlContentSecurityPolicy('https://app.example.test')
    );
    expect(response.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' https://app.example.test"
    );
  });

  test('same-origin referrer policy overrides the default for the Continue POST page', async () => {
    const response = browserSessionResponse({
      status: 200,
      referrerPolicy: 'same-origin',
      html: {
        title: 'Sign in to Kilo.',
        message: 'Finish signing in from this page.',
        primaryAction: {
          kind: 'post',
          label: 'Continue to Kilo',
          action: 'https://app.example.test/api/auth/uts/start',
        },
        appOrigin: 'https://app.example.test',
        referrerPolicy: 'same-origin',
      },
    });
    expect(response.headers.get('Referrer-Policy')).toBe('same-origin');
    const html = await response.text();
    expect(html).toContain('Continue to Kilo');
  });

  test('formActionOrigins names app and issuer origins, normalized and deduplicated', () => {
    const response = browserSessionResponse({
      status: 200,
      referrerPolicy: 'same-origin',
      html: {
        title: 'Sign in to Kilo.',
        message: 'Finish signing in from this page.',
        primaryAction: {
          kind: 'post',
          label: 'Continue to Kilo',
          action: 'https://app.example.test/api/auth/uts/start',
        },
        appOrigin: 'https://app.example.test',
        formActionOrigins: [
          'https://app.example.test',
          'https://issuer.example.test/authorize?x=1',
          'https://issuer.example.test',
          'not a url; default-src *',
        ],
        referrerPolicy: 'same-origin',
      },
    });
    const csp = response.headers.get('Content-Security-Policy') ?? '';
    expect(csp).toContain(
      "form-action 'self' https://app.example.test https://issuer.example.test;"
    );
    expect(csp).not.toContain('/authorize');
    expect(csp).not.toContain('default-src *');
    expect(utsHtmlContentSecurityPolicy(null, ['https://issuer.example.test'])).toContain(
      "form-action 'self' https://issuer.example.test;"
    );
  });

  test('an invalid formActionOrigins entry never shadows a valid appOrigin', () => {
    const response = browserSessionResponse({
      status: 200,
      html: {
        title: 'T',
        message: 'M',
        appOrigin: 'https://app.example.test',
        formActionOrigins: ['not a url'],
      },
    });
    expect(response.headers.get('Content-Security-Policy')).toContain(
      "form-action 'self' https://app.example.test;"
    );
  });

  test('retryAfterSeconds emits both header and wait guidance whether passed on html or top level', async () => {
    const fromHtml = browserSessionResponse({
      status: 503,
      html: { title: 'T', message: 'Not yet.', retryAfterSeconds: 7 },
    });
    expect(fromHtml.headers.get('Retry-After')).toBe('7');
    expect(await fromHtml.text()).toContain('Wait 7 seconds, then try again.');

    const fromTopLevel = browserSessionResponse({
      status: 503,
      retryAfterSeconds: 30,
      html: { title: 'T', message: 'Not yet.' },
    });
    expect(fromTopLevel.headers.get('Retry-After')).toBe('30');
    expect(await fromTopLevel.text()).toContain('Wait 30 seconds, then try again.');
  });

  test('json and text bodies keep their content types', async () => {
    const json = browserSessionResponse({ status: 200, json: { url: '/x' } });
    expect(json.headers.get('Content-Type')).toBe('application/json');
    expect(await json.json()).toEqual({ url: '/x' });
    const text = browserSessionResponse({ status: 200, text: 'raw' });
    expect(text.headers.get('Content-Type')).toBe('text/plain; charset=utf-8');
    expect(await text.text()).toBe('raw');
  });
});
