import type { SQL } from 'drizzle-orm';
import type { User } from '@kilocode/db/schema';

export type CapturedUpdate = {
  table: unknown;
  values: Record<string, unknown>;
  where: SQL | undefined;
};

export const capturedUpdates: CapturedUpdate[] = [];
export const selectQueue: unknown[][] = [];
export const txSelectQueue: unknown[][] = [];
export const returningQueue: unknown[][] = [];

let mockExistingUser: User | undefined;

export function setMockExistingUser<T extends User | undefined>(user: T): T {
  mockExistingUser = user;
  return user;
}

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
  authAuditEmailHashes: jest.fn(async () => []),
  authAuditRequestFromCurrentRequest: jest.fn(async () => ({})),
  recordAuthEvent: jest.fn(async () => undefined),
}));

jest.mock('@/lib/security-notices', () => ({
  currentSecurityNoticeRequest: jest.fn(async () => ({})),
  scheduleSecurityNotice: jest.fn(async () => undefined),
}));
