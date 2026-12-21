import {
  DEFAULT_GITLAB_OAUTH_INSTANCE_URL,
  createGitLabOAuthState,
  verifyGitLabOAuthState,
} from './oauth-state';

describe('gitlab oauth state', () => {
  test('round-trips self-hosted instance metadata and user binding', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'org', id: 'org_123' },
        instanceUrl: 'https://gitlab.example.com',
        customCredentialsRef: 'cached-credentials-ref',
      },
      'user_123'
    );

    expect(await verifyGitLabOAuthState(state)).toEqual({
      owner: { type: 'org', id: 'org_123' },
      instanceUrl: 'https://gitlab.example.com',
      customCredentialsRef: 'cached-credentials-ref',
      userId: 'user_123',
    });
  });

  test('defaults verified first-party state to gitlab.com', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: 'user_123' },
      },
      'user_123'
    );

    expect(await verifyGitLabOAuthState(state)).toEqual({
      owner: { type: 'user', id: 'user_123' },
      instanceUrl: DEFAULT_GITLAB_OAUTH_INSTANCE_URL,
      userId: 'user_123',
    });
  });

  test('rejects signed state for an http instance URL', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: 'user_123' },
        instanceUrl: 'http://gitlab.example.com',
      },
      'user_123'
    );

    expect(await verifyGitLabOAuthState(state)).toBeNull();
  });

  test('round-trips a validated return path', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: 'user_123' },
        returnTo: '/claw/new?step=gitlab',
      },
      'user_123'
    );

    expect(await verifyGitLabOAuthState(state)).toEqual({
      owner: { type: 'user', id: 'user_123' },
      instanceUrl: DEFAULT_GITLAB_OAUTH_INSTANCE_URL,
      returnTo: '/claw/new?step=gitlab',
      userId: 'user_123',
    });
  });

  test('rejects invalid return paths', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: 'user_123' },
        returnTo: 'https://evil.example.com/path',
      },
      'user_123'
    );

    expect(await verifyGitLabOAuthState(state)).toBeNull();
  });

  test('rejects tampered state', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: 'user_123' },
      },
      'user_123'
    );

    const tampered = `${state.slice(0, -1)}x`;
    expect(await verifyGitLabOAuthState(tampered)).toBeNull();
  });

  test('rejects malformed multibyte signatures without throwing', async () => {
    const state = await createGitLabOAuthState(
      {
        owner: { type: 'user', id: 'user_123' },
      },
      'user_123'
    );
    const dotIndex = state.indexOf('.');
    const payload = state.slice(0, dotIndex);
    const signature = state.slice(dotIndex + 1);

    expect(
      await verifyGitLabOAuthState(`${payload}.${'\u00e9'.repeat(signature.length)}`)
    ).toBeNull();
  });
});
