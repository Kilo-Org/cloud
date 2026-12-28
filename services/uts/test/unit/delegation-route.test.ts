import { randomUUID } from 'node:crypto';
import {
  BotRuntimeLinkSchema,
  KILO_GATEWAY_INFERENCE_SCOPE,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_PATHS,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import { IdentityStoreError, type IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import type { BotRuntime, BotRuntimeStore } from '../../src/exchange/bot-runtime';
import { handleRuntimeDelegation } from '../../src/exchange/delegation-route';
import type { RuntimeDelegations } from '../../src/exchange/delegations';
import { newExchangeWindows } from '../../src/exchange/limits';
import type { FeedEntry } from '../../src/revocation/entries';
import type { SignerAccess } from '../../src/token/mint';

const config = {
  environment: 'production',
  endpoints: { issuer: 'https://uts.example.test' },
} as UtsConfig;
const NOW_MS = 1_800_000_000_000;
const sharedStore = {} as IdentityStore;

function harness() {
  let connectionOpen = false;
  const connections = { opens: 0 };
  const withStore = async <Result>(work: (store: IdentityStore) => Promise<Result>) => {
    connections.opens += 1;
    connectionOpen = true;
    try {
      return await work(sharedStore);
    } finally {
      connectionOpen = false;
    }
  };
  const sign = vi.fn<SignerAccess>(async (_grantId, claims) => ({
    status: 'signed',
    tokens: claims.map((_, index) => `token-${index}`),
  }));
  const request = (operation: 'renew' | 'revoke', id: string) =>
    new Request(`https://uts.example.test${UTS_RUNTIME_DELEGATION_PATHS[operation]}`, {
      method: 'POST',
      headers: { Authorization: 'Bearer fixture', 'Content-Type': 'application/json' },
      body: JSON.stringify({ delegation_id: id }),
    });
  const deps = (
    runtime: RuntimeDelegations,
    publish: BotRuntime['publish'],
    botRuntime?: BotRuntime,
    signer: SignerAccess = sign
  ) => ({
    config,
    callers: async (header: string | null) =>
      header === 'Bearer fixture'
        ? ({ status: 'verified', workload: UTS_RUNTIME_DELEGATION_ACTOR } as const)
        : ({ status: 'invalid' } as const),
    runtime: {
      store: runtime,
      pepper: async () => ({ generation: 1, tag: new Uint8Array(32) }),
      publish,
    },
    sign: signer,
    now: () => NOW_MS,
    windows: newExchangeWindows(),
    ...(botRuntime === undefined ? {} : { botRuntime: { ...botRuntime, sign: signer } }),
  });
  return {
    connections,
    isConnectionOpen: () => connectionOpen,
    withStore,
    sign,
    request,
    deps,
  };
}

function runtimeStore(overrides: Partial<RuntimeDelegations>): RuntimeDelegations {
  return {
    create: vi.fn(),
    renew: vi.fn(),
    revoke: vi.fn(),
    discard: vi.fn(),
    ...overrides,
  } as RuntimeDelegations;
}

function botRuntimeStore(
  overrides: Partial<BotRuntimeStore>,
  publish: BotRuntime['publish']
): BotRuntime {
  return {
    config,
    store: {
      register: vi.fn(),
      read: vi.fn(),
      issue: vi.fn(),
      revoke: vi.fn(),
      ...overrides,
    },
    validateLink: vi.fn<BotRuntime['validateLink']>(async () => 'valid'),
    publish,
    sign: vi.fn(),
  };
}

const revocationEntry = (id: string): FeedEntry => ({
  kind: 'runtime_lease',
  id,
  revokedBefore: null,
  revokedAt: NOW_MS,
  expiresAt: NOW_MS + 60_000,
});

async function withCapturedErrors<Result>(run: () => Promise<Result>) {
  const errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  try {
    const result = await run();
    return {
      result,
      logs: errorSpy.mock.calls.map(call => JSON.parse(String(call[0])) as Record<string, unknown>),
    };
  } finally {
    errorSpy.mockRestore();
  }
}

describe('handleRuntimeDelegation shared connection and revoke ownership', () => {
  it('refuses a caller verified for another workload with a 401 challenge', async () => {
    const h = harness();
    const response = await handleRuntimeDelegation(h.request('revoke', randomUUID()), 'revoke', {
      ...h.deps(runtimeStore({}), async () => 'published'),
      callers: async () => ({ status: 'verified', workload: 'other-workload' }),
    });

    expect(response.status).toBe(401);
    expect(response.headers.get('WWW-Authenticate')).toBe('Bearer realm="uts"');
    expect(await response.json()).toEqual({ error: 'invalid_client' });
  });

  it('opens one connection and skips bot revocation for a personal delegation', async () => {
    const h = harness();
    const id = randomUUID();
    let tombstones = 0;
    const runtimeRevoke = vi.fn<RuntimeDelegations['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return [revocationEntry(id)];
    });
    const runtimePublish = vi.fn<BotRuntime['publish']>(async entries => {
      expect(h.isConnectionOpen()).toBe(false);
      expect(entries).toEqual([revocationEntry(id)]);
      return 'published';
    });
    const botRevoke = vi.fn<BotRuntimeStore['revoke']>(async () => {
      tombstones += 1;
      return { entries: [] };
    });
    const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtime = runtimeStore({ withStore: h.withStore, revoke: runtimeRevoke });
    const bot = botRuntimeStore({ withStore: h.withStore, revoke: botRevoke }, botPublish);

    const response = await handleRuntimeDelegation(
      h.request('revoke', id),
      'revoke',
      h.deps(runtime, runtimePublish, bot)
    );

    expect(response.status).toBe(204);
    expect(h.connections.opens).toBe(1);
    expect(runtimeRevoke).toHaveBeenCalledWith(expect.objectContaining({ id }), sharedStore);
    expect(botRevoke).not.toHaveBeenCalled();
    expect(tombstones).toBe(0);
    expect(botPublish).not.toHaveBeenCalled();
    expect(runtimePublish).toHaveBeenCalledWith([revocationEntry(id)]);
  });

  it('still revokes and tombstones an unknown id in the bot store on one connection', async () => {
    const h = harness();
    const id = randomUUID();
    let tombstones = 0;
    const runtimeRevoke = vi.fn<RuntimeDelegations['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return [];
    });
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botRevoke = vi.fn<BotRuntimeStore['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      tombstones += 1;
      return { entries: [] };
    });
    const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtime = runtimeStore({ withStore: h.withStore, revoke: runtimeRevoke });
    const bot = botRuntimeStore({ withStore: h.withStore, revoke: botRevoke }, botPublish);

    const response = await handleRuntimeDelegation(
      h.request('revoke', id),
      'revoke',
      h.deps(runtime, runtimePublish, bot)
    );

    expect(response.status).toBe(204);
    expect(h.connections.opens).toBe(1);
    expect(runtimeRevoke).toHaveBeenCalledWith(expect.objectContaining({ id }), sharedStore);
    expect(botRevoke).toHaveBeenCalledWith(expect.objectContaining({ id }), sharedStore);
    expect(tombstones).toBe(1);
    expect(runtimePublish).not.toHaveBeenCalled();
    expect(botPublish).not.toHaveBeenCalled();
  });

  it('releases the shared connection before bot validation and issues on a fresh one', async () => {
    const h = harness();
    const id = randomUUID();
    const link = BotRuntimeLinkSchema.parse({
      grantId: randomUUID(),
      subject: 'account-1',
      organizationId: null,
      purpose: 'slack-bot',
      target: `installation:${randomUUID()}`,
    });
    const runtimeRenew = vi.fn<RuntimeDelegations['renew']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return null;
    });
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botRead = vi.fn<BotRuntimeStore['read']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return link;
    });
    const botIssue = vi.fn<BotRuntimeStore['issue']>(async (input, store) => {
      expect(store).toBeUndefined();
      return h.withStore(async shared => {
        expect(shared).toBe(sharedStore);
        expect(input.link).toEqual(link);
        return {
          outcome: 'issued' as const,
          grant_id: link.grantId,
          subject: link.subject,
          organization_id: link.organizationId,
          purpose: link.purpose,
          token_id: randomUUID(),
          lifetime_seconds: 300,
        };
      });
    });
    const runtime = runtimeStore({ withStore: h.withStore, renew: runtimeRenew });
    const bot = botRuntimeStore(
      { withStore: h.withStore, read: botRead, issue: botIssue },
      runtimePublish
    );
    bot.validateLink = vi.fn<BotRuntime['validateLink']>(async () => {
      expect(h.isConnectionOpen()).toBe(false);
      return 'valid';
    });
    const signing = vi.fn<SignerAccess>(async (_grantId, claims) => {
      expect(h.isConnectionOpen()).toBe(false);
      return { status: 'signed', tokens: claims.map(() => 'token') };
    });

    const response = await handleRuntimeDelegation(
      h.request('renew', id),
      'renew',
      h.deps(runtime, runtimePublish, bot, signing)
    );

    expect(response.status).toBe(200);
    expect(h.connections.opens).toBe(2);
    expect(runtimeRenew).toHaveBeenCalledWith(expect.objectContaining({ id }), sharedStore);
    expect(botRead).toHaveBeenCalledWith(expect.objectContaining({ id }), sharedStore);
    expect(botIssue).toHaveBeenCalledOnce();
    expect(signing).toHaveBeenCalledOnce();
    expect(await response.json()).toMatchObject({
      access_token: 'token',
      token_type: 'Bearer',
      scope: KILO_GATEWAY_INFERENCE_SCOPE,
    });
  });

  it('renews an unknown delegation on one connection without signing', async () => {
    const h = harness();
    const id = randomUUID();
    const runtimeRenew = vi.fn<RuntimeDelegations['renew']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return null;
    });
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botRead = vi.fn<BotRuntimeStore['read']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return null;
    });
    const runtime = runtimeStore({ withStore: h.withStore, renew: runtimeRenew });
    const bot = botRuntimeStore({ withStore: h.withStore, read: botRead }, runtimePublish);

    const response = await handleRuntimeDelegation(
      h.request('renew', id),
      'renew',
      h.deps(runtime, runtimePublish, bot)
    );

    expect(response.status).toBe(400);
    expect(h.connections.opens).toBe(1);
    expect(h.sign).not.toHaveBeenCalled();
  });

  it('does not open a shared connection when only the personal store is configured', async () => {
    const h = harness();
    const id = randomUUID();
    let withStoreCalls = 0;
    const withStore = async <Result>(work: (store: IdentityStore) => Promise<Result>) => {
      withStoreCalls += 1;
      return work(sharedStore);
    };
    const runtimeRenew = vi.fn<RuntimeDelegations['renew']>(async (_input, store) => {
      expect(store).toBeUndefined();
      return null;
    });
    const runtimeRevoke = vi.fn<RuntimeDelegations['revoke']>(async (_input, store) => {
      expect(store).toBeUndefined();
      return [];
    });
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtime = runtimeStore({
      withStore,
      renew: runtimeRenew,
      revoke: runtimeRevoke,
    });

    const renewed = await handleRuntimeDelegation(
      h.request('renew', id),
      'renew',
      h.deps(runtime, runtimePublish)
    );
    const revoked = await handleRuntimeDelegation(
      h.request('revoke', id),
      'revoke',
      h.deps(runtime, runtimePublish)
    );

    expect(renewed.status).toBe(400);
    expect(revoked.status).toBe(204);
    expect(withStoreCalls).toBe(0);
    expect(h.connections.opens).toBe(0);
  });

  it('still revokes and publishes the bot side when the personal revoke rejects', async () => {
    const h = harness();
    const id = randomUUID();
    const runtimeRevoke = vi.fn<RuntimeDelegations['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      throw new Error('personal store refused');
    });
    const botRevoke = vi.fn<BotRuntimeStore['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return { entries: [revocationEntry(id)] };
    });
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botPublish = vi.fn<BotRuntime['publish']>(async entries => {
      expect(entries).toEqual([revocationEntry(id)]);
      return 'published';
    });
    const runtime = runtimeStore({ withStore: h.withStore, revoke: runtimeRevoke });
    const bot = botRuntimeStore({ withStore: h.withStore, revoke: botRevoke }, botPublish);

    const { result: response, logs } = await withCapturedErrors(() =>
      handleRuntimeDelegation(
        h.request('revoke', id),
        'revoke',
        h.deps(runtime, runtimePublish, bot)
      )
    );

    expect(response.status).toBe(503);
    expect(h.connections.opens).toBe(1);
    expect(botRevoke).toHaveBeenCalledWith(expect.objectContaining({ id }), sharedStore);
    expect(runtimePublish).not.toHaveBeenCalled();
    expect(botPublish).toHaveBeenCalledWith([revocationEntry(id)]);
    expect(logs).toEqual([
      {
        event: 'uts.oauth.failed',
        endpoint: 'runtime_delegation_revoke_personal',
        error: 'Error',
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(id);
    expect(JSON.stringify(logs)).not.toContain('personal store refused');
  });

  it('returns 503 when the bot revoke rejects after an empty personal revoke', async () => {
    const h = harness();
    const id = randomUUID();
    const runtimeRevoke = vi.fn<RuntimeDelegations['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      return [];
    });
    const botRevoke = vi.fn<BotRuntimeStore['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      throw new Error('bot store refused');
    });
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtime = runtimeStore({ withStore: h.withStore, revoke: runtimeRevoke });
    const bot = botRuntimeStore({ withStore: h.withStore, revoke: botRevoke }, botPublish);

    const { result: response, logs } = await withCapturedErrors(() =>
      handleRuntimeDelegation(
        h.request('revoke', id),
        'revoke',
        h.deps(runtime, runtimePublish, bot)
      )
    );

    expect(response.status).toBe(503);
    expect(h.connections.opens).toBe(1);
    expect(botRevoke).toHaveBeenCalledOnce();
    expect(runtimePublish).not.toHaveBeenCalled();
    expect(botPublish).not.toHaveBeenCalled();
    expect(logs).toEqual([
      {
        event: 'uts.oauth.failed',
        endpoint: 'runtime_delegation_revoke_bot',
        error: 'Error',
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(id);
    expect(JSON.stringify(logs)).not.toContain('bot store refused');
  });

  it('returns 503 when the shared store cannot be opened for revocation', async () => {
    const h = harness();
    const id = randomUUID();
    const withStore = async (): Promise<never> => {
      throw new Error('connection refused');
    };
    const runtimeRevoke = vi.fn<RuntimeDelegations['revoke']>(async () => []);
    const botRevoke = vi.fn<BotRuntimeStore['revoke']>(async () => ({ entries: [] }));
    const publish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtime = runtimeStore({ withStore, revoke: runtimeRevoke });
    const bot = botRuntimeStore({ withStore, revoke: botRevoke }, publish);

    const { result: response, logs } = await withCapturedErrors(() =>
      handleRuntimeDelegation(h.request('revoke', id), 'revoke', h.deps(runtime, publish, bot))
    );

    expect(response.status).toBe(503);
    expect(runtimeRevoke).not.toHaveBeenCalled();
    expect(botRevoke).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(logs).toEqual([
      {
        event: 'uts.oauth.failed',
        endpoint: 'runtime_delegation_revoke_store',
        error: 'Error',
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(id);
    expect(JSON.stringify(logs)).not.toContain('connection refused');
  });

  it('attributes an IdentityStoreError during revoke without leaking sensitive data', async () => {
    const h = harness();
    const id = randomUUID();
    const runtimeRevoke = vi.fn<RuntimeDelegations['revoke']>(async (_input, store) => {
      expect(store).toBe(sharedStore);
      throw new IdentityStoreError('retryable', {
        sqlState: '40001',
        constraint: 'runtime_leases_pkey',
        table: 'runtime_leases',
        systemCode: undefined,
      });
    });
    const botRevoke = vi.fn<BotRuntimeStore['revoke']>(async () => ({ entries: [] }));
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtime = runtimeStore({ withStore: h.withStore, revoke: runtimeRevoke });
    const bot = botRuntimeStore({ withStore: h.withStore, revoke: botRevoke }, botPublish);

    const { result: response, logs } = await withCapturedErrors(() =>
      handleRuntimeDelegation(
        h.request('revoke', id),
        'revoke',
        h.deps(runtime, runtimePublish, bot)
      )
    );

    expect(response.status).toBe(503);
    expect(logs).toEqual([
      {
        event: 'uts.oauth.store_failed',
        endpoint: 'runtime_delegation_revoke_personal',
        failure: 'retryable',
        sqlState: '40001',
        constraint: 'runtime_leases_pkey',
      },
    ]);
    expect(JSON.stringify(logs)).not.toContain(id);
    expect(JSON.stringify(logs)).not.toContain('identity store retryable failure');
  });
});
