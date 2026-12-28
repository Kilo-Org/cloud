import { UTS_BROWSER_SESSION_TOKEN_PATH, utsScopeEntry } from '@kilocode/uts-contracts';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WebClientDeps } from '../../src/bff/deps';
import type * as BffRoutesModule from '../../src/bff/routes';
import type { WebSessionStore } from '../../src/bff/store';
import type * as BffStoreModule from '../../src/bff/store';
import type { Env } from '../../src/env';
import type { handleRequest as handleRequestFn, MintOptions } from '../../src/http';
import { resetSsoAuthorityCache } from '../../src/sso-authority/cache';
import type {
  AuthorityPorts,
  SsoAuthority,
  SsoAuthorityOptions,
} from '../../src/sso-authority/ports';

const captured = vi.hoisted(() => ({
  ports: null as AuthorityPorts | null,
}));

vi.mock('cloudflare:workers', () => ({
  DurableObject: class {},
  WorkerEntrypoint: class {},
}));

vi.mock('../../src/bff/store', async importOriginal => {
  const actual = await importOriginal<typeof BffStoreModule>();
  return {
    ...actual,
    webSessionAccess: (_connectionString: string, _context: unknown, ports: AuthorityPorts) => {
      captured.ports = ports;
      return async <Result>(work: (store: WebSessionStore) => Promise<Result>): Promise<Result> =>
        work({} as WebSessionStore);
    },
  };
});

vi.mock('../../src/bff/routes', async importOriginal => {
  const actual = await importOriginal<typeof BffRoutesModule>();
  return {
    ...actual,
    handleBrowserSessionRequest: async (
      _request: Request,
      pathname: string,
      deps: WebClientDeps
    ): Promise<Response | null> => {
      if (!actual.isBrowserSessionPath(pathname)) return null;
      return await deps.sessions(
        async () => new Response(JSON.stringify({ status: 'ok' }), { status: 200 })
      );
    },
  };
});

let handleRequest: typeof handleRequestFn;

beforeAll(async () => {
  ({ handleRequest } = await import('../../src/http'));
});

afterEach(() => {
  resetSsoAuthorityCache();
});

const env = {
  UTS_ENVIRONMENT: 'production',
  DO_JURISDICTION: 'eu',
  PAT_LOOKUP_CONNECTIONS: '32',
  WEBAUTHN_RP_ID: 'example.test',
  WEBAUTHN_ORIGINS: 'https://example.test',
  IDENTITY_STORE: { connectionString: 'unused' },
} as unknown as Env;

const executionContext = {
  waitUntil: () => undefined,
  passThroughOnException: () => undefined,
} as unknown as ExecutionContext;

const mintOptions: MintOptions = {
  authorizationHandoff: null,
  signer: async () => ({ status: 'unavailable' }),
  scopes: utsScopeEntry,
  recordingMailer: null,
  serviceTokens: async () => ({ status: 'missing' }),
  botTokenCallers: async () => ({ status: 'missing' }),
  runtimeDelegationCallers: async () => ({ status: 'missing' }),
  metadataFetcher: async () => {
    throw new Error('unexpected metadata fetch');
  },
  stsCallers: null,
};

describe('browser-session BFF authority ports', () => {
  it('forwards SSO authority options through the lazy port', async () => {
    const received: Array<{
      input: unknown;
      options: SsoAuthorityOptions | undefined;
    }> = [];
    const ssoAuthority: SsoAuthority = async (input, options) => {
      received.push({ input, options });
      return { outcome: 'retry' };
    };
    const response = await handleRequest(
      new Request(`https://example.test${UTS_BROWSER_SESSION_TOKEN_PATH}`, {
        method: 'POST',
      }),
      env,
      executionContext,
      { ...mintOptions, ssoAuthority }
    );
    expect(response.status).toBe(200);
    expect(captured.ports).not.toBeNull();
    const controller = new AbortController();
    const options: SsoAuthorityOptions = { signal: controller.signal, timeoutMs: 25 };
    const input = { kind: 'domain' as const, domain: 'target.example' };
    await expect(captured.ports?.sso(input, options)).resolves.toEqual({ outcome: 'retry' });
    expect(received).toHaveLength(1);
    expect(received[0]?.input).toBe(input);
    expect(received[0]?.options).toBe(options);
  });
});
