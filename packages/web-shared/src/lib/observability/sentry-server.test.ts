import { describe, test, expect } from '@jest/globals';
import type { Event } from '@sentry/nextjs';
import { sanitizeSentryRequestData } from '@kilocode/web-shared/lib/observability/sentry-server';
import { scrubSentryEvent } from '@kilocode/web-shared/lib/observability/sentry-event-scrub';
import {
  SENSITIVE_PATHS,
  SENSITIVE_QUERY_PARAMS,
} from '@kilocode/web-shared/lib/sanitize-analytics-url';

const SHARED_QUERY_KEYS = Array.from(SENSITIVE_QUERY_PARAMS);
const SHARED_PATHS = Array.from(SENSITIVE_PATHS);

const CALLBACK_URL = 'https://app.kilo.sh/api/integrations/github/callback?installation_id=12345';
const FAKE_JWT = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJmYWtlIn0', 'fakesignature0000'].join('.');

describe('sanitizeSentryRequestData', () => {
  test.each(SHARED_QUERY_KEYS)(
    'applies the %s policy to absolute URL and string query metadata',
    key => {
      const event: Event = {
        request: {
          url: `${CALLBACK_URL}&${key}=sensitive`,
          query_string: `installation_id=12345&${key}=sensitive`,
          method: 'GET',
        },
      };

      const result = sanitizeSentryRequestData(event);

      expect(result.request?.url).toBe(CALLBACK_URL);
      expect(result.request?.query_string).toBe('installation_id=12345');
    }
  );

  test.each(SHARED_QUERY_KEYS)('applies the %s policy to relative URL metadata', key => {
    const event: Event = {
      request: {
        url: `/api/integrations/github/callback?${key}=sensitive&installation_id=12345`,
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe('/api/integrations/github/callback?installation_id=12345');
  });

  test.each(SHARED_QUERY_KEYS)('applies the %s policy with normalized key matching', key => {
    const upperCase = key.toUpperCase();
    const percentEncoded = `%${key.charCodeAt(0).toString(16)}${key.slice(1)}`;
    const event: Event = {
      request: {
        url: `${CALLBACK_URL}&${upperCase}=sensitive&${percentEncoded}=sensitive`,
        query_string: `installation_id=12345&${upperCase}=sensitive&${percentEncoded}=sensitive`,
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe(CALLBACK_URL);
    expect(result.request?.query_string).toBe('installation_id=12345');
  });

  test('applies the shared policy to object and array query representations', () => {
    for (const key of SHARED_QUERY_KEYS) {
      const objectForm: Event = {
        request: {
          url: 'https://app.kilo.sh/api/integrations/github/callback',
          query_string: { installation_id: '12345', [key]: 'sensitive' },
        },
      };
      const arrayForm: Event = {
        request: {
          query_string: [
            ['installation_id', '12345'],
            [key, 'sensitive'],
          ],
          method: 'GET',
        },
      };

      expect(sanitizeSentryRequestData(objectForm).request?.query_string).toEqual({
        installation_id: '12345',
      });
      expect(sanitizeSentryRequestData(arrayForm).request?.query_string).toEqual([
        ['installation_id', '12345'],
      ]);
    }
  });

  test.each(SHARED_QUERY_KEYS)('normalizes %s keys in structured query metadata', key => {
    const upperCase = key.toUpperCase();
    const percentEncoded = `%${key.charCodeAt(0).toString(16)}${key.slice(1)}`;
    const objectForm: Event = {
      request: {
        query_string: {
          installation_id: '12345',
          [upperCase]: 'sensitive',
          [percentEncoded]: 'sensitive',
        },
      },
    };
    const arrayForm: Event = {
      request: {
        query_string: [
          ['installation_id', '12345'],
          [upperCase, 'sensitive'],
          [percentEncoded, 'sensitive'],
        ],
      },
    };

    expect(sanitizeSentryRequestData(objectForm).request?.query_string).toEqual({
      installation_id: '12345',
    });
    expect(sanitizeSentryRequestData(arrayForm).request?.query_string).toEqual([
      ['installation_id', '12345'],
    ]);
  });

  test.each(SHARED_PATHS)('applies the %s path policy to absolute URL metadata', path => {
    const event: Event = {
      request: {
        url: `https://app.kilo.sh${path}?email=user%40example.com&tab=usage`,
        query_string: 'email=user%40example.com&tab=usage',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe(`https://app.kilo.sh${path}`);
    expect(result.request?.query_string).toBe('');
  });

  test.each(SHARED_PATHS)('applies the %s path policy to each query representation', path => {
    const relativeUrl = `${path}?email=user%40example.com&tab=usage`;
    const stringForm: Event = { request: { url: relativeUrl, query_string: 'tab=usage' } };
    const arrayForm: Event = {
      request: { url: relativeUrl, query_string: [['tab', 'usage']] },
    };
    const objectForm: Event = {
      request: { url: relativeUrl, query_string: { tab: 'usage' } },
    };

    expect(sanitizeSentryRequestData(stringForm).request?.query_string).toBe('');
    expect(sanitizeSentryRequestData(arrayForm).request?.query_string).toEqual([]);
    expect(sanitizeSentryRequestData(objectForm).request?.query_string).toEqual({});
  });

  test.each(SHARED_PATHS)('preserves fragments with the %s path policy', path => {
    const event: Event = {
      request: {
        url: `${path}?email=user%40example.com&tab=usage#done`,
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe(`${path}#done`);
  });

  test('never leaks a fragment confirm_code from absolute or relative request URLs', () => {
    const absolute: Event = {
      request: {
        url: 'https://app.kilo.ai/admin/secrets#confirm_code=secret123&request_id=req_1',
        method: 'GET',
      },
    };
    const absoluteResult = sanitizeSentryRequestData(absolute);
    expect(absoluteResult.request?.url).toBe('https://app.kilo.ai/admin/secrets#request_id=req_1');
    expect(absoluteResult.request?.url).not.toContain('secret123');

    const relative: Event = {
      request: {
        url: '/admin/secrets#confirm_code=secret123&request_id=req_1',
        method: 'GET',
        headers: {
          referer: 'https://app.kilo.ai/admin/secrets#confirm_code=secret123&request_id=req_1',
        },
      },
      contexts: {
        nextjs: {
          request_path: '/admin/secrets#confirm_code=secret123&request_id=req_1',
        },
      },
    };
    const relativeResult = sanitizeSentryRequestData(relative);
    expect(relativeResult.request?.url).toBe('/admin/secrets#request_id=req_1');
    expect(relativeResult.request?.headers?.referer).toBe(
      'https://app.kilo.ai/admin/secrets#request_id=req_1'
    );
    expect(relativeResult.contexts?.nextjs?.request_path).toBe('/admin/secrets#request_id=req_1');
    expect(JSON.stringify(relativeResult)).not.toContain('secret123');
  });

  test('keeps unrelated parameters', () => {
    const event: Event = {
      request: {
        url: CALLBACK_URL,
        query_string: 'installation_id=12345',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe(CALLBACK_URL);
    expect(result.request?.query_string).toBe('installation_id=12345');
  });

  test('redacts repository filter canaries from request metadata', () => {
    const repoCanary = 'canary-private-repo-marker-9e4a2c';
    const reportPath = '/organizations/acme/security/audit-report';
    const reportUrl = `https://app.kilo.ai${reportPath}?repoFullName=${repoCanary}&tab=findings`;
    const sanitizedUrl = `https://app.kilo.ai${reportPath}?tab=findings`;
    const event: Event = {
      request: {
        url: reportUrl,
        query_string: `repoFullName=${repoCanary}&tab=findings`,
        headers: { referer: reportUrl },
        method: 'GET',
      },
      contexts: {
        nextjs: {
          request_path: `${reportPath}?repoFullName=${repoCanary}&tab=findings`,
        },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(JSON.stringify(result)).not.toContain(repoCanary);
    expect(result.request?.url).toBe(sanitizedUrl);
    expect(result.request?.query_string).toBe('tab=findings');
    expect(result.request?.headers?.referer).toBe(sanitizedUrl);
    expect(result.contexts?.nextjs?.request_path).toBe(`${reportPath}?tab=findings`);
  });

  test('removes duplicate and mixed-case keys while keeping encoded values', () => {
    const event: Event = {
      request: {
        query_string:
          'installation_id=12345&state=first&STATE=second&state=third&st%61te=fourth&redirect=%2Fhome',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.query_string).toBe('installation_id=12345&redirect=%2Fhome');
  });

  test('keeps a relative request URL without a query string untouched', () => {
    const event: Event = {
      request: {
        url: '/api/integrations/github/callback',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe('/api/integrations/github/callback');
  });

  test('applies the app-flow policy to URL and query metadata', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/github-app?organizationId=org_123&installState=hidden-value&fromApp=1',
        query_string: 'organizationId=org_123&installState=hidden-value&fromApp=1',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe(
      'https://app.kilo.sh/github-app?organizationId=org_123&fromApp=1'
    );
    expect(result.request?.query_string).toBe('organizationId=org_123&fromApp=1');
  });

  test('removes percent-encoded installState keys from the request URL and query string', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/github-app?organizationId=org_123&%69nstallState=hidden-value',
        query_string: 'organizationId=org_123&%69nstallState=hidden-value',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe('https://app.kilo.sh/github-app?organizationId=org_123');
    expect(result.request?.query_string).toBe('organizationId=org_123');
  });

  test('removes installState from an object-form query string', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/github-app',
        query_string: { organizationId: 'org_123', installState: 'hidden-value' },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.query_string).toEqual({ organizationId: 'org_123' });
  });

  test('removes percent-encoded installState keys from an array-form query string', () => {
    const event: Event = {
      request: {
        query_string: [
          ['organizationId', 'org_123'],
          ['%69nstallState', 'hidden-value'],
        ],
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.query_string).toEqual([['organizationId', 'org_123']]);
  });

  test('composes shared and app-flow metadata policies', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/github-app?organizationId=org_123&installState=hidden-value&state=hidden-state&fromApp=1',
        query_string:
          'organizationId=org_123&installState=hidden-value&state=hidden-state&fromApp=1',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe(
      'https://app.kilo.sh/github-app?organizationId=org_123&fromApp=1'
    );
    expect(result.request?.query_string).toBe('organizationId=org_123&fromApp=1');
  });

  test('applies the app-flow policy to relative URL metadata', () => {
    const event: Event = {
      request: {
        url: '/github-app?organizationId=org_123&installState=hidden-value&fromApp=1',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe('/github-app?organizationId=org_123&fromApp=1');
  });

  test('returns an event without request data untouched', () => {
    const event: Event = { message: 'no request data' };

    expect(sanitizeSentryRequestData(event)).toBe(event);
  });

  test('applies the share-path policy to absolute URL metadata', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/s/eyJhbGciOiJIUzI1NiJ9.share.token?utm_source=copy',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe('https://app.kilo.sh/s/:share_token?utm_source=copy');
  });

  test('preserves fragments with the relative share-path policy', () => {
    const event: Event = {
      request: {
        url: '/s/eyJhbGciOiJIUzI1NiJ9.share.token#open',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe('/s/:share_token#open');
  });

  test('filters the forwarded search header', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/github-app',
        headers: {
          'X-Search': '?organizationId=org_123&fromApp=1',
          accept: '*/*',
        },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.headers).toEqual({ 'X-Search': '[Filtered]', accept: '*/*' });
  });

  test('redacts a session share path in the forwarded pathname header', () => {
    const event: Event = {
      request: {
        headers: {
          'x-pathname': '/s/eyJhbGciOiJIUzI1NiJ9.share.token',
          accept: '*/*',
        },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.headers?.['x-pathname']).toBe('/s/:share_token');
    expect(result.request?.headers?.accept).toBe('*/*');
  });

  test('drops a query value that holds a nested query in every request URL form', () => {
    const callbackPath = '/pages-auth?audience=pages&state=fake-link-state-0000';
    const query = new URLSearchParams({ callbackPath, plan: 'pro' }).toString();
    const event: Event = {
      request: {
        url: `https://app.kilo.sh/users/sign_in?${query}`,
        query_string: query,
        headers: { referer: `https://app.kilo.sh/users/sign_in?${query}` },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request).toEqual({
      url: 'https://app.kilo.sh/users/sign_in?plan=pro',
      query_string: 'plan=pro',
      headers: { referer: 'https://app.kilo.sh/users/sign_in?plan=pro' },
    });
  });

  test('drops a nested query value from relative URLs and array and object query strings', () => {
    const nested = '/cloud-agent-fork/review-md?platform=github&repo=a%2Fb';
    const event: Event = {
      request: {
        url: `/users/sign_in?callbackPath=${encodeURIComponent(nested)}&plan=pro#top`,
      },
    };
    const arrayForm: Event = {
      request: {
        query_string: [
          ['callbackPath', nested],
          ['plan', 'pro'],
        ],
      },
    };
    const objectForm: Event = {
      request: { query_string: { callbackPath: nested, plan: 'pro' } },
    };

    expect(sanitizeSentryRequestData(event).request?.url).toBe('/users/sign_in?plan=pro#top');
    expect(sanitizeSentryRequestData(arrayForm).request?.query_string).toEqual([['plan', 'pro']]);
    expect(sanitizeSentryRequestData(objectForm).request?.query_string).toEqual({ plan: 'pro' });
  });

  test('keeps a nested path value without its own query', () => {
    const event: Event = {
      request: { query_string: 'callbackPath=%2Fcloud%2Fchat&plan=pro' },
    };

    expect(sanitizeSentryRequestData(event).request?.query_string).toBe(
      'callbackPath=%2Fcloud%2Fchat&plan=pro'
    );
  });

  test.each([
    ['/s/share-secret', 'share-secret'],
    ['/share/share-secret', 'share-secret'],
    ['/users/accept-invite/invite-secret', 'invite-secret'],
    ['/api/device-auth/codes/FAKE-CODE', 'FAKE-CODE'],
  ])(
    'drops callbackPath carrying capability path %s from every request location',
    (capabilityPath, token) => {
      const encodedForms = [
        capabilityPath,
        encodeURIComponent(capabilityPath),
        encodeURIComponent(encodeURIComponent(capabilityPath)),
      ];

      for (const value of encodedForms) {
        const query = new URLSearchParams({ callbackPath: value, plan: 'pro' }).toString();
        const event: Event = {
          request: {
            url: `https://app.kilo.sh/users/sign_in?${query}`,
            query_string: query,
            headers: { referer: `https://app.kilo.sh/users/sign_in?${query}` },
          },
          contexts: {
            nextjs: {
              request_path: `/users/sign_in?${query}`,
            },
          },
        };

        const result = sanitizeSentryRequestData(event);

        expect(result.request?.url).toBe('https://app.kilo.sh/users/sign_in?plan=pro');
        expect(result.request?.query_string).toBe('plan=pro');
        expect(result.request?.headers?.referer).toBe('https://app.kilo.sh/users/sign_in?plan=pro');
        expect(result.contexts?.nextjs?.request_path).toBe('/users/sign_in?plan=pro');
        expect(JSON.stringify(result)).not.toContain(token);
      }
    }
  );

  test('keeps a benign callbackPath in every request location', () => {
    const query = new URLSearchParams({ callbackPath: '/cloud/chat', plan: 'pro' }).toString();
    const event: Event = {
      request: {
        url: `https://app.kilo.sh/users/sign_in?${query}`,
        query_string: query,
        headers: { referer: `https://app.kilo.sh/users/sign_in?${query}` },
      },
      contexts: { nextjs: { request_path: `/users/sign_in?${query}` } },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe(`https://app.kilo.sh/users/sign_in?${query}`);
    expect(result.request?.query_string).toBe(query);
    expect(result.request?.headers?.referer).toBe(`https://app.kilo.sh/users/sign_in?${query}`);
    expect(result.contexts?.nextjs?.request_path).toBe(`/users/sign_in?${query}`);
  });

  test('drops a capability path through a malformed escape in every query representation', () => {
    for (const malformed of ['%2Fs%2Fshare-secret%ZZ', '%252Fs%252Fshare-secret%ZZ']) {
      const stringEvent: Event = {
        request: { query_string: `callbackPath=${malformed}&plan=pro` },
      };
      const arrayEvent: Event = {
        request: {
          query_string: [
            ['callbackPath', malformed],
            ['plan', 'pro'],
          ],
        },
      };
      const objectEvent: Event = {
        request: { query_string: { callbackPath: malformed, plan: 'pro' } },
      };

      expect(sanitizeSentryRequestData(stringEvent).request?.query_string).toBe('plan=pro');
      expect(sanitizeSentryRequestData(arrayEvent).request?.query_string).toEqual([
        ['plan', 'pro'],
      ]);
      expect(sanitizeSentryRequestData(objectEvent).request?.query_string).toEqual({
        plan: 'pro',
      });
    }
  });

  test('drops a capability path through a malformed escape in an absolute URL', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/users/sign_in?callbackPath=%252Fs%252Fshare-secret%ZZ&plan=pro',
        method: 'GET',
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.url).toBe('https://app.kilo.sh/users/sign_in?plan=pro');
    expect(JSON.stringify(result)).not.toContain('share-secret');
  });

  test('filters every request header that is not on the allowlist', () => {
    const event: Event = {
      request: {
        headers: {
          Authorization: 'Bearer fake-kilo-token',
          Cookie: 'a=b',
          'X-Vercel-Sc-Headers': '{"Authorization":"Bearer fake-vercel-token"}',
          'x-vercel-proxy-signature': 'Bearer fake-proxy-signature',
          'x-vercel-is-internal-rewrite-signature': 'fake-rewrite-signature',
          'x-vercel-proxied-for': '192.0.2.1',
          'x-vercel-ja3-digest': 'fake-ja3-digest',
          'x-vercel-ja4-digest': 'fake-ja4-digest',
          'x-device-auth-viewer-token': 'fake-viewer-token',
          'x-foo': 'bar',
          'User-Agent': 'jest',
          'Content-Type': 'application/json',
          'X-Vercel-Id': 'fra1::abc',
          'x-pathname': '/s/eyJhbGciOiJIUzI1NiJ9.share.token',
          'X-Matched-Path': '/api/trpc/[trpc]',
          traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
          'X-Forwarded-Host': 'app.kilo.sh',
          'x-forwarded-proto': 'https',
          'x-forwarded-for': '192.0.2.1',
          'x-real-ip': '192.0.2.1',
          'x-vercel-deployment-url': 'fake-deployment.vercel.app',
        },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.headers).toEqual({
      'X-Matched-Path': '/api/trpc/[trpc]',
      traceparent: '00-0af7651916cd43dd8448eb211c80319c-b7ad6b7169203331-01',
      'X-Forwarded-Host': 'app.kilo.sh',
      'x-forwarded-proto': 'https',
      'x-forwarded-for': '[Filtered]',
      'x-real-ip': '[Filtered]',
      'x-vercel-deployment-url': '[Filtered]',
      Authorization: '[Filtered]',
      Cookie: '[Filtered]',
      'X-Vercel-Sc-Headers': '[Filtered]',
      'x-vercel-proxy-signature': '[Filtered]',
      'x-vercel-is-internal-rewrite-signature': '[Filtered]',
      'x-vercel-proxied-for': '[Filtered]',
      'x-vercel-ja3-digest': '[Filtered]',
      'x-vercel-ja4-digest': '[Filtered]',
      'x-device-auth-viewer-token': '[Filtered]',
      'x-foo': '[Filtered]',
      'User-Agent': 'jest',
      'Content-Type': 'application/json',
      'X-Vercel-Id': 'fra1::abc',
      'x-pathname': '/s/:share_token',
    });
  });

  test('applies the URL policy to the referer header', () => {
    const event: Event = {
      request: {
        headers: {
          Referer: 'https://app.kilo.sh/s/eyJhbGciOiJIUzI1NiJ9.share.token?state=fake&tab=usage',
        },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request?.headers?.Referer).toBe('https://app.kilo.sh/s/:share_token?tab=usage');
  });

  test('removes request cookies and body data', () => {
    const event: Event = {
      request: {
        url: 'https://app.kilo.sh/api/profile',
        cookies: { session: 'fake-session' },
        data: { password: 'fake-password' },
      },
    };

    const result = sanitizeSentryRequestData(event);

    expect(result.request).toEqual({ url: 'https://app.kilo.sh/api/profile' });
  });
});

describe('scrubSentryEvent scrubs every request.query_string representation', () => {
  test('scrubs secrets and sensitive keys in a string query_string', () => {
    const event: Event = {
      request: {
        query_string: `page=2&note=${FAKE_JWT}&client_secret=plain-credential-value`,
      },
    };

    const result = scrubSentryEvent(event);

    expect(result.request?.query_string).toBe('page=2&note=[Filtered]&client_secret=[Filtered]');
  });

  test('scrubs secrets and sensitive keys in a tuple-array query_string', () => {
    const event: Event = {
      request: {
        query_string: [
          ['page', '2'],
          ['note', FAKE_JWT],
          ['client_secret', 'plain-credential-value'],
        ],
      },
    };

    const result = scrubSentryEvent(event);

    expect(result.request?.query_string).toEqual([
      ['page', '2'],
      ['note', '[Filtered]'],
      ['client_secret', '[Filtered]'],
    ]);
  });

  test('scrubs secrets and sensitive keys in a record query_string', () => {
    const event: Event = {
      request: {
        query_string: {
          page: '2',
          note: FAKE_JWT,
          client_secret: 'plain-credential-value',
        },
      },
    };

    const result = scrubSentryEvent(event);

    expect(result.request?.query_string).toEqual({
      page: '2',
      note: '[Filtered]',
      client_secret: '[Filtered]',
    });
  });

  test('applies the parameter-name policy and key scrubbing to tuple-array queries', () => {
    const event: Event = {
      request: {
        query_string: [
          ['page', '2'],
          ['key', 'plain-api-key'],
          ['hmac', 'plain-hmac'],
          ['sig', 'plain-sig'],
          ['signature', 'plain-signature'],
          ['ticket', 'plain-ticket'],
          ['X-Amz-Signature', 'plain-signature-value'],
          ['/s/abc123', 'kept'],
          ['/users/accept-invite/def456', 'kept'],
        ],
      },
    };

    const result = scrubSentryEvent(event);

    expect(result.request?.query_string).toEqual([
      ['page', '2'],
      ['key', '[Filtered]'],
      ['hmac', '[Filtered]'],
      ['sig', '[Filtered]'],
      ['signature', '[Filtered]'],
      ['ticket', '[Filtered]'],
      ['X-Amz-Signature', '[Filtered]'],
      ['/s/:share_token', 'kept'],
      ['/users/accept-invite/:token', 'kept'],
    ]);
  });

  test('applies the parameter-name policy and key scrubbing to record queries', () => {
    const event: Event = {
      request: {
        query_string: {
          page: '2',
          key: 'plain-api-key',
          'X-Amz-Signature': 'plain-signature-value',
          '/share/abc123': 'kept',
          '/api/device-auth/codes/FAKE-CODE': 'kept',
        },
      },
    };

    const result = scrubSentryEvent(event);

    expect(result.request?.query_string).toEqual({
      page: '2',
      key: '[Filtered]',
      'X-Amz-Signature': '[Filtered]',
      '/share/:share_id': 'kept',
      '/api/device-auth/codes/:code': 'kept',
    });
  });
});
