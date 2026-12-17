import { randomUUID } from 'node:crypto';
import {
  UTS_ENDPOINTS,
  UTS_RUNTIME_DELEGATION_ACTOR,
  UTS_RUNTIME_DELEGATION_PATHS,
  UTS_RUNTIME_DELEGATION_STS_SCOPE,
} from '@kilocode/uts-contracts';
import { describe, expect, it, vi } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import type { UtsConfig } from '../../src/env';
import {
  renewBotRuntime,
  type BotRuntime,
  type BotRuntimeStore,
} from '../../src/exchange/bot-runtime';
import { handleRuntimeDelegation } from '../../src/exchange/delegation-route';
import type { PepperProof, RuntimeDelegations } from '../../src/exchange/delegations';
import { newExchangeWindows } from '../../src/exchange/limits';
import type { FeedEntry } from '../../src/revocation/entries';
import type { SignerAccess } from '../../src/token/mint';

const config: UtsConfig = {
  environment: 'development',
  endpoints: UTS_ENDPOINTS.development,
  jurisdiction: 'none',
  relyingParty: { rpId: 'app.kilo.ai', origins: [UTS_ENDPOINTS.development.issuer] },
  managerBaseUrl: null,
  loginRotation: { status: 'off' },
};

const NOW_MS = 1_800_000_000_000;
const identityStore = { marker: 'shared-connection' } as unknown as IdentityStore;
const pepperProof: PepperProof = { generation: 1, tag: new Uint8Array(32) };

function connectionTracker() {
  let active = 0;
  let opens = 0;
  const withStore = async <Result>(
    work: (store: IdentityStore) => Promise<Result>
  ): Promise<Result> => {
    opens++;
    active++;
    try {
      return await work(identityStore);
    } finally {
      active--;
    }
  };
  return {
    withStore,
    get active() {
      return active;
    },
    get opens() {
      return opens;
    },
  };
}

function runtimeEntry(id: string): FeedEntry {
  return {
    kind: 'runtime_lease',
    id,
    revokedBefore: null,
    revokedAt: NOW_MS - 1_000,
    expiresAt: NOW_MS + 60_000,
  };
}

function botEntry(id: string): FeedEntry {
  return {
    kind: 'workflow_grant',
    id,
    revokedBefore: null,
    revokedAt: NOW_MS - 1_000,
    expiresAt: NOW_MS + 60_000,
  };
}

function request(operation: 'renew' | 'revoke', id: string) {
  return new Request(`${config.endpoints.issuer}${UTS_RUNTIME_DELEGATION_PATHS[operation]}`, {
    method: 'POST',
    headers: { Authorization: 'Bearer renew.fixture', 'Content-Type': 'application/json' },
    body: JSON.stringify({ delegation_id: id }),
  });
}

const callers = async (header: string | null, scope: string) =>
  header === 'Bearer renew.fixture' && scope === UTS_RUNTIME_DELEGATION_STS_SCOPE
    ? ({ status: 'verified', workload: UTS_RUNTIME_DELEGATION_ACTOR } as const)
    : ({ status: 'invalid' } as const);

function depsFor(options: {
  runtime: RuntimeDelegations | undefined;
  runtimePublish?: BotRuntime['publish'];
  botRuntime?: BotRuntime;
  sign?: SignerAccess;
}) {
  return {
    config,
    callers,
    runtime:
      options.runtime === undefined
        ? undefined
        : {
            store: options.runtime,
            pepper: async () => pepperProof,
            publish: options.runtimePublish ?? (async () => 'published' as const),
          },
    ...(options.botRuntime === undefined ? {} : { botRuntime: options.botRuntime }),
    sign: options.sign ?? (async () => ({ status: 'signed' as const, tokens: ['personal-token'] })),
    now: () => NOW_MS,
    windows: newExchangeWindows(),
  };
}

const defaultBotPublish: BotRuntime['publish'] = async () => 'published';
const defaultBotSign: SignerAccess = async () => ({ status: 'signed', tokens: ['bot-token'] });
const botWithStore = async <Result>(
  work: (store: IdentityStore) => Promise<Result>
): Promise<Result> => work(identityStore);

function makeBotRuntime(
  store: BotRuntimeStore,
  overrides: {
    validateLink?: BotRuntime['validateLink'];
    publish?: BotRuntime['publish'];
    sign?: SignerAccess;
  } = {}
): BotRuntime {
  return {
    config,
    store,
    validateLink: overrides.validateLink ?? (async () => 'valid'),
    publish: overrides.publish ?? defaultBotPublish,
    sign: overrides.sign ?? defaultBotSign,
  };
}

describe('runtime delegation route connection reuse', () => {
  it('shares one identity store across bot renewal and signs after closing it', async () => {
    const id = randomUUID();
    const grantId = randomUUID();
    const target = `installation:${randomUUID()}` as `installation:${string}`;
    const runtimeConnections = connectionTracker();
    const botConnections = connectionTracker();
    const renew = vi.fn<RuntimeDelegations['renew']>(async () => null);
    const read = vi.fn<BotRuntimeStore['read']>(async () => ({
      grantId,
      subject: 'account-subject',
      purpose: 'slack-bot' as const,
      target,
      organizationId: null,
    }));
    const issue = vi.fn<BotRuntimeStore['issue']>(async () => ({
      outcome: 'issued' as const,
      grant_id: grantId,
      subject: 'account-subject',
      organization_id: null,
      purpose: 'slack-bot' as const,
      token_id: randomUUID(),
      lifetime_seconds: 300,
    }));
    const runtimeStore: RuntimeDelegations = {
      withStore: runtimeConnections.withStore,
      create: vi.fn<RuntimeDelegations['create']>(),
      renew,
      revoke: vi.fn<RuntimeDelegations['revoke']>(async () => []),
    };
    const botStore: BotRuntimeStore = {
      withStore: botConnections.withStore,
      register: vi.fn<BotRuntimeStore['register']>(),
      read,
      issue,
      revoke: vi.fn<BotRuntimeStore['revoke']>(async () => ({ entries: [] })),
    };
    const sign = vi.fn<SignerAccess>(async () => {
      expect(runtimeConnections.active).toBe(0);
      expect(botConnections.active).toBe(0);
      return { status: 'signed', tokens: ['bot-token'] };
    });

    const response = await handleRuntimeDelegation(
      request('renew', id),
      'renew',
      depsFor({
        runtime: runtimeStore,
        botRuntime: makeBotRuntime(botStore, { sign }),
      })
    );

    expect(response.status).toBe(200);
    expect(response.headers.get('Pragma')).toBe('no-cache');
    expect(await response.json()).toMatchObject({ access_token: 'bot-token' });
    expect(runtimeConnections.opens).toBe(1);
    expect(botConnections.opens).toBe(0);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(renew.mock.calls[0]?.[1]).toBe(identityStore);
    expect(read).toHaveBeenCalledTimes(1);
    expect(read.mock.calls[0]?.[1]).toBe(identityStore);
    expect(issue).toHaveBeenCalledTimes(1);
    expect(issue.mock.calls[0]?.[1]).toBe(identityStore);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it('closes the personal renewal connection before invoking the signer', async () => {
    const id = randomUUID();
    const grantId = randomUUID();
    const connections = connectionTracker();
    const renew = vi.fn<RuntimeDelegations['renew']>(async () => ({
      outcome: 'issued' as const,
      token_id: randomUUID(),
      account_id: 'account-subject',
      client_id: 'kilo-web',
      grant_id: grantId,
      org_id: null,
      lifetime_seconds: 300,
    }));
    const store: RuntimeDelegations = {
      withStore: connections.withStore,
      create: vi.fn<RuntimeDelegations['create']>(),
      renew,
      revoke: vi.fn<RuntimeDelegations['revoke']>(async () => []),
    };
    const sign = vi.fn<SignerAccess>(async () => {
      expect(connections.active).toBe(0);
      return { status: 'signed', tokens: ['personal-token'] };
    });

    const response = await handleRuntimeDelegation(
      request('renew', id),
      'renew',
      depsFor({ runtime: store, sign })
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ access_token: 'personal-token' });
    expect(connections.opens).toBe(1);
    expect(renew).toHaveBeenCalledTimes(1);
    expect(renew.mock.calls[0]?.[1]).toBe(identityStore);
    expect(sign).toHaveBeenCalledTimes(1);
  });

  it.each(['initial', 'retried'] as const)(
    'short-circuits the bot store on a %s personal delegation revoke',
    async stage => {
      const id = randomUUID();
      const attempts = stage === 'retried' ? 2 : 1;
      const connections = connectionTracker();
      const botConnections = connectionTracker();
      const revokeRuntime = vi.fn<RuntimeDelegations['revoke']>(async () => [runtimeEntry(id)]);
      const revokeBot = vi.fn<BotRuntimeStore['revoke']>(async () => ({
        entries: [botEntry(id)],
      }));
      const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
      const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
      const runtimeStore: RuntimeDelegations = {
        withStore: connections.withStore,
        create: vi.fn<RuntimeDelegations['create']>(),
        renew: vi.fn<RuntimeDelegations['renew']>(async () => null),
        revoke: revokeRuntime,
      };
      const botStore: BotRuntimeStore = {
        withStore: botConnections.withStore,
        register: vi.fn<BotRuntimeStore['register']>(),
        read: vi.fn<BotRuntimeStore['read']>(async () => null),
        issue: vi.fn<BotRuntimeStore['issue']>(async () => null),
        revoke: revokeBot,
      };

      for (let attempt = 0; attempt < attempts; attempt++) {
        const response = await handleRuntimeDelegation(
          request('revoke', id),
          'revoke',
          depsFor({
            runtime: runtimeStore,
            runtimePublish,
            botRuntime: makeBotRuntime(botStore, { publish: botPublish }),
          })
        );
        expect(response.status).toBe(204);
      }

      expect(connections.opens).toBe(attempts);
      expect(botConnections.opens).toBe(0);
      expect(revokeRuntime).toHaveBeenCalledTimes(attempts);
      expect(revokeRuntime.mock.calls[0]?.[1]).toBe(identityStore);
      expect(revokeBot).not.toHaveBeenCalled();
      expect(runtimePublish).toHaveBeenCalledTimes(attempts);
      expect(runtimePublish).toHaveBeenCalledWith([runtimeEntry(id)]);
      expect(botPublish).not.toHaveBeenCalled();
    }
  );

  it('revokes non-personal delegations through the bot store on one connection', async () => {
    const id = randomUUID();
    const connections = connectionTracker();
    const botConnections = connectionTracker();
    const revokeRuntime = vi.fn<RuntimeDelegations['revoke']>(async () => []);
    const revokeBot = vi.fn<BotRuntimeStore['revoke']>(async () => ({
      entries: [botEntry(id)],
    }));
    const runtimePublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtimeStore: RuntimeDelegations = {
      withStore: connections.withStore,
      create: vi.fn<RuntimeDelegations['create']>(),
      renew: vi.fn<RuntimeDelegations['renew']>(async () => null),
      revoke: revokeRuntime,
    };
    const botStore: BotRuntimeStore = {
      withStore: botConnections.withStore,
      register: vi.fn<BotRuntimeStore['register']>(),
      read: vi.fn<BotRuntimeStore['read']>(async () => null),
      issue: vi.fn<BotRuntimeStore['issue']>(async () => null),
      revoke: revokeBot,
    };

    const response = await handleRuntimeDelegation(
      request('revoke', id),
      'revoke',
      depsFor({
        runtime: runtimeStore,
        runtimePublish,
        botRuntime: makeBotRuntime(botStore, { publish: botPublish }),
      })
    );

    expect(response.status).toBe(204);
    expect(connections.opens).toBe(1);
    expect(botConnections.opens).toBe(0);
    expect(revokeRuntime).toHaveBeenCalledTimes(1);
    expect(revokeRuntime.mock.calls[0]?.[1]).toBe(identityStore);
    expect(revokeBot).toHaveBeenCalledTimes(1);
    expect(revokeBot.mock.calls[0]?.[1]).toBe(identityStore);
    expect(runtimePublish).not.toHaveBeenCalled();
    expect(botPublish).toHaveBeenCalledWith([botEntry(id)]);
    expect(connections.active).toBe(0);
    expect(botConnections.active).toBe(0);
  });

  it('uses the bot store connection when the personal runtime is disabled', async () => {
    const id = randomUUID();
    const botConnections = connectionTracker();
    const revokeBot = vi.fn<BotRuntimeStore['revoke']>(async () => ({
      entries: [botEntry(id)],
    }));
    const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const botStore: BotRuntimeStore = {
      withStore: botConnections.withStore,
      register: vi.fn<BotRuntimeStore['register']>(),
      read: vi.fn<BotRuntimeStore['read']>(async () => null),
      issue: vi.fn<BotRuntimeStore['issue']>(async () => null),
      revoke: revokeBot,
    };

    const response = await handleRuntimeDelegation(
      request('revoke', id),
      'revoke',
      depsFor({
        runtime: undefined,
        botRuntime: makeBotRuntime(botStore, { publish: botPublish }),
      })
    );

    expect(response.status).toBe(204);
    expect(botConnections.opens).toBe(1);
    expect(revokeBot).toHaveBeenCalledTimes(1);
    expect(revokeBot.mock.calls[0]?.[1]).toBe(identityStore);
    expect(botPublish).toHaveBeenCalledWith([botEntry(id)]);
    expect(botConnections.active).toBe(0);
  });

  it('keeps disabled-runtime renewals as invalid_grant without opening a store', async () => {
    const id = randomUUID();
    const botConnections = connectionTracker();
    const botStore: BotRuntimeStore = {
      withStore: botConnections.withStore,
      register: vi.fn<BotRuntimeStore['register']>(),
      read: vi.fn<BotRuntimeStore['read']>(async () => null),
      issue: vi.fn<BotRuntimeStore['issue']>(async () => null),
      revoke: vi.fn<BotRuntimeStore['revoke']>(async () => ({ entries: [] })),
    };

    const response = await handleRuntimeDelegation(
      request('renew', id),
      'renew',
      depsFor({ runtime: undefined, botRuntime: makeBotRuntime(botStore) })
    );

    expect(response.status).toBe(400);
    expect(botConnections.opens).toBe(0);
  });

  it('returns not_found when both runtime stores are disabled', async () => {
    const response = await handleRuntimeDelegation(
      request('revoke', randomUUID()),
      'revoke',
      depsFor({ runtime: undefined })
    );

    expect(response.status).toBe(404);
  });

  it('still revokes the bot lease when the personal revoke fails and reports 503', async () => {
    const id = randomUUID();
    const connections = connectionTracker();
    const revokeRuntime = vi.fn<RuntimeDelegations['revoke']>(async () => {
      throw new Error('personal revoke failed');
    });
    const revokeBot = vi.fn<BotRuntimeStore['revoke']>(async () => ({
      entries: [botEntry(id)],
    }));
    const botPublish = vi.fn<BotRuntime['publish']>(async () => 'published');
    const runtimeStore: RuntimeDelegations = {
      withStore: connections.withStore,
      create: vi.fn<RuntimeDelegations['create']>(),
      renew: vi.fn<RuntimeDelegations['renew']>(async () => null),
      revoke: revokeRuntime,
    };
    const botStore: BotRuntimeStore = {
      withStore: botWithStore,
      register: vi.fn<BotRuntimeStore['register']>(),
      read: vi.fn<BotRuntimeStore['read']>(async () => null),
      issue: vi.fn<BotRuntimeStore['issue']>(async () => null),
      revoke: revokeBot,
    };

    const response = await handleRuntimeDelegation(
      request('revoke', id),
      'revoke',
      depsFor({
        runtime: runtimeStore,
        botRuntime: makeBotRuntime(botStore, { publish: botPublish }),
      })
    );

    expect(response.status).toBe(503);
    expect(connections.opens).toBe(1);
    expect(revokeBot).toHaveBeenCalledTimes(1);
    expect(revokeBot.mock.calls[0]?.[1]).toBe(identityStore);
    expect(botPublish).toHaveBeenCalledWith([botEntry(id)]);
  });

  it('returns renewBotRuntime responses for direct callers that open their own store', async () => {
    const id = randomUUID();
    const grantId = randomUUID();
    const read = vi.fn<BotRuntimeStore['read']>(async () => ({
      grantId,
      subject: 'account-subject',
      purpose: 'slack-bot' as const,
      target: `installation:${randomUUID()}` as `installation:${string}`,
      organizationId: null,
    }));
    const issue = vi.fn<BotRuntimeStore['issue']>(async () => ({
      outcome: 'issued' as const,
      grant_id: grantId,
      subject: 'account-subject',
      organization_id: null,
      purpose: 'slack-bot' as const,
      token_id: randomUUID(),
      lifetime_seconds: 300,
    }));
    const botStore: BotRuntimeStore = {
      withStore: botWithStore,
      register: vi.fn<BotRuntimeStore['register']>(),
      read,
      issue,
      revoke: vi.fn<BotRuntimeStore['revoke']>(async () => ({ entries: [] })),
    };

    const response = await renewBotRuntime(makeBotRuntime(botStore), id, pepperProof, () => NOW_MS);

    expect(response.status).toBe(200);
    expect(response.headers.get('Pragma')).toBe('no-cache');
    expect(await response.json()).toMatchObject({ access_token: 'bot-token' });
    expect(read.mock.calls[0]?.[1]).toBeUndefined();
    expect(issue.mock.calls[0]?.[1]).toBeUndefined();
  });
});
