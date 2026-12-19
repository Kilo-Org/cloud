import {
  KILO_WEB_CLIENT_ID,
  UTS_CREDENTIAL_CREATES_PER_HOUR,
  UTS_CREDENTIAL_LIVE_LIMIT,
} from '@kilocode/uts-contracts';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtsDb } from '../../src/db/client';
import { createBotKey, createPat } from '../../src/account/credential-writes';

vi.mock('../../src/audit/write', () => ({
  auditClientId: async (clientId: string) => clientId,
  writeAuditEvent: async () => 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee',
}));
vi.mock('../../src/signin/gates-store', () => ({
  tierBChecks: async () => ['recent_sign_in'],
}));
vi.mock('../../src/subjects/selected-sso', () => ({
  assertMembershipAuthorityFence: async () => {},
  originalConnectionLive: () => true,
}));

type Row = Record<string, unknown>;

const ACCOUNT = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const GRANT = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const ORG = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const CREATED_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const state = {
  roundTrips: 0,
  sessionReads: 0,
  countQueries: 0,
  live: 0,
  recent: 0,
  holderRows: [] as Row[],
};

function selectBuilder(fields: Record<string, unknown>) {
  const mode =
    'amr' in fields ? 'holder' : 'live' in fields || 'recent' in fields ? 'counts' : 'lock';
  const builder = {
    from() {
      return builder;
    },
    innerJoin() {
      return builder;
    },
    where() {
      return builder;
    },
    unionAll() {
      return builder;
    },
    for() {
      return builder;
    },
    limit() {
      return builder;
    },
    then(onFulfilled?: (value: Row[]) => unknown, onRejected?: (reason: unknown) => unknown) {
      state.roundTrips++;
      if (mode === 'holder') {
        state.sessionReads++;
        return Promise.resolve(state.holderRows).then(onFulfilled, onRejected);
      }
      if (mode === 'counts') {
        state.countQueries++;
        const rows: Row[] = [{ live: state.live, recent: state.recent }];
        return Promise.resolve(rows).then(onFulfilled, onRejected);
      }
      const rows: Row[] = [{ id: ACCOUNT, status: 'active' }];
      return Promise.resolve(rows).then(onFulfilled, onRejected);
    },
  };
  return builder;
}

const db = {
  select(fields: Record<string, unknown>) {
    return selectBuilder(fields);
  },
  $with() {
    return {
      as() {
        return {};
      },
    };
  },
  with() {
    return {
      select(fields: Record<string, unknown>) {
        return selectBuilder(fields);
      },
    };
  },
  execute() {
    state.roundTrips++;
    const now = new Date();
    return Promise.resolve({
      rows: [
        {
          id: CREATED_ID,
          createdAt: now.toISOString(),
          expiresAt: new Date(now.getTime() + 86_400_000).toISOString(),
        },
      ],
    });
  },
} as unknown as UtsDb;

const patInput = {
  environment: 'development' as const,
  accountId: ACCOUNT,
  grantId: GRANT,
  kid: 'kid_1',
  name: 'ci deploy',
  tokenHash: new Uint8Array(32).fill(1),
  lastFour: 'abcd',
  scope: 'uts:probe.read',
  orgId: null,
  lifetimeDays: 90,
};

const botKeyInput = {
  ...patInput,
  orgId: ORG,
  botUserId: 'bot-user-1',
};

beforeEach(() => {
  state.roundTrips = 0;
  state.sessionReads = 0;
  state.countQueries = 0;
  state.live = 0;
  state.recent = 0;
  state.holderRows = [
    {
      amr: ['passkey'],
      clientId: KILO_WEB_CLIENT_ID,
      deviceSessionId: '11111111-1111-4111-8111-111111111111',
      browserSessionId: null,
      selectedSsoConnection: null,
      selectedSsoOrganization: null,
      selectedSsoActivation: null,
    },
  ];
});

describe('createPat', () => {
  it('reads the session once and checks both limits in one query under the locks', async () => {
    const result = await createPat(db, patInput, null);

    expect(result.outcome).toBe('created');
    expect(state.sessionReads).toBe(1);
    expect(state.countQueries).toBe(1);
    expect(state.roundTrips).toBe(7);
  });

  it('reports limit_reached before rate_limited', async () => {
    state.live = UTS_CREDENTIAL_LIVE_LIMIT;
    state.recent = UTS_CREDENTIAL_CREATES_PER_HOUR;

    const result = await createPat(db, patInput, null);

    expect(result).toEqual({ outcome: 'limit_reached' });
    expect(state.countQueries).toBe(1);
    expect(state.roundTrips).toBe(4);
  });

  it('reports rate_limited when only the hourly count is reached', async () => {
    state.recent = UTS_CREDENTIAL_CREATES_PER_HOUR;

    const result = await createPat(db, patInput, null);

    expect(result).toEqual({ outcome: 'rate_limited' });
    expect(state.countQueries).toBe(1);
  });
});

describe('createBotKey', () => {
  it('reads the session once and checks both limits in one query under the locks', async () => {
    const result = await createBotKey(db, botKeyInput, null);

    expect(result.outcome).toBe('created');
    expect(state.sessionReads).toBe(1);
    expect(state.countQueries).toBe(1);
    expect(state.roundTrips).toBe(9);
  });

  it('reports limit_reached before rate_limited', async () => {
    state.live = UTS_CREDENTIAL_LIVE_LIMIT;
    state.recent = UTS_CREDENTIAL_CREATES_PER_HOUR;

    const result = await createBotKey(db, botKeyInput, null);

    expect(result.outcome).toBe('limit_reached');
    expect(state.countQueries).toBe(1);
  });
});
