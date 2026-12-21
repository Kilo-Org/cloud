import {
  isSharedSessionPath,
  sanitizeAnalyticsPathname,
  sanitizeAnalyticsText,
  sanitizeAnalyticsUrlsInText,
  sanitizeAnalyticsUrl,
  sanitizeAnalyticsUrlValue,
} from '@kilocode/web-shared/lib/sanitize-analytics-url';

describe('sanitizeAnalyticsUrl', () => {
  it('drops all query params from magic link verification URLs', () => {
    expect(
      sanitizeAnalyticsUrl(
        'https://app.kilo.ai',
        '/auth/verify-magic-link',
        'token=secret&email=user%40example.com&callbackUrl=%2Fprofile'
      )
    ).toBe('https://app.kilo.ai/auth/verify-magic-link');
  });

  it('removes sensitive query params from other URLs', () => {
    expect(
      sanitizeAnalyticsUrl(
        'https://app.kilo.ai',
        '/users/sign_in',
        'email=user%40example.com&state=secret&foo=bar&Token=abc'
      )
    ).toBe('https://app.kilo.ai/users/sign_in?foo=bar');
  });

  it('removes sensitive query params from the page a sign-in returns to', () => {
    const callbackPath = '/pages-auth?audience=pages&state=secret#top';

    expect(
      sanitizeAnalyticsUrl(
        'https://app.kilo.ai',
        '/users/sign_in',
        new URLSearchParams({ callbackPath, foo: 'bar' }).toString()
      )
    ).toBe(
      `https://app.kilo.ai/users/sign_in?${new URLSearchParams({
        callbackPath: '/pages-auth?audience=pages#top',
        foo: 'bar',
      }).toString()}`
    );
  });

  it('never leaks a fragment confirm_code through a sign-in return path', () => {
    const callbackPath = '/admin/secrets#confirm_code=secret123&request_id=req_1';
    const sanitized = sanitizeAnalyticsUrl(
      'https://app.kilo.ai',
      '/users/sign_in',
      new URLSearchParams({ callbackPath }).toString()
    );
    expect(sanitized).not.toContain('secret123');
    expect(sanitized).not.toContain('confirm_code');
    expect(decodeURIComponent(sanitized)).toContain('/admin/secrets#request_id=req_1');
  });

  it('never leaks a fragment confirm_code from a full URL value', () => {
    for (const value of [
      'https://app.kilo.ai/admin/secrets#confirm_code=secret123&request_id=req_1',
      '/admin/secrets#confirm_code=secret123&request_id=req_1',
      'vscode://kilocode.kilo-code/admin/secrets#confirm_code=secret123&request_id=req_1',
    ]) {
      const sanitized = String(sanitizeAnalyticsUrlValue(value));
      expect(sanitized).not.toContain('secret123');
      expect(sanitized).not.toContain('confirm_code');
    }
    expect(
      sanitizeAnalyticsUrlValue(
        'vscode://kilocode.kilo-code/admin/secrets#confirm_code=secret123&request_id=req_1'
      )
    ).toBe('vscode://kilocode.kilo-code/admin/secrets#request_id=req_1');
  });

  it('redacts capability paths inside callbackPath', () => {
    for (const [raw, redacted] of [
      ['/s/share-secret', '/s/:share_token'],
      ['/share/legacy-secret', '/share/:share_id'],
      ['/users/accept-invite/invite-secret', '/users/accept-invite/:token'],
      ['/api/device-auth/codes/FAKE-CODE', '/api/device-auth/codes/:code'],
    ]) {
      const sanitized = sanitizeAnalyticsUrlValue(
        `https://app.kilo.ai/users/sign_in?${new URLSearchParams({
          callbackPath: `${raw}?utm_source=copy&state=secret`,
        }).toString()}`
      );
      expect(sanitized).not.toContain('secret');
      expect(sanitized).toBe(
        `https://app.kilo.ai/users/sign_in?${new URLSearchParams({
          callbackPath: `${redacted}?utm_source=copy`,
        }).toString()}`
      );
    }
  });

  it('drops the query of a callbackPath targeting a sensitive path', () => {
    const callbackPath = '/auth/verify-magic-link?token=secret&email=user%40example.com#top';
    const sanitized = sanitizeAnalyticsUrlValue(
      `https://app.kilo.ai/users/sign_in?${new URLSearchParams({ callbackPath }).toString()}`
    );
    expect(sanitized).not.toContain('secret');
    expect(sanitized).not.toContain('email');
    expect(sanitized).toBe(
      `https://app.kilo.ai/users/sign_in?${new URLSearchParams({
        callbackPath: '/auth/verify-magic-link#top',
      }).toString()}`
    );
  });

  it('drops the query of a callbackPath targeting a sensitive path in other forms', () => {
    for (const callbackPath of [
      'https://app.kilo.ai/auth/verify-magic-link?token=secret&foo=bar#top',
      '//app.kilo.ai/auth/verify-magic-link?token=secret&foo=bar#top',
      '/%61uth/verify-magic-link?token=secret&foo=bar#top',
      '/x/../auth/verify-magic-link?token=secret&foo=bar#top',
    ]) {
      const sanitized = sanitizeAnalyticsUrlValue(
        `https://app.kilo.ai/users/sign_in?${new URLSearchParams({ callbackPath }).toString()}`
      );
      expect(sanitized).not.toContain('secret');
      expect(sanitized).not.toContain('foo');
      const parsed = new URL(sanitized as string);
      const sanitizedCallback = parsed.searchParams.get('callbackPath')!;
      expect(new URL(sanitizedCallback, 'https://app.kilo.ai').search).toBe('');
      expect(sanitizedCallback.endsWith('#top')).toBe(true);
    }
  });

  it('drops the query of encoded paths in full URL values', () => {
    expect(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/%61uth/verify-magic-link?token=secret&foo=bar')
    ).toBe('https://app.kilo.ai/%61uth/verify-magic-link');
  });

  it('recursively sanitizes nested callbackPath parameters', () => {
    const callbackPath = `/workspace?state=secret&callbackPath=${encodeURIComponent(
      `/drive?token=secret-token&callbackPath=${encodeURIComponent(
        '/s/share-secret?email=user%40example.com'
      )}`
    )}`;
    const sanitized = sanitizeAnalyticsUrlValue(
      `https://app.kilo.ai/users/sign_in?${new URLSearchParams({ callbackPath }).toString()}`
    );
    expect(sanitized).not.toContain('secret');
    expect(sanitized).not.toContain('email');

    const parsed = new URL(sanitized as string);
    const outer = parsed.searchParams.get('callbackPath')!;
    const outerUrl = new URL(outer, 'https://app.kilo.ai');
    expect(outerUrl.pathname).toBe('/workspace');
    expect(outerUrl.searchParams.get('state')).toBeNull();
    const innerUrl = new URL(outerUrl.searchParams.get('callbackPath')!, 'https://app.kilo.ai');
    expect(innerUrl.pathname).toBe('/drive');
    expect(innerUrl.searchParams.get('token')).toBeNull();
    const deepestUrl = new URL(innerUrl.searchParams.get('callbackPath')!, 'https://app.kilo.ai');
    expect(deepestUrl.pathname).toBe('/s/:share_token');
    expect(deepestUrl.searchParams.get('email')).toBeNull();
  });

  it('drops callbackPath values nested beyond the depth limit', () => {
    let callbackPath = '/leaf?token=secret';
    for (let i = 0; i < 8; i++) {
      callbackPath = `/level${i}?callbackPath=${encodeURIComponent(callbackPath)}`;
    }
    const sanitized = sanitizeAnalyticsUrlValue(
      `https://app.kilo.ai/users/sign_in?${new URLSearchParams({ callbackPath }).toString()}`
    );
    expect(sanitized).not.toContain('secret');
    expect(sanitized).not.toContain('leaf');
  });

  it('keeps a sign-in return path that has no query', () => {
    expect(
      sanitizeAnalyticsUrl('https://app.kilo.ai', '/users/sign_in', 'callbackPath=%2Fcloud')
    ).toBe('https://app.kilo.ai/users/sign_in?callbackPath=%2Fcloud');
  });

  it('preserves non-sensitive query params', () => {
    expect(sanitizeAnalyticsUrl('https://app.kilo.ai', '/credits', 'tab=usage&page=2')).toBe(
      'https://app.kilo.ai/credits?tab=usage&page=2'
    );
  });

  it('sanitizes full analytics URL property values', () => {
    expect(
      sanitizeAnalyticsUrlValue(
        'https://app.kilo.ai/users/sign_in?email=user%40example.com&state=secret&foo=bar'
      )
    ).toBe('https://app.kilo.ai/users/sign_in?foo=bar');
  });

  it('redacts capability paths in the callbackPath of a full URL value', () => {
    expect(
      sanitizeAnalyticsUrlValue(
        `https://app.kilo.ai/users/sign_in?${new URLSearchParams({
          callbackPath: '/s/share-secret',
        }).toString()}`
      )
    ).toBe(
      `https://app.kilo.ai/users/sign_in?${new URLSearchParams({
        callbackPath: '/s/:share_token',
      }).toString()}`
    );
  });

  it('leaves non-URL property values unchanged', () => {
    expect(sanitizeAnalyticsUrlValue('not a url')).toBe('not a url');
    expect(sanitizeAnalyticsUrlValue(null)).toBeNull();
  });

  it('redacts share tokens from /s/* pathnames', () => {
    expect(
      sanitizeAnalyticsUrl(
        'https://app.kilo.ai',
        '/s/eyJhbGciOiJIUzI1NiJ9.share.token',
        'utm_source=copy'
      )
    ).toBe('https://app.kilo.ai/s/:share_token?utm_source=copy');
    expect(
      sanitizeAnalyticsUrlValue(
        'https://app.kilo.ai/s/eyJhbGciOiJIUzI1NiJ9.share.token?email=user%40example.com'
      )
    ).toBe('https://app.kilo.ai/s/:share_token');
    expect(sanitizeAnalyticsUrlValue('/s/eyJhbGciOiJIUzI1NiJ9.share.token')).toBe(
      'http://localhost/s/:share_token'
    );
  });

  it('redacts legacy /share/* pathnames', () => {
    expect(sanitizeAnalyticsUrl('https://app.kilo.ai', '/share/abc', '')).toBe(
      'https://app.kilo.ai/share/:share_id'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/share/abc?tab=preview')).toBe(
      'https://app.kilo.ai/share/:share_id?tab=preview'
    );
  });

  it('redacts share capabilities embedded in editor URLs', () => {
    expect(
      sanitizeAnalyticsUrlValue(
        'vscode://kilocode.kilo-code/kilocode/s/eyJhbGciOiJIUzI1NiJ9.share.token'
      )
    ).toBe('vscode://kilocode.kilo-code/kilocode/s/:share_token');
    expect(
      sanitizeAnalyticsUrlValue(
        'cursor://kilocode.kilo-code/kilocode/share/9a5f0c84-1b04-4f6e-9e4f-37ed356a9f42'
      )
    ).toBe('cursor://kilocode.kilo-code/kilocode/share/:share_id');
  });

  it('redacts share capabilities in arbitrary analytics text', () => {
    expect(
      sanitizeAnalyticsText(
        'a:attr__href="vscode://kilocode.kilo-code/kilocode/s/eyJhbGciOiJIUzI1NiJ9.share.token"'
      )
    ).toBe('a:attr__href="vscode://kilocode.kilo-code/kilocode/s/:share_token"');
  });

  it('leaves neighboring paths unchanged', () => {
    expect(sanitizeAnalyticsUrl('https://app.kilo.ai', '/sessions/abc', '')).toBe(
      'https://app.kilo.ai/sessions/abc'
    );
    expect(sanitizeAnalyticsUrl('https://app.kilo.ai', '/shares/abc', '')).toBe(
      'https://app.kilo.ai/shares/abc'
    );
  });

  it('identifies both current and legacy share paths', () => {
    expect(isSharedSessionPath('/s/token')).toBe(true);
    expect(isSharedSessionPath('/s')).toBe(true);
    expect(isSharedSessionPath('/share/abc')).toBe(true);
    expect(isSharedSessionPath('/share')).toBe(true);
    expect(isSharedSessionPath('/sessions/abc')).toBe(false);
  });

  it('redacts share pathnames without changing unrelated pathnames', () => {
    expect(sanitizeAnalyticsPathname('/s/token')).toBe('/s/:share_token');
    expect(sanitizeAnalyticsPathname('/share/abc')).toBe('/share/:share_id');
    expect(sanitizeAnalyticsPathname('/cloud/sessions')).toBe('/cloud/sessions');
  });

  it('sanitizes URLs and capability paths embedded in free text', () => {
    expect(
      sanitizeAnalyticsUrlsInText(
        'Click https://app.kilo.ai/admin/secrets?token=secret&tab=1#confirm_code=code&request_id=req_1 now'
      )
    ).toBe('Click https://app.kilo.ai/admin/secrets?tab=1#request_id=req_1 now');
    expect(
      sanitizeAnalyticsUrlsInText(
        'GET //app.kilo.ai/auth/verify-magic-link?token=secret&foo=bar and /s/share-secret'
      )
    ).toBe('GET //app.kilo.ai/auth/verify-magic-link and /s/:share_token');
    expect(
      sanitizeAnalyticsUrlsInText(
        'next=/users/sign_in?callbackPath=%2Fworkspace%3Fstate%3Dsecret%26tab%3D1&utm_source=copy.'
      )
    ).toBe('next=/users/sign_in?callbackPath=%2Fworkspace%3Ftab%3D1&utm_source=copy.');
    expect(sanitizeAnalyticsUrlsInText('plain text #confirm_code not a url')).toBe(
      'plain text #confirm_code not a url'
    );
  });

  it('preserves non-url slashes, punctuation, and comma-separated urls in text', () => {
    expect(sanitizeAnalyticsUrlsInText('Is it yes/no?')).toBe('Is it yes/no?');
    expect(sanitizeAnalyticsUrlsInText('foo/../bar')).toBe('foo/../bar');
    expect(sanitizeAnalyticsUrlsInText('Open (https://app.kilo.ai/x?token=secret).')).toBe(
      'Open (https://app.kilo.ai/x).'
    );
    expect(
      sanitizeAnalyticsUrlsInText('https://a.com/x?a=1,https://b.com/y?token=secret,token=secret')
    ).toBe('https://a.com/x?a=1,https://b.com/y');
    expect(
      sanitizeAnalyticsUrlsInText(
        'next=/users/sign_in?callbackPath=%2Fworkspace%3Fstate%3Dsecret%26tab%3D1&utm_source=copy.'
      )
    ).toBe('next=/users/sign_in?callbackPath=%2Fworkspace%3Ftab%3D1&utm_source=copy.');
  });

  it('scans long non-url runs in linear time', () => {
    const text = `${'a'.repeat(50_000)}/`;
    expect(sanitizeAnalyticsUrlsInText(text)).toBe(text);
    const plusRun = 'a+'.repeat(25_000);
    expect(sanitizeAnalyticsUrlsInText(plusRun)).toBe(plusRun);
  });

  it('redacts capability paths in decoded query and fragment values', () => {
    const queryUrl = sanitizeAnalyticsUrlValue(
      'https://app.kilo.ai/x?token=secret&next=/s/share-token'
    );
    expect(queryUrl).not.toContain('secret');
    expect(queryUrl).not.toContain('share-token');
    expect(new URL(String(queryUrl)).searchParams.get('next')).toBe('/s/:share_token');

    const fragmentUrl = sanitizeAnalyticsUrlsInText(
      'https://app.kilo.ai/x#token=secret&next=/users/accept-invite/invite-token'
    );
    expect(fragmentUrl).not.toContain('secret');
    expect(fragmentUrl).not.toContain('invite-token');
    expect(new URLSearchParams(fragmentUrl.split('#')[1]).get('next')).toBe(
      '/users/accept-invite/:token'
    );

    const embedded = sanitizeAnalyticsUrlsInText(
      'next=https://app.kilo.ai/x?next=/api/device-auth/codes/FAKE-CODE'
    );
    expect(embedded).not.toContain('FAKE-CODE');
    expect(decodeURIComponent(embedded)).toContain('/api/device-auth/codes/:code');
  });

  it('omits userinfo from URL values and embedded text', () => {
    expect(sanitizeAnalyticsUrlValue('https://user:secret@app.kilo.ai/path')).toBe(
      'https://app.kilo.ai/path'
    );
    expect(
      sanitizeAnalyticsUrlValue('vscode://user:secret@kilocode.kilo-code/kilocode/s/share-secret')
    ).toBe('vscode://kilocode.kilo-code/kilocode/s/:share_token');
    expect(sanitizeAnalyticsUrlsInText('Open https://user:secret@app.kilo.ai/path now')).toBe(
      'Open https://app.kilo.ai/path now'
    );
    expect(sanitizeAnalyticsUrlsInText('Open //user:secret@app.kilo.ai/path now')).toBe(
      'Open //app.kilo.ai/path now'
    );
  });

  it('drops the query of a sensitive path in a custom-scheme URL value', () => {
    expect(
      sanitizeAnalyticsUrlValue(
        'vscode://kilocode.kilo-code/auth/verify-magic-link?token=secret&foo=bar#confirm_code=code&request_id=req_1'
      )
    ).toBe('vscode://kilocode.kilo-code/auth/verify-magic-link#request_id=req_1');
  });

  it('redacts the device-auth user code from the legacy poll path', () => {
    expect(sanitizeAnalyticsPathname('/api/device-auth/codes/FAKE-CODE')).toBe(
      '/api/device-auth/codes/:code'
    );
    expect(
      sanitizeAnalyticsUrl('https://app.kilo.ai', '/api/device-auth/codes/FAKE-CODE', 'x=1')
    ).toBe('https://app.kilo.ai/api/device-auth/codes/:code?x=1');
    expect(sanitizeAnalyticsText('GET /api/device-auth/codes/FAKE-CODE')).toBe(
      'GET /api/device-auth/codes/:code'
    );
    expect(sanitizeAnalyticsPathname('/api/device-auth/codes')).toBe('/api/device-auth/codes');
  });
});
