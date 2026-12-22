import {
  isSharedSessionPath,
  sanitizeAnalyticsPathname,
  sanitizeAnalyticsText,
  sanitizeAnalyticsUrl,
  sanitizeAnalyticsUrlText,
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

  it('redacts sensitive URL parameters embedded in analytics text', () => {
    expect(
      sanitizeAnalyticsUrlText(
        'href="https://app.kilo.ai/credits?token=secret&tab=usage" and /credits?email=user%40example.com#top'
      )
    ).toBe('href="https://app.kilo.ai/credits?tab=usage" and /credits#top');
    expect(
      sanitizeAnalyticsUrlText('see //app.kilo.ai/auth/verify-magic-link?token=secret&foo=bar')
    ).toBe('see //app.kilo.ai/auth/verify-magic-link');
    expect(
      sanitizeAnalyticsUrlText(
        'go /users/sign_in?callbackPath=%2Fauth%2Fverify-magic-link%3Ftoken%3Dsecret%23top'
      )
    ).not.toContain('secret');
    expect(
      sanitizeAnalyticsUrlText('open /admin/secrets#confirm_code=secret123&request_id=req_1')
    ).toBe('open /admin/secrets#request_id=req_1');
    expect(sanitizeAnalyticsUrlText('open https://app.kilo.ai/s/share-secret?email=x#top')).toBe(
      'open https://app.kilo.ai/s/:share_token#top'
    );
    expect(
      sanitizeAnalyticsUrlText('a:attr__href="https://app.kilo.ai/credits?token=secret\\"')
    ).toBe('a:attr__href="https://app.kilo.ai/credits\\"');
  });

  it('preserves slash-bearing selectors, class names, prose, and unredacted URLs in analytics text', () => {
    for (const value of [
      'button.bg-black/50.text-[#fff]:attr__class="bg-black/50 w-1/2"',
      'Yes/No?',
      '{org}/{repo}',
      '日本語/英語',
      'visit https://app.kilo.ai and //app.kilo.ai and /credits?tab=usage',
      'a:attr__href="https://app.kilo.ai/credits?tab=usage\\"',
    ]) {
      expect(sanitizeAnalyticsUrlText(value)).toBe(value);
    }
  });

  it('drops queries from normalized and encoded sensitive paths embedded in analytics text', () => {
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/auth/%76erify-magic-link?foo=bar')
    ).toBe('open https://app.kilo.ai/auth/%76erify-magic-link');
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/auth/../auth/verify-magic-link?foo=bar')
    ).toBe('open https://app.kilo.ai/auth/verify-magic-link');
    expect(sanitizeAnalyticsUrlText('open /auth/%76erify-magic-link?foo=bar')).toBe(
      'open /auth/%76erify-magic-link'
    );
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

  it('preserves hash-route fragments while redacting their parameters', () => {
    expect(
      sanitizeAnalyticsUrlText(
        'open https://eu-west-1.console.aws.amazon.com/cloudformation/home?region=eu-west-1#/stacks/stackinfo?stackId=123'
      )
    ).toBe(
      'open https://eu-west-1.console.aws.amazon.com/cloudformation/home?region=eu-west-1#/stacks/stackinfo?stackId=123'
    );
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/cloud#/callback?token=secret&tab=usage')
    ).toBe('open https://app.kilo.ai/cloud#/callback?tab=usage');
    expect(sanitizeAnalyticsUrlText('open #/callback?confirm_code=secret&request_id=req_1')).toBe(
      'open #/callback?request_id=req_1'
    );
  });

  it('redacts delimiter-separated, relative, and punctuation-prefixed references', () => {
    expect(
      sanitizeAnalyticsUrlText('See https://a.example/x?foo=1,https://b.example/y?token=secret')
    ).toBe('See https://a.example/x?foo=1,https://b.example/y');
    expect(
      sanitizeAnalyticsUrlText('See https://a.example/x?foo=1;https://b.example/y?token=secret')
    ).toBe('See https://a.example/x?foo=1;https://b.example/y');
    expect(sanitizeAnalyticsUrlText('open ?token=secret&tab=usage')).toBe('open ?tab=usage');
    expect(sanitizeAnalyticsUrlText('open #confirm_code=secret&request_id=req_1')).toBe(
      'open #request_id=req_1'
    );
    for (const prefix of ['*', '>', '|']) {
      expect(sanitizeAnalyticsUrlText(`${prefix}https://a.example/x?token=secret`)).toBe(
        `${prefix}https://a.example/x`
      );
    }
  });

  it('preserves question marks that do not start a query string', () => {
    for (const value of [
      'user?.name',
      '(?:abc)',
      'a?b:c',
      'What?Really',
      'const pattern = /(?:a|b)?c/;',
      'if (ready ? open() : close()) {}',
    ]) {
      expect(sanitizeAnalyticsUrlText(value)).toBe(value);
    }
    expect(sanitizeAnalyticsUrlText('open ?token=secret&tab=usage')).toBe('open ?tab=usage');
  });

  it('redacts query and fragment parameters when URL parsing fails', () => {
    expect(
      sanitizeAnalyticsUrlText(
        'open https://example.com:99999/credits?token=secret&tab=usage#confirm_code=secret&request_id=req_1'
      )
    ).toBe('open https://example.com:99999/credits?tab=usage#request_id=req_1');
    expect(
      sanitizeAnalyticsUrlValue('https://example.com:99999/credits?token=secret&tab=usage')
    ).toBe('https://example.com:99999/credits?tab=usage');
  });

  it('keeps closing delimiters and following text outside sanitized URLs', () => {
    expect(sanitizeAnalyticsUrlText('`https://app.kilo.ai/credits?token=secret`')).toBe(
      '`https://app.kilo.ai/credits`'
    );
    expect(sanitizeAnalyticsUrlText('https://app.kilo.ai/credits?token=secret。')).toBe(
      'https://app.kilo.ai/credits。'
    );
    expect(sanitizeAnalyticsUrlText('https://app.kilo.ai/credits?token=secret日本語')).toBe(
      'https://app.kilo.ai/credits日本語'
    );
  });

  it('sanitizes parameters after internal delimiters in embedded URLs', () => {
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?fields=name,email&token=secret')
    ).toBe('open https://app.kilo.ai/credits?fields=name%2Cemail');
    expect(sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?q=日本語&token=secret')).toBe(
      'open https://app.kilo.ai/credits?q=%E6%97%A5%E6%9C%AC%E8%AA%9E'
    );
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?a=1;b=2&email=user%40example.com')
    ).toBe('open https://app.kilo.ai/credits?a=1%3Bb%3D2');
    expect(
      sanitizeAnalyticsUrlText(
        'open https://app.kilo.ai/cloud#/callback?q=日本語&confirm_code=secret'
      )
    ).toBe('open https://app.kilo.ai/cloud#/callback?q=%E6%97%A5%E6%9C%AC%E8%AA%9E');
  });

  it('sanitizes parameters after internal delimiters followed by paths or punctuation', () => {
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?q=日本語/テスト&token=secret')
    ).toBe(
      'open https://app.kilo.ai/credits?q=%E6%97%A5%E6%9C%AC%E8%AA%9E%2F%E3%83%86%E3%82%B9%E3%83%88'
    );
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?fields=name,/path&token=secret')
    ).toBe('open https://app.kilo.ai/credits?fields=name%2C%2Fpath');
    expect(
      sanitizeAnalyticsUrlText(
        'See https://app.kilo.ai/credits?plan=pro,(https://app.kilo.ai/credits?token=secret)'
      )
    ).toBe('See https://app.kilo.ai/credits?plan=pro,(https://app.kilo.ai/credits)');
    expect(
      sanitizeAnalyticsUrlText(
        'See https://app.kilo.ai/credits?plan=pro,[https://app.kilo.ai/credits?token=secret]'
      )
    ).toBe('See https://app.kilo.ai/credits?plan=pro,[https://app.kilo.ai/credits]');
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?fields=name,//path&token=secret')
    ).toBe('open https://app.kilo.ai/credits?fields=name%2C%2F%2Fpath');
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?q=日本語//テスト&token=secret')
    ).toBe(
      'open https://app.kilo.ai/credits?q=%E6%97%A5%E6%9C%AC%E8%AA%9E%2F%2F%E3%83%86%E3%82%B9%E3%83%88'
    );
    expect(
      sanitizeAnalyticsUrlText('open https://app.kilo.ai/credits?q=日本語(#top)&token=secret')
    ).toBe('open https://app.kilo.ai/credits?q=日本語(#top)');
    expect(
      sanitizeAnalyticsUrlText(
        'See https://app.kilo.ai/credits?q=a,(https://example.com/foo)&token=secret'
      )
    ).toBe('See https://app.kilo.ai/credits?q=a,(https://example.com/foo)');
  });

  it('preserves hash-route query encoding when no parameters are removed', () => {
    expect(sanitizeAnalyticsUrlText('open https://app.kilo.ai/cloud#/callback?q=a%20b')).toBe(
      'open https://app.kilo.ai/cloud#/callback?q=a%20b'
    );
    expect(sanitizeAnalyticsUrlText('open https://app.kilo.ai/cloud#/callback?debug')).toBe(
      'open https://app.kilo.ai/cloud#/callback?debug'
    );
    expect(
      sanitizeAnalyticsUrlValue('vscode://kilocode.kilo-code/cloud#/callback?q=a%20b&debug')
    ).toBe('vscode://kilocode.kilo-code/cloud#/callback?q=a%20b&debug');
  });
});
