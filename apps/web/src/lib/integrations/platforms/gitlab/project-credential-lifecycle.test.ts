/* eslint-disable @typescript-eslint/no-require-imports, @typescript-eslint/no-var-requires -- @swc/jest does not hoist `jest.mock` above imports, so the mocked module and the module under test are required after the mock registers. */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  db: { transaction: jest.fn() },
}));

jest.mock('./adapter', () => ({
  GitLabAuthenticationError: class extends Error {},
  GitLabProjectAccessTokenPermissionError: class extends Error {},
  GitLabProjectAccessTokenRevocationError: class extends Error {},
  revokeProjectAccessToken: jest.fn(),
}));

import type { DrizzleTransaction } from '@kilocode/web-shared/lib/drizzle';
import type * as ProjectCredentialLifecycle from './project-credential-lifecycle';

const { db } = require('@kilocode/web-shared/lib/drizzle') as {
  db: {
    transaction: jest.Mock<
      (callback: (transaction: DrizzleTransaction) => Promise<unknown>) => Promise<unknown>
    >;
  };
};
const {
  deleteStoredProjectCredential,
  deleteStoredProjectTokenMetadataEntries,
  ProjectCredentialReplacedError,
} = require('./project-credential-lifecycle') as typeof ProjectCredentialLifecycle;

type HarnessOptions = {
  metadata: Record<string, unknown>;
  deletedRows?: { id: string }[];
};

function createHarness({ metadata, deletedRows = [{ id: 'credential-1' }] }: HarnessOptions) {
  const store = {
    metadata,
    updates: 0,
    deletes: 0,
  };

  const tx = {
    execute: async () => undefined,
    select: () => ({
      from: () => ({
        where: () => ({
          limit: () => ({ for: async () => [{ metadata: store.metadata }] }),
        }),
      }),
    }),
    update: () => ({
      set: (values: { metadata: Record<string, unknown> }) => ({
        where: async () => {
          store.updates += 1;
          store.metadata = values.metadata;
        },
      }),
    }),
    delete: () => ({
      where: () => ({
        returning: async () => {
          store.deletes += 1;
          return deletedRows;
        },
      }),
    }),
  } as unknown as DrizzleTransaction;

  db.transaction.mockImplementation(async callback => callback(tx));

  return { store };
}

const credential = { credentialId: 'credential-1', credentialVersion: 1 };

const metadataWithoutProjectEntryCases: [string, Record<string, unknown>][] = [
  ['absent', { auth_type: 'oauth' }],
  ['not a plain object', { auth_type: 'oauth', project_tokens: ['42'] }],
  [
    'missing the project own property',
    { auth_type: 'oauth', project_tokens: { '99': { token_id: 999 } } },
  ],
];

describe('deleteStoredProjectCredential', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it.each(metadataWithoutProjectEntryCases)('skips rewrite for %s', async (_name, metadata) => {
    const { store } = createHarness({ metadata });

    await deleteStoredProjectCredential({
      integrationId: 'integration-1',
      projectId: '42',
      credential,
    });

    expect(store.updates).toBe(0);
    expect(store.deletes).toBe(1);
    expect(store.metadata).toEqual(metadata);
  });

  it('removes only the matching legacy entry while preserving other projects', async () => {
    const { store } = createHarness({
      metadata: {
        auth_type: 'oauth',
        project_tokens: {
          '42': { token_id: 991 },
          '99': { token_id: 999 },
        },
      },
    });

    await deleteStoredProjectCredential({
      integrationId: 'integration-1',
      projectId: '42',
      credential,
    });

    expect(store.updates).toBe(1);
    expect(store.metadata).toEqual({
      auth_type: 'oauth',
      project_tokens: { '99': { token_id: 999 } },
    });
  });

  it('writes an empty project_tokens object when the last legacy entry is removed', async () => {
    const { store } = createHarness({
      metadata: { auth_type: 'oauth', project_tokens: { '42': { token_id: 991 } } },
    });

    await deleteStoredProjectCredential({
      integrationId: 'integration-1',
      projectId: '42',
      credential,
    });

    expect(store.updates).toBe(1);
    expect(store.metadata).toEqual({ auth_type: 'oauth', project_tokens: {} });
  });

  it('throws when the conditional credential delete affects no rows', async () => {
    const { store } = createHarness({
      metadata: { auth_type: 'oauth' },
      deletedRows: [],
    });

    await expect(
      deleteStoredProjectCredential({
        integrationId: 'integration-1',
        projectId: '42',
        credential,
      })
    ).rejects.toBeInstanceOf(ProjectCredentialReplacedError);
    expect(store.updates).toBe(0);
    expect(store.deletes).toBe(1);
  });
});

describe('deleteStoredProjectTokenMetadataEntries', () => {
  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('removes all named entries in one transaction and one update', async () => {
    const { store } = createHarness({
      metadata: {
        auth_type: 'oauth',
        project_tokens: {
          '42': { token: 'glpat-fixture01' },
          '43': { token: 'glpat-fixture02' },
          '99': { token_id: 999 },
        },
      },
    });

    await deleteStoredProjectTokenMetadataEntries({
      integrationId: 'integration-1',
      projectIds: ['42', '43'],
    });

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(store.updates).toBe(1);
    expect(store.metadata).toEqual({
      auth_type: 'oauth',
      project_tokens: { '99': { token_id: 999 } },
    });
  });

  it('opens no transaction when no project is named', async () => {
    const { store } = createHarness({
      metadata: { auth_type: 'oauth', project_tokens: { '42': { token: 'x' } } },
    });

    await deleteStoredProjectTokenMetadataEntries({
      integrationId: 'integration-1',
      projectIds: [],
    });

    expect(db.transaction).not.toHaveBeenCalled();
    expect(store.updates).toBe(0);
  });

  it('skips the update when no named entry matches live metadata', async () => {
    const { store } = createHarness({
      metadata: { auth_type: 'oauth', project_tokens: { '99': { token_id: 999 } } },
    });

    await deleteStoredProjectTokenMetadataEntries({
      integrationId: 'integration-1',
      projectIds: ['42', '43'],
    });

    expect(db.transaction).toHaveBeenCalledTimes(1);
    expect(store.updates).toBe(0);
    expect(store.metadata).toEqual({
      auth_type: 'oauth',
      project_tokens: { '99': { token_id: 999 } },
    });
  });
});
