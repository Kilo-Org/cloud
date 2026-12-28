import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  UTS_ANACONDA_ISSUER,
  UTS_ANTHROPIC_ISSUER,
  UTS_APPLE_ISSUER,
  UTS_DISCORD_ISSUER,
  UTS_GITHUB_ISSUER,
  UTS_GITLAB_ISSUER,
  UTS_GOOGLE_ISSUER,
  UTS_LINKEDIN_ISSUER,
  UTS_OAUTH_PROVIDER_ISSUERS,
  UTS_OPENAI_ISSUER,
  UTS_SIGNIN_MODE_PARAM,
  UTS_SIGNIN_MODE_SIGNUP,
  UTS_SIGNUP_PATH,
  UTS_SIGN_IN_CREATE_PATH,
  UTS_SIGN_IN_CREATE_SCOPE,
  UTS_SIGN_IN_LINK_PATH,
  UTS_SIGN_IN_LINK_SCOPE,
  UtsSignInCreateRequestSchema,
  UtsSignInCreateResponseSchema,
  UtsMailboxRecoveryClaimsSchema,
  UtsMailboxRecoveryHeaderSchema,
  UtsSignInLinkRequestSchema,
  UtsSignInLinkResponseSchema,
  UtsSignInResolveRequestSchema,
  UtsSignInResolveResponseSchema,
  UTS_PROVIDER_OBSERVED_AT_MAX_FUTURE_SKEW_MS,
  UTS_PROVIDER_OBSERVED_AT_MAX_PAST_SKEW_MS,
  googleEmailIsAuthoritative,
  parseUtsProviderObservedAt,
} from './signin-methods';

const oauth = {
  provider: 'google' as const,
  subject: 'subject-1',
  email: 'person@example.com',
  emailVerified: true,
  admissionId: '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e',
  clientId: 'google-client-id',
  clientIp: '203.0.113.9',
};

describe('the OAuth provider issuer identifiers', () => {
  it('maps every UTS sign-in provider to its canonical issuer constant', () => {
    expect(UTS_OAUTH_PROVIDER_ISSUERS).toEqual({
      google: UTS_GOOGLE_ISSUER,
      openai: UTS_OPENAI_ISSUER,
      anthropic: UTS_ANTHROPIC_ISSUER,
      anaconda: UTS_ANACONDA_ISSUER,
      apple: UTS_APPLE_ISSUER,
      github: UTS_GITHUB_ISSUER,
      gitlab: UTS_GITLAB_ISSUER,
      discord: UTS_DISCORD_ISSUER,
      linkedin: UTS_LINKEDIN_ISSUER,
    });
  });

  it('pins the provider issuer values Web registration and UTS validation share', () => {
    expect(UTS_OAUTH_PROVIDER_ISSUERS).toMatchObject({
      google: 'https://accounts.google.com',
      github: 'https://github.com/login/oauth',
      gitlab: 'https://gitlab.com',
      discord: 'https://discord.com',
      apple: 'https://appleid.apple.com',
      anaconda: 'https://auth.anaconda.com/api/auth',
      linkedin: 'https://www.linkedin.com/oauth',
    });
  });
});

describe('the sign-up contract', () => {
  it('names the create scope and path UTS calls', () => {
    expect(UTS_SIGN_IN_CREATE_SCOPE).toBe('web:uts-sign-in.create');
    expect(UTS_SIGN_IN_CREATE_PATH).toBe('/api/internal/uts/sign-in/create');
    expect(UTS_SIGN_IN_LINK_SCOPE).toBe('web:uts-sign-in.link');
    expect(UTS_SIGN_IN_LINK_PATH).toBe('/api/internal/uts/sign-in/link');
  });

  it('names the create card and its display mode', () => {
    expect(UTS_SIGNUP_PATH).toBe('/signin/create');
    expect(UTS_SIGNIN_MODE_PARAM).toBe('mode');
    expect(UTS_SIGNIN_MODE_SIGNUP).toBe('signup');
  });

  it('accepts an OAuth create with its optional profile facts', () => {
    expect(
      UtsSignInCreateRequestSchema.parse({
        ...oauth,
        name: 'Person',
        imageUrl: 'https://example.com/avatar.png',
        hostedDomain: 'example.com',
        ja4: 't13d1516h2_8daaf6152771_02713d6af862',
      })
    ).toMatchObject(oauth);
    expect(UtsSignInCreateRequestSchema.parse(oauth)).toMatchObject({ emailVerified: true });
  });

  it('accepts an email create without provider profile facts', () => {
    expect(
      UtsSignInCreateRequestSchema.parse({
        provider: 'email',
        email: 'person@example.com',
        admissionId: '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e',
        clientIp: '2001:db8::1',
      })
    ).toEqual({
      provider: 'email',
      email: 'person@example.com',
      admissionId: '3d594650-3436-4d3f-9c1d-0f7b6f9a1f2e',
      clientIp: '2001:db8::1',
    });
  });

  it.each([
    ['an unknown provider', { ...oauth, provider: 'myspace' }],
    ['a missing client address', { ...oauth, clientIp: undefined }],
    ['a non-IP client address', { ...oauth, clientIp: 'not-an-ip' }],
    ['an unvalidated email', { ...oauth, email: 'person' }],
    [
      'an OAuth field on the email branch',
      { provider: 'email', email: 'p@e.com', clientIp: '203.0.113.9', subject: 'x' },
    ],
    ['an unknown field', { ...oauth, extra: true }],
    ['a missing admission id', { ...oauth, admissionId: undefined }],
    ['a non-UUID admission id', { ...oauth, admissionId: 'admission' }],
    ['a missing OAuth client id', { ...oauth, clientId: undefined }],
  ])('refuses %s', (_label, body) => {
    expect(UtsSignInCreateRequestSchema.safeParse(body).success).toBe(false);
  });

  it.each([
    { outcome: 'ready', accountId: 'user-1' },
    { outcome: 'email_in_use' },
    { outcome: 'method_in_use' },
    { outcome: 'sso_required' },
    { outcome: 'email_signup_disabled' },
    { outcome: 'rate_limited' },
    { outcome: 'step_up', methods: ['google', 'apple'] },
    { outcome: 'invalid_email' },
    { outcome: 'refused' },
    { outcome: 'retry' },
  ])('accepts a valid answer', answer => {
    expect(UtsSignInCreateResponseSchema.parse(answer)).toEqual(answer);
  });

  it('refuses an unknown outcome and an unbounded step-up list', () => {
    expect(UtsSignInCreateResponseSchema.safeParse({ outcome: 'created' }).success).toBe(false);
    expect(
      UtsSignInCreateResponseSchema.safeParse({
        outcome: 'step_up',
        methods: Array.from({ length: 17 }, () => 'google'),
      }).success
    ).toBe(false);
  });
});

describe('the sign-in resolve contract', () => {
  it('accepts only the fields its branch names, so a request field cannot ship ahead of Web', () => {
    // services/uts deploys before apps/web promotes, so a new request field would reach an old Web
    // and become a 400. Every branch stays strict.
    expect(
      UtsSignInResolveRequestSchema.safeParse({
        provider: 'github',
        subject: 'subject-1',
        emailHint: 'person@example.com',
        clientId: 'github-client-id',
      }).success
    ).toBe(false);
    expect(
      UtsSignInResolveRequestSchema.safeParse({
        provider: 'github',
        subject: 'subject-1',
        emailHint: 'person@example.com',
      }).success
    ).toBe(true);
  });

  it('accepts the mailbox step Web answers, and every outcome it answered before', () => {
    for (const answer of [
      { outcome: 'missing' },
      { outcome: 'email_in_use' },
      { outcome: 'refused' },
      { outcome: 'mailbox_unverified' },
      { outcome: 'mailbox_unverified', accountId: 'original-account' },
      { outcome: 'sso_required' },
      { outcome: 'retry' },
      { outcome: 'ready', accountId: 'account-fixture' },
      { outcome: 'ready', accountId: 'original-account', mailboxRecovery: true },
      { outcome: 'email_in_use', providers: ['linkedin', 'github'] },
      { outcome: 'mailbox_step_up', accountId: 'original-account', providers: ['linkedin'] },
    ])
      expect(UtsSignInResolveResponseSchema.parse(answer)).toEqual(answer);
  });

  it.each([
    { outcome: 'refused', reason: 'account_blocked' },
    { outcome: 'refused', reason: 'recovery_required' },
  ])(
    'reads refusal reason $reason, and a Worker deployed before it reads a plain refusal',
    answer => {
      expect(UtsSignInResolveResponseSchema.parse(answer)).toEqual(answer);
      // The refused branch as Workers deployed before the reason parse it.
      const before = z.discriminatedUnion('outcome', [
        z.object({ outcome: z.literal('refused') }),
        z.object({ outcome: z.literal('retry') }),
      ]);
      expect(before.parse(answer)).toEqual({ outcome: 'refused' });
    }
  );

  it('reads a refusal reason it does not know as a plain refusal', () => {
    const parsed = UtsSignInResolveResponseSchema.parse({
      outcome: 'refused',
      reason: 'something_new',
    });
    expect(parsed).toEqual({ outcome: 'refused' });
    expect(parsed.outcome === 'refused' && parsed.reason).toBeUndefined();
  });

  it.each([
    ['an empty provider list', { outcome: 'email_in_use', providers: [] }],
    [
      'an unbounded provider list',
      { outcome: 'email_in_use', providers: Array(17).fill('github') },
    ],
    ['an empty provider name', { outcome: 'email_in_use', providers: [''] }],
    ['a step without providers', { outcome: 'mailbox_step_up', accountId: 'original-account' }],
    ['a step without an account', { outcome: 'mailbox_step_up', providers: ['linkedin'] }],
    [
      'a step with an empty provider list',
      { outcome: 'mailbox_step_up', accountId: 'original-account', providers: [] },
    ],
  ])('refuses %s', (_label, answer) => {
    expect(UtsSignInResolveResponseSchema.safeParse(answer).success).toBe(false);
  });
});

it('keeps recovery out of the strict body and rejects ambiguous or oversized headers', () => {
  const claims = { accountId: 'original-account', email: 'name+tag@example.com' };
  // base64url of {"accountId":"original-account","email":"name+tag@example.com"}
  const encoded =
    'eyJhY2NvdW50SWQiOiJvcmlnaW5hbC1hY2NvdW50IiwiZW1haWwiOiJuYW1lK3RhZ0BleGFtcGxlLmNvbSJ9';
  expect(UtsMailboxRecoveryHeaderSchema.parse(encoded)).toBe(encoded);
  for (const header of ['', `${encoded}, ${encoded}`, 'a'.repeat(4097)])
    expect(UtsMailboxRecoveryHeaderSchema.safeParse(header).success).toBe(false);
  expect(UtsMailboxRecoveryClaimsSchema.parse(claims)).toEqual(claims);
  expect(UtsMailboxRecoveryClaimsSchema.safeParse({ ...claims, subject: 'extra' }).success).toBe(
    false
  );
  expect(
    UtsSignInResolveRequestSchema.safeParse({
      provider: 'linkedin',
      subject: 'subject-1',
      mailboxRecovery: claims,
    }).success
  ).toBe(false);
});

describe('googleEmailIsAuthoritative', () => {
  it.each([
    ['consumer Gmail', 'person@gmail.com', false, true],
    ['consumer Googlemail', 'person@googlemail.com', false, true],
    ['Google Workspace hosted domain', 'person@corp.example', true, true],
    ['non-Google personal domain', 'person@example.com', false, false],
    ['spoofed gmail suffix', 'person@mygmail.com', false, false],
    ['spoofed googlemail suffix', 'person@notgooglemail.com', false, false],
  ])('evaluates %s', (_label, email, hasHostedDomain, expected) => {
    expect(googleEmailIsAuthoritative(email, hasHostedDomain)).toBe(expected);
  });
});

describe('UtsSignInLinkRequestSchema & UtsSignInLinkResponseSchema', () => {
  const baseRequest = {
    accountId: 'user-1',
    provider: 'github' as const,
    subject: '998877',
    email: 'octo@example.com',
    emailVerified: true,
    clientId: 'github-client-id',
    observedAt: '2026-12-19T01:00:00.000Z',
  };

  it('accepts valid link requests and rejects missing clientId, non-ms observedAt, or oversized subject', () => {
    expect(UtsSignInLinkRequestSchema.safeParse(baseRequest).success).toBe(true);
    expect(
      UtsSignInLinkRequestSchema.safeParse({ ...baseRequest, email: null, emailVerified: false })
        .success
    ).toBe(true);
    const { clientId: _omitted, ...withoutClientId } = baseRequest;
    expect(UtsSignInLinkRequestSchema.safeParse(withoutClientId).success).toBe(false);
    expect(
      UtsSignInLinkRequestSchema.safeParse({ ...baseRequest, observedAt: '2026-12-19T01:00:00Z' })
        .success
    ).toBe(false);
    expect(
      UtsSignInLinkRequestSchema.safeParse({ ...baseRequest, subject: 'a'.repeat(513) }).success
    ).toBe(false);
  });

  it('accepts every documented link response outcome', () => {
    for (const answer of [
      { outcome: 'linked' },
      { outcome: 'method_in_use' },
      { outcome: 'provider_already_linked' },
      { outcome: 'sso_required' },
      { outcome: 'retry' },
      { outcome: 'refused' },
      { outcome: 'refused', reason: 'email_unverified' },
    ]) {
      expect(UtsSignInLinkResponseSchema.parse(answer)).toEqual(answer);
    }
  });
});

describe('parseUtsProviderObservedAt', () => {
  const now = Date.UTC(2026, 11, 19, 12, 0, 0);

  it('pins the shared freshness bounds', () => {
    expect(UTS_PROVIDER_OBSERVED_AT_MAX_FUTURE_SKEW_MS).toBe(60_000);
    expect(UTS_PROVIDER_OBSERVED_AT_MAX_PAST_SKEW_MS).toBe(600_000);
  });

  it('accepts both inclusive boundaries and normalizes to canonical ISO', () => {
    expect(parseUtsProviderObservedAt(new Date(now - 600_000).toISOString(), now)).toBe(
      '2026-12-19T11:50:00.000Z'
    );
    expect(parseUtsProviderObservedAt('2026-12-19T12:01:00Z', now)).toBe(
      '2026-12-19T12:01:00.000Z'
    );
  });

  it('rejects a value just outside either boundary', () => {
    expect(parseUtsProviderObservedAt(new Date(now - 600_001).toISOString(), now)).toBeNull();
    expect(parseUtsProviderObservedAt(new Date(now + 60_001).toISOString(), now)).toBeNull();
  });

  it.each([null, undefined, '', 'not-a-date'])('rejects %p', value => {
    expect(parseUtsProviderObservedAt(value, now)).toBeNull();
  });
});
