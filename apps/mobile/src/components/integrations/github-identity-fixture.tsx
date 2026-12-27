/* eslint-disable no-literal-copy/no-literal-copy -- Development-only fixture; its labels never ship. */
import { GitHubIdentityView } from './github-identity-screen';

export type GitHubIdentityFixtureState =
  | 'connected'
  | 'disconnected'
  | 'token-form'
  | 'error'
  | 'loading';

const FIXTURE_STATES = ['connected', 'disconnected', 'token-form', 'error', 'loading'] as const;

export function isGitHubIdentityFixtureState(
  value: string | undefined
): value is GitHubIdentityFixtureState {
  return value !== undefined && FIXTURE_STATES.some(state => state === value);
}

const CONNECTED_IDENTITY = {
  authorizationId: '00000000-0000-4000-8000-000000000001',
  credentialVersion: 1,
  githubLogin: 'octocat',
  revokedAt: null,
  credentialSource: 'github_app',
  expiresAt: null,
  connected: true,
  revoked: false,
  grantBound: true,
  grantReconnectRequired: false,
  reconnectRequired: false,
  signingKeyVersion: 0,
  signingKeyEnabled: false,
  signingKeySource: null,
  signingKey: null,
  commitEmail: null,
} as const;

const DISCONNECTED_IDENTITY = {
  authorizationId: null,
  credentialVersion: null,
  githubLogin: null,
  revokedAt: null,
  credentialSource: null,
  expiresAt: null,
  connected: false,
  revoked: false,
  grantBound: false,
  grantReconnectRequired: false,
  reconnectRequired: false,
  signingKeyVersion: 0,
  signingKeyEnabled: false,
  signingKeySource: null,
  signingKey: null,
  commitEmail: null,
} as const;

const noop = () => undefined;

/**
 * Development-only renderer for the personal GitHub identity screen. Each
 * design-gate link selects one fixed state (`connected`, `disconnected`,
 * `token-form`, `error`, `loading`) without touching a backend.
 */
export function GitHubIdentityFixture({ state }: Readonly<{ state: GitHubIdentityFixtureState }>) {
  let identity: typeof CONNECTED_IDENTITY | typeof DISCONNECTED_IDENTITY | null = null;
  if (state === 'loading' || state === 'error') {
    identity = null;
  } else if (state === 'disconnected') {
    identity = DISCONNECTED_IDENTITY;
  } else {
    identity = CONNECTED_IDENTITY;
  }
  return (
    <GitHubIdentityView
      identity={identity}
      isLoading={state === 'loading'}
      isError={state === 'error'}
      errorVariant="neutral"
      isRetrying={false}
      onRetry={noop}
      connecting={false}
      disconnecting={false}
      tokenFormOpen={state === 'token-form'}
      tokenSubmitting={false}
      tokenReady={false}
      actionFailure={null}
      tokenFailure={null}
      onConnect={noop}
      onDisconnect={noop}
      onOpenTokenForm={noop}
      onCancelTokenForm={noop}
      onSubmitToken={noop}
      onTokenChange={noop}
    />
  );
}
