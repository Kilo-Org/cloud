import { NextRequest } from 'next/server';
import type { NextFetchEvent } from 'next/server';
import { baseProxy, proxy } from '@/proxy';

const event = {} as NextFetchEvent;

function request(path: string, headers: Record<string, string> = {}): NextRequest {
  return new NextRequest(`https://app.kilo.ai${path}`, { headers });
}

function encodeState(state: unknown): string {
  return encodeURIComponent(JSON.stringify(state));
}

function expectRejected(response: Response) {
  expect(response.status).toBe(204);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('vary')).toBe('RSC, Sec-Fetch-Site, Referer');
  expect(response.headers.get('x-middleware-next')).toBeNull();
}

function expectPassedThrough(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get('x-middleware-next')).toBe('1');
}

function expectBadRequest(response: Response) {
  expect(response.status).toBe(400);
  expect(response.headers.get('cache-control')).toBe('no-store');
  expect(response.headers.get('x-middleware-next')).toBeNull();
}

const VALID_ROUTER_STATES: [string, unknown][] = [
  ['a static root', ['', { children: ['', {}] }]],
  ['a dynamic segment', ['', { children: [['id', '42', 'd', null], {}] }]],
  ['a dynamic segment with static siblings', [['id', '42', 'd', ['new', 'edit']], {}]],
  ['a catch-all segment', [['slug', 'a/b', 'c', null], {}]],
  ['a catch-all intercepted segment', [['id', '42', 'ci(..)(..)', null], {}]],
  ['an optional catch-all segment', [['slug', 'a', 'oc', null], {}]],
  ['a dynamic intercepted segment', [['id', '42', 'di(...)', null], {}]],
  [
    'parallel routes',
    ['layout', { children: ['page', {}], modal: ['@modal', { children: ['', {}] }] }],
  ],
  [
    'a refresh state tuple',
    ['', { children: ['', {}] }, ['https://app.kilo.ai/users/sign_in', '?tab=1']],
  ],
  ['a refetch marker', ['', { children: ['', {}] }, null, 'refetch']],
  ['an inside-shared-layout marker', ['', {}, null, 'inside-shared-layout']],
  ['a metadata-only marker', ['', {}, null, 'metadata-only']],
  ['prefetch hints', ['', { children: ['', {}] }, null, null, 0]],
  ['rendered search', ['', { children: ['', {}] }, null, null, null, '?a=1']],
  [
    'a full six-element state',
    ['', { children: ['page', {}] }, ['https://app.kilo.ai/', ''], 'refetch', 3, 'q=1'],
  ],
  [
    'nested parallel routes',
    [
      '',
      {
        children: ['', { children: ['layout', { children: ['page', {}] }] }],
        '@modal': ['@modal', { children: [['itemId', 'abc', 'd', null], {}] }],
      },
    ],
  ],
];

const MALFORMED_ROUTER_STATE_HEADERS: [string, string][] = [
  ['an empty header', ''],
  ['a malformed percent escape', '%E0%A4%A'],
  ['invalid JSON', '{"children":[]}'],
  ['a non-array JSON object', '{}'],
  ['a one-element tuple', encodeState([''])],
  ['a tuple with more than six elements', encodeState(['', {}, null, null, null, '', 'extra'])],
  ['a numeric root segment', encodeState([123, {}])],
  ['a three-element dynamic segment tuple', encodeState([['id', '42', 'd'], {}])],
  ['an unknown dynamic param type', encodeState([['id', '42', 'x', null], {}])],
  ['non-array static siblings', encodeState([['id', '42', 'd', 'sibling'], {}])],
  ['non-object parallel routes', encodeState(['', null])],
  ['array parallel routes', encodeState(['', []])],
  ['nested array parallel route', encodeState(['', [['', {}]]])],
  ['a malformed nested parallel route', encodeState(['', { children: 123 }])],
  ['a malformed refresh state', encodeState(['', {}, ['only-one']])],
  ['an unknown refresh marker', encodeState(['', {}, null, 'reload'])],
  ['non-numeric prefetch hints', encodeState(['', {}, null, null, '1'])],
  ['a null rendered search', encodeState(['', {}, null, null, null, null])],
  ['an oversized header', encodeState(['a'.repeat(40_000), {}])],
];

describe('baseProxy RSC admission', () => {
  test.each(VALID_ROUTER_STATES)(
    'passes through a same-origin RSC request with %s',
    (_name, state) => {
      const response = baseProxy(
        request('/users/sign_in', {
          rsc: '1',
          'sec-fetch-site': 'same-origin',
          referer: 'https://app.kilo.ai/users/sign_in',
          'next-router-state-tree': encodeState(state),
        })
      );

      expectPassedThrough(response);
    }
  );

  test('passes through a same-origin RSC request without Sec-Fetch-Site', () => {
    const response = baseProxy(
      request('/get-started', {
        rsc: '1',
        referer: 'https://app.kilo.ai/get-started',
        'next-router-state-tree': encodeState(['', { children: ['', {}] }]),
      })
    );

    expectPassedThrough(response);
  });

  test('passes a same-origin RSC request with an internal URL and forwarded host headers', () => {
    const internalRequest = new NextRequest('http://internal.test/users/sign_in', {
      headers: {
        host: 'app.kilo.ai',
        'x-forwarded-host': 'app.kilo.ai',
        'x-forwarded-proto': 'https',
        rsc: '1',
        referer: 'https://app.kilo.ai/users/sign_in',
        'next-router-state-tree': encodeState(['', { children: ['', {}] }]),
      },
    });

    expectPassedThrough(baseProxy(internalRequest));
  });

  test('passes through an RSC request with no router state tree header', () => {
    const response = baseProxy(
      request('/byok', {
        rsc: '1',
        'sec-fetch-site': 'none',
      })
    );

    expectPassedThrough(response);
  });

  test.each([
    ['no Sec-Fetch-Site', { referer: 'https://kilo.ai/' }],
    ['Sec-Fetch-Site none', { referer: 'https://kilo.ai/landing/teams', 'sec-fetch-site': 'none' }],
    [
      'a foreign app subdomain',
      { referer: 'https://preview.kilo.ai/users/sign_in', 'sec-fetch-site': 'none' },
    ],
  ])('rejects an RSC request from a foreign Referer with %s', (_name, headers) => {
    const response = baseProxy(
      request('/users/sign_in', {
        rsc: '1',
        'next-router-state-tree': encodeState(['', { children: ['', {}] }]),
        ...headers,
      })
    );

    expectRejected(response);
  });

  test('rejects an RSC request with a foreign Referer and no router state tree header', () => {
    const response = baseProxy(
      request('/users/sign_in', {
        rsc: '1',
        referer: 'https://kilo.ai/',
      })
    );

    expectRejected(response);
  });

  test.each(['same-site', 'cross-site'])(
    'rejects an RSC request with Sec-Fetch-Site %s even from a same-origin Referer',
    fetchSite => {
      const response = baseProxy(
        request('/get-started', {
          rsc: '1',
          'sec-fetch-site': fetchSite,
          referer: 'https://app.kilo.ai/get-started',
          'next-router-state-tree': encodeState(['', { children: ['', {}] }]),
        })
      );

      expectRejected(response);
    }
  );

  test.each(MALFORMED_ROUTER_STATE_HEADERS)(
    'rejects an RSC request with %s and no Referer',
    (_name, stateHeader) => {
      const response = baseProxy(
        request('/users/sign_in', {
          rsc: '1',
          'next-router-state-tree': stateHeader,
        })
      );

      expectRejected(response);
    }
  );

  test('rejects a malformed router state header even from a same-origin request', () => {
    const response = baseProxy(
      request('/users/sign_in', {
        rsc: '1',
        'sec-fetch-site': 'same-origin',
        referer: 'https://app.kilo.ai/users/sign_in',
        'next-router-state-tree': encodeState(['', null]),
      })
    );

    expectRejected(response);
  });

  test.each(['not a url', 'about:client'])(
    'ignores an unparseable Referer %s beside a valid router state',
    referer => {
      const response = baseProxy(
        request('/users/sign_in', {
          rsc: '1',
          referer,
          'next-router-state-tree': encodeState(['', { children: ['', {}] }]),
        })
      );

      expectPassedThrough(response);
    }
  );

  test('rejects an unparseable Referer beside a malformed router state', () => {
    const response = baseProxy(
      request('/users/sign_in', {
        rsc: '1',
        referer: 'not a url',
        'next-router-state-tree': 'not-json',
      })
    );

    expectRejected(response);
  });

  test('passes a same-origin RSC request with a foreign Referer and Sec-Fetch-Site same-origin', () => {
    const response = baseProxy(
      request('/users/sign_in', {
        rsc: '1',
        'sec-fetch-site': 'same-origin',
        referer: 'https://kilo.ai/',
        'next-router-state-tree': encodeState(['', { children: ['', {}] }]),
      })
    );

    expectPassedThrough(response);
  });

  test('leaves a normal HTML navigation with a foreign Referer untouched', () => {
    const response = baseProxy(
      request('/users/sign_in', {
        referer: 'https://kilo.ai/',
      })
    );

    expectPassedThrough(response);
    expect(response.headers.get('x-frame-options')).toBe('SAMEORIGIN');
    expect(response.headers.get('referrer-policy')).toBe('strict-origin-when-cross-origin');
  });

  test.each([
    ['rsc 0', { rsc: '0', 'next-router-state-tree': 'not-json' }],
    ['absent rsc', { 'next-router-state-tree': 'not-json' }],
    [
      'rsc 0 with a foreign Referer',
      { rsc: '0', referer: 'https://kilo.ai/', 'next-router-state-tree': 'not-json' },
    ],
    [
      'absent rsc with a foreign Referer',
      { referer: 'https://kilo.ai/', 'next-router-state-tree': 'not-json' },
    ],
  ])('rejects a malformed router state header with %s', (_name, headers) => {
    const response = baseProxy(request('/users/sign_in', headers));

    expectRejected(response);
  });

  test.each([
    ['no router state header', { referer: 'https://kilo.ai/', 'sec-fetch-site': 'cross-site' }],
    [
      'a valid router state header',
      {
        referer: 'https://kilo.ai/',
        'sec-fetch-site': 'cross-site',
        'next-router-state-tree': encodeState(['', { children: ['', {}] }]),
      },
    ],
  ])(
    'passes through a non-RSC request with %s even with a foreign Referer and Sec-Fetch-Site cross-site',
    (_name, headers) => {
      const response = baseProxy(request('/users/sign_in', headers));

      expectPassedThrough(response);
    }
  );
});

describe('baseProxy encoded path rejection', () => {
  test.each([
    '/api/integrations/github/callback%2f',
    '/api/profile%2f',
    '/api/private/users%2F',
    '/api/integrations/github/callback%2f/',
    '/%2f%2fevil.example',
    '/c/%2F%2Fevil.com',
    '/%2fadmin-like-non-admin',
    '/api/%2fusers',
    '/c/%2Fevil.com',
  ])('rejects an encoded slash boundary in %s', async path => {
    const response = await proxy(request(path), event);
    if (!(response instanceof Response)) throw new Error('Expected a response');

    expectBadRequest(response);
  });

  test.each([
    '/api/gateway/models/meta%2Fmuse-glimmer-1.5:tee',
    '/admin/users/oauth%2Fgoogle%3A100000000000000000004',
    '/api/auth/uts/start?callbackPath=%2Fprofile',
  ])('passes through an encoded slash in data for %s', async path => {
    const response = await proxy(request(path), event);
    if (!(response instanceof Response)) throw new Error('Expected a response');

    expectPassedThrough(response);
  });

  test.each([
    '/profile%5C',
    '/profile%5c',
    '/config.json%5C',
    '/config%2Ejson',
    '/models/gpt-4%2E1',
  ])('rejects the encoded path %s with 400', path => {
    expectBadRequest(baseProxy(request(path)));
  });

  test.each([
    '/c/my%20campaign',
    '/consent/openai%2Fgpt-4',
    '/models/claude-3.5-sonnet',
    '/s/ses_123',
  ])('passes through the legitimate percent-encoded path %s', path => {
    expectPassedThrough(baseProxy(request(path)));
  });

  test.each(['/admin%5Cusers', '/admin%5C', '/admin/%2Eusers'])(
    'keeps the admin guard refusal for encoded admin path %s',
    async path => {
      const response = await proxy(request(path), event);
      if (!(response instanceof Response)) throw new Error('Expected a response');

      expect(response.status).toBe(403);
    }
  );
});

describe('proxy admin guard order', () => {
  test('rejects an encoded admin path before the foreign RSC check', async () => {
    const response = await proxy(
      new NextRequest('https://app.kilo.ai/%61dmin/users', {
        headers: {
          rsc: '1',
          'sec-fetch-site': 'cross-site',
          referer: 'https://kilo.ai/',
          'next-router-state-tree': 'not-json',
        },
      }),
      event
    );
    if (!(response instanceof Response)) throw new Error('Expected a response');

    expect(response.status).toBe(403);
  });

  test('rejects a malformed router state header on an encoded admin path before the RSC check', async () => {
    const response = await proxy(
      new NextRequest('https://app.kilo.ai/%61dmin/users', {
        headers: {
          'next-router-state-tree': 'not-json',
        },
      }),
      event
    );
    if (!(response instanceof Response)) throw new Error('Expected a response');

    expect(response.status).toBe(403);
  });

  test('rejects a foreign RSC request on an allowed plain admin path', async () => {
    const response = await proxy(
      request('/admin/users', {
        rsc: '1',
        'sec-fetch-site': 'cross-site',
      }),
      event
    );
    if (!(response instanceof Response)) throw new Error('Expected a response');

    expectRejected(response);
  });
});
