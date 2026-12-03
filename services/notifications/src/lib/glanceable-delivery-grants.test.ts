import * as dbClient from '@kilocode/db/client';
import type { MintRequest, MintResult } from '@kilocode/sts-contracts';
import type { GrantPair } from '@kilocode/uts-contracts';
import { getTableName } from 'drizzle-orm';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { sendLiveActivityApns } from './apns-live-activity';
import { sendPushNotifications } from './expo-push';
import { glanceableDeliveryDeps } from './glanceable-delivery-deps';

vi.mock('./expo-push', () => ({
  sendPushNotifications: vi.fn(async () => ({
    ticketTokenPairs: [],
    staleTokens: [],
    ticketErrors: [],
  })),
}));
vi.mock('./apns-live-activity', () => ({
  sendLiveActivityApns: vi.fn(async () => ({ attempted: 1, ok: 1, failed: 0 })),
}));

const USER = 'user-grants';
const LIVE_SID = '0b0e7c1e-4a5c-4f43-9a51-5b3c8f6f0a11';

/** The rows each table read answers, as `glanceableDeliveryDeps` selects them. */
const pushRows = [
  { token: 'expo-managed', locale: null, utsSid: LIVE_SID },
  { token: 'expo-legacy', locale: null, utsSid: null },
];
const activityRows = [
  {
    token: 'activity-managed',
    kind: 'ios_activity',
    id: '9f1d3c4e-0000-4000-8000-000000000001',
    updated_at: '2026-12-03T00:00:00Z',
    superseded_at: null,
    utsSid: LIVE_SID,
  },
];

function installDb() {
  const fakeDb = {
    select: () => ({
      from: (table: Parameters<typeof getTableName>[0]) => ({
        where: () => {
          const rows = getTableName(table) === 'user_push_tokens' ? pushRows : activityRows;
          const result = Promise.resolve(rows);
          return Object.assign(result, { orderBy: () => result });
        },
      }),
    }),
  };
  vi.spyOn(dbClient, 'getWorkerDb').mockReturnValue(
    fakeDb as unknown as ReturnType<typeof dbClient.getWorkerDb>
  );
}

/** UTS answers the managed grant live until `revoke()`, or 503 while `down`. */
function grantsEnv() {
  const state = { live: true, down: false, asked: [] as GrantPair[][] };
  const mintTokens = vi.fn(
    async (request: MintRequest): Promise<MintResult> => ({
      status: 'ok',
      tokens: request.tokens.map(({ audience, scope }) => ({
        status: 'issued' as const,
        audience,
        scope,
        token: 'minted.uts.token',
        jti: crypto.randomUUID(),
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      })),
    })
  );
  const uts = {
    fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
      const { pairs } = (await new Request(input, init).json()) as { pairs: GrantPair[] };
      state.asked.push(pairs);
      if (state.down) return new Response(null, { status: 503 });
      return Response.json({ live: state.live ? pairs : [] });
    },
  };
  const env = {
    WORKER_ENV: 'development',
    HYPERDRIVE: { connectionString: 'postgres://unused' },
    APNS_TEAM_ID: 'TEAMFIXTURE',
    APNS_KEY_ID: 'KEYFIXTURE',
    APNS_TOPIC: 'com.example.fixture',
    APNS_PRIVATE_KEY: { get: async () => 'pem-fixture' },
    EXPO_ACCESS_TOKEN: { get: async () => 'expo-fixture' },
    STS: { mintTokens, getBundle: vi.fn() },
    UTS: uts,
  };
  return { env, state };
}

const ctx = { waitUntil: vi.fn() };

function sentExpoTokens(): string[] {
  return vi
    .mocked(sendPushNotifications)
    .mock.calls.flatMap(([messages]) => messages.map(message => String(message.to)));
}

beforeEach(() => {
  vi.clearAllMocks();
  installDb();
});

describe('glanceable delivery of grant-stamped registrations', () => {
  it('checks the grant right before each provider batch, so a revoke between batches stops the later one', async () => {
    const { env, state } = grantsEnv();
    const deps = glanceableDeliveryDeps(env as never, ctx);
    const expoTokens = await deps.listIosExpoTokens(USER, null);
    const activities = await deps.listIosActivityTokens(USER, null);

    await deps.sendIosLiveActivity(
      activities.map(activity => ({ token: activity.token, event: 'update' as const })),
      { status: 'happy' } as never,
      undefined as never,
      1
    );
    state.live = false;
    await deps.sendExpoPush(expoTokens.map(({ token }) => ({ to: token, title: 'Fixture' })));

    expect(vi.mocked(sendLiveActivityApns).mock.calls[0]?.[0].tokens).toEqual([
      { token: 'activity-managed', event: 'update' },
    ]);
    expect(sentExpoTokens()).toEqual(['expo-legacy']);
    expect(state.asked).toEqual([
      [{ user_id: USER, sid: LIVE_SID }],
      [{ user_id: USER, sid: LIVE_SID }],
    ]);
  });

  it('skips the stamped targets and still sends the legacy one while UTS cannot answer', async () => {
    const { env, state } = grantsEnv();
    state.down = true;
    const deps = glanceableDeliveryDeps(env as never, ctx);
    const expoTokens = await deps.listIosExpoTokens(USER, null);
    const activities = await deps.listIosActivityTokens(USER, null);

    await deps.sendIosLiveActivity(
      activities.map(activity => ({ token: activity.token, event: 'update' as const })),
      { status: 'happy' } as never,
      undefined as never,
      1
    );
    await deps.sendExpoPush(expoTokens.map(({ token }) => ({ to: token, title: 'Fixture' })));

    expect(sendLiveActivityApns).not.toHaveBeenCalled();
    expect(sentExpoTokens()).toEqual(['expo-legacy']);
  });
});
