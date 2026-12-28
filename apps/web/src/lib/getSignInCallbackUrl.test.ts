import { describe, test, expect } from '@jest/globals';
import getSignInCallbackUrl, {
  isValidCallbackPath,
  PRESERVED_SIGN_IN_QUERY_PARAMS,
  stripHost,
} from '@/lib/getSignInCallbackUrl';

describe('getSignInCallbackUrl', () => {
  describe('URL validity', () => {
    test('returns a valid URL with basic callback path', () => {
      const result = getSignInCallbackUrl();

      expect(() => new URL(result, 'http://example.com')).not.toThrow();
      expect(result).toBe('/users/after-sign-in');
    });
  });

  describe('callbackPath parameter handling', () => {
    test('passes valid callbackPath through after-sign-in', () => {
      const searchParams = { callbackPath: '/users/profile' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?callbackPath=%2Fusers%2Fprofile');
    });

    test('does not allow admin paths', () => {
      const searchParams = { callbackPath: '/admin/path' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in');
    });

    test('allows the exact admin secrets path (step-up re-auth return)', () => {
      const searchParams = { callbackPath: '/admin/secrets' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?callbackPath=%2Fadmin%2Fsecrets');
      expect(isValidCallbackPath('/admin/secrets')).toBe(true);
      // Still exact-only: siblings and lookalikes stay rejected.
      expect(isValidCallbackPath('/admin/secrets/extra')).toBe(false);
      expect(isValidCallbackPath('/admin/secrets-fake')).toBe(false);
    });

    test('allows the exact admin signing-keys path (step-up re-auth return)', () => {
      const searchParams = { callbackPath: '/admin/signing-keys' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?callbackPath=%2Fadmin%2Fsigning-keys');
      expect(isValidCallbackPath('/admin/signing-keys')).toBe(true);
      expect(isValidCallbackPath('/admin/signing-keys/')).toBe(false);
      expect(isValidCallbackPath('/admin/signing-keys/extra')).toBe(false);
      expect(isValidCallbackPath('/admin/signing-keys-fake')).toBe(false);
      expect(isValidCallbackPath('/admin/signing-keys?kid=x')).toBe(false);
    });

    test('allows the exact admin secrets production-tab path (re-auth return to PRODUCTION)', () => {
      const searchParams = { callbackPath: '/admin/secrets?tab=production' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe(
        '/users/after-sign-in?callbackPath=%2Fadmin%2Fsecrets%3Ftab%3Dproduction'
      );
      expect(isValidCallbackPath('/admin/secrets?tab=production')).toBe(true);
      // Arbitrary query params stay rejected: only the production tab spelling is allowed.
      expect(isValidCallbackPath('/admin/secrets?tab=other')).toBe(false);
      expect(isValidCallbackPath('/admin/secrets?tab=dev')).toBe(false);
      expect(isValidCallbackPath('/admin/secrets?foo=1')).toBe(false);
      expect(isValidCallbackPath('/admin/secrets?tab=production&foo=1')).toBe(false);
    });

    test('does not allow URLs as callbackPath', () => {
      const searchParams = { callbackPath: 'http://example.com/foo' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in');
    });

    test('it supports dashes in the callbackPath', () => {
      const searchParams = { callbackPath: '/sign-in-to-editor' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?callbackPath=%2Fsign-in-to-editor');
    });

    test('passes standard OAuth connect API callback paths through after-sign-in', () => {
      const callbackPath = '/api/integrations/linear/connect?organizationId=org-linear-123';
      const result = getSignInCallbackUrl({ callbackPath });

      expect(result).toBe(
        '/users/after-sign-in?callbackPath=%2Fapi%2Fintegrations%2Flinear%2Fconnect%3ForganizationId%3Dorg-linear-123'
      );
    });
  });

  describe('app shell hand-off start callback', () => {
    const START = '/app-shell/handoff/start';
    const validCallback = `${START}?page=connected-accounts`;
    const organizationId = '11111111-1111-4111-8111-111111111111';

    test('keeps the start route with a target the route parses', () => {
      expect(getSignInCallbackUrl({ callbackPath: validCallback })).toBe(
        `/users/after-sign-in?callbackPath=${encodeURIComponent(validCallback)}`
      );
      const withOrganization = `${START}?page=github-app&organizationId=${organizationId}`;
      expect(isValidCallbackPath(withOrganization)).toBe(true);
    });

    test('drops a repeated key', () => {
      expect(isValidCallbackPath(`${START}?page=connected-accounts&page=github-app`)).toBe(false);
      expect(
        getSignInCallbackUrl({ callbackPath: `${START}?page=connected-accounts&page=x` })
      ).toBe('/users/after-sign-in');
    });

    test('drops an unknown page', () => {
      expect(isValidCallbackPath(`${START}?page=admin`)).toBe(false);
    });

    test('drops every other shell path', () => {
      expect(isValidCallbackPath('/app-shell/other')).toBe(false);
      expect(isValidCallbackPath(START)).toBe(false);
      expect(isValidCallbackPath('/app-shell/sign-in?callbackPath=%2Fprofile')).toBe(false);
      expect(isValidCallbackPath(`${START}?page=connected-accounts#fragment`)).toBe(false);
    });
  });

  describe('isValidCallbackPath', () => {
    describe('valid paths', () => {
      test('accepts simple paths', () => {
        expect(isValidCallbackPath('/profile')).toBe(true);
        expect(isValidCallbackPath('/sign-in-to-editor')).toBe(true);
        expect(isValidCallbackPath('/item-456')).toBe(true);
      });

      test('accepts paths with trailing slash', () => {
        expect(isValidCallbackPath('/profile/')).toBe(true);
      });

      test('accepts paths with query parameters', () => {
        expect(isValidCallbackPath('/profile?tab=settings')).toBe(true);
        expect(isValidCallbackPath('/profile/?tab=settings')).toBe(true);
      });

      test('accepts paths with hash fragments', () => {
        expect(isValidCallbackPath('/profile#section')).toBe(true);
        expect(isValidCallbackPath('/profile/#section')).toBe(true);
        expect(isValidCallbackPath('/users/profile#top')).toBe(true);
      });

      test('accepts paths with both query parameters and hash fragments', () => {
        expect(isValidCallbackPath('/profile?tab=settings#section')).toBe(true);
        expect(isValidCallbackPath('/users/profile?param=value#anchor')).toBe(true);
      });

      test('accepts users/ prefixed paths', () => {
        expect(isValidCallbackPath('/users/profile')).toBe(true);
      });

      test('accepts integrations/ prefixed paths', () => {
        expect(isValidCallbackPath('/integrations/github')).toBe(true);
        expect(isValidCallbackPath('/integrations/gitlab')).toBe(true);
      });

      test('accepts custom LLM data consent paths with a multi-segment model id', () => {
        expect(isValidCallbackPath('/consent/stealth/space-bunny')).toBe(true);
      });

      test('accepts standard OAuth connect API paths', () => {
        expect(isValidCallbackPath('/api/integrations/slack/connect')).toBe(true);
        expect(isValidCallbackPath('/api/integrations/linear/connect?organizationId=org-123')).toBe(
          true
        );
        expect(
          isValidCallbackPath(
            '/api/integrations/gitlab/connect?instanceUrl=https%3A%2F%2Fgitlab.example.com'
          )
        ).toBe(true);
      });

      test('accepts Kilo Pass referral paths', () => {
        expect(isValidCallbackPath('/subscriptions/kilo-pass')).toBe(true);
        expect(isValidCallbackPath('/subscriptions/kilo-pass/refer')).toBe(true);
      });
    });

    describe('invalid paths', () => {
      test('rejects paths without leading slash', () => {
        expect(isValidCallbackPath('profile')).toBe(false);
        expect(isValidCallbackPath('dashboard')).toBe(false);
        expect(isValidCallbackPath('users/profile')).toBe(false);
      });

      test('rejects empty string', () => {
        expect(isValidCallbackPath('')).toBe(false);
      });

      test('rejects root path', () => {
        expect(isValidCallbackPath('/')).toBe(false);
      });

      test('rejects paths with multiple segments', () => {
        expect(isValidCallbackPath('/admin/users')).toBe(false);
        expect(isValidCallbackPath('/api/v1/users')).toBe(false);
      });

      test('rejects paths with special characters', () => {
        expect(isValidCallbackPath('/profile@user')).toBe(false);
        expect(isValidCallbackPath('/path%20with%20spaces')).toBe(false);
        expect(isValidCallbackPath('/path+with+plus')).toBe(false);
        expect(isValidCallbackPath('/path.with.dots')).toBe(false);
        expect(isValidCallbackPath('/path_with_underscores')).toBe(false);
      });

      test('rejects URLs', () => {
        expect(isValidCallbackPath('http://example.com')).toBe(false);
        expect(isValidCallbackPath('https://example.com/path')).toBe(false);
        expect(isValidCallbackPath('//example.com/path')).toBe(false);
      });

      test('rejects users/ with multiple segments', () => {
        expect(isValidCallbackPath('/users/admin/panel')).toBe(false);
      });

      test('rejects non-connect and unsupported OAuth API paths', () => {
        expect(isValidCallbackPath('/api/integrations/linear/callback')).toBe(false);
        expect(isValidCallbackPath('/api/integrations/github/connect')).toBe(false);
        expect(isValidCallbackPath('/api/integrations/linear/connect/extra')).toBe(false);
        expect(isValidCallbackPath('/api/integrations/gitlab/connect?clientSecret=secret')).toBe(
          false
        );
        expect(isValidCallbackPath('/api/v1/users')).toBe(false);
      });

      test('rejects paths with spaces', () => {
        expect(isValidCallbackPath('/user profile')).toBe(false);
      });

      test('rejects paths starting with double slash', () => {
        expect(isValidCallbackPath('//profile')).toBe(false);
      });

      test('rejects paths containing characters invalid in HTTP headers', () => {
        for (const invalidCodeUnit of [
          '\r',
          '\n',
          '\r\n',
          '\x00',
          '\t',
          '\x1f',
          '\x7f',
          '\x80',
          '\u0100',
          '\ud800',
        ]) {
          expect(isValidCallbackPath(`/profile${invalidCodeUnit}x`)).toBe(false);
          expect(isValidCallbackPath(`/users/accept-invite${invalidCodeUnit}x`)).toBe(false);
          expect(isValidCallbackPath(`/cloud${invalidCodeUnit}x`)).toBe(false);
          expect(isValidCallbackPath(`/organizations/acme${invalidCodeUnit}x`)).toBe(false);
          expect(isValidCallbackPath(`/c/campaign${invalidCodeUnit}x`)).toBe(false);
          expect(isValidCallbackPath(`/profile?x=${invalidCodeUnit}`)).toBe(false);
          expect(isValidCallbackPath(`/profile#${invalidCodeUnit}`)).toBe(false);
        }
      });

      test('omits callbackPath containing invalid HTTP header characters', () => {
        expect(getSignInCallbackUrl({ callbackPath: '/cloud\r\nSet-Cookie: a=b' })).toBe(
          '/users/after-sign-in'
        );
        expect(getSignInCallbackUrl({ callbackPath: '/profile?x=\x00' })).toBe(
          '/users/after-sign-in'
        );
        expect(getSignInCallbackUrl({ callbackPath: '/profile#\u0100' })).toBe(
          '/users/after-sign-in'
        );
      });
    });

    describe('edge cases', () => {
      test('handles reasonably long valid paths', () => {
        // Test a reasonable length path that should work
        const longPath = '/very-long-path-name-that-is-still-reasonable';
        expect(isValidCallbackPath(longPath)).toBe(true);

        // Test that extremely long paths are rejected (which is actually good for security)
        const veryLongPath = '/a'.repeat(100);
        expect(isValidCallbackPath(veryLongPath)).toBe(false);
      });

      test('handles paths with only numbers', () => {
        expect(isValidCallbackPath('/123')).toBe(true);
        expect(isValidCallbackPath('/users/456')).toBe(true);
      });

      test('handles paths with only dashes', () => {
        expect(isValidCallbackPath('/-')).toBe(true);
        expect(isValidCallbackPath('/---')).toBe(true);
      });

      test('handles complex query strings', () => {
        expect(isValidCallbackPath('/profile?a=1&b=2&c=hello%20world')).toBe(true);
        expect(isValidCallbackPath('/users/profile?redirect=/dashboard&tab=settings')).toBe(true);
      });
    });
  });

  describe('source parameter handling from searchParams', () => {
    test('does not include source parameter when searchParams.source is undefined', () => {
      const searchParams = { other: 'value' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in');
    });

    test('does not include source parameter when searchParams.source is empty string', () => {
      const searchParams = { source: '' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in');
    });

    test('does not include source parameter when searchParams.source is array', () => {
      const searchParams = { source: ['value1', 'value2'] };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in');
    });

    test('includes source parameter when searchParams.source is a non-empty string', () => {
      const searchParams = { source: 'vscode' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?source=vscode');
    });

    test('includes im_ref when present', () => {
      const searchParams = { im_ref: 'impact-click-id-123' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?im_ref=impact-click-id-123');
    });

    test('includes signup=true when present so error bounces can preserve signup mode', () => {
      const searchParams = { signup: 'true' };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?signup=true');
    });

    test('ignores non-"true" signup values', () => {
      expect(getSignInCallbackUrl({ signup: 'false' })).toBe('/users/after-sign-in');
      expect(getSignInCallbackUrl({ signup: '' })).toBe('/users/after-sign-in');
      expect(getSignInCallbackUrl({ signup: ['true'] })).toBe('/users/after-sign-in');
    });
  });

  describe('parameter combinations', () => {
    test('handles complex searchParams with multiple values', () => {
      const searchParams = {
        source: 'extension',
        im_ref: 'impact-click-id-123',
        other: 'value',
        array: ['item1', 'item2'],
        empty: '',
      };
      const result = getSignInCallbackUrl(searchParams);

      expect(result).toBe('/users/after-sign-in?source=extension&im_ref=impact-click-id-123');
    });

    test('preserves referral query params through the auth callback', () => {
      const result = getSignInCallbackUrl({
        _saasquatch: 'opaque-referral-cookie',
        rsCode: 'ref-code',
        rsShareMedium: 'email',
        rsEngagementMedium: 'link',
      });

      expect(result).toBe(
        '/users/after-sign-in?_saasquatch=opaque-referral-cookie&rsCode=ref-code&rsShareMedium=email&rsEngagementMedium=link'
      );
    });

    test('emits every preserved attribution parameter in canonical order', () => {
      const allParams = {
        source: 'extension',
        im_ref: 'impact-click',
        _saasquatch: 'referral-cookie',
        rsCode: 'ref-code',
        rsShareMedium: 'email',
        rsEngagementMedium: 'link',
        utm_source: 'newsletter',
        utm_medium: 'email',
        utm_campaign: 'launch',
        utm_term: 'auth',
        utm_content: 'cta',
      };

      expect(PRESERVED_SIGN_IN_QUERY_PARAMS).toEqual(Object.keys(allParams));
      const expectedQuery = PRESERVED_SIGN_IN_QUERY_PARAMS.map(
        key => `${key}=${allParams[key]}`
      ).join('&');
      expect(getSignInCallbackUrl(allParams)).toBe(`/users/after-sign-in?${expectedQuery}`);
    });

    test('preserves KiloClaw callback paths and referral UTM metadata', () => {
      const result = getSignInCallbackUrl({
        callbackPath: '/claw/new',
        _saasquatch: 'opaque-referral-cookie',
        rsCode: 'ref-code',
        utm_source: 'invite',
        utm_medium: 'link',
        utm_campaign: 'saasquatch',
      });

      expect(result).toBe(
        '/users/after-sign-in?_saasquatch=opaque-referral-cookie&rsCode=ref-code&utm_source=invite&utm_medium=link&utm_campaign=saasquatch&callbackPath=%2Fclaw%2Fnew'
      );
    });

    test('preserves Kilo Pass callback paths and referral UTM metadata', () => {
      const result = getSignInCallbackUrl({
        callbackPath: '/subscriptions/kilo-pass/refer',
        _saasquatch: 'opaque-referral-cookie',
        rsCode: 'ref-code',
        utm_source: 'invite',
        utm_medium: 'link',
        utm_campaign: 'saasquatch',
      });

      expect(result).toBe(
        '/users/after-sign-in?_saasquatch=opaque-referral-cookie&rsCode=ref-code&utm_source=invite&utm_medium=link&utm_campaign=saasquatch&callbackPath=%2Fsubscriptions%2Fkilo-pass%2Frefer'
      );
    });
  });

  describe('stripHost', () => {
    test('strips host from full URL and returns absolute path', () => {
      expect(stripHost('https://example.com/users/profile')).toBe('/users/profile');
      expect(stripHost('http://localhost:3000/dashboard')).toBe('/dashboard');
      expect(stripHost('https://app.example.com/users/settings?tab=profile')).toBe(
        '/users/settings?tab=profile'
      );
    });

    test('preserves query parameters and hash', () => {
      expect(stripHost('https://example.com/path?param=value&other=test')).toBe(
        '/path?param=value&other=test'
      );
      expect(stripHost('https://example.com/path#section')).toBe('/path#section');
      expect(stripHost('https://example.com/path?param=value#section')).toBe(
        '/path?param=value#section'
      );
    });

    test('returns path unchanged if already a path', () => {
      expect(stripHost('/users/profile')).toBe('/users/profile');
      expect(stripHost('/dashboard?tab=settings')).toBe('/dashboard?tab=settings');
      expect(stripHost('/path#section')).toBe('/path#section');
    });

    test('handles root path', () => {
      expect(stripHost('https://example.com/')).toBe('/');
      expect(stripHost('/')).toBe('/');
    });

    test('handles invalid URLs gracefully', () => {
      expect(stripHost('not-a-url')).toBe('not-a-url');
      expect(stripHost('')).toBe('');
      expect(stripHost('relative/path')).toBe('relative/path');
    });
  });
});
