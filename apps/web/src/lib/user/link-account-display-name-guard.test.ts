/**
 * @jest-environment node
 */
import { PgDialect } from 'drizzle-orm/pg-core';
import type { SQL } from 'drizzle-orm';
import { kilocode_users, type User } from '@kilocode/db/schema';

type CapturedUpdate = {
  table: unknown;
  values: Record<string, unknown>;
  where: SQL | undefined;
};

const dialect = new PgDialect();
const capturedUpdates: CapturedUpdate[] = [];
const selectQueue: unknown[][] = [];
const txSelectQueue: unknown[][] = [];
let returningQueue: unknown[][] = [];

let mockExistingUser: User | undefined;

function shiftQueue<T>(queue: T[], name: string): T {
  if (queue.length === 0) {
    throw new Error(`Unexpected empty mock queue: ${name}`);
  }
  const next = queue.shift();
  if (next === undefined) {
    throw new Error(`Unexpected undefined entry in mock queue: ${name}`);
  }
  return next;
}

function makeSelectChain(queue: unknown[][], name: string) {
  const nextResult = () => Promise.resolve(shiftQueue(queue, name));
  const chain: {
    from: () => typeof chain;
    where: () => typeof chain;
    orderBy: () => Promise<unknown[]>;
    limit: () => Promise<unknown[]>;
    for: () => Promise<unknown[]>;
    then: Promise<unknown[]>['then'];
  } = {
    from: () => chain,
    where: () => chain,
    orderBy: () => nextResult(),
    limit: () => nextResult(),
    for: () => nextResult(),
    then(onfulfilled, onrejected) {
      return nextResult().then(onfulfilled, onrejected);
    },
  };
  return chain;
}

function makeUpdateChain(table: unknown) {
  return {
    set: (values: Record<string, unknown>) => ({
      where: (where: SQL | undefined) => {
        capturedUpdates.push({ table, values, where });
        return {
          returning: async () => shiftQueue(returningQueue, 'returningQueue'),
          then: (
            onfulfilled?: ((value: { rowCount: number }) => unknown) | null,
            onrejected?: ((reason: unknown) => unknown) | null
          ) => Promise.resolve({ rowCount: 1 }).then(onfulfilled, onrejected),
        };
      },
    }),
  };
}

function makeTx() {
  return {
    select: jest.fn(() => makeSelectChain(txSelectQueue, 'txSelectQueue')),
    insert: jest.fn(() => ({
      values: () => ({
        returning: async () => [{ created_at: '2026-12-17T20:00:00.000Z' }],
      }),
    })),
    update: jest.fn((table: unknown) => makeUpdateChain(table)),
  };
}

const dbMock = {
  query: {
    user_auth_provider: {
      findFirst: jest.fn(async () => undefined),
    },
  },
  select: jest.fn(() => makeSelectChain(selectQueue, 'selectQueue')),
  update: jest.fn((table: unknown) => makeUpdateChain(table)),
  transaction: jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(makeTx())),
};

jest.mock('@kilocode/web-shared/lib/drizzle', () => ({
  get db() {
    return dbMock;
  },
}));

jest.mock('@kilocode/web-shared/lib/user/find-user-by-id', () => ({
  findUserById: jest.fn(async () => mockExistingUser),
}));

jest.mock('@kilocode/web-shared/lib/user/account-status', () => ({
  isBlockedAccount: () => false,
}));

jest.mock('@/lib/user/deletion-queue/deletion-identity-fence', () => ({
  authPassesDeletionFence: jest.fn(async () => true),
  deletionFenceVerdict: jest.fn(),
  precomputeDeletionEmailHmac: jest.fn(async () => 'hmac'),
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-hold', () => ({
  requiresWebAuthorityHold: jest.fn(async () => false),
  runHeldWebAuthorityMutation: jest.fn(),
  WebAuthorityHoldUnavailable: class extends Error {},
}));

jest.mock('@kilocode/web-shared/lib/uts-bff/web-authority-outbox', () => ({
  advanceUserAuthorityVersion: jest.fn(async () => undefined),
  captureDeletedUserAuthority: jest.fn(),
  enqueueUserAuthority: jest.fn(),
  providerRemovalEvent: jest.fn(),
  revokeInternalReadProxyForSubjects: jest.fn(),
  webAuthorityEnabled: () => false,
  withWebAuthorityWriter: jest.fn(),
}));

jest.mock('@kilocode/web-shared/lib/posthog', () => ({
  __esModule: true,
  default: () => ({
    capture: jest.fn(),
  }),
}));

jest.mock('@sentry/nextjs', () => ({
  captureException: jest.fn(),
  captureMessage: jest.fn(),
}));

jest.mock('@/lib/auth/sign-in-method-change', () => ({
  recordSignInMethodChange: jest.fn(async () => undefined),
}));

jest.mock('@/lib/auth/sign-in-method-change-request', () => ({
  currentSignInMethodChangeAuditRequest: jest.fn(async () => ({})),
}));

jest.mock('@/lib/auth/auth-audit', () => ({
  authAuditEmailHash: jest.fn(),
  authAuditRequestFromCurrentRequest: jest.fn(async () => ({})),
  recordAuthEvent: jest.fn(async () => undefined),
}));

jest.mock('@/lib/security-notices', () => ({
  currentSecurityNoticeRequest: jest.fn(async () => ({})),
  scheduleSecurityNotice: jest.fn(async () => undefined),
}));

import { linkAccountToExistingUser } from './index';

function compileSql(expr: SQL | undefined) {
  if (!expr) return { sql: '', params: [] as unknown[] };
  const { sql, params } = dialect.sqlToQuery(expr);
  return { sql, params };
}

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-1',
    google_user_email: 'ada@acme.test',
    google_user_name: 'ada',
    google_user_image_url: 'https://example.com/old.png',
    hosted_domain: null,
    display_name_edited_at: null,
    avatar_edited_at: null,
    ...overrides,
  } as User;
}

describe('linkAccountToExistingUser display_name_edited_at write-time guard', () => {
  beforeEach(() => {
    capturedUpdates.length = 0;
    selectQueue.length = 0;
    txSelectQueue.length = 0;
    returningQueue = [];
    jest.clearAllMocks();
  });

  afterEach(() => {
    expect(selectQueue).toEqual([]);
    expect(txSelectQueue).toEqual([]);
    expect(returningQueue).toEqual([]);
  });

  test('guards google_user_name backfill with display_name_edited_at IS NULL while still updating hosted_domain and image URL when concurrent edit wins', async () => {
    mockExistingUser = makeUser();
    // 1. getUserAuthProviders before link
    // 2. getUserAuthProviders inside linkAuthProviderToUser
    selectQueue.push([], []);
    // Locked row inside linkAuthProviderToUser transaction
    txSelectQueue.push([mockExistingUser]);
    // Guarded google_user_name UPDATE returns 0 rows (concurrent user.updateProfile won)
    // Guarded google_user_image_url UPDATE succeeds (avatar_edited_at is still null)
    returningQueue.push([], [{ id: 'user-1' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/new.png',
      hosted_domain: 'acme.test',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(3);
    const [domainUpdate, nameUpdate, imageUpdate] = capturedUpdates;

    expect(domainUpdate.table).toBe(kilocode_users);
    expect(domainUpdate.values).toEqual({
      hosted_domain: 'acme.test',
    });
    expect(compileSql(domainUpdate.where)).toEqual({
      sql: '"kilocode_users"."id" = $1',
      params: ['user-1'],
    });

    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: '("kilocode_users"."id" = $1 and "kilocode_users"."display_name_edited_at" is null)',
      params: ['user-1'],
    });

    expect(imageUpdate.table).toBe(kilocode_users);
    expect(imageUpdate.values).toEqual({ google_user_image_url: 'https://example.com/new.png' });
    expect(compileSql(imageUpdate.where)).toEqual({
      sql: '("kilocode_users"."id" = $1 and "kilocode_users"."avatar_edited_at" is null)',
      params: ['user-1'],
    });

    // Hosted domain and avatar still applied; display name was not overwritten in memory either.
    expect(result.user.hosted_domain).toBe('acme.test');
    expect(result.user.google_user_image_url).toBe('https://example.com/new.png');
    expect(result.user.google_user_name).toBe('ada');
  });

  test('applies google_user_name backfill when display_name_edited_at is still null at write time', async () => {
    mockExistingUser = makeUser();
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([{ google_user_name: 'Ada Lovelace' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/old.png',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(1);
    const [nameUpdate] = capturedUpdates;
    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: '("kilocode_users"."id" = $1 and "kilocode_users"."display_name_edited_at" is null)',
      params: ['user-1'],
    });
    expect(result.user.google_user_name).toBe('Ada Lovelace');
  });

  test('skips google_user_name update when user already edited a searchable display name', async () => {
    mockExistingUser = makeUser({
      google_user_name: 'ada',
      display_name_edited_at: '2026-12-17T19:00:00.000Z',
    });
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([{ id: 'user-1' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/new.png',
      hosted_domain: 'acme.test',
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(2);
    expect(capturedUpdates[0].values).toEqual({ hosted_domain: 'acme.test' });
    expect(capturedUpdates[1].values).toEqual({
      google_user_image_url: 'https://example.com/new.png',
    });
    expect(compileSql(capturedUpdates[1].where)).toEqual({
      sql: '("kilocode_users"."id" = $1 and "kilocode_users"."avatar_edited_at" is null)',
      params: ['user-1'],
    });
    expect(result.user.google_user_name).toBe('ada');
  });

  test('guards non-searchable display name repair with optimistic concurrency when display_name_edited_at is set', async () => {
    mockExistingUser = makeUser({
      google_user_name: 'ada@acme.test',
      display_name_edited_at: '2026-12-17T19:00:00.000Z',
    });
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([{ google_user_name: 'Ada Lovelace' }]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/old.png',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(1);
    const [nameUpdate] = capturedUpdates;
    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: '("kilocode_users"."id" = $1 and "kilocode_users"."display_name_edited_at" = $2 and "kilocode_users"."google_user_name" = $3)',
      params: ['user-1', '2026-12-17T19:00:00.000Z', 'ada@acme.test'],
    });
    expect(result.user.google_user_name).toBe('Ada Lovelace');
  });

  test('does not overwrite in-memory google_user_name when non-searchable repair loses optimistic concurrency guard', async () => {
    mockExistingUser = makeUser({
      google_user_name: '\u3164\u2800',
      display_name_edited_at: '2026-12-17T19:00:00.000Z',
    });
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);
    returningQueue.push([]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'google',
      provider_account_id: 'google-sub-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada Lovelace',
      google_user_image_url: 'https://example.com/old.png',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    if (!result.success) return;

    expect(capturedUpdates).toHaveLength(1);
    const [nameUpdate] = capturedUpdates;
    expect(nameUpdate.table).toBe(kilocode_users);
    expect(nameUpdate.values).toEqual({ google_user_name: 'Ada Lovelace' });
    expect(compileSql(nameUpdate.where)).toEqual({
      sql: '("kilocode_users"."id" = $1 and "kilocode_users"."display_name_edited_at" = $2 and "kilocode_users"."google_user_name" = $3)',
      params: ['user-1', '2026-12-17T19:00:00.000Z', '\u3164\u2800'],
    });
    expect(result.user.google_user_name).toBe('\u3164\u2800');
  });
});
