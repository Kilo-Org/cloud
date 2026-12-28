import { createExecutionContext } from 'cloudflare:test';
import { UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS } from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityStoreError } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import { handleRequest } from '../../src/http';
import { emailSignIn, noticeEmailTransport } from '../../src/signin/email/delivery';
import { issueMailboxRecovery } from '../../src/signin/email/recovery';
import { handleEmailRequest } from '../../src/signin/email/routes';
import { type SignInMethods, signInChoices } from '../../src/signin/flows';
import { readSignInConfig } from '../../src/signin/providers/config';
import { type FlatSettings, envSettings, signInInput } from '../secrets-support';
import type { ProviderSignInStore } from '../../src/signin/providers/store';
import { config, env } from './test-env';
import { noticeStep } from '../../src/scheduled';
import type { NoticeStore, NoticesAccess } from '../../src/notices/store';

/**
 * The email sign-in through the deployed sender: Cloudflare Turnstile's siteverify and Mailgun's
 * messages API as stand-ins that record each call and answer as told, the recipient rule of a
 * non-production environment, and the routes being off unless every mail setting is set.
 */

// A distinct lifetime proves email routes, recovery bindings and message copy derive from the
// contract constant.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return { ...actual, UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS: 900 };
});

const ISSUER = config.endpoints.issuer;
const EMAIL_LIFETIME_MS = UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS * 1000;
const EMAIL_LIFETIME_MINUTES = UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS / 60;
const MAILGUN_KEY = 'synthetic-mailgun-sending-key';
const TURNSTILE_SECRET = 'synthetic-turnstile-secret';
const TOKEN = 'synthetic-turnstile-token';

const MAIL_ENV = {
  SIGNIN_EMAIL_HASH_KEY: 'A'.repeat(43),
  UTS_MAILGUN_SENDING_KEY: MAILGUN_KEY,
  UTS_MAILGUN_DOMAIN: 'mail.example.com',
  UTS_MAIL_FROM: 'Kilo <security@mail.example.com>',
  UTS_TURNSTILE_SITE_KEY: '1x00000000000000000000AA',
  UTS_TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
  UTS_MAIL_ALLOWED_RECIPIENTS: '@example.com, tester@example.org',
} satisfies FlatSettings;

const SITEVERIFY = 'https://challenges.cloudflare.com/turnstile/v0/siteverify';
const MESSAGES = 'https://api.mailgun.net/v3/mail.example.com/messages';

type StandInCall = { url: string; init: RequestInit | undefined };
type Answers = { siteverify: () => Response; mailgun: () => Response };

const passed = () =>
  Response.json({ success: true, hostname: 'localhost', action: 'email-sign-in' });
const accepted = () => Response.json({ id: '<id@mail.example.com>', message: 'Queued' });

/** Turnstile and Mailgun stand-ins behind one `fetch`; any other URL fails the test. */
function standIns(answers: Partial<Answers> = {}) {
  const calls: StandInCall[] = [];
  const fetcher: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push({ url, init });
    if (url === SITEVERIFY) return (answers.siteverify ?? passed)();
    if (url === MESSAGES) return (answers.mailgun ?? accepted)();
    throw new Error(`unexpected fetch ${url}`);
  };
  return { calls, fetcher };
}

function storeRecording(withCode = true) {
  const calls: string[] = [];
  const unexpected = async () => {
    throw new Error('unexpected store call');
  };
  const store: ProviderSignInStore = {
    startFlow: unexpected,
    settleEmailStart: async ({ delivered }) => {
      calls.push(`settleEmailStart:${delivered}`);
    },
    readFlow: unexpected,
    reserveExchangeAttempt: unexpected,
    consumeFlow: unexpected,
    localSignInOwner: unexpected,
    finishResolvedEmail: unexpected,
    completeFlow: unexpected,
    readEmailLink: unexpected,
    completeEmailLink: unexpected,
    readRecoveryDeadline: unexpected,
    beginSignUp: unexpected,
    readSignUp: unexpected,
    consumeSignUp: unexpected,
    completeSignUp: unexpected,
    startEmail: async () => {
      calls.push('startEmail');
      return {
        outcome: 'stored',
        id: '11111111-1111-4111-8111-111111111111',
        withCode,
        expiresAt: new Date('2026-11-27T12:10:00Z'),
      };
    },
    verifyEmailCode: async () => {
      calls.push('verifyEmailCode');
      return { outcome: 'network_limited' };
    },
  };
  return { calls, store };
}

function methods(
  fetcher: typeof fetch,
  store: ProviderSignInStore,
  vars: FlatSettings = MAIL_ENV,
  utsConfig: UtsConfig = config,
  background?: (work: Promise<unknown>) => void
): SignInMethods {
  const settings = readSignInConfig(signInInput(vars), utsConfig);
  return {
    config: utsConfig,
    settings,
    store: work => work(store),
    email: emailSignIn(settings, ISSUER, null, fetcher),
    ...(background === undefined ? {} : { background }),
  };
}

let clientCounter = 0;
/** A form post from the issuer's page, each from its own client address (the start limiter). */
function start(fields: Record<string, string>, path = '/signin/email/start') {
  clientCounter += 1;
  return new Request(`${ISSUER}${path}`, {
    method: 'POST',
    headers: {
      Origin: ISSUER,
      'Content-Type': 'application/x-www-form-urlencoded',
      'CF-Connecting-IP': `198.51.100.${clientCounter}`,
    },
    body: new URLSearchParams(fields),
  });
}

function formOf(call: StandInCall | undefined): FormData {
  const body = call?.init?.body;
  if (!(body instanceof FormData)) throw new Error('the Mailgun call carries no form');
  return body;
}

function textField(form: FormData, name: string): string {
  const value = form.get(name);
  if (typeof value !== 'string') throw new Error(`the Mailgun form has no text ${name} field`);
  return value;
}

afterEach(() => vi.restoreAllMocks());

describe('email start with Turnstile and Mailgun', () => {
  it.each([
    { mailStatus: 200, pageStatus: 200 },
    { mailStatus: 429, pageStatus: 503 },
    { mailStatus: 400, pageStatus: 502 },
  ])(
    'keeps recovery bound through Turnstile and mail delivery ($mailStatus)',
    async ({ mailStatus, pageStatus }) => {
      const { calls, fetcher } = standIns({
        siteverify: vi
          .fn()
          .mockReturnValueOnce(Response.json({ success: false }))
          .mockImplementation(passed),
        mailgun: () =>
          mailStatus === 200 ? accepted() : new Response('no', { status: mailStatus }),
      });
      const { calls: stored, store } = storeRecording();
      const settings = {
        ...methods(fetcher, store),
        resolve: async () => ({ outcome: 'retry' as const }),
      };
      if (settings.email.status !== 'on') throw new Error('test email must be on');
      const observedAt = new Date(Date.now() - 179_000).toISOString();
      const returnTo = '/signin/done';
      const recovery = await issueMailboxRecovery(settings.email.hashKey, {
        accountId: 'original-account',
        provider: 'linkedin',
        subject: 'original-subject',
        stateHash: new Uint8Array(32).fill(1),
        binderHash: new Uint8Array(32).fill(2),
        observedAt,
        returnTo,
      });
      if (!recovery) throw new Error('fixture must seal');
      const deadline = new Date(Date.parse(observedAt) + EMAIL_LIFETIME_MS);
      const startEmail = vi.spyOn(store, 'startEmail').mockImplementation(async input => {
        if (!input.recovery) throw new Error('recovery cannot start as ordinary email');
        return {
          outcome: 'stored',
          id: '11111111-1111-4111-8111-111111111111',
          withCode: true,
          expiresAt: input.recovery.expiresAt,
        };
      });
      const path = '/signin/email/recovery/start';
      const fields = {
        email: 'person@example.com',
        return_to: returnTo,
        'cf-turnstile-response': TOKEN,
      };
      const cookie = recovery.cookie.split(';')[0];
      const ordinary = start({ ...fields, mailbox_recovery: recovery.selector });
      ordinary.headers.set('Cookie', cookie);
      expect((await handleEmailRequest(ordinary, '/signin/email/start', settings))?.status).toBe(
        400
      );
      expect((await handleEmailRequest(start(fields, path), path, settings))?.status).toBe(400);
      expect(calls).toEqual([]);
      expect(startEmail).not.toHaveBeenCalled();
      for (const token of ['', TOKEN, TOKEN]) {
        const request = start(
          {
            ...fields,
            mailbox_recovery: recovery.selector,
            'cf-turnstile-response': token,
          },
          path
        );
        request.headers.set('Cookie', cookie);
        const response = await handleEmailRequest(request, path, settings);
        const html = await response?.text();
        if (calls.length < 2) {
          expect(html).toContain(`action="${path}" id="email-check-form"`);
          expect(html).toContain(`name="mailbox_recovery" value="${recovery.selector}"`);
          expect(startEmail).not.toHaveBeenCalled();
        } else {
          expect(response?.status).toBe(pageStatus);
          expect(response?.headers.get('Set-Cookie')).toContain(
            `__Host-uts_recovery_${recovery.selector}=; Path=/; Max-Age=0`
          );
          if (pageStatus === 200) {
            expect(html).toContain('action="/signin/email/recovery/code" id="email-code-form"');
            expect(html).toContain(
              `in this browser until ${deadline.toISOString().slice(11, 19)} UTC`
            );
          } else {
            expect(html).toContain('Start again with your original sign-in provider.');
            expect(html).not.toContain('Try again in a moment');
            expect(response?.headers.get('Retry-After')).toBe(pageStatus === 503 ? '2' : null);
            expect(response?.headers.get('Set-Cookie')).not.toContain('__Host-uts_email_');
          }
        }
        expect(html).not.toMatch(/original-account|original-subject/);
      }
      expect(startEmail).toHaveBeenCalledTimes(1);
      expect(stored).toEqual([`settleEmailStart:${pageStatus === 200}`]);
      const message = formOf(calls[2]);
      for (const mime of ['text', 'html']) {
        const content = textField(message, mime);
        expect(content).toContain(
          `only in the browser where you started, until ${deadline.toISOString().slice(11, 19)} UTC`
        );
        expect(content).not.toMatch(
          new RegExp(`original-account|original-subject|${EMAIL_LIFETIME_MINUTES} minutes`)
        );
        expect(content).not.toContain(recovery.selector);
      }
    }
  );

  it('checks the token once, stores the email, then sends one text and HTML message', async () => {
    const { calls, fetcher } = standIns();
    const { calls: stored, store } = storeRecording();
    const response = await handleEmailRequest(
      start({ email: 'Person@Example.com', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, store)
    );
    expect(response?.status).toBe(200);
    expect(stored).toEqual(['startEmail', 'settleEmailStart:true']);
    expect(calls.map(call => call.url)).toEqual([SITEVERIFY, MESSAGES]);

    const verify = calls[0].init?.body;
    if (!(verify instanceof URLSearchParams)) throw new Error('siteverify takes a form');
    expect(Object.fromEntries(verify)).toEqual({
      secret: TURNSTILE_SECRET,
      response: TOKEN,
      remoteip: `198.51.100.${clientCounter}`,
    });

    const message = formOf(calls[1]);
    expect(new Headers(calls[1].init?.headers).get('Authorization')).toBe(
      `Basic ${btoa(`api:${MAILGUN_KEY}`)}`
    );
    expect(message.get('from')).toBe('Kilo <security@mail.example.com>');
    expect(message.getAll('to')).toEqual(['person@example.com']);
    expect(message.get('subject')).toBe('Sign in to Kilo');
    expect(message.get('o:tracking')).toBe('no');
    const text = textField(message, 'text');
    expect(text).toMatch(new RegExp(`${ISSUER}/signin/email/link#t=[A-Za-z0-9_-]{43}\\n`));
    expect(text).not.toContain('?token=');
    expect(text).toMatch(/enter this code on the sign-in page: \d{6}\n/);
    expect(text).toContain('until 12:10 UTC');
    // The HTML part carries the same link (as the button and as text) and the same code.
    const html = textField(message, 'html');
    const link = /signin\/email\/link#t=[A-Za-z0-9_-]{43}/.exec(text)?.[0];
    expect(link).toBeDefined();
    expect(html.split(`${ISSUER}/${link}`)).toHaveLength(3);
    expect(html).toContain(`>${/sign-in page: (\d{6})/.exec(text)?.[1]}</span>`);
    expect(html).toContain('until 12:10 UTC');
  });

  it('returns the response before settlement finishes, tracks it, and catches settlement errors', async () => {
    const { fetcher } = standIns();
    const { store } = storeRecording();
    let settleStarted!: () => void;
    const started = new Promise<void>(resolve => {
      settleStarted = resolve;
    });
    let finishSettle!: (error?: Error) => void;
    const settlement = new Promise<void>((resolve, reject) => {
      finishSettle = error => (error ? reject(error) : resolve());
    });
    vi.spyOn(store, 'settleEmailStart').mockImplementation(async () => {
      settleStarted();
      await settlement;
    });
    const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const tracked: Promise<unknown>[] = [];
    const pending = handleEmailRequest(
      start({ email: 'person@example.com', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, store, MAIL_ENV, config, work => {
        tracked.push(work);
      })
    );
    let responded = false;
    const response = pending.then(value => {
      responded = true;
      return value;
    });
    try {
      await started;
      for (let index = 0; index < 50; index++) await Promise.resolve();
      expect(responded).toBe(true);
      expect(tracked).toHaveLength(1);
    } finally {
      finishSettle(new Error('settlement failed'));
    }
    expect((await response)?.status).toBe(200);
    await tracked[0];
    const logs = errorSpy.mock.calls.map(([line]) => String(line));
    expect(logs.map(line => JSON.parse(line))).toContainEqual({
      event: 'uts.signin.mail_settle_failed',
      error: 'Error',
    });
    expect(logs.join('\n')).not.toContain('settlement failed');
  });

  it('attributes identity store and non-Error settlement rejections without leaking values', async () => {
    const failures = [
      {
        rejection: new IdentityStoreError('retryable', {
          sqlState: '40001',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        }),
        expected: {
          event: 'uts.signin.mail_settle_failed',
          error: 'IdentityStoreError',
          failure: 'retryable',
          sqlState: '40001',
        },
        forbidden: 'identity store retryable failure (40001)',
      },
      {
        rejection: 'synthetic-secret-rejection',
        expected: { event: 'uts.signin.mail_settle_failed', error: 'unknown' },
        forbidden: 'synthetic-secret-rejection',
      },
    ];
    for (const { rejection, expected, forbidden } of failures) {
      const { fetcher } = standIns();
      const { store } = storeRecording();
      vi.spyOn(store, 'settleEmailStart').mockRejectedValue(rejection);
      const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});
      const tracked: Promise<unknown>[] = [];
      const response = await handleEmailRequest(
        start({ email: 'person@example.com', 'cf-turnstile-response': TOKEN }),
        '/signin/email/start',
        methods(fetcher, store, MAIL_ENV, config, work => {
          tracked.push(work);
        })
      );
      expect(response?.status).toBe(200);
      await tracked[0];
      const logs = errorSpy.mock.calls.map(([line]) => String(line));
      expect(logs.map(line => JSON.parse(line))).toContainEqual(expected);
      expect(logs.join('\n')).not.toContain(forbidden);
      errorSpy.mockRestore();
    }
  });

  it('sends the link alone while codes are stopped', async () => {
    const { calls, fetcher } = standIns();
    await handleEmailRequest(
      start({ email: 'a@example.com', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, storeRecording(false).store)
    );
    const text = textField(formOf(calls[1]), 'text');
    expect(text).not.toContain('code');
    expect(text).toContain(`The link works for ${EMAIL_LIFETIME_MINUTES} minutes`);
  });

  it('answers a form without a token with the check step, and stores, sends and counts nothing', async () => {
    const { calls, fetcher } = standIns();
    const { calls: stored, store } = storeRecording();
    const signIn = methods(fetcher, store);
    // One client address: 11 posts without a token pass the email window's 10 writes.
    const post = (fields: Record<string, string>) =>
      new Request(`${ISSUER}/signin/email/start`, {
        method: 'POST',
        headers: {
          Origin: ISSUER,
          'Content-Type': 'application/x-www-form-urlencoded',
          'CF-Connecting-IP': '198.51.100.250',
        },
        body: new URLSearchParams(fields),
      });
    for (let attempt = 0; attempt < 11; attempt++) {
      const response = await handleEmailRequest(
        post({ email: 'a@example.com', return_to: '/device', device_code: 'BCDF-GHJK' }),
        '/signin/email/start',
        signIn
      );
      expect(response?.status).toBe(200);
      const html = (await response?.text()) ?? '';
      const form =
        /<form method="post" action="\/signin\/email\/start" id="email-check-form" data-turnstile="required">[\s\S]*?<\/form>/.exec(
          html
        )?.[0] ?? '';
      expect(form).toContain('<input type="hidden" name="return_to" value="/device">');
      expect(form).toContain('<input type="hidden" name="route" value="email">');
      expect(form).toContain('<input type="hidden" name="email" value="a@example.com">');
      expect(form).toContain('<input type="hidden" name="device_code" value="BCDF-GHJK">');
      expect(form).toContain('data-sitekey="1x00000000000000000000AA"');
      expect(form).not.toContain('data-appearance');
      expect(html).not.toContain('did not pass');
    }
    expect(stored).toEqual([]);
    expect(calls).toEqual([]);
    const sent = await handleEmailRequest(
      post({ email: 'a@example.com', route: 'email', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      signIn
    );
    expect(sent?.status).toBe(200);
    expect(stored).toEqual(['startEmail', 'settleEmailStart:true']);
  });

  it.each([
    [
      'a token Cloudflare refuses',
      () => Response.json({ success: false, 'error-codes': ['invalid-input-response'] }),
    ],
    [
      'a token of another form',
      () => Response.json({ success: true, hostname: 'localhost', action: 'other-form' }),
    ],
    [
      'a token of another site',
      () => Response.json({ success: true, hostname: 'evil.example', action: 'email-sign-in' }),
    ],
  ])(
    'answers %s with the check step again, 400, before anything is stored or sent',
    async (_case, answer) => {
      const { calls, fetcher } = standIns({ siteverify: answer });
      const { calls: stored, store } = storeRecording();
      const response = await handleEmailRequest(
        start({ email: 'a@example.com', 'cf-turnstile-response': TOKEN }),
        '/signin/email/start',
        methods(fetcher, store)
      );
      expect(response?.status).toBe(400);
      const html = (await response?.text()) ?? '';
      expect(html).toContain(
        '<p class="notice notice-error" role="alert">The check that you are a person did not pass. Try again.</p>'
      );
      expect(html).toContain('id="email-check-form"');
      expect(stored).toEqual([]);
      expect(calls.map(call => call.url)).toEqual([SITEVERIFY]);
    }
  );

  it('starts SSO for an SSO-domain address without a token, and gives any other the check step', async () => {
    const { calls, fetcher } = standIns();
    const { calls: stored, store } = storeRecording();
    const signIn = methods(
      fetcher,
      {
        ...store,
        startFlow: async () => ({ outcome: 'started', workosConnectionId: 'conn_1' }),
      },
      { ...MAIL_ENV, SIGNIN_WORKOS_CLIENT_ID: 'client_workos', SIGNIN_WORKOS_API_KEY: 'sk_test' }
    );
    signIn.ssoDispatchOf = async domain => (domain === 'corp.example' ? 'sso' : 'none');
    const sso = await handleEmailRequest(
      start({ email: 'person@corp.example' }),
      '/signin/email/start',
      signIn
    );
    expect(sso?.status).toBe(200);
    expect(await sso?.text()).toContain('https://api.workos.com/sso/authorize');
    const email = await handleEmailRequest(
      start({ email: 'person@example.com' }),
      '/signin/email/start',
      signIn
    );
    expect(email?.status).toBe(200);
    expect(await email?.text()).toContain('id="email-check-form"');
    expect(stored).toEqual([]);
    expect(calls).toEqual([]);
  });

  it('returns 503 without sending a code when SSO is on but domain dispatch is unavailable', async () => {
    const { calls, fetcher } = standIns();
    const { calls: stored, store } = storeRecording();
    const signIn = methods(fetcher, store, {
      ...MAIL_ENV,
      SIGNIN_WORKOS_CLIENT_ID: 'client_workos',
      SIGNIN_WORKOS_API_KEY: 'sk_test',
    });
    const response = await handleEmailRequest(
      start({ email: 'person@example.com', 'cf-turnstile-response': TOKEN, return_to: '/device' }),
      '/signin/email/start',
      signIn
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('2');
    const html = await response?.text();
    expect(html).toContain('Sign-in is not available right now. Try again in a moment.');
    expect(html).toContain('href="/device" class="back-link"');
    expect(stored).toEqual([]);
    expect(calls).toEqual([]);
  });

  it.each([
    ['a 5xx', () => new Response('busy', { status: 503 })],
    ['internal-error', () => Response.json({ success: false, 'error-codes': ['internal-error'] })],
    ['an answer that is not JSON', () => new Response('<html>')],
    [
      'an oversized answer',
      () =>
        new Response(
          JSON.stringify({
            success: true,
            hostname: 'localhost',
            action: 'email-sign-in',
            pad: 'x'.repeat(20_000),
          })
        ),
    ],
  ])('answers 503 with Retry-After when siteverify gives %s', async (_case, siteverify) => {
    const { calls, fetcher } = standIns({ siteverify });
    const { calls: stored, store } = storeRecording();
    const response = await handleEmailRequest(
      start({ email: 'a@example.com', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, store)
    );
    expect(response?.status).toBe(503);
    expect(response?.headers.get('Retry-After')).toBe('2');
    expect(stored).toEqual([]);
    expect(calls.map(call => call.url)).toEqual([SITEVERIFY]);
  });

  it('answers 503 when siteverify cannot be reached', async () => {
    const fetcher: typeof fetch = async () => {
      throw new TypeError('network down');
    };
    const response = await handleEmailRequest(
      start({ email: 'a@example.com', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, storeRecording().store)
    );
    expect(response?.status).toBe(503);
  });

  it('answers 500 and logs names only when Cloudflare refuses the secret', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { fetcher } = standIns({
      siteverify: () => Response.json({ success: false, 'error-codes': ['invalid-input-secret'] }),
    });
    const response = await handleEmailRequest(
      start({ email: 'a@example.com', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, storeRecording().store)
    );
    expect(response?.status).toBe(500);
    const logged = errors.mock.calls.flat().join('\n');
    expect(logged).toContain('UTS_TURNSTILE_SECRET_KEY');
    expect(logged).toContain('invalid-input-secret');
    for (const value of [TURNSTILE_SECRET, TOKEN, MAILGUN_KEY]) {
      expect(logged).not.toContain(value);
    }
  });

  it('answers 503 when Mailgun fails retryably and 502 when it refuses, after the store', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    for (const [status, page] of [
      [429, 503],
      [500, 503],
      [400, 502],
      [401, 502],
    ] as const) {
      const { calls, fetcher } = standIns({
        mailgun: () => new Response('no', { status }),
      });
      const { calls: stored, store } = storeRecording();
      const response = await handleEmailRequest(
        start({ email: 'a@example.com', 'cf-turnstile-response': TOKEN }),
        '/signin/email/start',
        methods(fetcher, store)
      );
      expect(response?.status).toBe(page);
      expect(stored).toEqual(['startEmail', 'settleEmailStart:false']);
      expect(calls.map(call => call.url)).toEqual([SITEVERIFY, MESSAGES]);
      const line = errors.mock.calls
        .map(call => String(call[0]))
        .find(value => value.includes('"event":"uts.signin.mail_failed"'));
      expect(line).toBeDefined();
      expect(JSON.parse(line ?? '{}')).toEqual({
        event: 'uts.signin.mail_failed',
        result: status === 429 || status >= 500 ? 'retryable' : 'failed',
        reason: `http_${status}`,
      });
      expect(line).not.toContain('a@example.com');
      expect(line).not.toContain(MAILGUN_KEY);
      errors.mockClear();
    }
  });
});

describe('recipient rule', () => {
  it('refuses an address outside the allow-list after the Turnstile check, without a row or a message', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { calls, fetcher } = standIns();
    const { calls: stored, store } = storeRecording();
    for (const email of ['person@gmail.com', 'other@example.org', 'a@sub.example.com']) {
      const response = await handleEmailRequest(
        start({ email, 'cf-turnstile-response': TOKEN }),
        '/signin/email/start',
        methods(fetcher, store)
      );
      expect(response?.status).toBe(403);
      expect(await response?.text()).toContain('only to test addresses');
    }
    expect(calls.map(call => call.url)).toEqual([SITEVERIFY, SITEVERIFY, SITEVERIFY]);
    expect(stored).toEqual([]);
    const logged = errors.mock.calls.flat().join('\n');
    expect(logged).toContain('uts.signin.mail_recipient_refused');
    expect(logged).not.toContain('gmail.com');
  });

  it('tells nobody without a passing Turnstile token whether an address is allowed', async () => {
    const { fetcher } = standIns({
      siteverify: () =>
        Response.json({ success: false, 'error-codes': ['invalid-input-response'] }),
    });
    const statuses = [];
    for (const email of ['person@gmail.com', 'someone@example.com']) {
      const response = await handleEmailRequest(
        start({ email, 'cf-turnstile-response': TOKEN }),
        '/signin/email/start',
        methods(fetcher, storeRecording().store)
      );
      statuses.push(response?.status);
    }
    expect(statuses).toEqual([400, 400]);
  });

  it('sends to an allowed domain and to an allowed address', async () => {
    for (const email of ['someone@example.com', 'Tester@Example.org']) {
      const { calls, fetcher } = standIns();
      const response = await handleEmailRequest(
        start({ email, 'cf-turnstile-response': TOKEN }),
        '/signin/email/start',
        methods(fetcher, storeRecording().store)
      );
      expect(response?.status).toBe(200);
      expect(formOf(calls[1]).getAll('to')).toEqual([email.toLowerCase()]);
    }
  });

  it.each([
    'x <someone@example.com>',
    'someone@example.com, other@example.com',
    'a,b@example.com',
    '"a b"@example.com',
    'someone@example.com;other@example.com',
    '(comment)someone@example.com',
    'someone@example..com',
    'someone@-example.com',
  ])('refuses the address %j before any call, row or message', async email => {
    const { calls, fetcher } = standIns();
    const { calls: stored, store } = storeRecording();
    const response = await handleEmailRequest(
      start({ email, 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, store)
    );
    expect(response?.status).toBe(400);
    expect(await response?.text()).toContain('Enter a valid email address');
    expect(calls).toEqual([]);
    expect(stored).toEqual([]);
  });

  it('makes Mailgun drop each recipient that is not a plain address, as a second layer', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { calls, fetcher } = standIns();
    const { UTS_MAIL_ALLOWED_RECIPIENTS: _allowList, ...productionVars } = MAIL_ENV;
    const mail = readSignInConfig(signInInput(productionVars), {
      ...config,
      environment: 'production',
    }).mail;
    const transport = noticeEmailTransport(mail, fetcher);
    if (transport === null) throw new Error('mail settings are on');
    const notice = {
      subject: 'New sign-in',
      text: 'A new sign-in to your account.',
      html: '<p>A new sign-in to your account.</p>',
    };
    // Nothing valid left: no call.
    expect(await transport({ ...notice, to: ['x <victim@example.net>'] })).toBe('no_target');
    expect(calls).toEqual([]);
    // One valid, one not: the valid one goes out alone, in its own letter case.
    expect(await transport({ ...notice, to: ['Owner@Example.com', 'a,b@example.net'] })).toBe(
      'sent'
    );
    expect(calls).toHaveLength(1);
    const form = formOf(calls[0]);
    expect(form.getAll('to')).toEqual(['Owner@Example.com']);
    expect(JSON.parse(textField(form, 'recipient-variables'))).toEqual({
      'Owner@Example.com': {},
    });
    const logged = errors.mock.calls.flat().join('\n');
    expect(logged).toContain('"dropped":1');
    expect(logged).not.toContain('victim@example.net');
    expect(logged).not.toContain('a,b@example.net');
  });

  it('lets the notice email go only to allowed addresses, and to none answers no_target', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { calls, fetcher } = standIns();
    const mail = readSignInConfig(signInInput(MAIL_ENV), config).mail;
    const transport = noticeEmailTransport(mail, fetcher);
    if (transport === null) throw new Error('mail settings are on');
    const notice = {
      subject: 'New sign-in',
      text: 'A new sign-in to your account.',
      html: '<p>A new sign-in to your account.</p>',
    };
    expect(await transport({ ...notice, to: ['owner@example.com', 'old@gmail.com'] })).toBe('sent');
    expect(formOf(calls[0]).getAll('to')).toEqual(['owner@example.com']);
    expect(await transport({ ...notice, to: ['old@gmail.com'] })).toBe('no_target');
    expect(calls).toHaveLength(1);
  });

  it('sends to any address in production, where an allow-list is a deploy error', async () => {
    const production: UtsConfig = { ...config, environment: 'production' };
    const { UTS_MAIL_ALLOWED_RECIPIENTS: _allowList, ...productionVars } = MAIL_ENV;
    expect(readSignInConfig(signInInput(productionVars), production).mail).toMatchObject({
      status: 'on',
      recipients: { kind: 'any' },
    });
    expect(readSignInConfig(signInInput(MAIL_ENV), production).mail).toEqual({
      status: 'misconfigured',
      missing: ['UTS_MAIL_ALLOWED_RECIPIENTS'],
    });
    const { calls, fetcher } = standIns();
    const response = await handleEmailRequest(
      start({ email: 'person@gmail.com', 'cf-turnstile-response': TOKEN }),
      '/signin/email/start',
      methods(fetcher, storeRecording().store, productionVars, production)
    );
    expect(response?.status).toBe(200);
    expect(formOf(calls[1]).getAll('to')).toEqual(['person@gmail.com']);
  });
});

describe('notice step of the cron', () => {
  function noticeStore() {
    const calls: string[] = [];
    const unexpected = async () => {
      throw new Error('unexpected notice store call');
    };
    const store: NoticeStore = {
      claimNotice: unexpected,
      claimCredentialNotice: unexpected,
      finishNotice: unexpected,
      claimDueNotices: async () => {
        calls.push('claimDueNotices');
        return [];
      },
      maintainNoticeRows: async () => {
        calls.push('maintainNoticeRows');
        return [];
      },
    };
    const notices: NoticesAccess = work => work(store);
    return { calls, notices };
  }

  it('claims nothing while the mail settings are misconfigured, so email stays unsettled', async () => {
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { UTS_MAILGUN_SENDING_KEY: _key, ...vars } = MAIL_ENV;
    const mail = readSignInConfig(signInInput(vars), config).mail;
    expect(mail.status).toBe('misconfigured');
    const { calls, notices } = noticeStore();
    const { calls: sent, fetcher } = standIns();
    await noticeStep(mail, notices, fetcher);
    // No claim, so no round can settle a due notice's email as not_configured; retention runs.
    expect(calls).toEqual(['maintainNoticeRows']);
    expect(sent).toEqual([]);
    expect(errors.mock.calls.flat().join('\n')).toContain('UTS_MAILGUN_SENDING_KEY');
  });

  it('claims nothing while STS gives no bundle, so email stays unsettled', async () => {
    const { calls, notices } = noticeStore();
    const { calls: sent, fetcher } = standIns();
    await noticeStep({ status: 'unavailable' }, notices, fetcher);
    expect(calls).toEqual(['maintainNoticeRows']);
    expect(sent).toEqual([]);
  });

  it('runs the sweep when mail is off or on', async () => {
    for (const vars of [{}, MAIL_ENV]) {
      const { calls, notices } = noticeStore();
      await noticeStep(
        readSignInConfig(signInInput(vars), config).mail,
        notices,
        standIns().fetcher
      );
      expect(calls).toEqual(['claimDueNotices', 'maintainNoticeRows']);
    }
  });
});

describe('wrong codes per network', () => {
  it('answers 429 and points to the link when the network is at its limit', async () => {
    const { calls, store } = storeRecording();
    const response = await handleEmailRequest(
      new Request(`${ISSUER}/signin/email/code`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'email=a%40example.com&code=123456',
      }),
      '/signin/email/code',
      methods(standIns().fetcher, store)
    );
    expect(response?.status).toBe(429);
    expect(await response?.text()).toContain('Use the link in the email');
    expect(calls).toEqual(['verifyEmailCode']);
  });
});

describe('switching the email sign-in on', () => {
  const required = [
    'UTS_MAILGUN_SENDING_KEY',
    'UTS_MAILGUN_DOMAIN',
    'UTS_MAIL_FROM',
    'UTS_TURNSTILE_SITE_KEY',
    'UTS_TURNSTILE_SECRET_KEY',
  ] as const;

  function post(vars: FlatSettings) {
    return handleRequest(
      new Request(`${ISSUER}/signin/email/start`, {
        method: 'POST',
        headers: { Origin: ISSUER, 'Content-Type': 'application/x-www-form-urlencoded' },
        body: 'email=a%40example.com',
      }),
      { ...env, ...envSettings(vars) },
      createExecutionContext()
    );
  }

  it('offers it, with the widget, only when every mail setting is set', () => {
    const { fetcher } = standIns();
    const { store } = storeRecording();
    const page = new Request(`${ISSUER}/signin/done`);
    expect(signInChoices(methods(fetcher, store), page, '/signin/done').email).toEqual({
      turnstileSiteKey: '1x00000000000000000000AA',
    });
    for (const name of required) {
      const { [name]: _dropped, ...vars } = MAIL_ENV;
      expect(signInChoices(methods(fetcher, store, vars), page, '/signin/done').email).toBeNull();
    }
  });

  it('serves no route without any mail setting, even with the hash key', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const response = await post({ SIGNIN_EMAIL_HASH_KEY: MAIL_ENV.SIGNIN_EMAIL_HASH_KEY });
    expect(response.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it('stays off with the secrets alone, so they can be set before the vars deploy', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const response = await post({
      SIGNIN_EMAIL_HASH_KEY: MAIL_ENV.SIGNIN_EMAIL_HASH_KEY,
      UTS_MAILGUN_SENDING_KEY: MAILGUN_KEY,
      UTS_TURNSTILE_SECRET_KEY: TURNSTILE_SECRET,
    });
    expect(response.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each(required)('answers 500 without %s, sends nothing and logs the name only', async name => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch');
    const errors = vi.spyOn(console, 'error').mockImplementation(() => undefined);
    const { [name]: _dropped, ...vars } = MAIL_ENV;
    const response = await post(vars);
    expect(response.status).toBe(500);
    expect(fetchSpy).not.toHaveBeenCalled();
    const logged = errors.mock.calls.flat().join('\n');
    expect(logged).toContain(name);
    for (const value of [MAILGUN_KEY, TURNSTILE_SECRET]) expect(logged).not.toContain(value);
  });

  it.each([
    ['no allow-list outside production', { UTS_MAIL_ALLOWED_RECIPIENTS: undefined }],
    ['a bad allow-list entry', { UTS_MAIL_ALLOWED_RECIPIENTS: 'example.com' }],
    ['a sender off the sending domain', { UTS_MAIL_FROM: 'Kilo <security@other.example>' }],
    [
      'a sender with a line break',
      { UTS_MAIL_FROM: 'Kilo\r\nBcc: x@example.com <a@mail.example.com>' },
    ],
    ['a site key that is not a key', { UTS_TURNSTILE_SITE_KEY: 'key" onload="x' }],
    ['a domain that is not a domain', { UTS_MAILGUN_DOMAIN: 'mail.example.com/x' }],
  ])('treats %s as a deploy error', (_case, change) => {
    expect(readSignInConfig(signInInput({ ...MAIL_ENV, ...change }), config).mail.status).toBe(
      'misconfigured'
    );
  });

  it('needs the hash key once the mail settings are on', () => {
    const { SIGNIN_EMAIL_HASH_KEY: _key, ...vars } = MAIL_ENV;
    const settings = readSignInConfig(signInInput(vars), config);
    expect(emailSignIn(settings, ISSUER, null, standIns().fetcher)).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_EMAIL_HASH_KEY'],
    });
  });

  it('uses Mailgun and Turnstile in the development entry too once the mail settings are set', () => {
    const settings = readSignInConfig(signInInput(MAIL_ENV), config);
    const recording = async () => 'sent' as const;
    expect(emailSignIn(settings, ISSUER, recording, standIns().fetcher)).toMatchObject({
      status: 'on',
      delivery: { kind: 'mailgun' },
    });
    const keyOnly = readSignInConfig(
      signInInput({ SIGNIN_EMAIL_HASH_KEY: 'A'.repeat(43) }),
      config
    );
    expect(emailSignIn(keyOnly, ISSUER, recording, standIns().fetcher)).toMatchObject({
      status: 'on',
      delivery: { kind: 'recording' },
    });
    expect(emailSignIn(keyOnly, ISSUER, null, standIns().fetcher)).toEqual({ status: 'off' });
    // A bad hash key is a deploy error only where a sender is wired.
    const badKey = readSignInConfig(signInInput({ SIGNIN_EMAIL_HASH_KEY: 'not-a-key' }), config);
    expect(emailSignIn(badKey, ISSUER, null, standIns().fetcher)).toEqual({ status: 'off' });
    expect(emailSignIn(badKey, ISSUER, recording, standIns().fetcher)).toEqual({
      status: 'misconfigured',
      missing: ['SIGNIN_EMAIL_HASH_KEY'],
    });
  });

  it('takes local Mailgun and Turnstile stand-ins only from the development endpoints', () => {
    const endpoints = JSON.stringify({
      mail: { mailgun: 'http://127.0.0.1:9503', turnstile: 'http://127.0.0.1:9503/siteverify' },
    });
    const mail = readSignInConfig(
      signInInput({ ...MAIL_ENV, SIGNIN_DEV_ENDPOINTS: endpoints }),
      config
    ).mail;
    expect(mail).toMatchObject({
      status: 'on',
      mailgun: { baseUrl: 'http://127.0.0.1:9503' },
      turnstile: { verifyUrl: 'http://127.0.0.1:9503/siteverify' },
    });
    const production: UtsConfig = { ...config, environment: 'production' };
    expect(
      readSignInConfig(signInInput({ ...MAIL_ENV, SIGNIN_DEV_ENDPOINTS: endpoints }), production)
        .mail
    ).toEqual({ status: 'misconfigured', missing: ['SIGNIN_DEV_ENDPOINTS'] });
  });
});
