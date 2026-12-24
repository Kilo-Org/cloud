import * as z from 'zod';
import { createOAuthState } from '@/lib/integrations/oauth-state';
import { createOwnerSchema } from '@/lib/owner';
import { GOOGLE_CAPABILITY } from './capabilities';
import {
  createGoogleOAuthState,
  isSafeGoogleOAuthReturnTo,
  verifyGoogleOAuthState,
} from './oauth-state';

describe('google oauth state', () => {
  test('round-trips payload and user binding', async () => {
    const state = await createGoogleOAuthState(
      {
        owner: { type: 'org', id: '11111111-1111-4111-8111-111111111111' },
        instanceId: '00000000-0000-4000-8000-000000000001',
        capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ, GOOGLE_CAPABILITY.GMAIL_READ],
      },
      'user_123'
    );

    expect(await verifyGoogleOAuthState(state)).toEqual({
      owner: { type: 'org', id: '11111111-1111-4111-8111-111111111111' },
      instanceId: '00000000-0000-4000-8000-000000000001',
      capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ, GOOGLE_CAPABILITY.GMAIL_READ],
      userId: 'user_123',
    });
  });

  test('rejects a non-UUID organization owner id', async () => {
    const state = await createGoogleOAuthState(
      {
        owner: { type: 'org', id: 'org_123' },
        instanceId: '00000000-0000-4000-8000-000000000001',
        capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ],
      },
      'user_123'
    );

    expect(await verifyGoogleOAuthState(state)).toBeNull();
  });

  test('shared owner contract preserves caller-specific organization id validation', () => {
    const schema = createOwnerSchema({
      userId: z.string().min(1),
      orgId: z.string().uuid(),
    });

    expect(schema.safeParse({ type: 'org', id: 'org_123' }).success).toBe(false);
    expect(
      schema.safeParse({ type: 'org', id: '11111111-1111-4111-8111-111111111111' }).success
    ).toBe(true);
    expect(schema.safeParse({ type: 'user', id: 'user_123' }).success).toBe(true);
  });

  test('rejects tampered state', async () => {
    const state = await createGoogleOAuthState(
      {
        owner: { type: 'user', id: 'user_abc' },
        instanceId: '00000000-0000-4000-8000-000000000001',
        capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ],
      },
      'user_abc'
    );

    const tampered = `${state.slice(0, -1)}x`;
    expect(await verifyGoogleOAuthState(tampered)).toBeNull();
  });

  test('rejects non-google signed state payload', async () => {
    const payload = Buffer.from(
      JSON.stringify({
        owner: { type: 'user', id: 'user_1' },
        instanceId: '00000000-0000-4000-8000-000000000001',
        capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ],
      })
    ).toString('base64url');
    const state = await createOAuthState(`google:${payload}`, 'user_1', undefined, {
      provider: 'github',
    });

    expect(await verifyGoogleOAuthState(state)).toBeNull();
  });

  test('isSafeGoogleOAuthReturnTo enforces the strict return-path profile', () => {
    expect(isSafeGoogleOAuthReturnTo('/claw/new?step=calendar')).toBe(true);
    expect(isSafeGoogleOAuthReturnTo('/claw/new#section')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('/claw/../admin')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('/claw/%2e%2e/admin')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('/claw%2F..%2Fadmin')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo(`/${'a'.repeat(2048)}`)).toBe(false);
  });

  test('verifyGoogleOAuthState rejects unsafe returnTo values', async () => {
    for (const returnTo of ['/claw/new#section', '/claw/../admin', '/claw/%2e%2e/admin']) {
      const state = await createGoogleOAuthState(
        {
          owner: { type: 'user', id: 'user_123' },
          instanceId: '00000000-0000-4000-8000-000000000001',
          capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ],
          returnTo,
        },
        'user_123'
      );

      expect(await verifyGoogleOAuthState(state)).toBeNull();
    }
  });
});
