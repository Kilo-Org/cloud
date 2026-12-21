import { APP_URL } from '@kilocode/web-shared/lib/constants';
import { isSameOriginBotConsentPost } from './same-origin-consent';

function consentPost(headers: Record<string, string>, url = 'https://internal.test/consent') {
  return new Request(url, { method: 'POST', headers });
}

describe('isSameOriginBotConsentPost', () => {
  it('resolves the addressed host from x-forwarded-host', () => {
    expect(
      isSameOriginBotConsentPost(
        consentPost({
          origin: 'https://kilo.test',
          host: 'internal.test',
          'x-forwarded-host': 'kilo.test',
        })
      )
    ).toBe(true);
  });

  it('resolves the addressed scheme from x-forwarded-proto', () => {
    expect(
      isSameOriginBotConsentPost(
        consentPost(
          {
            origin: 'https://kilo.test',
            host: 'kilo.test',
            'x-forwarded-proto': 'https',
          },
          'http://internal.test/consent'
        )
      )
    ).toBe(true);
  });

  it('falls back to APP_URL when no host header is present', () => {
    expect(
      isSameOriginBotConsentPost(
        consentPost({
          origin: new URL(APP_URL).origin,
        })
      )
    ).toBe(true);
  });

  it('allows Origin: null only with Sec-Fetch-Site same-origin', () => {
    expect(
      isSameOriginBotConsentPost(
        consentPost({ origin: 'null', 'sec-fetch-site': 'same-origin', host: 'kilo.test' })
      )
    ).toBe(true);
    expect(
      isSameOriginBotConsentPost(
        consentPost({ origin: 'null', 'sec-fetch-site': 'cross-site', host: 'kilo.test' })
      )
    ).toBe(false);
  });

  it('refuses a malformed host or non-http(s) scheme', () => {
    expect(
      isSameOriginBotConsentPost(
        consentPost({
          origin: 'https://kilo.test',
          host: 'kilo.test',
          'x-forwarded-proto': 'ftp',
        })
      )
    ).toBe(false);
    expect(
      isSameOriginBotConsentPost(consentPost({ origin: 'https://kilo.test', host: 'bad host' }))
    ).toBe(false);
  });
});
