import { createOAuthState } from '@/lib/integrations/oauth-state';
import { GOOGLE_CAPABILITY } from './capabilities';
import { createGoogleOAuthState, verifyGoogleOAuthState } from './oauth-state';

describe('google oauth state', () => {
  test('round-trips payload and user binding', async () => {
    const state = await createGoogleOAuthState(
      {
        owner: { type: 'org', id: '4f17f611-3021-495d-98fd-6eb53de9adf5' },
        instanceId: 'bcab9f2b-968f-43f4-8254-668212e04031',
        capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ, GOOGLE_CAPABILITY.GMAIL_READ],
      },
      'user_123'
    );

    expect(await verifyGoogleOAuthState(state)).toEqual({
      owner: { type: 'org', id: '4f17f611-3021-495d-98fd-6eb53de9adf5' },
      instanceId: 'bcab9f2b-968f-43f4-8254-668212e04031',
      capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ, GOOGLE_CAPABILITY.GMAIL_READ],
      userId: 'user_123',
    });
  });

  test('rejects tampered state', async () => {
    const state = await createGoogleOAuthState(
      {
        owner: { type: 'user', id: 'user_abc' },
        instanceId: 'bcab9f2b-968f-43f4-8254-668212e04031',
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
        instanceId: 'bcab9f2b-968f-43f4-8254-668212e04031',
        capabilities: [GOOGLE_CAPABILITY.CALENDAR_READ],
      })
    ).toString('base64url');
    const state = await createOAuthState(`google:${payload}`, 'user_1', undefined, {
      provider: 'github',
    });

    expect(await verifyGoogleOAuthState(state)).toBeNull();
  });
});
