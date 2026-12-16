import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ClientGeoContext } from '@kilocode/worker-utils/client-geo';
import { turnstileLogLine } from '../../src/signin/email/turnstile';
import { signInOutcomeLine, type SignInMethods } from '../../src/signin/flows';
import { handleEmailRequest } from '../../src/signin/email/routes';
import { emailSignIn } from '../../src/signin/email/delivery';
import { readSignInConfig } from '../../src/signin/providers/config';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import { type FlatSettings, signInInput } from '../secrets-support';
import { config } from '../runtime/test-env';

const GEO: ClientGeoContext = {
  cfAsn: 64512,
  cfCountry: 'US',
  clientIpHash: '0123456789abcdef',
};

describe('turnstileLogLine', () => {
  it('carries the outcome, the fixed reason and the privacy-safe client context', () => {
    const line = turnstileLogLine('refused', 'not_passed', ['invalid-input-response'], GEO);
    expect(line).toEqual({
      event: 'uts.signin.turnstile',
      outcome: 'refused',
      reason: 'not_passed',
      errorCodes: ['invalid-input-response'],
      cfAsn: 64512,
      cfCountry: 'US',
      clientIpHash: '0123456789abcdef',
    });
  });

  it('drops a malformed Cloudflare error code and keeps the line shape when there is no context', () => {
    const line = turnstileLogLine('retryable', 'unreachable', ['Bad Code', 'internal-error']);
    expect(line).toEqual({
      event: 'uts.signin.turnstile',
      outcome: 'retryable',
      reason: 'unreachable',
      errorCodes: ['internal-error'],
    });
    expect(line).not.toHaveProperty('cfAsn');
    expect(line).not.toHaveProperty('clientIpHash');
  });
});

describe('signInOutcomeLine', () => {
  it('carries the method, provider, outcome and the privacy-safe client context', () => {
    const line = signInOutcomeLine('email', null, 'rate_limited', GEO);
    expect(line).toEqual({
      event: 'uts.signin.outcome',
      method: 'email',
      provider: null,
      outcome: 'rate_limited',
      cfAsn: 64512,
      cfCountry: 'US',
      clientIpHash: '0123456789abcdef',
    });
    expect(JSON.stringify(line)).not.toMatch(/\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3}/);
  });
});

/**
 * Handler-level: the email start and the create card receive the request's own geo context from
 * the handler, not from the helper's default, and the raw address and Turnstile token stay out of
 * every line. `methods.clientGeoHashKey` is what makes the network hash present.
 */

const GEO_CONFIG = config;
const GEO_KEY_HASH = /^[0-9a-f]{16}$/;
const ISSUER = GEO_CONFIG.endpoints.issuer;
const HOSTNAME = new URL(ISSUER).hostname;
const TOKEN = 'synthetic-turnstile-token';
const IP = '203.0.113.77';
const MAIL = {
  SIGNIN_EMAIL_HASH_KEY: 'A'.repeat(43),
  UTS_MAILGUN_SENDING_KEY: 'synthetic-mailgun-key',
  UTS_MAILGUN_DOMAIN: 'mail.example.com',
  UTS_MAIL_FROM: 'Kilo <security@mail.example.com>',
  UTS_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  UTS_TURNSTILE_SECRET_KEY: 'synthetic-turnstile-secret',
  UTS_MAIL_ALLOWED_RECIPIENTS: '@example.com',
} satisfies FlatSettings;
const SETTINGS = readSignInConfig(signInInput(MAIL), GEO_CONFIG);

function store(startEmail: ProviderSignInStore['startEmail']): ProviderSignInStore {
  const unexpected = async () => {
    throw new Error('unexpected store call');
  };
  return {
    startFlow: unexpected,
    settleEmailStart: unexpected,
    readFlow: unexpected,
    reserveExchangeAttempt: unexpected,
    consumeFlow: unexpected,
    localSignInOwner: unexpected,
    finishResolvedEmail: unexpected,
    completeFlow: unexpected,
    readEmailLink: unexpected,
    completeEmailLink: unexpected,
    beginSignUp: unexpected,
    readSignUp: unexpected,
    consumeSignUp: unexpected,
    completeSignUp: unexpected,
    startEmail,
    verifyEmailCode: unexpected,
    readRecoveryDeadline: unexpected,
  };
}

function siteverify(answer: 'passed' | 'refused'): typeof fetch {
  return async input => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    if (!url.startsWith('https://challenges.cloudflare.com/')) throw new Error(`fetch ${url}`);
    return Response.json(
      answer === 'passed'
        ? { success: true, hostname: HOSTNAME, action: 'email-sign-in' }
        : {
            success: false,
            hostname: HOSTNAME,
            action: 'email-sign-in',
            'error-codes': ['invalid-input-response'],
          }
    );
  };
}

function emailStart(fetcher: typeof fetch, signInStore: ProviderSignInStore): SignInMethods {
  return {
    config: GEO_CONFIG,
    settings: SETTINGS,
    store: work => work(signInStore),
    email: emailSignIn(SETTINGS, ISSUER, null, fetcher),
    clientGeoHashKey: 'geo-test-key',
  };
}

function startRequest(): Request {
  const request = new Request(`${ISSUER}/signin/email/start`, {
    method: 'POST',
    headers: {
      Origin: ISSUER,
      'Content-Type': 'application/x-www-form-urlencoded',
      'CF-Connecting-IP': IP,
    },
    body: new URLSearchParams({ email: 'person@example.com', 'cf-turnstile-response': TOKEN }),
  });
  Object.defineProperty(request, 'cf', { value: { asn: 64512, country: 'US' } });
  return request;
}

function logged(spy: { mock: { calls: unknown[][] } }, event: string): Record<string, unknown> {
  const line = spy.mock.calls
    .map(call => String(call[0]))
    .find(value => value.includes(`"event":"${event}"`));
  return JSON.parse(line ?? '{}') as Record<string, unknown>;
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('email start handler client context', () => {
  it('logs a Turnstile refusal with geo from the request and never the address or token', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    const response = await handleEmailRequest(
      startRequest(),
      '/signin/email/start',
      emailStart(
        siteverify('refused'),
        store(async () => ({ outcome: 'send_limited' }))
      )
    );
    expect(response?.status).toBe(400);
    const line = error.mock.calls
      .map(call => String(call[0]))
      .find(value => value.includes('"event":"uts.signin.turnstile"'));
    expect(line).toBeDefined();
    const record = JSON.parse(line ?? '{}');
    expect(record).toMatchObject({
      event: 'uts.signin.turnstile',
      outcome: 'refused',
      reason: 'not_passed',
      cfAsn: 64512,
      cfCountry: 'US',
    });
    expect(record.clientIpHash).toMatch(GEO_KEY_HASH);
    expect(line).not.toContain(IP);
    expect(line).not.toContain(TOKEN);
  });

  it('logs a sign-in outcome with geo from the request and never the address', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const response = await handleEmailRequest(
      startRequest(),
      '/signin/email/start',
      emailStart(
        siteverify('passed'),
        store(async () => ({ outcome: 'send_limited' }))
      )
    );
    expect(response).not.toBeNull();
    const record = logged(log, 'uts.signin.outcome');
    expect(record).toMatchObject({
      event: 'uts.signin.outcome',
      method: 'email',
      outcome: 'send_limited',
      cfAsn: 64512,
      cfCountry: 'US',
    });
    expect(record.clientIpHash).toMatch(GEO_KEY_HASH);
    expect(JSON.stringify(record)).not.toContain(IP);
  });
});
