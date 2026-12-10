import { isTrustedFirstPartyDocumentNavigation } from './same-origin';

function navigation(headers: Record<string, string>): Request {
  return new Request('http://localhost:3000/api/auth/uts/start', { headers });
}

const trustedHeaders = {
  'sec-fetch-site': 'same-site',
  'sec-fetch-mode': 'navigate',
  'sec-fetch-dest': 'document',
  'sec-fetch-user': '?1',
  referer: 'https://kilo.ai/pricing',
};

describe('isTrustedFirstPartyDocumentNavigation', () => {
  it.each([
    'https://kilo.ai/pricing',
    'https://www.kilo.ai/pricing',
    'https://app.kilo.ai/docs',
    'https://docs.kilo.ai/',
  ])('admits trusted first-party referer %s', referer => {
    expect(
        isTrustedFirstPartyDocumentNavigation(navigation({ ...trustedHeaders, referer }))
      ).toBe(true);
    }
  );

  it('refuses a missing Referer', () => {
    const { referer: _referer, ...withoutReferer } = trustedHeaders;
    expect(isTrustedFirstPartyDocumentNavigation(navigation(withoutReferer))).toBe(false);
  });

  it.each(['cross-site', 'same-origin', 'none'])('refuses a %s arrival', fetchSite => {
    expect(
      isTrustedFirstPartyDocumentNavigation(
        navigation({ ...trustedHeaders, 'sec-fetch-site': fetchSite })
      )
    ).toBe(false);
  });

  it.each([
    'https://evil.example/',
    'https://kilo.ai.evil.example/',
    'http://kilo.ai/',
    'https://evil-preview.kilo.ai/',
    'https://preview.kilo.ai/',
  ])(
    'refuses an untrusted Referer %s',
    referer => {
      expect(
        isTrustedFirstPartyDocumentNavigation(navigation({ ...trustedHeaders, referer }))
      ).toBe(false);
    }
  );

  it.each([
    ['sec-fetch-mode', 'cors'],
    ['sec-fetch-dest', 'iframe'],
    ['sec-fetch-user', ''],
  ])('refuses a navigation without %s activation', (name, value) => {
    expect(
      isTrustedFirstPartyDocumentNavigation(navigation({ ...trustedHeaders, [name]: value }))
    ).toBe(false);
  });

  it('refuses a malformed Referer', () => {
    expect(
      isTrustedFirstPartyDocumentNavigation(navigation({ ...trustedHeaders, referer: 'not a url' }))
    ).toBe(false);
  });

  it('admits an Origin that matches the allowlisted Referer origin', () => {
    expect(
      isTrustedFirstPartyDocumentNavigation(
        navigation({ ...trustedHeaders, origin: 'https://kilo.ai' })
      )
    ).toBe(true);
  });

  it('refuses an Origin that differs from the allowlisted Referer origin', () => {
    expect(
      isTrustedFirstPartyDocumentNavigation(
        navigation({ ...trustedHeaders, origin: 'https://app.kilo.ai' })
      )
    ).toBe(false);
    expect(
      isTrustedFirstPartyDocumentNavigation(
        navigation({ ...trustedHeaders, origin: 'https://evil.example' })
      )
    ).toBe(false);
  });
});
