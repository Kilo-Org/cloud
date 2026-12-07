import { describe, expect, it } from 'vitest';
import {
  UTS_SIGNIN_MODE_PARAM,
  UTS_SIGNIN_MODE_SIGNUP,
  UTS_SIGNUP_PATH,
  UTS_SIGN_IN_CREATE_PATH,
  UTS_SIGN_IN_CREATE_SCOPE,
  UtsSignInCreateRequestSchema,
  UtsSignInCreateResponseSchema,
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

describe('the sign-up contract', () => {
  it('names the create scope and path UTS calls', () => {
    expect(UTS_SIGN_IN_CREATE_SCOPE).toBe('web:uts-sign-in.create');
    expect(UTS_SIGN_IN_CREATE_PATH).toBe('/api/internal/uts/sign-in/create');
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
