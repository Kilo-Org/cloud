import {
  isBrowserSessionAuth,
  isDeclaredCrossOriginSubmission,
  isForgeableCookieSubmission,
  isSameOriginSubmission,
  isTrustedFirstPartyDocumentNavigation,
} from './same-origin';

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

describe('isSameOriginSubmission', () => {
  function submission(headers: Record<string, string>): Request {
    return new Request('https://kilo.test/cloud-agent-fork/review-md', {
      method: 'POST',
      headers,
    });
  }

  it('accepts a host-matching Origin with no Sec-Fetch-Site', () => {
    expect(
      isSameOriginSubmission(submission({ origin: 'https://kilo.test', host: 'kilo.test' }))
    ).toBe(true);
  });

  it('accepts a host-matching Origin with Sec-Fetch-Site same-origin', () => {
    expect(
      isSameOriginSubmission(
        submission({
          origin: 'https://kilo.test',
          host: 'kilo.test',
          'sec-fetch-site': 'same-origin',
        })
      )
    ).toBe(true);
  });

  it.each(['none', 'same-site', 'cross-site'])(
    'refuses a host-matching Origin beside Sec-Fetch-Site %s',
    fetchSite => {
      expect(
        isSameOriginSubmission(
          submission({
            origin: 'https://kilo.test',
            host: 'kilo.test',
            'sec-fetch-site': fetchSite,
          })
        )
      ).toBe(false);
    }
  );

  it('accepts Sec-Fetch-Site same-origin without an Origin', () => {
    expect(
      isSameOriginSubmission(submission({ 'sec-fetch-site': 'same-origin', host: 'kilo.test' }))
    ).toBe(true);
  });

  it('refuses Sec-Fetch-Site none without an Origin', () => {
    expect(
      isSameOriginSubmission(submission({ 'sec-fetch-site': 'none', host: 'kilo.test' }))
    ).toBe(false);
  });

  it('refuses a request with neither signal', () => {
    expect(isSameOriginSubmission(submission({ host: 'kilo.test' }))).toBe(false);
  });

  it('refuses a mismatched or opaque Origin even with Sec-Fetch-Site same-origin', () => {
    expect(
      isSameOriginSubmission(
        submission({
          origin: 'https://other.test',
          host: 'kilo.test',
          'sec-fetch-site': 'same-origin',
        })
      )
    ).toBe(false);
    expect(
      isSameOriginSubmission(
        submission({
          origin: 'null',
          host: 'kilo.test',
          'sec-fetch-site': 'same-origin',
        })
      )
    ).toBe(false);
  });

  it('refuses an Origin when no addressed host header is present', () => {
    expect(
      isSameOriginSubmission(
        submission({
          origin: 'https://kilo.test',
          'sec-fetch-site': 'same-origin',
        })
      )
    ).toBe(false);
  });

  it('resolves the addressed host from x-forwarded-host', () => {
    expect(
      isSameOriginSubmission(
        submission({
          origin: 'https://kilo.test',
          host: 'internal.test',
          'x-forwarded-host': 'kilo.test',
        })
      )
    ).toBe(true);
  });

  it('resolves the addressed scheme from x-forwarded-proto', () => {
    const request = new Request('http://internal.test/cloud-agent-fork/review-md', {
      method: 'POST',
      headers: {
        origin: 'https://kilo.test',
        host: 'kilo.test',
        'x-forwarded-proto': 'https',
      },
    });
    expect(isSameOriginSubmission(request)).toBe(true);
  });

  it('refuses an Origin whose scheme differs from x-forwarded-proto', () => {
    const request = new Request('http://internal.test/cloud-agent-fork/review-md', {
      method: 'POST',
      headers: {
        origin: 'http://kilo.test',
        host: 'kilo.test',
        'x-forwarded-proto': 'https',
      },
    });
    expect(isSameOriginSubmission(request)).toBe(false);
  });
});

describe('submission checks for routes that also serve native clients', () => {
  const submission = (headers: Record<string, string>) =>
    new Request('https://kilo.test/feedback', { method: 'POST', headers });

  it.each([
    [{}, true, false],
    [{ 'sec-fetch-site': 'same-origin' }, false, false],
    [{ 'sec-fetch-site': 'cross-site' }, true, true],
    [{ origin: 'https://evil.example', host: 'kilo.test' }, true, true],
    [{ origin: 'https://kilo.test', host: 'kilo.test' }, false, false],
    [{ authorization: 'Bearer synthetic-token' }, false, false],
  ] as [Record<string, string>, boolean, boolean][])(
    'classifies %j',
    (headers, forgeable, declaredCrossOrigin) => {
      expect(isForgeableCookieSubmission(submission(headers))).toBe(forgeable);
      expect(isDeclaredCrossOriginSubmission(submission(headers))).toBe(declaredCrossOrigin);
    }
  );
});

describe('isBrowserSessionAuth', () => {
  const request = (headers: Record<string, string> = {}) =>
    new Request('https://kilo.test/api/code-indexing/delete', { method: 'POST', headers });

  it.each(['session', 'uts_session'] as const)(
    'accepts a %s credential regardless of headers',
    credential => {
      expect(isBrowserSessionAuth({ credential }, request())).toBe(true);
      expect(
        isBrowserSessionAuth({ credential }, request({ authorization: 'Bearer synthetic-token' }))
      ).toBe(true);
    }
  );

  it('accepts an undefined credential without an Authorization header', () => {
    expect(isBrowserSessionAuth({}, request())).toBe(true);
  });

  it('refuses an undefined credential with an Authorization header', () => {
    expect(isBrowserSessionAuth({}, request({ authorization: 'Bearer synthetic-token' }))).toBe(
      false
    );
  });

  it.each(['human_bearer', 'delegated_workload', 'service_assertion'] as const)(
    'refuses a %s credential',
    credential => {
      expect(isBrowserSessionAuth({ credential }, request())).toBe(false);
    }
  );
});

describe('isTrustedFirstPartyDocumentNavigation', () => {
  it.each([
    'https://kilo.ai/pricing',
    'https://www.kilo.ai/pricing',
    'https://app.kilo.ai/docs',
    'https://docs.kilo.ai/',
  ])('admits trusted first-party referer %s', referer => {
    expect(isTrustedFirstPartyDocumentNavigation(navigation({ ...trustedHeaders, referer }))).toBe(
      true
    );
  });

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
  ])('refuses an untrusted Referer %s', referer => {
    expect(isTrustedFirstPartyDocumentNavigation(navigation({ ...trustedHeaders, referer }))).toBe(
      false
    );
  });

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
