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

  it('sanitizes embedded URLs in arbitrary analytics text', () => {
    expect(
      sanitizeAnalyticsText(
        'a:attr__href="https://app.kilo.ai/users/sign_in?email=user%40example.com&state=secret&foo=bar"'
      )
    ).toBe('a:attr__href="https://app.kilo.ai/users/sign_in?foo=bar"');
    expect(
      sanitizeAnalyticsText(
        'Visit vscode://kilocode.kilo-code/admin/secrets#confirm_code=secret123&request_id=req_1'
      )
    ).toBe('Visit vscode://kilocode.kilo-code/admin/secrets#request_id=req_1');
    expect(sanitizeAnalyticsText('Continue /auth/verify-magic-link?token=secret#top')).toBe(
      'Continue /auth/verify-magic-link'
    );
    expect(
      sanitizeAnalyticsText(
        'Return /users/sign_in?callbackPath=%2Fpages-auth%3Fstate%3Dsecret%26tab%3D1&foo=bar'
      )
    ).toBe('Return /users/sign_in?callbackPath=%2Fpages-auth%3Ftab%3D1&foo=bar');
  });

  it('redacts sensitive parameters from custom-scheme URLs matching a sensitive path', () => {
    expect(
      sanitizeAnalyticsUrlValue(
        'vscode://kilocode.kilo-code/auth/verify-magic-link?token=secret#top'
      )
    ).toBe('vscode://kilocode.kilo-code/auth/verify-magic-link');
  });

  it('does not parse free text containing URL separators as a single URL', () => {
    expect(
      sanitizeAnalyticsUrlValue(
        'https://app.kilo.ai/docs?tab=1 and https://app.kilo.ai/callback?token=secret'
      )
    ).toBe('https://app.kilo.ai/docs?tab=1 and https://app.kilo.ai/callback');
    expect(sanitizeAnalyticsUrlValue('/docs see /auth/verify-magic-link?nonce=secret')).toBe(
      '/docs see /auth/verify-magic-link'
    );
  });

  it('preserves non-sensitive query and plain fragment params in embedded URLs', () => {
    expect(
      sanitizeAnalyticsText('See https://app.kilo.ai/docs?tab=usage#section and /credits?page=2')
    ).toBe('See https://app.kilo.ai/docs?tab=usage#section and /credits?page=2');
  });

  it('sanitizes a full URL value whose query contains spaces', () => {
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/users/sign_in?q=a b&token=secret')).toBe(
      'https://app.kilo.ai/users/sign_in?q=a+b'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/users/sign_in?q=a b&token=secret')).toBe(
      'https://app.kilo.ai/users/sign_in?q=a+b'
    );
  });

  it('sanitizes a full URL value whose spaced query continues with other parameters', () => {
    const pathValue = 'https://app.kilo.ai/users/sign_in?q=a b&callbackPath=/home&token=url_secret';
    const urlValue =
      'https://app.kilo.ai/users/sign_in?q=a b&redirect=https://app.kilo.ai/home&token=url_secret';

    expect(sanitizeAnalyticsUrlValue(pathValue)).toBe(
      'https://app.kilo.ai/users/sign_in?q=a+b&callbackPath=%2Fhome'
    );
    expect(sanitizeAnalyticsUrlValue(urlValue)).toBe(
      'https://app.kilo.ai/users/sign_in?q=a+b&redirect=https%3A%2F%2Fapp.kilo.ai%2Fhome'
    );
    expect(sanitizeAnalyticsText(pathValue)).toBe(
      'https://app.kilo.ai/users/sign_in?q=a+b&callbackPath=%2Fhome'
    );
    expect(sanitizeAnalyticsText(urlValue)).toBe(
      'https://app.kilo.ai/users/sign_in?q=a+b&redirect=https%3A%2F%2Fapp.kilo.ai%2Fhome'
    );
    expect(
      sanitizeAnalyticsText('Docs https://app.kilo.ai/users/sign_in?q=a b&token=text_secret')
    ).toBe('Docs https://app.kilo.ai/users/sign_in?q=a+b');
  });

  it('keeps prose that starts with a URL or path', () => {
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs is updated')).toBe(
      'https://app.kilo.ai/docs is updated'
    );
    expect(sanitizeAnalyticsText('/workloads/web status')).toBe('/workloads/web status');
    expect(sanitizeAnalyticsUrlValue('/workloads/web status')).toBe('/workloads/web status');
    expect(sanitizeAnalyticsText('/s/example is cool')).toBe('/s/:share_token is cool');
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs?token=secret is cool')).toBe(
      'https://app.kilo.ai/docs is cool'
    );
    expect(sanitizeAnalyticsText('/workloads/web?token=secret status')).toBe(
      '/workloads/web status'
    );
  });

  it('sanitizes each embedded URL without swallowing adjacent URLs or spaced parameters', () => {
    expect(
      sanitizeAnalyticsText(
        'See https://app.kilo.ai/docs?tab=1 https://app.kilo.ai/callback?token=secret'
      )
    ).toBe('See https://app.kilo.ai/docs?tab=1 https://app.kilo.ai/callback');
    expect(
      sanitizeAnalyticsText('Docs https://app.kilo.ai/users/sign_in?q=a b c&token=secret')
    ).toBe('Docs https://app.kilo.ai/users/sign_in?q=a+b+c');
    expect(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/users/sign_in?q=foo bar /baz&token=secret')
    ).toBe('https://app.kilo.ai/users/sign_in?q=foo+bar+%2Fbaz');
    expect(
      sanitizeAnalyticsUrlValue(
        'https://app.kilo.ai/docs?tab=1 )https://app.kilo.ai/callback?token=secret'
      )
    ).toBe('https://app.kilo.ai/docs?tab=1 )https://app.kilo.ai/callback');
  });

  it('normalizes parsed paths and fragments before sanitizing', () => {
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/s/./TOKEN')).toBe(
      'https://app.kilo.ai/s/:share_token'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/s\\TOKEN')).toBe(
      'https://app.kilo.ai/s/:share_token'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#confirm_code\n=secret')).toBe(
      'https://app.kilo.ai/x'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#confirm_code\t=secret')).toBe(
      'https://app.kilo.ai/x'
    );
  });

  it('sanitizes newline- and tab-separated URLs without merging them or dropping trailing text', () => {
    expect(
      sanitizeAnalyticsText(
        'https://app.kilo.ai/docs?tab=1\nhttps://app.kilo.ai/callback?token=secret'
      )
    ).toBe('https://app.kilo.ai/docs?tab=1\nhttps://app.kilo.ai/callback');
    expect(
      sanitizeAnalyticsText(
        'https://app.kilo.ai/docs?tab=1\thttps://app.kilo.ai/callback?token=secret'
      )
    ).toBe('https://app.kilo.ai/docs?tab=1\thttps://app.kilo.ai/callback');
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs?token=secret\nstatus')).toBe(
      'https://app.kilo.ai/docs\nstatus'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs?token=secret\tstatus')).toBe(
      'https://app.kilo.ai/docs\tstatus'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs\nstatus')).toBe(
      'https://app.kilo.ai/docs\nstatus'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/docs?token=secret\nstatus')).toBe(
      'https://app.kilo.ai/docs\nstatus'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#confirm_code=\nsecret')).toBe(
      'https://app.kilo.ai/x'
    );
  });

  it('sanitizes mixed, malformed, and nested percent-encoded fragments', () => {
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#foo%3Dbar%26token=supersecret')).toBe(
      'https://app.kilo.ai/x#foo=bar'
    );
    const malformed = String(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#100%&confirm_code%3Dsupersecret')
    );
    expect(malformed).not.toContain('supersecret');
    expect(malformed).not.toContain('confirm_code');
    let deeplyEncoded = 'confirm_code=secret';
    for (let i = 0; i < 8; i += 1) deeplyEncoded = encodeURIComponent(deeplyEncoded);
    const encoded = String(sanitizeAnalyticsUrlValue(`https://app.kilo.ai/x#${deeplyEncoded}`));
    expect(encoded).not.toContain('secret');
  });

  it('sanitizes query and fragment tokens separated from their URL by whitespace', () => {
    expect(
      sanitizeAnalyticsText('Open https://app.kilo.ai/users/sign_in ?token=secret and continue')
    ).toBe('Open https://app.kilo.ai/users/sign_in and continue');
    expect(sanitizeAnalyticsText('Open https://app.kilo.ai/x #confirm_code=secret')).toBe(
      'Open https://app.kilo.ai/x'
    );
    expect(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/x #confirm_code=secret&request_id=req_1')
    ).toBe('https://app.kilo.ai/x#request_id=req_1');
    expect(sanitizeAnalyticsText('Open https://app.kilo.ai/x ?foo=bar')).toBe(
      'Open https://app.kilo.ai/x ?foo=bar'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/x? token=secret')).toBe(
      'https://app.kilo.ai/x'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/x ? token=secret')).toBe(
      'https://app.kilo.ai/x'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/x# confirm_code=secret')).toBe(
      'https://app.kilo.ai/x'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/x # confirm_code=secret')).toBe(
      'https://app.kilo.ai/x'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x? token=secret')).toBe(
      'https://app.kilo.ai/x'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/x ? foo=bar')).toBe(
      'https://app.kilo.ai/x ? foo=bar'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/x? foo=bar')).toBe(
      'https://app.kilo.ai/x? foo=bar'
    );
  });

  it('keeps trailing prose after URLs without queries or fragments', () => {
    expect(sanitizeAnalyticsText('https://app.kilo.ai/share/abc123 for R&D')).toBe(
      'https://app.kilo.ai/share/:share_id for R&D'
    );
    expect(sanitizeAnalyticsText('/s/abc123 for R&D')).toBe('/s/:share_token for R&D');
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs = value')).toBe(
      'https://app.kilo.ai/docs = value'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs?token=secret for R&D')).toBe(
      'https://app.kilo.ai/docs for R&D'
    );
  });

  it('sanitizes embedded URLs with grouping characters and trims trailing delimiters', () => {
    expect(sanitizeAnalyticsText('See https://app.kilo.ai/x?filter=(open)&token=secret')).toBe(
      'See https://app.kilo.ai/x?filter=%28open%29'
    );
    expect(
      sanitizeAnalyticsText('See https://app.kilo.ai/x?filters[status]=open&token=secret')
    ).toBe('See https://app.kilo.ai/x?filters%5Bstatus%5D=open');
    expect(sanitizeAnalyticsText('(https://app.kilo.ai/x?token=secret)')).toBe(
      '(https://app.kilo.ai/x)'
    );
    expect(sanitizeAnalyticsText('[https://app.kilo.ai/x?token=secret]')).toBe(
      '[https://app.kilo.ai/x]'
    );
    expect(sanitizeAnalyticsText('Open https://app.kilo.ai/x?token=secret).')).toBe(
      'Open https://app.kilo.ai/x).'
    );
    expect(sanitizeAnalyticsText('See https://en.wikipedia.org/wiki/Foo_(bar)?token=secret')).toBe(
      'See https://en.wikipedia.org/wiki/Foo_(bar)'
    );
  });

  it('preserves trailing punctuation after sanitized URLs', () => {
    expect(sanitizeAnalyticsText('See https://app.kilo.ai/docs?token=abc.')).toBe(
      'See https://app.kilo.ai/docs.'
    );
    expect(sanitizeAnalyticsText('See https://app.kilo.ai/docs?token=abc, then continue')).toBe(
      'See https://app.kilo.ai/docs, then continue'
    );
    const closers = ')'.repeat(2000);
    expect(sanitizeAnalyticsText(`See https://app.kilo.ai/docs?token=abc${closers}`)).toBe(
      `See https://app.kilo.ai/docs${closers}`
    );
  });

  it('preserves encoded plus signs when rewriting fragments', () => {
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#note=a%2Bb&token=secret')).toBe(
      'https://app.kilo.ai/x#note=a%2Bb'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#note=a+b&token=secret')).toBe(
      'https://app.kilo.ai/x#note=a+b'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/x#note=a%2Bb%26token%3Dsecret')).toBe(
      'https://app.kilo.ai/x#note=a%2Bb'
    );
  });

  it('keeps trailing prose containing equals outside sanitized URLs', () => {
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs?token=secret version=2')).toBe(
      'https://app.kilo.ai/docs version=2'
    );
    expect(sanitizeAnalyticsUrlValue('https://app.kilo.ai/docs?token=secret version=2')).toBe(
      'https://app.kilo.ai/docs version=2'
    );
    expect(sanitizeAnalyticsText('https://app.kilo.ai/docs?token=secret version=2&foo=bar')).toBe(
      'https://app.kilo.ai/docs?foo=bar'
    );
  });

  it('keeps root-relative values unchanged when nothing needs redaction', () => {
    expect(sanitizeAnalyticsUrlValue('/workloads/web')).toBe('/workloads/web');
    expect(sanitizeAnalyticsUrlValue('/credits?tab=usage')).toBe('/credits?tab=usage');
  });

  it('filters encoded and suffixed fragment parameters', () => {
    expect(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/admin/secrets#confirm_code%3Dsecret')
    ).toBe('https://app.kilo.ai/admin/secrets');
    expect(
      sanitizeAnalyticsUrlValue(
        'https://app.kilo.ai/admin/secrets#access_token=one&id_token=two&refresh_token=three&request_id=req_1'
      )
    ).toBe('https://app.kilo.ai/admin/secrets#request_id=req_1');
    expect(
      sanitizeAnalyticsUrlValue('https://app.kilo.ai/admin/secrets#foo%3Dbar%26token%3Dsecret')
    ).toBe('https://app.kilo.ai/admin/secrets#foo=bar');
    expect(
      sanitizeAnalyticsUrlValue(
        'https://app.kilo.ai/admin/secrets#confirm_code%3Dsecret&request_id=req_1'
      )
    ).toBe('https://app.kilo.ai/admin/secrets#request_id=req_1');
  });

  it('sanitizes embedded protocol-relative URLs in text', () => {
    expect(sanitizeAnalyticsText('See //app.kilo.ai/users/sign_in?token=secret&foo=bar')).toBe(
      'See //app.kilo.ai/users/sign_in?foo=bar'
    );
    expect(sanitizeAnalyticsText('Open //app.kilo.ai/s/some.share.token')).toBe(
      'Open //app.kilo.ai/s/:share_token'
    );
    expect(sanitizeAnalyticsUrlValue('//app.kilo.ai/users/sign_in?token=secret&foo=bar')).toBe(
      '//app.kilo.ai/users/sign_in?foo=bar'
    );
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
