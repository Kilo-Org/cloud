import {
  type RemoteMcpOAuthClientMetadata,
  type RemoteMcpSignInProvider,
} from '@kilocode/harness-sdk/plugins/remote-mcp';

import { currentAuthEpoch } from '@/lib/auth/auth-epoch';
import { isSignOutActive } from '@/lib/auth/sign-out-state';

import {
  readRemoteMcpOAuth,
  type RemoteMcpOAuthState,
  writeRemoteMcpOAuth,
} from './remote-mcp-oauth-store';
import {
  listRemoteMcpServers,
  type StoredRemoteMcpServer,
  whenRemoteMcpServersLoaded,
} from './remote-mcp-store';
import { sameRemoteMcpEndpoint } from './remote-mcp-url';

/**
 * The MCP SDK's OAuth provider for one server, kept on the secure store.
 *
 * Without a sign-in, the provider is what discovery and calls run with: it
 * adds the stored token and lets the SDK refresh it, but it never opens a
 * browser and never writes a PKCE verifier, so a chat that opens while a person
 * is signing in cannot replace the verifier that person's code was issued for.
 *
 * Every write is fenced to the account that made the provider: a token that
 * arrives after a sign-out is dropped, not saved for the next account.
 */

type OAuthServer = Pick<StoredRemoteMcpServer, 'id' | 'url'>;

export const REMOTE_MCP_REDIRECT_URL = 'kiloapp:///remote-mcp';

/** What a sign-in adds: the `state` it sent, and the browser that answers the code. */
export type RemoteMcpSignIn = {
  readonly state: string;
  /** The authorization code the redirect carried, or null when the person turned back. */
  readonly authorize: (url: URL) => Promise<string | null>;
};

export type RemoteMcpOAuthProvider = RemoteMcpSignInProvider & {
  /** Whether the person closed the browser without finishing. */
  readonly turnedBack: () => boolean;
};

const clientMetadata: RemoteMcpOAuthClientMetadata = {
  client_name: 'Kilo',
  redirect_uris: [REMOTE_MCP_REDIRECT_URL],
  grant_types: ['authorization_code', 'refresh_token'],
  response_types: ['code'],
  token_endpoint_auth_method: 'none',
};

type OAuthPatch = Omit<Partial<RemoteMcpOAuthState>, 'url'>;

type PendingSignIn = {
  client?: RemoteMcpOAuthState['client'];
  verifier?: string;
};

/** What each of the SDK's invalidation scopes takes away. Discovery is not stored. */
const CLEARED = {
  all: { tokens: undefined, client: undefined, verifier: undefined },
  client: { client: undefined },
  tokens: { tokens: undefined },
  verifier: { verifier: undefined },
  discovery: {},
} satisfies Record<'all' | 'client' | 'tokens' | 'verifier' | 'discovery', OAuthPatch>;

const NO_PKCE_VERIFIER = 'No PKCE verifier is saved for this server.';

function isActiveOAuthServer(server: OAuthServer, epoch: number): boolean {
  const current = listRemoteMcpServers().find(entry => entry.id === server.id);
  return (
    !isSignOutActive() &&
    currentAuthEpoch() === epoch &&
    current !== undefined &&
    current.enabled &&
    current.auth.type === 'oauth' &&
    sameRemoteMcpEndpoint(current.url, server.url)
  );
}

async function whenActiveOAuthServer(server: OAuthServer, epoch: number): Promise<boolean> {
  await whenRemoteMcpServersLoaded();
  return isActiveOAuthServer(server, epoch);
}

export function remoteMcpOAuthProvider(
  server: OAuthServer,
  signIn?: RemoteMcpSignIn
): RemoteMcpOAuthProvider {
  const epoch = currentAuthEpoch();
  let code: string | undefined = undefined;
  let turnedBack = false;
  /* A sign-in registers its own client (RFC 7591) rather than reusing the
     stored one: a server that lost its registrations answers an unknown
     client on the authorize page without redirecting, and the person could
     then never sign in again. Until tokens are saved, the registration and
     PKCE verifier belong to this in-progress sign-in only. */
  const pending: PendingSignIn = {};
  const save = async (patch: OAuthPatch) => {
    if (!(await whenActiveOAuthServer(server, epoch))) {
      return;
    }
    await writeRemoteMcpOAuth({ id: server.id, url: server.url, epoch }, patch);
  };
  return {
    redirectUrl: REMOTE_MCP_REDIRECT_URL,
    clientMetadata,
    ...(signIn === undefined ? {} : { state: () => signIn.state }),
    clientInformation: async () => {
      if (!(await whenActiveOAuthServer(server, epoch))) {
        return undefined;
      }
      if (signIn !== undefined) {
        return pending.client;
      }
      const stored = await readRemoteMcpOAuth(server.id, server.url);
      if (!isActiveOAuthServer(server, epoch)) {
        return undefined;
      }
      return stored?.client;
    },
    saveClientInformation: async client => {
      if (signIn === undefined) {
        await save({ client });
        return;
      }
      if (await whenActiveOAuthServer(server, epoch)) {
        pending.client = client;
      }
    },
    tokens: async () => {
      if (!(await whenActiveOAuthServer(server, epoch))) {
        return undefined;
      }
      const stored = await readRemoteMcpOAuth(server.id, server.url);
      if (!isActiveOAuthServer(server, epoch)) {
        return undefined;
      }
      return stored?.tokens;
    },
    saveTokens: async tokens => {
      if (signIn === undefined) {
        await save({ tokens });
        return;
      }
      if (!(await whenActiveOAuthServer(server, epoch))) {
        return;
      }
      const patch: OAuthPatch = { tokens, verifier: undefined };
      if (pending.client !== undefined) {
        patch.client = pending.client;
      }
      await writeRemoteMcpOAuth({ id: server.id, url: server.url, epoch }, patch);
      pending.verifier = undefined;
    },
    saveCodeVerifier: async verifier => {
      if (signIn === undefined) {
        return;
      }
      if (await whenActiveOAuthServer(server, epoch)) {
        pending.verifier = verifier;
      }
    },
    codeVerifier: async () => {
      if (!(await whenActiveOAuthServer(server, epoch))) {
        throw new Error(NO_PKCE_VERIFIER);
      }
      if (signIn !== undefined) {
        if (pending.verifier === undefined) {
          throw new Error(NO_PKCE_VERIFIER);
        }
        return pending.verifier;
      }
      const stored = await readRemoteMcpOAuth(server.id, server.url);
      if (!isActiveOAuthServer(server, epoch) || stored?.verifier === undefined) {
        throw new Error(NO_PKCE_VERIFIER);
      }
      return stored.verifier;
    },
    invalidateCredentials: async scope => {
      if (signIn === undefined) {
        await save(CLEARED[scope]);
        return;
      }
      if (!(await whenActiveOAuthServer(server, epoch))) {
        return;
      }
      if (scope === 'client') {
        pending.client = undefined;
        return;
      }
      if (scope === 'verifier') {
        pending.verifier = undefined;
        return;
      }
      if (scope === 'discovery') {
        return;
      }
      if (scope === 'all') {
        pending.client = undefined;
        pending.verifier = undefined;
      }
      await writeRemoteMcpOAuth({ id: server.id, url: server.url, epoch }, CLEARED[scope]);
    },
    redirectToAuthorization: async url => {
      if (signIn === undefined) {
        return;
      }
      if (!(await whenActiveOAuthServer(server, epoch))) {
        return;
      }
      const answered = await signIn.authorize(url);
      turnedBack = answered === null;
      code = answered ?? undefined;
    },
    takeAuthorizationCode: () => {
      const taken = code;
      code = undefined;
      return taken;
    },
    turnedBack: () => turnedBack,
  };
}
