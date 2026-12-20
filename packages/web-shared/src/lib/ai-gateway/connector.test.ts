jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({ readDb: {} }));

import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  createDeletionInProgressBlockedReason,
  createSoftDeletedBlockedReason,
} from '@kilocode/db/user-soft-delete';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import {
  classifyConnectionConnector,
  classifyConnectionConnectorColumns,
  resolveConnectionConnector,
} from './connector';

const connectorUser = {
  id: 'connector-account',
  google_user_email: 'connector@example.test',
  blocked_reason: null,
};

const lookup = jest.mocked(findUserById);

beforeEach(() => {
  lookup.mockReset();
});

describe('classifyConnectionConnector', () => {
  it.each([null, undefined, ''])('is unrecorded without a connector id (%s)', createdBy => {
    expect(classifyConnectionConnector(createdBy, connectorUser)).toEqual({ kind: 'unrecorded' });
  });

  it('is present for a usable account with an email', () => {
    expect(classifyConnectionConnector(connectorUser.id, connectorUser)).toEqual({
      kind: 'present',
    });
  });

  it.each([
    ['missing account row', null],
    ['blank email address', { ...connectorUser, google_user_email: '   ' }],
    ['missing email address', { ...connectorUser, google_user_email: null }],
    [
      'soft-deleted account',
      { ...connectorUser, blocked_reason: createSoftDeletedBlockedReason() },
    ],
    [
      'deletion-in-progress account',
      { ...connectorUser, blocked_reason: createDeletionInProgressBlockedReason() },
    ],
  ])('is gone for a %s', (_label, user) => {
    expect(classifyConnectionConnector(connectorUser.id, user)).toEqual({ kind: 'gone' });
  });
});

describe('classifyConnectionConnectorColumns', () => {
  const projected = {
    connector_id: connectorUser.id,
    connector_google_user_email: connectorUser.google_user_email,
    connector_blocked_reason: null,
  };

  it('is unrecorded without a connector id even when the projection has a row', () => {
    expect(classifyConnectionConnectorColumns(null, projected)).toEqual({ kind: 'unrecorded' });
  });

  it('is gone when the projection matched no account row', () => {
    expect(
      classifyConnectionConnectorColumns(connectorUser.id, {
        ...projected,
        connector_id: null,
        connector_google_user_email: null,
      })
    ).toEqual({ kind: 'gone' });
  });

  it('classifies the projected account row', () => {
    expect(classifyConnectionConnectorColumns(connectorUser.id, projected)).toEqual({
      kind: 'present',
    });
    expect(
      classifyConnectionConnectorColumns(connectorUser.id, {
        ...projected,
        connector_blocked_reason: createSoftDeletedBlockedReason(),
      })
    ).toEqual({ kind: 'gone' });
  });
});

describe('resolveConnectionConnector', () => {
  it('is unrecorded without looking up a missing connector id', async () => {
    await expect(resolveConnectionConnector(null)).resolves.toEqual({ kind: 'unrecorded' });
    expect(lookup).not.toHaveBeenCalled();
  });

  it('classifies a usable account row without an explicit database', async () => {
    lookup.mockResolvedValue(connectorUser as never);

    await expect(resolveConnectionConnector(connectorUser.id)).resolves.toEqual({
      kind: 'present',
    });
    expect(lookup).toHaveBeenCalledWith(connectorUser.id, expect.anything());
  });

  it('classifies the account row it looks up from an explicit database', async () => {
    const fromDb = { name: 'test-db' } as never;
    lookup.mockResolvedValue(undefined);

    await expect(resolveConnectionConnector(connectorUser.id, fromDb)).resolves.toEqual({
      kind: 'gone',
    });
    expect(lookup).toHaveBeenCalledWith(connectorUser.id, expect.anything());
  });
});
