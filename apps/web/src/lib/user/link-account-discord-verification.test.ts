/**
 * @jest-environment node
 */
import type { User } from '@kilocode/db/schema';

const capturedUpdates: { values: Record<string, unknown> }[] = [];
const selectQueue: unknown[][] = [];
const txSelectQueue: unknown[][] = [];
let mockExistingUser: User | undefined;
let scheduledWork: (() => Promise<void>)[] = [];

function shiftQueue<T>(queue: T[], name: string): T {
  const next = queue.shift();
  if (next === undefined) {
    throw new Error(`Unexpected empty mock queue: ${name}`);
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

function makeUpdateChain() {
  return {
    set: (values: Record<string, unknown>) => ({
      where: () => {
        capturedUpdates.push({ values });
        return {
          returning: async () => [],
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
    update: jest.fn(() => makeUpdateChain()),
  };
}

const dbMock = {
  query: {
    user_auth_provider: {
      findFirst: jest.fn(async () => undefined),
    },
  },
  select: jest.fn(() => makeSelectChain(selectQueue, 'selectQueue')),
  update: jest.fn(() => makeUpdateChain()),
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

jest.mock('@/lib/after-response', () => ({
  runAfterResponse: jest.fn(async (work: () => Promise<void>) => {
    scheduledWork.push(work);
  }),
}));

const mockCheckDiscordGuildMembership = jest.fn(async (..._args: unknown[]) => true);
jest.mock('@/lib/integrations/discord-guild-membership', () => ({
  checkDiscordGuildMembership: (...args: unknown[]) => mockCheckDiscordGuildMembership(...args),
}));

import { runAfterResponse } from '@/lib/after-response';
import { linkAccountToExistingUser } from './index';

function makeUser(overrides: Partial<User> = {}): User {
  return {
    id: 'user-1',
    google_user_email: 'ada@acme.test',
    google_user_name: 'Ada Lovelace',
    google_user_image_url: '',
    hosted_domain: null,
    display_name_edited_at: null,
    avatar_edited_at: null,
    ...overrides,
  } as User;
}

describe('linkAccountToExistingUser Discord guild verification', () => {
  beforeEach(() => {
    capturedUpdates.length = 0;
    selectQueue.length = 0;
    txSelectQueue.length = 0;
    scheduledWork = [];
    mockCheckDiscordGuildMembership.mockClear();
    jest.clearAllMocks();
  });

  afterEach(() => {
    expect(selectQueue).toEqual([]);
    expect(txSelectQueue).toEqual([]);
  });

  it('defers Discord guild membership verification until after the response', async () => {
    mockExistingUser = makeUser();
    // 1. getUserAuthProviders before link
    // 2. getUserAuthProviders inside linkAuthProviderToUser
    selectQueue.push([], []);
    txSelectQueue.push([mockExistingUser]);

    const result = await linkAccountToExistingUser('user-1', {
      provider: 'discord',
      provider_account_id: 'discord-user-1',
      google_user_email: 'ada@acme.test',
      google_user_name: 'Ada',
      google_user_image_url: '',
      hosted_domain: null,
    });

    expect(result.success).toBe(true);
    expect(runAfterResponse).toHaveBeenCalledTimes(1);
    expect(mockCheckDiscordGuildMembership).not.toHaveBeenCalled();

    await scheduledWork[0]?.();

    expect(mockCheckDiscordGuildMembership).toHaveBeenCalledWith('discord-user-1');
    expect(capturedUpdates).toHaveLength(1);
    expect(capturedUpdates[0].values).toEqual({
      discord_server_membership_verified_at: expect.any(String),
    });
  });
});
