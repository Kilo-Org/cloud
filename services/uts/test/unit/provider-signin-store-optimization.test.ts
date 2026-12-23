import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore } from '../../src/db/client';
import type * as FlowStoreModule from '../../src/signin/providers/flow-store';
import type * as SignUpStoreModule from '../../src/signin/signup/store';
import { identityStoreProviderSignIn } from '../../src/signin/providers/store';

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
