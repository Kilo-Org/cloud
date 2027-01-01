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

  test('canonicalizes mixed-case organization owner ids to lowercase', async () => {
    const state = await createGoogleOAuthState(
      {
        owner: { type: 'org', id: 'AAAAAAAA-AAAA-4AAA-8AAA-AAAAAAAAAAAA' },
        instanceId: '00000000-0000-4000-8000-000000000001',
        capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ],
      },
      'user_123'
    );

    expect(await verifyGoogleOAuthState(state)).toMatchObject({
      owner: { type: 'org', id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' },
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

  test('validates returnTo with the strict shared profile', async () => {
    expect(isSafeGoogleOAuthReturnTo('/integrations/google?step=connect')).toBe(true);
    expect(isSafeGoogleOAuthReturnTo('/integrations/google#frag')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('/integrations/google/../admin')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('/integrations/google/%2e%2e/admin')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('//evil.example/path')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('//return-path.invalid/path')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('/integrations/google%3F/../admin')).toBe(false);
    expect(isSafeGoogleOAuthReturnTo('/integrations/google?q=%')).toBe(false);

    const basePayload = {
      owner: { type: 'user' as const, id: 'user_123' },
      instanceId: '00000000-0000-4000-8000-000000000001',
      capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ],
    };

    const rejectedState = await createGoogleOAuthState(
      { ...basePayload, returnTo: '/integrations/google/../admin' },
      'user_123'
    );
    expect(await verifyGoogleOAuthState(rejectedState)).toBeNull();

    const acceptedState = await createGoogleOAuthState(
      { ...basePayload, returnTo: '/integrations/google?step=connect' },
      'user_123'
    );
    expect(await verifyGoogleOAuthState(acceptedState)).toMatchObject({
      returnTo: '/integrations/google?step=connect',
      userId: 'user_123',
    });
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
});
