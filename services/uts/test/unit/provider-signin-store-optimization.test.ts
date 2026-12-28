import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, IdentityStoreSession } from '../../src/db/client';
import type * as FlowStoreModule from '../../src/signin/providers/flow-store';
import type * as SignUpStoreModule from '../../src/signin/signup/store';
import {
  identityStoreProviderSignIn,
  providerSignInAccess,
} from '../../src/signin/providers/store';
import type { StartEmailInput } from '../../src/signin/providers/store';
import type { SsoAuthority } from '../../src/sso-authority/ports';

const spies = vi.hoisted(() => ({
  consumeFlow: vi.fn(),
  claimWebLink: vi.fn(),
  beginSignUp: vi.fn(),
  consumeSignUp: vi.fn(),
}));

vi.mock('../../src/signin/providers/flow-store', async importOriginal => {
  const actual = await importOriginal<typeof FlowStoreModule>();
  return { ...actual, consumeFlow: spies.consumeFlow, claimWebLink: spies.claimWebLink };
});

vi.mock('../../src/signin/signup/store', async importOriginal => {
  const actual = await importOriginal<typeof SignUpStoreModule>();
  return {
    ...actual,
    beginSignUp: spies.beginSignUp,
    consumeSignUp: spies.consumeSignUp,
  };
});

const HANDLE = { handle: 'db' };

function fakeStore() {
  const counts = { drizzle: 0, transactions: 0 };
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => {
      counts.drizzle++;
      return await work(HANDLE);
    },
    transaction: async (work: (db: unknown) => Promise<unknown>) => {
      counts.transactions++;
      return await work(HANDLE);
    },
  } as unknown as IdentityStore;
  return { store, counts };
}

beforeEach(() => {
  vi.clearAllMocks();
});

describe('provider sign-in single-statement write paths', () => {
  it('runs consumeFlow without a transaction and preserves its result and arguments', async () => {
    spies.consumeFlow.mockResolvedValue(true);
    const { store, counts } = fakeStore();
    const providerSignIn = identityStoreProviderSignIn(store, null);
    const state = new Uint8Array(32).fill(1);
    const binder = new Uint8Array(32).fill(2);

    await expect(providerSignIn.consumeFlow(state, binder, 'github')).resolves.toBe(true);
    expect(spies.consumeFlow).toHaveBeenCalledWith(HANDLE, state, binder, 'github');
    expect(counts).toEqual({ drizzle: 1, transactions: 0 });

    spies.consumeFlow.mockResolvedValue(false);
    await expect(providerSignIn.consumeFlow(state, binder, 'github')).resolves.toBe(false);
    expect(counts).toEqual({ drizzle: 2, transactions: 0 });
  });

  it('runs beginSignUp without a transaction and returns the inserted credential', async () => {
    spies.beginSignUp.mockResolvedValue({ id: 'signup_1', secret: 'secret' });
    const { store, counts } = fakeStore();
    const providerSignIn = identityStoreProviderSignIn(store, null);
    const input = { provider: 'github' } as never;

    await expect(providerSignIn.beginSignUp(input)).resolves.toEqual({
      id: 'signup_1',
      secret: 'secret',
    });
    expect(spies.beginSignUp).toHaveBeenCalledWith(HANDLE, input);
    expect(counts).toEqual({ drizzle: 1, transactions: 0 });
  });

  it('runs an OpenAI beginSignUp in a transaction, which holds its logout check', async () => {
    spies.beginSignUp.mockResolvedValue(null);
    const { store, counts } = fakeStore();
    const providerSignIn = identityStoreProviderSignIn(store, null);

    await expect(providerSignIn.beginSignUp({ provider: 'openai' } as never)).resolves.toBeNull();
    expect(counts).toEqual({ drizzle: 0, transactions: 1 });
  });

  it('runs consumeSignUp without a transaction and resolves void', async () => {
    spies.consumeSignUp.mockResolvedValue(undefined);
    const { store, counts } = fakeStore();
    const providerSignIn = identityStoreProviderSignIn(store, null);
    const cookieHash = new Uint8Array(32).fill(3);

    await expect(providerSignIn.consumeSignUp('signup_1', cookieHash)).resolves.toBeUndefined();
    expect(spies.consumeSignUp).toHaveBeenCalledWith(HANDLE, 'signup_1', cookieHash);
    expect(counts).toEqual({ drizzle: 1, transactions: 0 });
  });

  it('keeps multi-statement claimWebLink inside a transaction', async () => {
    spies.claimWebLink.mockResolvedValue({ outcome: 'local' });
    const { store, counts } = fakeStore();
    const providerSignIn = identityStoreProviderSignIn(store, null);
    const input = { provider: 'github' } as never;

    await expect(providerSignIn.claimWebLink!(input)).resolves.toEqual({ outcome: 'local' });
    expect(spies.claimWebLink).toHaveBeenCalledWith(HANDLE, input, undefined);
    expect(counts).toEqual({ drizzle: 0, transactions: 1 });
  });
});

describe('provider sign-in lazy connection scope', () => {
  it('opens no client for scoped work that runs no statement', async () => {
    const events: string[] = [];
    const session: IdentityStoreSession = {
      scope: async work => {
        events.push('scope');
        return await work();
      },
      access: async () => {
        events.push('access');
        throw new Error('unexpected access');
      },
      track: async work => work,
      release: () => {
        events.push('release');
      },
    };
    const access = providerSignInAccess(
      'unused',
      { waitUntil: () => undefined },
      null,
      {},
      session
    );

    await expect(access(async () => 'no statements')).resolves.toBe('no statements');
    expect(events).toEqual(['scope']);
  });

  it('releases before the domain SSO check and checks out no client when SSO is required', async () => {
    const events: string[] = [];
    const { store, counts } = fakeStore();
    const sso = vi.fn<SsoAuthority>(async request => {
      events.push(`sso:${request.kind}`);
      return {
        outcome: 'ok' as const,
        appOrganizationId: '00000000-0000-0000-0000-000000000000',
        orgName: 'Acme',
        workosOrganizationId: 'org_1',
        workosConnectionIds: ['conn_1'],
        workosConnectionId: 'conn_1',
        verifiedDomains: ['example.com'],
        enforcement: 'required',
      };
    });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso }, () =>
      events.push('release')
    );

    await expect(
      provider.startEmail({ email: 'user@example.com' } as StartEmailInput)
    ).resolves.toEqual({ outcome: 'sso_required' });
    expect(counts).toEqual({ drizzle: 0, transactions: 0 });
    expect(events).toEqual(['release', 'sso:domain']);
  });

  it('uses a prefetched email method without a pre-transaction query and releases before SSO', async () => {
    const events: string[] = [];
    const counts = { drizzle: 0, transactions: 0 };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => {
        counts.drizzle++;
        return await work(HANDLE);
      },
      transaction: async () => {
        counts.transactions++;
        throw new Error('transaction-probe');
      },
    } as unknown as IdentityStore;
    const sso = vi.fn<SsoAuthority>(async request => {
      events.push(`sso:${request.kind}`);
      return { outcome: 'not_found' as const };
    });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso }, () =>
      events.push('release')
    );
    const method = { id: 'account-1', email: 'user@example.com', importedAt: null };

    await expect(
      provider.finishResolvedEmail({
        environment: 'development',
        sessionTokenHash: new Uint8Array(32).fill(3),
        network: {
          userAgent: 'test browser',
          clientIp: '192.0.2.10',
          asn: 64500,
          country: 'DE',
          city: 'Berlin',
        },
        proof: {
          outcome: 'redeemed_email',
          returnTo: '/signin/done',
          email: 'user@example.com',
          turnstilePassed: false,
          bound: true,
        },
        method: 'email_code',
        expectedAccount: 'account-1',
        prefetchedMethod: method,
      })
    ).rejects.toThrow('transaction-probe');
    expect(counts).toEqual({ drizzle: 0, transactions: 1 });
    expect(events).toEqual(['release', 'sso:domain']);
  });

  it('releases after prefetch and before outbound authority checks in completeFlow', async () => {
    const events: string[] = [];
    let resolveMethodQuery!: (rows: unknown[]) => void;
    const methodRows = new Promise<unknown[]>(resolve => {
      resolveMethodQuery = resolve;
    });
    let queryCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => {
              queryCount++;
              return queryCount === 1 ? methodRows : Promise.resolve([{ connection: null }]);
            },
          }),
        }),
      }),
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => {
        events.push('drizzle');
        return await work(db);
      },
      transaction: async () => {
        events.push('transaction');
        throw new Error('transaction-probe');
      },
    } as unknown as IdentityStore;
    let resolveAuthority!: (answer: Awaited<ReturnType<SsoAuthority>>) => void;
    const sso = vi.fn<SsoAuthority>(async request => {
      events.push(`sso:${request.kind}`);
      if (request.kind === 'connection') {
        return await new Promise<Awaited<ReturnType<SsoAuthority>>>(resolve => {
          resolveAuthority = resolve;
        });
      }
      return { outcome: 'not_found' as const };
    });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso }, () =>
      events.push('release')
    );

    const completion = provider.completeFlow({
      provider: 'workos',
      identity: {
        subject: 'user_1',
        email: 'user@example.com',
        emailProven: true,
        workosConnectionId: 'conn_1',
      },
      environment: 'development',
      stateHash: new Uint8Array(32).fill(1),
      binderHash: new Uint8Array(32).fill(2),
      sessionTokenHash: new Uint8Array(32).fill(3),
      returnTo: '/done',
    } as never);

    // The connection authority and the DB prefetch both start before either settles.
    await vi.waitFor(() => expect(events).toEqual(['sso:connection', 'drizzle']));
    // The prefetch settles while the connection authority is still pending: release happens
    // immediately, before the domain SSO check starts and without waiting for the authority.
    resolveMethodQuery([{ id: 'account-1', email: 'user@example.com', importedAt: null }]);
    await vi.waitFor(() =>
      expect(events).toEqual(['sso:connection', 'drizzle', 'release', 'sso:domain'])
    );
    expect(events).not.toContain('transaction');

    resolveAuthority({ outcome: 'not_found' });
    await expect(completion).rejects.toThrow('transaction-probe');
    expect(events).toEqual(['sso:connection', 'drizzle', 'release', 'sso:domain', 'transaction']);
  });

  it('rejects completeFlow with the authority error when authority fails before prefetch settles', async () => {
    const events: string[] = [];
    let resolveMethodQuery!: (rows: unknown[]) => void;
    const methodRows = new Promise<unknown[]>(resolve => {
      resolveMethodQuery = resolve;
    });
    let queryCount = 0;
    const db = {
      select: () => ({
        from: () => ({
          innerJoin: () => ({
            where: () => {
              queryCount++;
              return queryCount === 1 ? methodRows : Promise.resolve([{ connection: null }]);
            },
          }),
        }),
      }),
    };
    const store = {
      drizzle: async (work: (db: unknown) => Promise<unknown>) => await work(db),
      transaction: async () => {
        events.push('transaction');
        throw new Error('unexpected transaction');
      },
    } as unknown as IdentityStore;
    const sso = vi.fn<SsoAuthority>(async request => {
      if (request.kind === 'connection') throw new Error('authority-failed');
      return { outcome: 'not_found' as const };
    });
    const provider = identityStoreProviderSignIn(store, null, { freshSso: sso }, () =>
      events.push('release')
    );

    const completion = provider.completeFlow({
      provider: 'workos',
      identity: {
        subject: 'user_1',
        email: 'user@example.com',
        emailProven: true,
        workosConnectionId: 'conn_1',
      },
      environment: 'development',
      stateHash: new Uint8Array(32).fill(1),
      binderHash: new Uint8Array(32).fill(2),
      sessionTokenHash: new Uint8Array(32).fill(3),
      returnTo: '/done',
    } as never);

    // The authority rejects while the prefetch is still pending. Give any unhandled rejection a
    // chance to surface before the prefetch settles.
    await new Promise(resolve => setTimeout(resolve, 0));
    resolveMethodQuery([{ id: 'account-1', email: 'user@example.com', importedAt: null }]);
    await expect(completion).rejects.toThrow('authority-failed');
    expect(events).not.toContain('transaction');
  });
});
