import { UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS, UTS_ENDPOINTS } from '@kilocode/uts-contracts';
import type * as UtsContracts from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { UtsConfig } from '../../src/env';
import { signInEmail } from '../../src/signin/email/delivery';
import { readSignInConfig, recipientAllowed } from '../../src/signin/providers/config';
import { signInInput } from '../secrets-support';

/** The recipient rule, the sender check and the sign-in email text, without any network call. */

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'localhost', origins: ['http://localhost:8800'] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

// A distinct lifetime proves the sign-in email expiry copy derives from the contract constant.
vi.mock('@kilocode/uts-contracts', async importOriginal => {
  const actual = await importOriginal<typeof UtsContracts>();
  return { ...actual, UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS: 900 };
});

const challengeMinutes = UTS_EMAIL_CHALLENGE_LIFETIME_SECONDS / 60;

const vars = {
  UTS_MAILGUN_SENDING_KEY: 'synthetic-key',
  UTS_MAILGUN_DOMAIN: 'mail.example.com',
  UTS_MAIL_FROM: 'security@mail.example.com',
  UTS_TURNSTILE_SITE_KEY: 'site-key',
  UTS_TURNSTILE_SECRET_KEY: 'synthetic-secret',
};

function rule(allowList: string) {
  const mail = readSignInConfig(
    signInInput({ ...vars, UTS_MAIL_ALLOWED_RECIPIENTS: allowList }),
    config
  ).mail;
  if (mail.status !== 'on') throw new Error(`mail settings ${mail.status}`);
  return mail.recipients;
}

describe('recipient rule', () => {
  it('allows exact addresses and whole domains, case-insensitively, and nothing else', () => {
    const allowed = rule(' @Example.com ,tester@example.org');
    for (const address of ['a@example.com', 'A@EXAMPLE.COM', 'tester@example.org']) {
      expect(recipientAllowed(allowed, address)).toBe(true);
    }
    for (const address of ['a@sub.example.com', 'other@example.org', 'a@example.com.evil.test']) {
      expect(recipientAllowed(allowed, address)).toBe(false);
    }
  });

  it.each(['example.com', '@', 'a@b', '@example.com,,', 'a b@example.com'])(
    'refuses the allow-list %j',
    allowList => {
      expect(
        readSignInConfig(signInInput({ ...vars, UTS_MAIL_ALLOWED_RECIPIENTS: allowList }), config)
          .mail
      ).toEqual({ status: 'misconfigured', missing: ['UTS_MAIL_ALLOWED_RECIPIENTS'] });
    }
  );

  it('allows any address in production', () => {
    expect(recipientAllowed({ kind: 'any' }, 'person@gmail.com')).toBe(true);
  });
});

describe('sender', () => {
  it('takes a bare address or a display name on the sending domain', () => {
    for (const from of ['security@mail.example.com', "Kilo O'Brien <hi@mail.example.com>"]) {
      const mail = readSignInConfig(
        signInInput({ ...vars, UTS_MAIL_FROM: from, UTS_MAIL_ALLOWED_RECIPIENTS: '@example.com' }),
        config
      ).mail;
      expect(mail.status).toBe('on');
    }
  });
});

describe('sign-in email', () => {
  const link = 'https://uts.kiloapps.io/signin/email/link#t=T';
  const expiresAt = new Date('2026-11-27T09:05:00Z');

  it('names the link, the code and the expiry', () => {
    expect(signInEmail({ to: 'a@example.com', link, code: '012345', expiresAt }).text).toBe(
      [
        'Open this link to sign in to Kilo:',
        '',
        link,
        '',
        'Or enter this code on the sign-in page: 012345',
        '',
        `The link and the code work for ${challengeMinutes} minutes, until 09:05 UTC.`,
        '',
        'If you did not ask to sign in, ignore this email. Do not forward it to anyone.',
      ].join('\n')
    );
  });

  it('names only the link while codes are stopped, and never the address', () => {
    const { text, html } = signInEmail({ to: 'a@example.com', link, code: null, expiresAt });
    expect(text).toContain(`The link works for ${challengeMinutes} minutes, until 09:05 UTC.`);
    expect(text).not.toContain('code');
    expect(html).toContain(`The link works for ${challengeMinutes} minutes, until 09:05 UTC.`);
    expect(html).not.toContain('code');
    for (const part of [text, html]) expect(part).not.toContain('a@example.com');
  });

  it('carries the link, the code and the expiry in the HTML part, as Web lays them out', () => {
    const { subject, html } = signInEmail({ to: 'a@example.com', link, code: '012345', expiresAt });
    expect(subject).toBe('Sign in to Kilo');
    expect(html).toMatch(/^<!doctype html>/);
    expect(html).toContain(`<a href="${link}" class="kc-btn"`);
    expect(html).toContain(`>${link}</p>`);
    expect(html).toMatch(/class="kc-box kc-strong"[^>]*>012345<\/span>/);
    expect(html).toContain(
      `The link and the code work for ${challengeMinutes} minutes, until 09:05 UTC.`
    );

    expect(html).toContain('prefers-color-scheme: dark');
    expect(html).toContain('2026 Kilo Code, Inc');
    expect(html).not.toMatch(/<script|<img|<link|@import|url\(/i);
  });

  it('escapes the link in the HTML part', () => {
    const hostile = 'https://uts.example/signin/email/link#t="><script>x</script>&a=\'b';
    const { html } = signInEmail({ to: 'a@example.com', link: hostile, code: null, expiresAt });
    expect(html).not.toContain('<script>');
    expect(html).toContain(
      'href="https://uts.example/signin/email/link#t=&quot;&gt;&lt;script&gt;x&lt;/script&gt;&amp;a=&#039;b"'
    );
  });
});
