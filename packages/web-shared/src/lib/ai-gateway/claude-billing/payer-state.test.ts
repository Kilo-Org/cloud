jest.mock('./store', () => ({
  ...jest.requireActual('./store'),
  getGrantedClaudeBillingConnection: jest.fn(),
}));

import { beforeEach, describe, expect, it } from '@jest/globals';
import type { ClaudeBillingConnectionRow } from '@kilocode/db/schema';
import { readDb } from '@kilocode/web-shared/lib/drizzle';
import { getGrantedClaudeBillingConnection, type ClaudeBillingGrantedConnection } from './store';
import type { ConnectionConnector } from '../connector';
import { getClaudeBillingPayerState } from './payer-state';

const owner = { kind: 'personal', kiloUserId: 'owner' } as const;
const ORGANIZATION_ID = '00000000-0000-4000-8000-000000000002';
const OTHER_ORGANIZATION_ID = '00000000-0000-4000-8000-000000000003';

const row: ClaudeBillingConnectionRow = {
  id: 'connection',
  kilo_user_id: 'owner',
  organization_id: null,
  user_profile_id: 'uprof_owner',
  connection_id: 'ocon_owner',
  status: 'connected',
  connected_at: '2026-01-01 00:00:00+00',
  last_refusal_code: null,
  last_refusal_at: null,
  created_at: '2026-01-01T00:00:00Z',
  updated_at: '2026-01-01T00:00:00Z',
  created_by: 'linker',
};

function grantedTo(
  grant: ClaudeBillingGrantedConnection['grant'],
  connection: Partial<ClaudeBillingConnectionRow> = {},
  connector?: ConnectionConnector
): ClaudeBillingGrantedConnection {
  return {
    connection: { ...row, ...connection },
    grant,
    ...(connector ? { connector } : {}),
  };
}

const granted = jest.mocked(getGrantedClaudeBillingConnection);

beforeEach(() => {
  granted.mockReset();
});

describe('Claude payer state', () => {
  it('reads the replica on every call without an in-process state cache', async () => {
    granted
      .mockResolvedValueOnce(
        grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'owner' })
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { status: 'removed' }
        )
      );
    expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'connected' });
    expect(await getClaudeBillingPayerState(owner)).toMatchObject({ status: 'removed' });
    expect(granted.mock.calls.map(([calledOwner]) => calledOwner)).toEqual([owner, owner]);
    expect(granted.mock.calls.every(([, fromDb]) => fromDb === readDb)).toBe(true);
  });

  it('answers the grant owner and grant writer, with connected_at as an ISO timestamp', async () => {
    granted.mockResolvedValue(
      grantedTo({ kilo_user_id: 'owner', organization_id: null, created_by: 'sharer' })
    );
    await expect(getClaudeBillingPayerState(owner)).resolves.toEqual({
      status: 'connected',
      user_profile_id: 'uprof_owner',
      connected_at: '2026-01-01T00:00:00.000Z',
      kilo_user_id: 'owner',
      organization_id: null,
      created_by: 'sharer',
      has_refusal: false,
    });
  });

  it('reports whether the connection carries a recorded refusal', async () => {
    granted
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { last_refusal_code: 'permission_error' }
        )
      )
      .mockResolvedValueOnce(
        grantedTo(
          { kilo_user_id: 'owner', organization_id: null, created_by: 'owner' },
          { last_refusal_at: '2026-01-02T00:00:00Z' }
        )
      );
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({ has_refusal: true });
    await expect(getClaudeBillingPayerState(owner)).resolves.toMatchObject({ has_refusal: true });
    expect(granted).toHaveBeenCalledTimes(2);
  });

  it('propagates the projected connector for an organization owner', async () => {
    granted.mockResolvedValue(
      grantedTo(
        { kilo_user_id: null, organization_id: ORGANIZATION_ID, created_by: 'owner' },
        { user_profile_id: 'uprof_org' },
        { kind: 'gone' }
      )
    );
    await expect(
      getClaudeBillingPayerState({ kind: 'organization', organizationId: ORGANIZATION_ID })
    ).resolves.toMatchObject({ user_profile_id: 'uprof_org', connector: { kind: 'gone' } });
  });

  it('answers null when the owner holds no connection', async () => {
    granted.mockResolvedValue(null);
    await expect(getClaudeBillingPayerState(owner)).resolves.toBeNull();
  });

  it('rejects a failed read instead of answering no connection', async () => {
    granted.mockRejectedValue(new Error('replica unavailable'));
    await expect(getClaudeBillingPayerState(owner)).rejects.toThrow('replica unavailable');
  });

  it.each([
    ['another person', { kilo_user_id: 'other-person', organization_id: null }],
    ['an organization', { kilo_user_id: null, organization_id: ORGANIZATION_ID }],
    ['a person in an organization', { kilo_user_id: 'owner', organization_id: ORGANIZATION_ID }],
  ])('does not answer a personal owner with a grant to %s', async (_label, columns) => {
    granted.mockResolvedValue(grantedTo({ ...columns, created_by: 'owner' }));
    await expect(getClaudeBillingPayerState(owner)).resolves.toBeNull();
  });

  it('answers an organization owner whose id differs only in case', async () => {
    granted.mockResolvedValue(
      grantedTo(
        { kilo_user_id: null, organization_id: ORGANIZATION_ID, created_by: 'owner' },
        { user_profile_id: 'uprof_org' }
      )
    );
    await expect(
      getClaudeBillingPayerState({
        kind: 'organization',
        organizationId: ORGANIZATION_ID.toUpperCase(),
      })
    ).resolves.toMatchObject({ user_profile_id: 'uprof_org', organization_id: ORGANIZATION_ID });
  });

  it.each([
    ['another organization', { kilo_user_id: null, organization_id: OTHER_ORGANIZATION_ID }],
    ['a person', { kilo_user_id: 'owner', organization_id: null }],
    ['a person in the organization', { kilo_user_id: 'owner', organization_id: ORGANIZATION_ID }],
  ])('does not answer an organization owner with a grant to %s', async (_label, columns) => {
    granted.mockResolvedValue(grantedTo({ ...columns, created_by: 'owner' }));
    await expect(
      getClaudeBillingPayerState({ kind: 'organization', organizationId: ORGANIZATION_ID })
    ).resolves.toBeNull();
  });
});
