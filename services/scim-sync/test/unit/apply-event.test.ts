import type { Event } from '@workos-inc/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { AppCallContext } from '../../src/dispatch/app-client';
import { applyEvent } from '../../src/dispatch/apply-event';

const ctx: AppCallContext = {
  origin: 'https://app.test',
  credential: async () => ({ kind: 'ready', header: 'authorization', value: 'Bearer test' }),
};

const GROUP = {
  id: 'dir_grp_01',
  idpId: 'idp_grp_01',
  directoryId: 'directory_01',
  name: 'Engineering',
};

const USER = {
  id: 'dir_usr_01',
  directoryId: 'directory_01',
  email: 'ada@acme.test',
  firstName: 'Ada',
  lastName: 'Lovelace',
  state: 'active',
};

function membershipAddEvent(overrides: { group?: unknown; user?: unknown } = {}): Event {
  return {
    id: 'evt_1',
    event: 'dsync.group.user_added',
    createdAt: '2026-01-01T00:00:00.000Z',
    data: {
      directoryId: 'directory_01',
      group: overrides.group === undefined ? GROUP : overrides.group,
      user: overrides.user === undefined ? USER : overrides.user,
    },
  } as unknown as Event;
}

const UPSERT_OK = { id: 'row_1', created: false };
const MEMBERSHIP_OK = {
  organizationId: 'org_2',
  parentOrganizationId: 'org_1',
  kiloUserId: 'user_1',
  created: true,
  clearedRemovalTombstone: false,
};
const REVOKE_OK = {
  kiloUserId: null,
  revokedOrganizationIds: [],
};

function userCreatedEvent(user: unknown): Event {
  return {
    id: 'evt_2',
    event: 'dsync.user.created',
    createdAt: '2026-01-01T00:00:00.000Z',
    data: user,
  } as unknown as Event;
}

function groupUpdatedEvent(group: unknown): Event {
  return {
    id: 'evt_3',
    event: 'dsync.group.updated',
    createdAt: '2026-01-01T00:00:00.000Z',
    data: group,
  } as unknown as Event;
}

function eventOf(event: string, data: unknown): Event {
  return {
    id: 'evt_4',
    event,
    createdAt: '2026-01-01T00:00:00.000Z',
    data,
  } as unknown as Event;
}

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
}

function pathOf(input: RequestInfo | URL): string {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  return new URL(url).pathname;
}

describe('applyEvent dsync.group.user_added', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('issues the group and user upserts concurrently and waits for both before the membership add', async () => {
    let inFlight = 0;
    let maxInFlight = 0;
    const paths: string[] = [];
    const deferred = new Map<string, () => void>();

    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = pathOf(input);
        paths.push(path);

        if (path.endsWith('/memberships')) {
          return Promise.resolve(Response.json(MEMBERSHIP_OK));
        }

        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        return new Promise<Response>(resolve => {
          deferred.set(path, () => {
            inFlight -= 1;
            resolve(Response.json(UPSERT_OK));
          });
        });
      })
    );

    const pending = applyEvent(ctx, membershipAddEvent());
    await flushMicrotasks();

    // Both prerequisite requests are in flight before either has answered.
    expect(inFlight).toBe(2);
    expect(maxInFlight).toBe(2);
    expect(paths).not.toContain('/api/internal/scim/memberships');

    // Answer the user first, out of order; the membership add still waits for
    // the group upsert.
    deferred.get('/api/internal/scim/users/dir_usr_01')?.();
    await flushMicrotasks();
    expect(paths).not.toContain('/api/internal/scim/memberships');

    deferred.get('/api/internal/scim/sub-organizations/dir_grp_01')?.();
    await expect(pending).resolves.toEqual({
      class: 'applied',
      status: null,
      code: null,
      reason: null,
    });
    expect(paths.filter(path => path === '/api/internal/scim/memberships')).toHaveLength(1);
  });

  it('returns the group failure first and never adds the membership', async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = pathOf(input);
        paths.push(path);
        if (path.endsWith('/sub-organizations/dir_grp_01')) {
          return Promise.resolve(
            Response.json({ code: 'directory_not_found', error: 'group failed' }, { status: 409 })
          );
        }
        if (path.endsWith('/users/dir_usr_01')) {
          return Promise.resolve(Response.json({ error: 'user failed' }, { status: 500 }));
        }
        return Promise.resolve(Response.json(MEMBERSHIP_OK));
      })
    );

    const outcome = await applyEvent(ctx, membershipAddEvent());

    expect(outcome.class).toBe('conflict');
    expect(outcome.code).toBe('directory_not_found');
    expect(paths).not.toContain('/api/internal/scim/memberships');
  });

  it('returns the user failure when the group upsert applied, without adding the membership', async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = pathOf(input);
        paths.push(path);
        if (path.endsWith('/users/dir_usr_01')) {
          return Promise.resolve(Response.json({ error: 'user failed' }, { status: 500 }));
        }
        if (path.endsWith('/memberships')) {
          return Promise.resolve(Response.json(MEMBERSHIP_OK));
        }
        return Promise.resolve(Response.json(UPSERT_OK));
      })
    );

    const outcome = await applyEvent(ctx, membershipAddEvent());

    expect(outcome.class).toBe('unavailable');
    expect(outcome.status).toBe(500);
    expect(paths).not.toContain('/api/internal/scim/memberships');
  });

  it('turns a malformed user payload into a dispatch outcome instead of a rejection', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = pathOf(input);
        if (path.endsWith('/users/dir_usr_01')) {
          throw new Error('user upsert should not have been called');
        }
        return Promise.resolve(Response.json(UPSERT_OK));
      })
    );

    const outcome = await applyEvent(ctx, membershipAddEvent({ user: null }));

    expect(outcome.class).toBe('conflict');
    expect(outcome.reason).toContain('dsync.group.user_added could not be dispatched');
  });

  it('revokes memberships and skips all upserts for an inactive added user', async () => {
    const calls: { method: string; path: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ method: init?.method ?? 'GET', path: pathOf(input) });
        return Promise.resolve(Response.json(REVOKE_OK));
      })
    );

    const outcome = await applyEvent(
      ctx,
      membershipAddEvent({ user: { ...USER, state: 'inactive' } })
    );

    expect(outcome).toEqual({ class: 'applied', status: null, code: null, reason: null });
    expect(calls).toEqual([
      { method: 'DELETE', path: '/api/internal/scim/users/dir_usr_01/memberships' },
    ]);
  });

  it('parks a user without an email without calling the membership add', async () => {
    const paths: string[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL) => {
        const path = pathOf(input);
        paths.push(path);
        return Promise.resolve(Response.json(UPSERT_OK));
      })
    );

    const outcome = await applyEvent(ctx, membershipAddEvent({ user: { ...USER, email: null } }));

    expect(outcome.class).toBe('terminal');
    expect(paths).not.toContain('/api/internal/scim/memberships');
  });
});

describe('applyEvent dsync.user.created', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parks a user whose string fields contain a NUL byte without calling the app', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('user upsert should not have been called');
    });
    vi.stubGlobal('fetch', fetchMock);

    for (const field of ['directoryId', 'firstName', 'lastName'] as const) {
      const outcome = await applyEvent(
        ctx,
        userCreatedEvent({ ...USER, [field]: `${USER[field]}\0` })
      );
      expect(outcome.class).toBe('terminal');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parks a user whose id contains a NUL byte without calling the app', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('user upsert should not have been called');
    });
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await applyEvent(ctx, userCreatedEvent({ ...USER, id: `${USER.id}\0` }));

    expect(outcome.class).toBe('terminal');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('keeps a literal percent-zero-zero sequence in a user id as data', async () => {
    const calls: { method: string; path: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ method: init?.method ?? 'GET', path: pathOf(input) });
        return Promise.resolve(Response.json(UPSERT_OK));
      })
    );

    const outcome = await applyEvent(ctx, userCreatedEvent({ ...USER, id: 'dir%00usr' }));

    expect(outcome).toEqual({ class: 'applied', status: null, code: null, reason: null });
    expect(calls).toEqual([{ method: 'PUT', path: '/api/internal/scim/users/dir%2500usr' }]);
  });

  it('upserts an active user', async () => {
    const calls: { method: string; path: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ method: init?.method ?? 'GET', path: pathOf(input) });
        return Promise.resolve(Response.json(UPSERT_OK));
      })
    );

    const outcome = await applyEvent(ctx, userCreatedEvent({ ...USER, state: 'active' }));

    expect(outcome).toEqual({ class: 'applied', status: null, code: null, reason: null });
    expect(calls).toEqual([{ method: 'PUT', path: '/api/internal/scim/users/dir_usr_01' }]);
  });

  it('revokes memberships instead of provisioning an inactive user', async () => {
    const calls: { method: string; path: string }[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
        calls.push({ method: init?.method ?? 'GET', path: pathOf(input) });
        return Promise.resolve(Response.json(REVOKE_OK));
      })
    );

    const outcome = await applyEvent(ctx, userCreatedEvent({ ...USER, state: 'inactive' }));

    expect(outcome).toEqual({ class: 'applied', status: null, code: null, reason: null });
    expect(calls).toEqual([
      { method: 'DELETE', path: '/api/internal/scim/users/dir_usr_01/memberships' },
    ]);
  });
});

describe('applyEvent path identifiers', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parks events whose path identifier contains a NUL byte without calling the app', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('no request should have been called');
    });
    vi.stubGlobal('fetch', fetchMock);

    const events = [
      eventOf('dsync.activated', {
        id: 'directory_01\0',
        name: 'Acme',
        organizationId: 'org_01',
        domains: [],
      }),
      eventOf('dsync.deleted', { id: 'directory_01\0' }),
      eventOf('dsync.group.created', { ...GROUP, id: 'dir_grp_01\0' }),
      eventOf('dsync.group.deleted', { id: 'dir_grp_01\0' }),
      eventOf('dsync.user.created', { ...USER, id: 'dir_usr_01\0' }),
      eventOf('dsync.user.deleted', { ...USER, id: 'dir_usr_01\0' }),
      membershipAddEvent({ group: { ...GROUP, id: 'dir_grp_01\0' } }),
      membershipAddEvent({ user: { ...USER, id: 'dir_usr_01\0' } }),
    ];

    for (const event of events) {
      const outcome = await applyEvent(ctx, event);
      expect(outcome.class).toBe('terminal');
    }
    expect(fetchMock).not.toHaveBeenCalled();
  });
});

describe('applyEvent dsync.group.updated', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('parks a group whose name contains a NUL byte without calling the app', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('group upsert should not have been called');
    });
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await applyEvent(ctx, groupUpdatedEvent({ ...GROUP, name: `${GROUP.name}\0` }));

    expect(outcome.class).toBe('terminal');
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('parks a group whose id contains a NUL byte without calling the app', async () => {
    const fetchMock = vi.fn(() => {
      throw new Error('group upsert should not have been called');
    });
    vi.stubGlobal('fetch', fetchMock);

    const outcome = await applyEvent(ctx, groupUpdatedEvent({ ...GROUP, id: `${GROUP.id}\0` }));

    expect(outcome.class).toBe('terminal');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
