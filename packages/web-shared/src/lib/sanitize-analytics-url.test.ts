import {
  isSharedSessionPath,
  sanitizeAnalyticsPathname,
  sanitizeAnalyticsText,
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

  it('drops query params from custom-scheme URLs targeting a sensitive path', () => {
    expect(
      sanitizeAnalyticsUrlValue(
        'vscode://kilocode.kilo-code/auth/verify-magic-link?token=secret&email=user%40example.com&foo=bar'
      )
    ).toBe('vscode://kilocode.kilo-code/auth/verify-magic-link');
    expect(
      sanitizeAnalyticsUrlValue('custom://host/%61uth/verify-magic-link?token=secret&foo=bar#top')
    ).toBe('custom://host/%61uth/verify-magic-link#top');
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

  it('redacts audit log actor email and search query params', () => {
    const actorEmail = 'canary.actor@example.invalid';
    const fuzzySearch = 'canary-search-marker-4b2f';
    const searchParams = new URLSearchParams({
      action: 'session.create',
      actorEmail,
      fuzzySearch,
      startTime: '2026-01-01T00:00:00.000Z',
      endTime: '2026-01-02T00:00:00.000Z',
    }).toString();

    const sanitized = sanitizeAnalyticsUrl(
      'https://app.kilo.ai',
      '/organizations/acme/audit-logs',
      searchParams
    );
    expect(sanitized).not.toContain(actorEmail);
    expect(sanitized).not.toContain(fuzzySearch);
    expect(sanitized).toBe(
      'https://app.kilo.ai/organizations/acme/audit-logs?action=session.create&startTime=2026-01-01T00%3A00%3A00.000Z&endTime=2026-01-02T00%3A00%3A00.000Z'
    );

    const caseInsensitive = sanitizeAnalyticsUrl(
      'https://app.kilo.ai',
      '/organizations/acme/audit-logs',
      new URLSearchParams({
        ACTOREMAIL: actorEmail,
        FuzzySearch: fuzzySearch,
        action: 'x',
      }).toString()
    );
    expect(caseInsensitive).not.toContain('canary');
    expect(caseInsensitive).toBe('https://app.kilo.ai/organizations/acme/audit-logs?action=x');

    const fullUrl = sanitizeAnalyticsUrlValue(
      `https://app.kilo.ai/organizations/acme/audit-logs?${searchParams}`
    );
    expect(fullUrl).not.toContain(actorEmail);
    expect(fullUrl).not.toContain(fuzzySearch);
    expect(fullUrl).toBe(
      'https://app.kilo.ai/organizations/acme/audit-logs?action=session.create&startTime=2026-01-01T00%3A00%3A00.000Z&endTime=2026-01-02T00%3A00%3A00.000Z'
    );
  });

  it('preserves non-sensitive query params', () => {
    expect(sanitizeAnalyticsUrl('https://app.kilo.ai', '/credits', 'tab=usage&page=2')).toBe(
      'https://app.kilo.ai/credits?tab=usage&page=2'
    );
  });

  it('redacts repository filter canaries while preserving non-sensitive filters', () => {
    const repoCanary = 'canary-private-repo-marker-8c1d4f';
    const path = '/organizations/acme/security/audit-report';
    const searchParams = new URLSearchParams({
      action: 'view',
      startDate: '2026-01-01',
      endDate: '2026-01-02',
      severity: 'high',
      tab: 'findings',
      repoFullName: repoCanary,
    }).toString();

    const sanitized = sanitizeAnalyticsUrl('https://app.kilo.ai', path, searchParams);
    expect(sanitized).not.toContain(repoCanary);
    expect(sanitized).toBe(
      `https://app.kilo.ai${path}?action=view&startDate=2026-01-01&endDate=2026-01-02&severity=high&tab=findings`
    );

    const mixedCase = sanitizeAnalyticsUrl(
      'https://app.kilo.ai',
      path,
      `REPOFULLNAME=${repoCanary}&tab=findings`
    );
    expect(mixedCase).not.toContain(repoCanary);
    expect(mixedCase).toBe(
      'https://app.kilo.ai/organizations/acme/security/audit-report?tab=findings'
    );

    const fullUrl = sanitizeAnalyticsUrlValue(
      `https://app.kilo.ai${path}?repoFullName=${repoCanary}&tab=findings`
    );
    expect(fullUrl).not.toContain(repoCanary);
    expect(fullUrl).toBe(
      'https://app.kilo.ai/organizations/acme/security/audit-report?tab=findings'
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

  it('preserves non-sensitive fragments when sanitizing full URL values', () => {
    expect(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/profile?state=secret&foo=bar#section')
    ).toBe('https://app.kilo.ai/profile?foo=bar#section');
    expect(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/profile?state=secret#note=hello%20world')
    ).toBe('https://app.kilo.ai/profile#note=hello%20world');
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/profile#note=hello%20world')).toBe(
      'https://app.kilo.ai/profile#note=hello%20world'
    );
    expect(sanitizeAnalyticsUrlValue('/profile?state=secret#section')).toMatch(
      /\/profile#section$/
    );
    expect(
      sanitizeAnalyticsUrl(
        'https://app.kilo.ai',
        '/profile',
        'state=secret&foo=bar',
        'token=secret&section=help'
      )
    ).toBe('https://app.kilo.ai/profile?foo=bar#section=help');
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

  it('redacts app /shared/* pathnames with the share-token placeholder', () => {
    expect(sanitizeAnalyticsUrl('https://app.kilo.ai', '/shared/abc', 'tab=preview')).toBe(
      'https://app.kilo.ai/shared/:share_token?tab=preview'
    );
    expect(sanitizeAnalyticsText('%2Fshared%2Fshare-secret')).toBe('%2Fshared%2F:share_token');
    expect(sanitizeAnalyticsPathname('/shared/secret%20suffix')).toBe(
      '/shared/:share_token%20suffix'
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

  it('redacts percent-encoded capability paths without crossing query boundaries', () => {
    expect(sanitizeAnalyticsText('%2Fs%2Fshare-secret')).toBe('%2Fs%2F:share_token');
    expect(sanitizeAnalyticsText('%2fshare%2fshare-secret')).toBe('%2fshare%2f:share_id');
    expect(sanitizeAnalyticsText('%2Fusers%2Faccept-invite%2Finvite-secret')).toBe(
      '%2Fusers%2Faccept-invite%2F:token'
    );
    expect(sanitizeAnalyticsText('%2Fapi%2Fdevice-auth%2Fcodes%2FFAKE-CODE')).toBe(
      '%2Fapi%2Fdevice-auth%2Fcodes%2F:code'
    );
    expect(sanitizeAnalyticsText('%2Fs%2Fshare-secret%3Ftab=usage')).toBe(
      '%2Fs%2F:share_token%3Ftab=usage'
    );
    expect(sanitizeAnalyticsText('/s/share-secret%26next=1')).toBe('/s/:share_token%26next=1');
    expect(sanitizeAnalyticsText('/s/share-secret&next=1')).toBe('/s/:share_token&next=1');
    const callbackPath = encodeURIComponent('/users/accept-invite/invite-secret');
    const sanitized = sanitizeAnalyticsUrlValue(
      `https://app.kilo.ai/users/sign_in?${new URLSearchParams({ callbackPath }).toString()}`
    );
    expect(sanitized).not.toContain('invite-secret');
  });

  it('redacts capability paths encoded through multiple percent-encoding layers', () => {
    expect(sanitizeAnalyticsText('%252Fusers%252Faccept-invite%252Finvite-secret')).toBe(
      '%252Fusers%252Faccept-invite%252F:token'
    );

    for (const [path, token, placeholder] of [
      ['/s/share-secret', 'share-secret', ':share_token'],
      ['/share/share-secret', 'share-secret', ':share_id'],
      ['/users/accept-invite/invite-secret', 'invite-secret', ':token'],
      ['/api/device-auth/codes/FAKE-CODE', 'FAKE-CODE', ':code'],
    ]) {
      let encoded = path;
      for (let depth = 1; depth <= 4; depth++) {
        encoded = encodeURIComponent(encoded);
        const sanitized = sanitizeAnalyticsText(encoded);
        expect(sanitized).not.toContain(token);
        expect(sanitized).toContain(placeholder);
      }
    }
  });

  it.each([
    ['/%73/share-secret', '/%73/:share_token'],
    ['/%73hare/share-secret', '/%73hare/:share_id'],
    ['/users/%61ccept-invite/invite-secret', '/users/%61ccept-invite/:token'],
    ['/%75sers/accept%2dinvite/invite-secret', '/%75sers/accept%2dinvite/:token'],
    ['/api/%64evice-auth/codes/FAKE-secret', '/api/%64evice-auth/codes/:code'],
    ['/api/device-auth/c%6Fdes/FAKE-secret', '/api/device-auth/c%6Fdes/:code'],
    ['/%2573hare/share-secret', '/%2573hare/:share_id'],
  ])('redacts the token of a percent-encoded route name in %s', (path, expected) => {
    expect(sanitizeAnalyticsPathname(path)).toBe(expected);
    expect(sanitizeAnalyticsUrlValue(`https://app.kilo.ai${path}`)).toBe(
      `https://app.kilo.ai${expected}`
    );
  });

  it('redacts capability paths in deeply encoded URL values', () => {
    for (let layers = 2; layers <= 5; layers++) {
      let callbackPath = '/users/accept-invite/invite-secret';
      for (let depth = 1; depth < layers; depth++) {
        callbackPath = encodeURIComponent(callbackPath);
      }
      const sanitized = sanitizeAnalyticsUrlValue(
        `https://app.kilo.ai/users/sign_in?${new URLSearchParams({ callbackPath }).toString()}`
      );
      expect(sanitized).not.toContain('invite-secret');
      expect(sanitized).toContain('token');
    }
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
