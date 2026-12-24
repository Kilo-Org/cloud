import { Effect } from 'effect';
import {
  type RemoteMcpClientDeps,
  RemoteMcpError,
  type RemoteMcpServer,
} from '@kilocode/harness-sdk/plugins/remote-mcp';

import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';

import { remoteMcpOAuthProvider } from './remote-mcp-oauth-provider';
import { listRemoteMcpServers, type StoredRemoteMcpServer } from './remote-mcp-store';
import { sameRemoteMcpEndpoint } from './remote-mcp-url';

/**
 * How a stored server is handed to the SDK: the server value, and the
 * credential source its auth names. The token is never held here: it is read
 * from the stored server by id and endpoint each time the accessor is asked, so
 * a rotated one is used rather than the one captured at discovery, and a value
 * saved for another endpoint is never handed to this one.
 */

export function serverValue(server: StoredRemoteMcpServer): RemoteMcpServer {
  return {
    id: server.id,
    name: server.name,
    url: server.url,
    auth: { type: server.auth.type },
  };
}

/**
 * The credential for one call, asked each time. A bearer server whose stored
 * token is gone is reported as unauthorized rather than as an anonymous request,
 * and so is one whose saved endpoint no longer matches the endpoint this
 * discovery was started for.
 */
function tokenOf(
  serverId: string,
  url: string,
  epoch: number
): Effect.Effect<string, RemoteMcpError> {
  return Effect.suspend(() => {
    const stored = isCurrentAuthEpoch(epoch)
      ? listRemoteMcpServers().find(
          entry =>
            entry.id === serverId &&
            entry.enabled &&
            sameRemoteMcpEndpoint(entry.url, url) &&
            entry.auth.type === 'bearer'
        )
      : undefined;
    const token = stored?.auth.type === 'bearer' ? stored.auth.token : undefined;
    if (token === undefined) {
      return Effect.fail(
        new RemoteMcpError({ serverId, kind: 'unauthorized', cause: 'the stored token is gone' })
      );
    }
    return Effect.succeed(token);
  });
}

export function credentialDeps(
  server: StoredRemoteMcpServer
): Pick<RemoteMcpClientDeps, 'token' | 'authProvider'> {
  if (server.auth.type === 'oauth') {
    return { authProvider: remoteMcpOAuthProvider(server) };
  }
  if (server.auth.type === 'bearer') {
    const { id } = server;
    const { url } = server;
    const epoch = currentAuthEpoch();
    return { token: () => tokenOf(id, url, epoch) };
  }
  return {};
}
