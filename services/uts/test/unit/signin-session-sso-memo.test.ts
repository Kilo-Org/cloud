import { afterEach, describe, expect, it, vi } from 'vitest';
import type { IdentityStore, IdentityStoreSession, WaitUntil } from '../../src/db/client';
import { identityStoreSignIn, signInAccess } from '../../src/signin/store';
import type { SsoAuthority } from '../../src/sso-authority/ports';

const ACCOUNT = 'acct_1';
const CONNECTION = 'conn_1';
const HASH = new Uint8Array(32).fill(7);
const context: WaitUntil = { waitUntil: () => undefined };

function okResponse(connection = CONNECTION) {
  return {
    outcome: 'ok' as const,
    appOrganizationId: 'org_1',
    orgName: 'Org',
    workosOrganizationId: 'workos_org_1',
    workosConnectionIds: [connection],
    workosConnectionId: connection,
    verifiedDomains: [],
    enforcement: 'required' as const,
  };
}

type QueryKind = 'sessionTarget' | 'deviceTarget' | 'other';

function fakeStore(handler: (kind: QueryKind) => unknown[] | Promise<unknown[]> = defaultRows) {
  const counts = { sessionTarget: 0, deviceTarget: 0, other: 0, transactions: 0 };
  const db = {
    select(fields?: Record<string, unknown>) {
      const builder = {
        from() {
          return builder;
        },
        innerJoin() {
          return builder;
        },
        leftJoin() {
          return builder;
        },
        where() {
          return builder;
        },
        orderBy() {
          return builder;
        },
        limit() {
          return builder;
        },
        for() {
          return builder;
        },
        then(onFulfilled?: (value: unknown) => unknown, onRejected?: (reason: unknown) => unknown) {
          const kind: QueryKind =
            fields !== undefined && 'connection' in fields
              ? 'sessionTarget'
              : fields !== undefined && 'orgId' in fields
                ? 'deviceTarget'
                : 'other';
          counts[kind]++;
          return Promise.resolve()
            .then(() => handler(kind))
            .then(onFulfilled, onRejected);
        },
      };
      return builder;
    },
  };
  const store = {
    drizzle: async (work: (db: unknown) => Promise<unknown>) => await work(db),
    transaction: async () => {
      counts.transactions++;
      return { outcome: 'no_session' };
    },
  } as unknown as IdentityStore;
  return { store, counts };
}

function defaultRows(kind: QueryKind): unknown[] {
  return kind === 'sessionTarget' ? [{ accountId: ACCOUNT, connection: CONNECTION }] : [];
}

function sessionFor(store: IdentityStore): IdentityStoreSession {
  return {
    access: async (work: (identityStore: IdentityStore) => Promise<unknown>) => await work(store),
  } as unknown as IdentityStoreSession;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(res => {
    resolve = res;
  });
  return { promise, resolve };
}

const flush = async (): Promise<void> => {
  await new Promise<void>(resolve => setTimeout(resolve, 0));
};

function stepUpInput(sessionTokenHash: Uint8Array) {
  return {
    ceremony: 'step_up' as const,
    challengeHash: new Uint8Array(32),
    rpId: 'app.example.com',
    sessionTokenHash,
    newUserHandle: null,
  };
}

function hashOf(index: number): Uint8Array {
  return new Uint8Array(32).fill(index % 256);
}

function connectionOf(input: Parameters<SsoAuthority>[0]): string {
  return input.kind === 'connection' ? input.workosConnectionId : input.kind;
}

const deviceEntry = {
  userCodeHash: new Uint8Array(32).fill(1),
  sessionTokenHash: HASH,
  clientIp: null,
  rpId: 'app.example.com',
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe('signInAccess session SSO memoization', () => {
  it('dedupes target and connection authority for equal session bytes within one access', async () => {
    const { store, counts } = fakeStore();
    let ssoCalls = 0;
    const sso: SsoAuthority = async () => {
      ssoCalls++;
      return okResponse();
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(async signIn => {
      await signIn.createChallenge(stepUpInput(new Uint8Array(32).fill(7)));
      await signIn.createChallenge(stepUpInput(new Uint8Array(32).fill(7)));
    });

    expect(counts.sessionTarget).toBe(1);
    expect(ssoCalls).toBe(1);
  });

  it('coalesces concurrent in-flight lookups for the same session', async () => {
    const target = deferred<unknown[]>();
    const authority = deferred<ReturnType<typeof okResponse>>();
    const { store, counts } = fakeStore(kind => (kind === 'sessionTarget' ? target.promise : []));
    let ssoCalls = 0;
    const sso: SsoAuthority = () => {
      ssoCalls++;
      return authority.promise;
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(async signIn => {
      const first = signIn.createChallenge(stepUpInput(new Uint8Array(32).fill(7)));
      const second = signIn.createChallenge(stepUpInput(new Uint8Array(32).fill(7)));
      await flush();
      expect(counts.sessionTarget).toBe(1);
      expect(ssoCalls).toBe(0);

      target.resolve([{ accountId: ACCOUNT, connection: CONNECTION }]);
      await flush();
      expect(ssoCalls).toBe(1);

      authority.resolve(okResponse());
      await Promise.all([first, second]);
    });

    expect(counts.sessionTarget).toBe(1);
    expect(ssoCalls).toBe(1);
  });

  it('isolates the memo between accesses and leaves direct stores unmemoized', async () => {
    const { store, counts } = fakeStore();
    let ssoCalls = 0;
    const sso: SsoAuthority = async () => {
      ssoCalls++;
      return okResponse();
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(signIn => signIn.createChallenge(stepUpInput(HASH)));
    await access(signIn => signIn.createChallenge(stepUpInput(HASH)));
    expect(counts.sessionTarget).toBe(2);
    expect(ssoCalls).toBe(2);

    const optOut = signInAccess(
      'unused',
      context,
      sso,
      { memoizeSessionSso: false },
      sessionFor(store)
    );
    await optOut(async signIn => {
      await signIn.createChallenge(stepUpInput(HASH));
      await signIn.createChallenge(stepUpInput(HASH));
    });
    expect(counts.sessionTarget).toBe(4);
    expect(ssoCalls).toBe(4);

    const directCounts = fakeStore();
    let directSsoCalls = 0;
    const directSso: SsoAuthority = async () => {
      directSsoCalls++;
      return okResponse();
    };
    const direct = identityStoreSignIn(directCounts.store, directSso);
    await direct.createChallenge(stepUpInput(HASH));
    await direct.createChallenge(stepUpInput(HASH));
    expect(directCounts.counts.sessionTarget).toBe(2);
    expect(directSsoCalls).toBe(2);
  });

  it('does not cache unavailable authority or rejected lookups', async () => {
    const { store, counts } = fakeStore();
    let ssoCalls = 0;
    const ssoUnavailable: SsoAuthority = async () => {
      ssoCalls++;
      return ssoCalls === 1 ? { outcome: 'retry' } : okResponse();
    };
    const access = signInAccess('unused', context, ssoUnavailable, undefined, sessionFor(store));

    await access(async signIn => {
      await signIn.createChallenge(stepUpInput(HASH));
      await signIn.createChallenge(stepUpInput(HASH));
    });
    expect(ssoCalls).toBe(2);
    expect(counts.sessionTarget).toBe(2);

    const rejected = fakeStore();
    let rejectedCalls = 0;
    const ssoRejecting: SsoAuthority = async () => {
      rejectedCalls++;
      if (rejectedCalls === 1) throw new Error('authority down');
      return okResponse();
    };
    const rejectingAccess = signInAccess(
      'unused',
      context,
      ssoRejecting,
      undefined,
      sessionFor(rejected.store)
    );

    await rejectingAccess(async signIn => {
      await expect(signIn.createChallenge(stepUpInput(HASH))).rejects.toThrow('authority down');
      await signIn.createChallenge(stepUpInput(HASH));
    });
    expect(rejectedCalls).toBe(2);
    expect(rejected.counts.sessionTarget).toBe(2);
  });

  it('invalidates cached authority on endSession and completeSignIn', async () => {
    const endStore = fakeStore();
    let endSsoCalls = 0;
    const endSso: SsoAuthority = async () => {
      endSsoCalls++;
      return okResponse();
    };
    const endAccess = signInAccess(
      'unused',
      context,
      endSso,
      undefined,
      sessionFor(endStore.store)
    );
    await endAccess(async signIn => {
      await signIn.createChallenge(stepUpInput(HASH));
      await signIn.endSessionWithBackchannelLogouts('development', HASH);
      await signIn.createChallenge(stepUpInput(HASH));
    });
    expect(endStore.counts.sessionTarget).toBe(2);
    expect(endSsoCalls).toBe(2);

    const completeStore = fakeStore();
    let completeSsoCalls = 0;
    const completeSso: SsoAuthority = async () => {
      completeSsoCalls++;
      return okResponse();
    };
    const completeAccess = signInAccess(
      'unused',
      context,
      completeSso,
      undefined,
      sessionFor(completeStore.store)
    );
    await completeAccess(async signIn => {
      await signIn.createChallenge(stepUpInput(HASH));
      await signIn.completeSignIn({
        environment: 'development',
        sessionTokenHash: HASH,
        passkeyId: 'passkey_1',
      } as never);
      await signIn.createChallenge(stepUpInput(HASH));
    });
    expect(completeStore.counts.sessionTarget).toBe(2);
    expect(completeSsoCalls).toBe(2);
  });

  it('never repopulates the cache from a lookup invalidated while in flight', async () => {
    const target = deferred<unknown[]>();
    const authority = deferred<ReturnType<typeof okResponse>>();
    let useDeferred = true;
    const { store, counts } = fakeStore(kind => {
      if (kind !== 'sessionTarget') return [];
      return useDeferred ? target.promise : [{ accountId: ACCOUNT, connection: CONNECTION }];
    });
    let ssoCalls = 0;
    const sso: SsoAuthority = () => {
      ssoCalls++;
      return useDeferred ? authority.promise : Promise.resolve(okResponse());
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(async signIn => {
      const inFlight = signIn.createChallenge(stepUpInput(HASH));
      await flush();
      target.resolve([{ accountId: ACCOUNT, connection: CONNECTION }]);
      await flush();
      expect(ssoCalls).toBe(1);

      useDeferred = false;
      await signIn.endSessionWithBackchannelLogouts('development', HASH);
      authority.resolve(okResponse());
      await inFlight;

      await signIn.createChallenge(stepUpInput(HASH));
      await signIn.createChallenge(stepUpInput(HASH));
    });

    expect(counts.sessionTarget).toBe(2);
    expect(ssoCalls).toBe(2);
  });

  it('bounds the memo capacity and expires entries by TTL', async () => {
    const { store, counts } = fakeStore();
    let ssoCalls = 0;
    const sso: SsoAuthority = async () => {
      ssoCalls++;
      return okResponse();
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(async signIn => {
      for (let index = 70; index < 170; index++) {
        await signIn.createChallenge(stepUpInput(hashOf(index)));
      }
      await signIn.createChallenge(stepUpInput(hashOf(70)));
    });
    expect(counts.sessionTarget).toBe(101);
    expect(ssoCalls).toBe(101);

    const ttlStore = fakeStore();
    const now = vi.spyOn(Date, 'now').mockReturnValue(1_000_000);
    const ttlAccess = signInAccess('unused', context, sso, undefined, sessionFor(ttlStore.store));
    await ttlAccess(async signIn => {
      await signIn.createChallenge(stepUpInput(HASH));
      now.mockReturnValue(1_000_000 + 30_001);
      await signIn.createChallenge(stepUpInput(HASH));
    });
    expect(ttlStore.counts.sessionTarget).toBe(2);
  });

  it('discards a stale target from readSession after invalidation during its lookup', async () => {
    const staleTarget = deferred<unknown[]>();
    let targetCalls = 0;
    const { store, counts } = fakeStore(kind => {
      if (kind !== 'sessionTarget') return [];
      targetCalls++;
      return targetCalls === 1
        ? staleTarget.promise
        : [{ accountId: ACCOUNT, connection: 'conn_2' }];
    });
    const ssoConnections: string[] = [];
    const sso: SsoAuthority = async input => {
      const connection = connectionOf(input);
      ssoConnections.push(connection);
      return okResponse(connection);
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(async signIn => {
      const read = signIn.readSession(HASH);
      await flush();
      await signIn.endSessionWithBackchannelLogouts('development', HASH);

      staleTarget.resolve([{ accountId: ACCOUNT, connection: CONNECTION }]);
      await read;

      await signIn.createChallenge(stepUpInput(HASH));
      await signIn.createChallenge(stepUpInput(HASH));
    });

    expect(counts.sessionTarget).toBe(2);
    expect(ssoConnections).toEqual([CONNECTION, 'conn_2']);
  });

  it('does not let an invalidated readSession lookup contaminate a newer memo bucket', async () => {
    const firstTarget = deferred<unknown[]>();
    const secondTarget = deferred<unknown[]>();
    let targetCalls = 0;
    const { store, counts } = fakeStore(kind => {
      if (kind !== 'sessionTarget') return [];
      targetCalls++;
      return targetCalls === 1 ? firstTarget.promise : secondTarget.promise;
    });
    const ssoConnections: string[] = [];
    const sso: SsoAuthority = async input => {
      const connection = connectionOf(input);
      ssoConnections.push(connection);
      return okResponse(connection);
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(async signIn => {
      const first = signIn.readSession(HASH);
      await flush();
      await signIn.endSessionWithBackchannelLogouts('development', HASH);

      const second = signIn.readSession(HASH);
      await flush();

      firstTarget.resolve([{ accountId: ACCOUNT, connection: CONNECTION }]);
      await first;

      secondTarget.resolve([{ accountId: ACCOUNT, connection: 'conn_2' }]);
      await second;

      await signIn.createChallenge(stepUpInput(HASH));
      await signIn.createChallenge(stepUpInput(HASH));
    });

    expect(counts.sessionTarget).toBe(2);
    expect(ssoConnections).toEqual([CONNECTION, 'conn_2']);
  });

  it('discards a stale target from readDeviceCode after invalidation during its lookup', async () => {
    const staleTarget = deferred<unknown[]>();
    let targetCalls = 0;
    const { store, counts } = fakeStore(kind => {
      if (kind !== 'sessionTarget') return [];
      targetCalls++;
      return targetCalls === 1
        ? staleTarget.promise
        : [{ accountId: ACCOUNT, connection: 'conn_2' }];
    });
    const ssoConnections: string[] = [];
    const sso: SsoAuthority = async input => {
      const connection = connectionOf(input);
      ssoConnections.push(connection);
      return okResponse(connection);
    };
    const access = signInAccess('unused', context, sso, undefined, sessionFor(store));

    await access(async signIn => {
      const read = signIn.readDeviceCode(deviceEntry);
      await flush();
      await signIn.completeSignIn({
        environment: 'development',
        sessionTokenHash: HASH,
        passkeyId: 'passkey_1',
      } as never);

      staleTarget.resolve([{ accountId: ACCOUNT, connection: CONNECTION }]);
      await read;

      await signIn.readDeviceCode(deviceEntry);
    });

    expect(counts.sessionTarget).toBe(2);
    expect(counts.deviceTarget).toBe(2);
    expect(ssoConnections).toEqual([CONNECTION, 'conn_2']);
  });

  it('keeps readDeviceCode authority query parallel with connection SSO and skips it without a session', async () => {
    const entry = deviceEntry;

    const noSession = fakeStore(kind => (kind === 'sessionTarget' ? [] : []));
    let noSessionSsoCalls = 0;
    const noSessionAccess = signInAccess(
      'unused',
      context,
      async () => {
        noSessionSsoCalls++;
        return okResponse();
      },
      undefined,
      sessionFor(noSession.store)
    );
    await noSessionAccess(signIn => signIn.readDeviceCode(entry));
    expect(noSession.counts.sessionTarget).toBe(1);
    expect(noSession.counts.deviceTarget).toBe(0);
    expect(noSessionSsoCalls).toBe(0);

    const deviceTarget = deferred<unknown[]>();
    const connectionSso = deferred<ReturnType<typeof okResponse>>();
    const parallel = fakeStore(kind =>
      kind === 'deviceTarget' ? deviceTarget.promise : defaultRows(kind)
    );
    let parallelSsoCalls = 0;
    const parallelAccess = signInAccess(
      'unused',
      context,
      () => {
        parallelSsoCalls++;
        return connectionSso.promise;
      },
      undefined,
      sessionFor(parallel.store)
    );
    await parallelAccess(async signIn => {
      const read = signIn.readDeviceCode(entry);
      await flush();
      expect(parallel.counts.deviceTarget).toBe(1);
      expect(parallelSsoCalls).toBe(1);
      deviceTarget.resolve([]);
      connectionSso.resolve(okResponse());
      await read;
    });
  });
});
