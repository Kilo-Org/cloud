import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import {
  guardAuthProvider,
  type RemoteMcpOAuthOption,
  withAuthorizationEndpointValidation,
} from './credential.js';
import type { RemoteMcpClientDeps } from './deps.js';
import {
  bounded,
  destinationPolicyFor,
  headersFor,
  makeDeadline,
  type Deadline,
  type RemoteMcpFetch,
} from './http.js';
import type { RemoteMcpServer } from './server.js';
import { permissiveJsonSchemaValidator } from './validator.js';

type DestinationPolicy = ReturnType<typeof destinationPolicyFor>;
type RemoteMcpTransport = Omit<StreamableHTTPClientTransport, 'sessionId'>;

/** Initialized sessions are checked out for one operation and pooled only on success. */
interface Connection {
  readonly client: Client;
  readonly transport: RemoteMcpTransport;
}

/** One initialized session that may be idle in the pool or owned by an operation. */
interface PooledConnection {
  readonly connection: Connection;
  readonly key: string;
  readonly url: string;
  readonly lifetime: Deadline;
  readonly terminate: (deadline: Deadline) => Promise<void>;
  closed: boolean;
}

/** What a connection is opened from. One object, because it is one decision. */
interface Opening {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpClientDeps;
  readonly credential: Readonly<Record<string, string>>;
  readonly key: string;
}

interface FetchContext {
  readonly server: RemoteMcpServer;
  readonly deps: RemoteMcpClientDeps;
  readonly oauth: RemoteMcpOAuthOption;
}

const oauthOptionFor = (
  server: RemoteMcpServer,
  deps: RemoteMcpClientDeps,
  policy: DestinationPolicy
): RemoteMcpOAuthOption => {
  if (server.auth.type !== 'oauth' || deps.authProvider === undefined) {
    return {};
  }
  return { authProvider: guardAuthProvider(deps.authProvider, policy) };
};

const connectionFetch = (
  { server, deps, oauth }: FetchContext,
  deadline: Deadline
): RemoteMcpFetch => {
  const boundedFetch = bounded(deps, deadline, server.url);
  return oauth.authProvider === undefined
    ? boundedFetch
    : withAuthorizationEndpointValidation(boundedFetch);
};

/**
 * A connection's fetch routes termination through a fresh deadline, so a
 * cleanup request still leaves after the connection lifetime was aborted.
 */
const connectionFetchWithTermination = (
  context: FetchContext,
  lifetime: Deadline
): {
  readonly fetch: RemoteMcpFetch;
  readonly bindTermination: (deadline: Deadline) => void;
} => {
  const regular = connectionFetch(context, lifetime);
  let terminationFetch: RemoteMcpFetch | undefined = undefined;
  const fetch: RemoteMcpFetch = (url, init) =>
    terminationFetch !== undefined && init?.method === 'DELETE'
      ? terminationFetch(url, init)
      : regular(url, init);
  return {
    fetch,
    bindTermination: deadline => {
      terminationFetch = connectionFetch(context, deadline);
    },
  };
};

const open = ({ server, deps, credential, key }: Opening): PooledConnection => {
  const lifetime = makeDeadline();
  const policy = destinationPolicyFor(deps, lifetime, server.url);
  const oauth = oauthOptionFor(server, deps, policy);
  const fetching = connectionFetchWithTermination({ server, deps, oauth }, lifetime);
  const transport: RemoteMcpTransport = new StreamableHTTPClientTransport(new URL(server.url), {
    fetch: fetching.fetch,
    requestInit: { headers: headersFor(server, credential) },
    ...oauth,
  });
  const client = new Client(
    { name: 'kilo-harness', version: '0.0.0' },
    { jsonSchemaValidator: deps.jsonSchemaValidator ?? permissiveJsonSchemaValidator }
  );
  return {
    connection: { client, transport },
    key,
    url: server.url,
    lifetime,
    terminate: deadline => {
      fetching.bindTermination(deadline);
      return transport.terminateSession();
    },
    closed: false,
  };
};

export type { Connection, Opening, PooledConnection };
export { open };
