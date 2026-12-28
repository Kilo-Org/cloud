import { describe, expect, it, vi } from 'vitest';
import type * as AppSharedAuth from '@kilocode/app-shared/auth';
import { KILO_MOBILE_CLIENT_ID } from './clients';
import { UtsNativeTokenRequestSchema } from './native-signin';

const tokenPayload = (code: string) => ({
  method: 'email_otp' as const,
  client_id: KILO_MOBILE_CLIENT_ID,
  redirect_uri: 'kilo-mobile://callback',
  code_challenge: 'a'.repeat(43),
  dpop_jkt: 'a'.repeat(43),
  scope: ['gateway:models.read'],
  email: 'user@example.com',
  code,
});

describe('UtsNativeTokenRequestSchema email code contract', () => {
  it('accepts exactly six ASCII digits', () => {
    expect(UtsNativeTokenRequestSchema.safeParse(tokenPayload('123456')).success).toBe(true);
    expect(UtsNativeTokenRequestSchema.safeParse(tokenPayload('12345')).success).toBe(false);
    expect(UtsNativeTokenRequestSchema.safeParse(tokenPayload('1234567')).success).toBe(false);
    expect(UtsNativeTokenRequestSchema.safeParse(tokenPayload('12345a')).success).toBe(false);
    expect(UtsNativeTokenRequestSchema.safeParse(tokenPayload('١٢٣٤٥٦')).success).toBe(false);
  });

  it('derives the email code pattern from the shared verification code contract', async () => {
    vi.resetModules();
    vi.doMock('@kilocode/app-shared/auth', async () => {
      const actual = await vi.importActual<typeof AppSharedAuth>('@kilocode/app-shared/auth');
      return {
        ...actual,
        EMAIL_VERIFICATION_CODE_LENGTH: 4,
        EMAIL_VERIFICATION_CODE_PATTERN: /^\d{4}$/,
      };
    });

    const { UtsNativeTokenRequestSchema: mockedSchema } = await import('./native-signin');
    expect(mockedSchema.safeParse(tokenPayload('1234')).success).toBe(true);
    expect(mockedSchema.safeParse(tokenPayload('123456')).success).toBe(false);

    vi.doUnmock('@kilocode/app-shared/auth');
    vi.resetModules();
  });
});
