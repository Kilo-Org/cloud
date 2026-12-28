import { env, runInDurableObject } from 'cloudflare:test';
import { describe, expect, it, vi } from 'vitest';
import type { SandboxSessionV2 } from '../../src/control-plane/session/session-do.js';
import type { ControlPlaneRouteView } from '../../src/shared/control-plane-protocol.js';
import { sessionDoName } from '../../src/session-identity.js';
import { UTS_SANDBOX_GRANT_KEY } from '../../src/uts-sandbox-grant.js';

const ROUTE_KEY = 'control_plane_route';

type SessionNamespace = DurableObjectNamespace<SandboxSessionV2>;
const sessions = (env as unknown as { SANDBOX_SESSION: SessionNamespace }).SANDBOX_SESSION;

type InternalSession = {
  persistRoute(view: ControlPlaneRouteView): Promise<void>;
};

const binding = (attemptId: string, grantId: string | null) => ({
  sessionKey: `session-${attemptId}:0`,
  sub: 'user_route_attempt',
  org: 'org_route_attempt',
  authorizationId: '33333333-3333-4333-8333-333333333333',
  allocationId: 'alloc_route_attempt',
  attemptId,
  grantId,
  expiresAt: grantId === null ? null : 4_102_444_800_000,
});

const seededGrantState = {
  generation: 3,
  attempt: null,
  current: binding('attempt-old', '11111111-1111-4111-8111-111111111111'),
  retiring: [binding('attempt-retiring', '22222222-2222-4222-8222-222222222222')],
  retryAt: 4_102_444_800_000,
};

describe('Session DO route attempt and sandbox grant state', () => {
  it('writes the route view and its grant attempt in one storage batch, and clears on unknown', async () => {
    const stub = sessions.getByName(
      sessionDoName('user_route_attempt', `workspace_${crypto.randomUUID()}`)
    );
    await runInDurableObject(stub, async (instance, state) => {
      Object.assign(instance.env, {
        RUNTIME_HANDLE_ISSUER: 'uts',
        SANDBOX_GRANT_ISSUER: 'uts',
      });
      const session = instance as unknown as InternalSession;
      const batches: Record<string, unknown>[] = [];
      const storage = state.storage;
      const put = storage.put.bind(storage);
      const spy = vi.spyOn(storage, 'put').mockImplementation(async (key, value) => {
        if (typeof key === 'string') return put(key, value);
        batches.push(key);
        return put(key);
      });

      try {
        await put(UTS_SANDBOX_GRANT_KEY, structuredClone(seededGrantState));

        await session.persistRoute({ state: 'ready', attemptId: 'attempt-a' });
        expect(batches).toHaveLength(1);
        expect(Object.keys(batches[0]!).sort()).toEqual([ROUTE_KEY, UTS_SANDBOX_GRANT_KEY].sort());
        expect(batches[0]![ROUTE_KEY]).toEqual({ state: 'ready', attemptId: 'attempt-a' });
        expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toMatchObject({
          ...seededGrantState,
          attempt: 'attempt-a',
        });

        // The same attempt needs no grant write: only the route view is stored.
        batches.length = 0;
        await session.persistRoute({ state: 'ready', attemptId: 'attempt-a' });
        expect(batches).toHaveLength(1);
        expect(Object.keys(batches[0]!)).toEqual([ROUTE_KEY]);

        // Unknown clears the mirrored attempt without touching the grants.
        batches.length = 0;
        await session.persistRoute({ state: 'unknown' });
        expect(batches).toHaveLength(1);
        expect(Object.keys(batches[0]!).sort()).toEqual([ROUTE_KEY, UTS_SANDBOX_GRANT_KEY].sort());
        expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toEqual({
          ...seededGrantState,
          attempt: null,
        });

        // Already-cleared attempt needs no grant write either.
        batches.length = 0;
        await session.persistRoute({ state: 'unknown' });
        expect(batches).toHaveLength(1);
        expect(Object.keys(batches[0]!)).toEqual([ROUTE_KEY]);
        expect(await storage.get(UTS_SANDBOX_GRANT_KEY)).toEqual(seededGrantState);
      } finally {
        spy.mockRestore();
      }
    });
  });
});
