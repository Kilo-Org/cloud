import { NextRequest } from 'next/server';

import { authorizeInternalStsOnlyRequest, OPERATOR_SCOPES } from '@/lib/internal-api-auth';
import { OperatorBatchError } from './operator-route';
import {
  BackfillWorkosDisplayNamesArgsSchema,
  directoryUserCandidateName,
  directoryUserEmails,
  directoryUserHandle,
  planWorkosDisplayNameBatch,
  resolveOrganizationDirectoryId,
  runWorkosDisplayNameBackfillBatch,
  type BackfillWorkosDisplayNamesDeps,
  type ExistingOrgMember,
  type PlannedDisplayNameUpdate,
  type WorkosBackfillClient,
  type WorkosDirectoryRecord,
  type WorkosDirectoryUserRecord,
  type WorkosOrganizationRecord,
} from './backfill-workos-display-names';
import { POST } from '@/app/api/internal/operator/backfill-workos-display-names/route';

jest.mock('@/lib/internal-api-auth', () => ({
  authorizeInternalStsOnlyRequest: jest.fn(),
  OPERATOR_SCOPES: {
    read: 'web:operator.read',
    write: 'web:operator.write',
  },
}));

const mockAuthorize = jest.mocked(authorizeInternalStsOnlyRequest);

const ORG_ID = '30f1620a-4aad-4456-bf4d-550f335e6f55';

function makeDirUser(
  overrides: Partial<WorkosDirectoryUserRecord> = {}
): WorkosDirectoryUserRecord {
  return {
    id: 'directory_user_1',
    firstName: 'Denis',
    lastName: 'Dupeyron',
    name: null,
    email: 'ddupeyron@anaconda.com',
    state: 'active',
    ...overrides,
  };
}

describe('backfill-workos-display-names helpers', () => {
  it('extracts deduplicated lowercased emails and handles from top-level fields and rawAttributes', () => {
    const user = makeDirUser({
      email: ' DDUPEYRON@anaconda.com ',
      emails: [{ value: 'alias@anaconda.com' }],
      username: 'denis_handle',
      rawAttributes: {
        userName: 'ddupeyron',
        emails: [
          { primary: true, value: 'ddupeyron@anaconda.com' },
          { value: 'denis.dupeyron@anaconda.com' },
          { value: 'not-an-email' },
        ],
      },
    });
    expect(directoryUserEmails(user)).toEqual([
      'ddupeyron@anaconda.com',
      'alias@anaconda.com',
      'denis.dupeyron@anaconda.com',
    ]);
    expect(directoryUserHandle(user)).toBe('denis_handle');

    const rawOnly = makeDirUser({
      email: null,
      rawAttributes: { userName: 'ddupeyron', emails: [{ value: 'ddupeyron@anaconda.com' }] },
    });
    expect(directoryUserEmails(rawOnly)).toEqual(['ddupeyron@anaconda.com']);
    expect(directoryUserHandle(rawOnly)).toBe('ddupeyron');
  });

  it('prefers full name over partial split fields and falls back to firstName + lastName when name is a local-part fallback', () => {
    expect(
      directoryUserCandidateName(
        makeDirUser({ firstName: 'Denis', lastName: null, name: 'Denis Dupeyron' }),
        ['ddupeyron@anaconda.com']
      )
    ).toBe('Denis Dupeyron');

    expect(
      directoryUserCandidateName(
        makeDirUser({ firstName: 'Denis', lastName: 'Dupeyron', name: 'ddupeyron' }),
        ['ddupeyron@anaconda.com']
      )
    ).toBe('Denis Dupeyron');

    expect(
      directoryUserCandidateName(
        makeDirUser({ firstName: null, lastName: null, name: 'Owen Price' }),
        ['oprice@anaconda.com']
      )
    ).toBe('Owen Price');

    expect(
      directoryUserCandidateName(
        makeDirUser({ firstName: 'ddupeyron', lastName: null, name: 'Denis Dupeyron' }),
        ['ddupeyron@anaconda.com']
      )
    ).toBe('Denis Dupeyron');
  });

  it('plans upgrades by external_id first then org-scoped email and skips safely', () => {
    const existing: ExistingOrgMember[] = [
      {
        id: 'user-denis',
        externalId: 'directory_user_denis',
        googleUserEmail: 'ddupeyron@anaconda.com',
        googleUserName: 'ddupeyron',
      },
      {
        id: 'user-owen',
        externalId: null,
        googleUserEmail: 'oprice@anaconda.com',
        googleUserName: 'oprice@anaconda.com',
      },
      {
        id: 'user-martin',
        externalId: null,
        googleUserEmail: 'mchilvers@anaconda.com',
        googleUserName: '   ',
      },
      {
        id: 'user-kyle',
        externalId: 'directory_user_kyle',
        googleUserEmail: 'kkelley@anaconda.com',
        googleUserName: 'Kyle Kelley',
      },
      {
        id: 'user-bound-other',
        externalId: 'directory_user_other',
        googleUserEmail: 'bound@anaconda.com',
        googleUserName: 'bound',
      },
      {
        id: 'user-dup-1',
        externalId: null,
        googleUserEmail: 'dup@anaconda.com',
        googleUserName: 'dup',
      },
      {
        id: 'user-dup-2',
        externalId: null,
        googleUserEmail: 'DUP@anaconda.com',
        googleUserName: 'dup',
      },
    ];

    const directoryUsers: WorkosDirectoryUserRecord[] = [
      makeDirUser({
        id: 'directory_user_denis',
        firstName: 'Denis',
        lastName: 'Dupeyron',
        email: 'ddupeyron@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_denis_dup',
        firstName: 'Denis',
        lastName: 'Dupeyron',
        email: 'ddupeyron@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_owen',
        firstName: 'Owen',
        lastName: 'Price',
        email: 'oprice@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_martin',
        firstName: null,
        lastName: null,
        name: 'Martin Chilvers',
        email: 'mchilvers@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_kyle',
        firstName: 'Kyle',
        lastName: 'R. Kelley',
        email: 'kkelley@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_suspended',
        firstName: 'Suspended',
        lastName: 'User',
        email: 'suspended@anaconda.com',
        state: 'suspended',
      }),
      makeDirUser({
        id: 'directory_user_noname',
        firstName: '',
        lastName: '',
        name: '',
        email: 'noname@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_missing',
        firstName: 'Missing',
        lastName: 'Person',
        email: 'missing@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_dup',
        firstName: 'Duplicate',
        lastName: 'Person',
        email: 'dup@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_conflict',
        firstName: 'Bound',
        lastName: 'Elsewhere',
        email: 'bound@anaconda.com',
      }),
    ];

    const plan = planWorkosDisplayNameBatch(directoryUsers, existing);

    expect(plan.counts).toEqual({
      scanned: 10,
      matched_external_id: 2,
      matched_email: 2,
      eligible: 3,
      updated: 0,
      skipped_inactive: 1,
      skipped_no_candidate: 1,
      skipped_unmatched: 1,
      skipped_ambiguous: 3,
      skipped_duplicate_match: 0,
      skipped_already_named: 1,
      skipped_concurrent_change: 0,
    });

    expect(plan.updates).toEqual<PlannedDisplayNameUpdate[]>([
      {
        userId: 'user-denis',
        previousName: 'ddupeyron',
        nextName: 'Denis Dupeyron',
        matchedBy: 'external_id',
      },
      {
        userId: 'user-owen',
        previousName: 'oprice@anaconda.com',
        nextName: 'Owen Price',
        matchedBy: 'email',
      },
      {
        userId: 'user-martin',
        previousName: '   ',
        nextName: 'Martin Chilvers',
        matchedBy: 'email',
      },
    ]);
  });

  it('counts duplicate directory matches to the same unbound user explicitly', () => {
    const existing: ExistingOrgMember[] = [
      {
        id: 'user-owen',
        externalId: null,
        googleUserEmail: 'oprice@anaconda.com',
        googleUserName: 'oprice',
      },
    ];
    const directoryUsers = [
      makeDirUser({
        id: 'directory_user_1',
        firstName: 'Owen',
        lastName: 'Price',
        email: 'oprice@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_2',
        firstName: 'Owen',
        lastName: 'Price',
        email: 'oprice@anaconda.com',
      }),
    ];

    const plan = planWorkosDisplayNameBatch(directoryUsers, existing);
    expect(plan.counts.eligible).toBe(1);
    expect(plan.counts.skipped_duplicate_match).toBe(1);
    expect(plan.updates).toHaveLength(1);
  });

  it('allows a later duplicate directory record with a real name to upgrade after an earlier handle-only match', () => {
    const existing: ExistingOrgMember[] = [
      {
        id: 'user-owen',
        externalId: null,
        googleUserEmail: 'oprice@anaconda.com',
        googleUserName: 'oprice',
      },
    ];
    const directoryUsers = [
      makeDirUser({
        id: 'directory_user_1',
        firstName: 'oprice_handle',
        lastName: null,
        name: null,
        username: 'oprice_handle',
        email: 'oprice@anaconda.com',
      }),
      makeDirUser({
        id: 'directory_user_2',
        firstName: 'Owen',
        lastName: 'Price',
        name: 'Owen Price',
        email: 'oprice@anaconda.com',
      }),
    ];

    const plan = planWorkosDisplayNameBatch(directoryUsers, existing);
    expect(plan.counts.eligible).toBe(1);
    expect(plan.counts.skipped_already_named).toBe(1);
    expect(plan.counts.skipped_duplicate_match).toBe(0);
    expect(plan.updates).toEqual<PlannedDisplayNameUpdate[]>([
      {
        userId: 'user-owen',
        previousName: 'oprice',
        nextName: 'Owen Price',
        matchedBy: 'email',
      },
    ]);
  });
});

describe('resolveOrganizationDirectoryId', () => {
  const makeClient = (
    directories: WorkosDirectoryRecord[],
    options: {
      orgByExternalId?: WorkosOrganizationRecord | null;
      orgsByDomain?: WorkosOrganizationRecord[];
    } = {}
  ): WorkosBackfillClient => ({
    directorySync: {
      listDirectories: jest.fn(async () => ({ data: directories })),
      listUsers: jest.fn(),
    },
    organizations: {
      getOrganizationByExternalId: jest.fn(async () => {
        if (options.orgByExternalId) return options.orgByExternalId;
        throw Object.assign(new Error('Not Found'), { status: 404 });
      }),
      listOrganizations: jest.fn(async () => ({ data: options.orgsByDomain ?? [] })),
    },
  });

  it('uses organizations.directory_id directly and rejects mismatched explicit directoryId', async () => {
    const client = makeClient([]);
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: 'directory_123', externalOrgId: 'org_123' },
        undefined,
        client
      )
    ).resolves.toBe('directory_123');
    expect(client.directorySync.listDirectories).not.toHaveBeenCalled();

    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: 'directory_123', externalOrgId: 'org_123' },
        'directory_other',
        client
      )
    ).rejects.toMatchObject({ code: 'directory_mismatch', status: 400 });
  });

  it('resolves via WorkOS listDirectories when externalOrgId is set without directory_id and ignores inactive directories', async () => {
    const single = makeClient([
      { id: 'directory_old', state: 'inactive' },
      { id: 'directory_only', state: 'active' },
      { id: 'directory_deleting', state: 'deleting' },
    ]);
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: 'org_123' },
        undefined,
        single
      )
    ).resolves.toBe('directory_only');

    const multi = makeClient([
      { id: 'directory_a', state: 'active' },
      { id: 'directory_b', state: 'active' },
    ]);
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: 'org_123' },
        undefined,
        multi
      )
    ).rejects.toMatchObject({ code: 'directory_ambiguous', status: 409 });
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: 'org_123' },
        'directory_b',
        multi
      )
    ).resolves.toBe('directory_b');
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: 'org_123' },
        'directory_foreign',
        multi
      )
    ).rejects.toMatchObject({ code: 'directory_mismatch', status: 400 });

    const paginated: WorkosBackfillClient = {
      directorySync: {
        listDirectories: jest.fn(async ({ after }) =>
          after === undefined
            ? {
                data: [{ id: 'directory_p1', state: 'active' }],
                listMetadata: { after: 'dir_page_2' },
              }
            : { data: [{ id: 'directory_p2', state: 'active' }], listMetadata: { after: '' } }
        ),
        listUsers: jest.fn(),
      },
      organizations: {
        getOrganizationByExternalId: jest.fn(),
        listOrganizations: jest.fn(),
      },
    };
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: 'org_123' },
        'directory_p2',
        paginated
      )
    ).resolves.toBe('directory_p2');
  });

  it('falls back to WorkOS getOrganizationByExternalId and ssoDomains when Postgres columns are null', async () => {
    const byExternal = makeClient([{ id: 'directory_ext', state: 'active' }], {
      orgByExternalId: { id: 'org_workos_ext', externalId: ORG_ID },
    });
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: null },
        undefined,
        byExternal
      )
    ).resolves.toBe('directory_ext');
    expect(byExternal.directorySync.listDirectories).toHaveBeenCalledWith({
      organizationId: 'org_workos_ext',
      limit: 100,
    });

    const byDomain = makeClient([{ id: 'directory_dom', state: 'active' }], {
      orgByExternalId: null,
      orgsByDomain: [{ id: 'org_workos_dom', externalId: null }],
    });
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: null, ssoDomains: ['anaconda.com'] },
        undefined,
        byDomain
      )
    ).resolves.toBe('directory_dom');

    const mismatchedDomain = makeClient([{ id: 'directory_dom', state: 'active' }], {
      orgByExternalId: null,
      orgsByDomain: [{ id: 'org_other', externalId: '00000000-0000-0000-0000-000000000000' }],
    });
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: null, ssoDomains: ['anaconda.com'] },
        undefined,
        mismatchedDomain
      )
    ).rejects.toMatchObject({ code: 'workos_organization_mismatch', status: 409 });
  });

  it('fails closed with typed OperatorBatchError when no WorkOS organization or active directory exists', async () => {
    const noWorkosOrg = makeClient([{ id: 'directory_any', state: 'active' }]);
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: null },
        'directory_any',
        noWorkosOrg
      )
    ).rejects.toMatchObject({
      name: OperatorBatchError.name,
      code: 'organization_has_no_workos_directory',
      status: 422,
    });

    const noActiveDirectory = makeClient([{ id: 'directory_old', state: 'inactive' }], {
      orgByExternalId: { id: 'org_workos', externalId: ORG_ID },
    });
    await expect(
      resolveOrganizationDirectoryId(
        { id: ORG_ID, directoryId: null, externalOrgId: null },
        undefined,
        noActiveDirectory
      )
    ).rejects.toMatchObject({
      name: OperatorBatchError.name,
      code: 'directory_not_found',
      status: 404,
    });
  });
});

describe('runWorkosDisplayNameBackfillBatch', () => {
  function makeDeps(options: {
    pageData: WorkosDirectoryUserRecord[];
    after?: string | null;
    members: ExistingOrgMember[];
    applyResults?: boolean[];
  }): {
    deps: BackfillWorkosDisplayNamesDeps;
    appliedUpdates: PlannedDisplayNameUpdate[];
    listUsers: jest.Mock;
  } {
    const appliedUpdates: PlannedDisplayNameUpdate[] = [];
    const results = [...(options.applyResults ?? [])];
    const listUsers = jest.fn(async () => ({
      data: options.pageData,
      listMetadata: { after: options.after ?? null },
    }));
    const deps: BackfillWorkosDisplayNamesDeps = {
      getOrganization: jest.fn(async () => ({
        id: ORG_ID,
        directoryId: 'directory_anaconda',
        externalOrgId: 'org_anaconda',
      })),
      getWorkosClient: jest.fn(async () => ({
        directorySync: {
          listDirectories: jest.fn(async () => ({ data: [] })),
          listUsers,
        },
        organizations: {
          getOrganizationByExternalId: jest.fn(),
          listOrganizations: jest.fn(),
        },
      })),
      loadCandidateMembers: jest.fn(async () => options.members),
      applyDisplayNameUpdate: jest.fn(async update => {
        appliedUpdates.push(update);
        return results.length > 0 ? (results.shift() ?? true) : true;
      }),
    };
    return { deps, appliedUpdates, listUsers };
  }

  it('returns eligible counts and nextCursor without writing in dry-run mode', async () => {
    const { deps, appliedUpdates, listUsers } = makeDeps({
      pageData: [
        makeDirUser({
          id: 'directory_user_denis',
          firstName: 'Denis',
          lastName: 'Dupeyron',
          email: 'ddupeyron@anaconda.com',
        }),
      ],
      after: 'cursor_page_2',
      members: [
        {
          id: 'user-denis',
          externalId: 'directory_user_denis',
          googleUserEmail: 'ddupeyron@anaconda.com',
          googleUserName: 'ddupeyron',
        },
      ],
    });

    const result = await runWorkosDisplayNameBackfillBatch(
      {
        mode: 'dry-run',
        args: BackfillWorkosDisplayNamesArgsSchema.parse({ organizationId: ORG_ID, limit: 50 }),
        cursor: null,
      },
      deps
    );

    expect(listUsers).toHaveBeenCalledWith({ directory: 'directory_anaconda', limit: 50 });
    expect(appliedUpdates).toEqual([]);
    expect(result.nextCursor).toBe('cursor_page_2');
    expect(result.counts.eligible).toBe(1);
    expect(result.counts.updated).toBe(0);
  });

  it('applies optimistic updates and counts concurrent changes in apply mode', async () => {
    const { deps, appliedUpdates, listUsers } = makeDeps({
      pageData: [
        makeDirUser({
          id: 'directory_user_denis',
          firstName: 'Denis',
          lastName: 'Dupeyron',
          email: 'ddupeyron@anaconda.com',
        }),
        makeDirUser({
          id: 'directory_user_owen',
          firstName: 'Owen',
          lastName: 'Price',
          email: 'oprice@anaconda.com',
        }),
      ],
      after: null,
      members: [
        {
          id: 'user-denis',
          externalId: 'directory_user_denis',
          googleUserEmail: 'ddupeyron@anaconda.com',
          googleUserName: 'ddupeyron',
        },
        {
          id: 'user-owen',
          externalId: null,
          googleUserEmail: 'oprice@anaconda.com',
          googleUserName: 'oprice',
        },
      ],
      applyResults: [true, false],
    });

    const result = await runWorkosDisplayNameBackfillBatch(
      {
        mode: 'apply',
        args: BackfillWorkosDisplayNamesArgsSchema.parse({ organizationId: ORG_ID }),
        cursor: 'cursor_page_1',
      },
      deps
    );

    expect(listUsers).toHaveBeenCalledWith({
      directory: 'directory_anaconda',
      after: 'cursor_page_1',
      limit: 100,
    });
    expect(appliedUpdates).toHaveLength(2);
    expect(result.nextCursor).toBeNull();
    expect(result.counts.eligible).toBe(2);
    expect(result.counts.updated).toBe(1);
    expect(result.counts.skipped_concurrent_change).toBe(1);
  });

  it('normalizes an empty-string WorkOS after cursor on the final page to null', async () => {
    const { deps } = makeDeps({
      pageData: [makeDirUser()],
      after: '',
      members: [],
    });

    const result = await runWorkosDisplayNameBackfillBatch(
      {
        mode: 'dry-run',
        args: BackfillWorkosDisplayNamesArgsSchema.parse({ organizationId: ORG_ID }),
        cursor: 'cursor_last',
      },
      deps
    );

    expect(result.nextCursor).toBeNull();
  });

  it('rejects a stalled WorkOS pagination cursor on a non-empty page', async () => {
    const { deps } = makeDeps({
      pageData: [makeDirUser()],
      after: 'cursor_stuck',
      members: [],
    });

    await expect(
      runWorkosDisplayNameBackfillBatch(
        {
          mode: 'dry-run',
          args: BackfillWorkosDisplayNamesArgsSchema.parse({ organizationId: ORG_ID }),
          cursor: 'cursor_stuck',
        },
        deps
      )
    ).rejects.toThrow('workos_pagination_stalled');
  });
});

describe('POST /api/internal/operator/backfill-workos-display-names', () => {
  beforeEach(() => {
    mockAuthorize.mockReset();
  });

  it('rejects invalid args through createOperatorRouteHandler with 400 invalid_args', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
    const req = new NextRequest(
      'https://app.kilo.ai/api/internal/operator/backfill-workos-display-names',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer sts-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          mode: 'dry-run',
          args: { organizationId: 'not-a-uuid' },
        }),
      }
    );

    const res = await POST(req);
    expect(res.status).toBe(400);
    await expect(res.json()).resolves.toEqual({ error: 'invalid_args' });
    expect(mockAuthorize).toHaveBeenCalledWith(
      expect.anything(),
      'operator',
      'operator_backfill-workos-display-names'
    );
  });

  it('rejects apply mode when caller holds only web:operator.read scope', async () => {
    mockAuthorize.mockResolvedValueOnce({ credential: 'sts', scope: OPERATOR_SCOPES.read });
    const req = new NextRequest(
      'https://app.kilo.ai/api/internal/operator/backfill-workos-display-names',
      {
        method: 'POST',
        headers: {
          authorization: 'Bearer sts-token',
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          mode: 'apply',
          args: { organizationId: ORG_ID },
        }),
      }
    );

    const res = await POST(req);
    expect(res.status).toBe(403);
    await expect(res.json()).resolves.toEqual({ error: 'insufficient_scope' });
  });
});
