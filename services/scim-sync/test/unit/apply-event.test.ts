import type { Event } from '@workos-inc/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { CREDENTIAL_UNAVAILABLE_CODE, type AppCallContext } from '../../src/dispatch/app-client';
import { applyEvent, directoryIdOf } from '../../src/dispatch/apply-event';
import {
  DSYNC_EVENT_TAXONOMY,
  DSYNC_EVENTS,
  type DsyncEventName,
  isDsyncActivation,
} from '../../src/dsync-events';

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

  it('classifies a user_provisioning_refused conflict as terminal', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json(
            {
              code: 'user_provisioning_refused',
              error: 'Could not provision directory user: refused',
            },
            { status: 409 }
          )
        )
      )
    );

    const outcome = await applyEvent(ctx, userCreatedEvent({ ...USER, state: 'active' }));

    expect(outcome).toMatchObject({
      class: 'terminal',
      status: 409,
      code: 'user_provisioning_refused',
    });
  });

  it('keeps user_provisioning_failed retryable across an older app release', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(() =>
        Promise.resolve(
          Response.json(
            {
              code: 'user_provisioning_failed',
              error: 'Could not provision directory user: SIGNUP-UNAVAILABLE',
            },
            { status: 409 }
          )
        )
      )
    );

    const outcome = await applyEvent(ctx, userCreatedEvent({ ...USER, state: 'active' }));

    expect(outcome).toMatchObject({
      class: 'conflict',
      status: 409,
      code: 'user_provisioning_failed',
    });
  });
});

describe('directory sync event taxonomy', () => {
  it('derives the exact allowlist and directory-id field for every event', () => {
    expect(DSYNC_EVENTS).toEqual([
      'dsync.activated',
      'dsync.deleted',
      'dsync.user.created',
      'dsync.user.updated',
      'dsync.user.deleted',
      'dsync.group.created',
      'dsync.group.updated',
      'dsync.group.deleted',
      'dsync.group.user_added',
      'dsync.group.user_removed',
    ]);

    const expectedDirectoryIdField: Record<DsyncEventName, 'id' | 'directoryId'> = {
      'dsync.activated': 'id',
      'dsync.deleted': 'id',
      'dsync.user.created': 'directoryId',
      'dsync.user.updated': 'directoryId',
      'dsync.user.deleted': 'directoryId',
      'dsync.group.created': 'directoryId',
      'dsync.group.updated': 'directoryId',
      'dsync.group.deleted': 'directoryId',
      'dsync.group.user_added': 'directoryId',
      'dsync.group.user_removed': 'directoryId',
    };

    for (const name of DSYNC_EVENTS) {
      const expectedField = expectedDirectoryIdField[name];
      const expectedId =
        expectedField === 'id' ? 'directory_from_id' : 'directory_from_directoryId';
      const event = {
        id: `evt_${name}`,
        event: name,
        createdAt: '2026-01-01T00:00:00.000Z',
        data: { [expectedField]: expectedId },
      } as unknown as Event;

      expect(DSYNC_EVENT_TAXONOMY[name].directoryIdField).toBe(expectedField);
      expect(directoryIdOf(event)).toBe(expectedId);
      expect(directoryIdOf({ ...event, data: {} } as unknown as Event)).toBeNull();
      expect(isDsyncActivation(name)).toBe(name === 'dsync.activated');
    }

    expect(
      directoryIdOf({
        id: 'evt_unknown',
        event: 'dsync.token.created',
        createdAt: '2026-01-01T00:00:00.000Z',
        data: { id: 'token_1' },
      } as unknown as Event)
    ).toBeNull();
  });
});

describe('SCIM contract NUL and C0/DEL control-character rejection (X-16be66ada2)', () => {
  it('rejects NUL, C0, DEL, and C1 control bytes in organization, sub-organization, and user name schemas while allowing Unicode names', async () => {
    const {
      DirectoryOrganizationUpsertSchema,
      DirectorySubOrganizationUpsertSchema,
      DirectoryUserUpsertSchema,
    } = await import('@kilocode/scim-contracts');

    for (const bad of [
      'Acme\u0000Corp',
      'Acme\u0007Corp',
      'Acme\nCorp',
      'Acme\u001FCorp',
      'Acme\u007FCorp',
      'Acme\u0080Corp',
      'Acme\u009B[31mCorp',
    ]) {
      expect(
        DirectoryOrganizationUpsertSchema.safeParse({
          workOSOrganizationId: 'org_1',
          name: bad,
        }).success
      ).toBe(false);
      expect(
        DirectorySubOrganizationUpsertSchema.safeParse({
          directoryId: 'dir_1',
          directoryIdpId: 'idp_1',
          name: bad,
        }).success
      ).toBe(false);
      expect(
        DirectoryUserUpsertSchema.safeParse({
          directoryId: 'dir_1',
          email: 'ada@acme.test',
          firstName: bad,
          lastName: 'Lovelace',
        }).success
      ).toBe(false);
      expect(
        DirectoryUserUpsertSchema.safeParse({
          directoryId: 'dir_1',
          email: 'ada@acme.test',
          firstName: 'Ada',
          lastName: bad,
        }).success
      ).toBe(false);
    }

    expect(
      DirectoryOrganizationUpsertSchema.safeParse({
        workOSOrganizationId: 'org_1',
        name: 'Équipe 日本語 — Acme',
      }).success
    ).toBe(true);
    expect(
      DirectoryUserUpsertSchema.safeParse({
        directoryId: 'dir_1',
        email: 'ada@acme.test',
        firstName: 'Ada-Marie',
        lastName: 'O’Connor',
      }).success
    ).toBe(true);
  });

  it('parks a dsync.user.created event with a NUL byte in firstName as terminal before calling fetch', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    try {
      const outcome = await applyEvent(
        ctx,
        userCreatedEvent({ ...USER, state: 'active', firstName: 'Ada\u0000Evil' })
      );

      expect(outcome).toMatchObject({ class: 'terminal', status: null });
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('applyEvent path identifier validation', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function pathEvent(name: DsyncEventName, id: string): Event {
    switch (name) {
      case 'dsync.activated':
        return {
          id: 'evt_path',
          event: name,
          createdAt: '2026-01-01T00:00:00.000Z',
          data: { id, name: 'Acme', domains: [], organizationId: 'org_1' },
        } as unknown as Event;
      case 'dsync.deleted':
      case 'dsync.group.deleted':
        return {
          id: 'evt_path',
          event: name,
          createdAt: '2026-01-01T00:00:00.000Z',
          data: { id },
        } as unknown as Event;
      case 'dsync.group.created':
        return {
          id: 'evt_path',
          event: name,
          createdAt: '2026-01-01T00:00:00.000Z',
          data: { ...GROUP, id },
        } as unknown as Event;
      default:
        return {
          id: 'evt_path',
          event: name,
          createdAt: '2026-01-01T00:00:00.000Z',
          data: { ...USER, id },
        } as unknown as Event;
    }
  }

  const pathHandlers: {
    name: DsyncEventName;
    field: string;
    path: (id: string) => string;
  }[] = [
    {
      name: 'dsync.activated',
      field: 'directoryId',
      path: id => `/api/internal/scim/organizations/${encodeURIComponent(id)}`,
    },
    {
      name: 'dsync.deleted',
      field: 'directoryId',
      path: id => `/api/internal/scim/organizations/${encodeURIComponent(id)}`,
    },
    {
      name: 'dsync.group.created',
      field: 'groupId',
      path: id => `/api/internal/scim/sub-organizations/${encodeURIComponent(id)}`,
    },
    {
      name: 'dsync.group.deleted',
      field: 'groupId',
      path: id => `/api/internal/scim/sub-organizations/${encodeURIComponent(id)}`,
    },
    {
      name: 'dsync.user.created',
      field: 'userId',
      path: id => `/api/internal/scim/users/${encodeURIComponent(id)}`,
    },
    {
      name: 'dsync.user.deleted',
      field: 'userId',
      path: id => `/api/internal/scim/users/${encodeURIComponent(id)}/memberships`,
    },
  ];

  const invalidIds = ['\u0000', 'id\u0007', 'id\n', 'id\u007f', 'id\u0080', '', 'x'.repeat(256)];

  it('returns a terminal outcome without calling fetch for invalid path identifiers', async () => {
    for (const handler of pathHandlers) {
      for (const id of invalidIds) {
        const fetchMock = vi.fn();
        vi.stubGlobal('fetch', fetchMock);

        const outcome = await applyEvent(ctx, pathEvent(handler.name, id));

        expect(outcome.class).toBe('terminal');
        expect(outcome.status).toBeNull();
        expect(outcome.code).toBeNull();
        expect(outcome.reason).toMatch(new RegExp(`^invalid ${handler.field}: `));
        if (id !== '') expect(outcome.reason).not.toContain(id);
        expect(fetchMock).not.toHaveBeenCalled();
      }
    }
  });

  it('dispatches valid 255-character and URL-reserved identifiers percent-encoded', async () => {
    const validIds = ['x'.repeat(255), 'id/with ?#%&é'];

    for (const handler of pathHandlers) {
      for (const id of validIds) {
        const paths: string[] = [];
        vi.stubGlobal(
          'fetch',
          vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
            const path = pathOf(input);
            paths.push(path);
            if (init?.method === 'DELETE' && path.endsWith('/memberships')) {
              return Promise.resolve(Response.json(REVOKE_OK));
            }
            if (init?.method === 'DELETE') {
              return Promise.resolve(Response.json({ id: 'row_1', deleted: true }));
            }
            return Promise.resolve(Response.json(UPSERT_OK));
          })
        );

        const outcome = await applyEvent(ctx, pathEvent(handler.name, id));

        expect(outcome).toEqual({ class: 'applied', status: null, code: null, reason: null });
        expect(paths).toEqual([handler.path(id)]);
      }
    }
  });
});

describe('applyEvent credential failures', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('returns credential_unavailable instead of conflict when the credential read rejects', async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);
    const failingCtx: AppCallContext = {
      origin: 'https://app.test',
      credential: () => Promise.reject(new Error('INTERNAL_API_SECRET is not configured')),
    };

    const outcome = await applyEvent(failingCtx, membershipAddEvent());

    expect(outcome).toEqual({
      class: 'unavailable',
      status: null,
      code: CREDENTIAL_UNAVAILABLE_CODE,
      reason:
        'PUT /api/internal/scim/sub-organizations/dir_grp_01 has no app credential: INTERNAL_API_SECRET is not configured',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('returns a concurrent credential rejection ahead of a sibling group conflict and never adds the membership', async () => {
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
        return Promise.resolve(Response.json(MEMBERSHIP_OK));
      })
    );
    let calls = 0;
    const partiallyFailingCtx: AppCallContext = {
      origin: 'https://app.test',
      credential: () => {
        calls += 1;
        return calls === 1
          ? Promise.resolve({ kind: 'ready', header: 'authorization', value: 'Bearer test' })
          : Promise.reject(new Error('secret read rejected'));
      },
    };

    const outcome = await applyEvent(partiallyFailingCtx, membershipAddEvent());

    expect(outcome).toEqual({
      class: 'unavailable',
      status: null,
      code: CREDENTIAL_UNAVAILABLE_CODE,
      reason: 'PUT /api/internal/scim/users/dir_usr_01 has no app credential: secret read rejected',
    });
    expect(paths).not.toContain('/api/internal/scim/memberships');
  });

  it('keeps a malformed payload classified as a conflict after a valid credential read', async () => {
    const outcome = await applyEvent(ctx, membershipAddEvent({ user: null }));

    expect(outcome.class).toBe('conflict');
    expect(outcome.code).toBeNull();
  });
});
