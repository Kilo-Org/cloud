import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createExecutionContext,
  env,
  runInDurableObject,
  waitOnExecutionContext,
} from 'cloudflare:test';
import { getWorkerDb } from '@kilocode/db/client';
import {
  aggregateLiveActivityRelevance,
  type DispatchPushInput,
  sessionLiveActivityRelevance,
} from '@kilocode/notifications';
import { STS_WEB_GLANCEABLE_SNAPSHOT_READ } from '@kilocode/sts-contracts';
import { drizzle } from 'drizzle-orm/pg-proxy';
import { NotificationChannelDO, NotificationsService } from '../index';
import { sendPushNotifications, type ExpoPushMessage } from './expo-push';
import type * as ExpoPushModule from './expo-push';

vi.mock('@kilocode/db/client', () => ({ getWorkerDb: vi.fn() }));
vi.mock('./expo-push', async importOriginal => ({
  ...(await importOriginal<typeof ExpoPushModule>()),
  sendPushNotifications: vi.fn(),
}));
import {
  apnsSendsForTokens,
  buildGlanceableExpoMessages,
  deliverGlanceableSnapshot,
  toGlanceableContentState,
  type ActiveAgentsGlanceable,
  type GlanceableApnsContentState,
  type GlanceableDeliveryDeps,
  type IosActivityToken,
} from './glanceable-delivery';

const SNAPSHOT_ORIGIN = 'https://app.kilo.ai';
const SNAPSHOT_TOKEN = 'fixture-glanceable-snapshot-token';

const apnsTokenByLabel = new Map<string, string>();
const apnsLabelByToken = new Map<string, string>();
/** Encode a readable test label as a valid lowercase hexadecimal APNs device token. */
function apnsToken(label: string): string {
  const cached = apnsTokenByLabel.get(label);
  if (cached !== undefined) return cached;
  const token = Array.from(label, char => char.charCodeAt(0).toString(16).padStart(2, '0'))
    .join('')
    .padEnd(32, '0');
  apnsTokenByLabel.set(label, token);
  apnsLabelByToken.set(token, label);
  return token;
}
function apnsLabel(token: string): string {
  return apnsLabelByToken.get(token) ?? token;
}
const snapshotSts = {
  mintTokens: async () => ({
    status: 'ok' as const,
    tokens: [
      {
        ...STS_WEB_GLANCEABLE_SNAPSHOT_READ,
        status: 'issued' as const,
        token: SNAPSHOT_TOKEN,
        jti: 'fixture-glanceable-snapshot-jti',
        expiresAt: Math.floor(Date.now() / 1000) + 300,
      },
    ],
  }),
};

const snapshot: ActiveAgentsGlanceable = {
  type: 'active_agents_glanceable',
  schemaVersion: 1,
  revision: 3,
  scopeKey: 'deadbeef',
  organizationBound: false,
  status: 'happy',
  running: 2,
  needsInput: 1,
  needsApproval: 1,
  idle: 0,
  scheduled: 0,
  updatedAt: '2026-08-27T10:00:00.000Z',
  expiresAt: '2026-08-27T18:00:00.000Z',
  needsInputSince: '2026-08-27T09:00:00.000Z',
  scheduledAt: null,
  newestResultKind: 'needsInput',
  newestResultAt: '2026-08-27T09:00:00.000Z',
};

function fakeDeps(overrides: Partial<GlanceableDeliveryDeps> = {}): {
  deps: GlanceableDeliveryDeps;
  calls: { iosSends: unknown[][]; expoSends: ExpoPushMessage[][] };
} {
  const calls = { iosSends: [] as unknown[][], expoSends: [] as ExpoPushMessage[][] };

  const deps: GlanceableDeliveryDeps = {
    buildSnapshot: vi.fn(async () => snapshot),
    listIosActivityTokens: vi.fn(async () => []),
    sendIosLiveActivity: vi.fn(async (_tokens, _contentState, _startAlert) => {
      calls.iosSends.push([_tokens, _contentState, _startAlert]);
    }),
    listIosExpoTokens: vi.fn(async () => []),
    listAndroidExpoTokens: vi.fn(async () => []),
    hasAndroidOngoingToken: vi.fn(async () => false),
    sendExpoPush: vi.fn(async messages => {
      calls.expoSends.push(messages);
    }),
    ...overrides,
  };

  return { deps, calls };
}

describe('NotificationsService.refreshGlanceableSessions', () => {
  beforeEach(() => {
    vi.mocked(getWorkerDb).mockReset();
    vi.mocked(sendPushNotifications).mockReset();
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse(snapshot.updatedAt));
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  type Scope = { userId: string; organizationId: string | null };
  type ApnsPayload = {
    token: string;
    priority: string | null;
    aps: {
      event: string;
      timestamp: number;
      'dismissal-date'?: number;
      'stale-date'?: number;
      'relevance-score'?: number;
      'content-state': GlanceableApnsContentState;
    };
  };
  type ActivityKind = IosActivityToken['kind'] | 'ios_session_activity';

  function setupService(
    options: {
      deniedOrganizationId?: string;
      failedOrganizationId?: string;
      response?: (scope: Scope) => Response | Promise<Response>;
      beforeIosTokens?: () => Promise<void>;
      iosTokenKind?: IosActivityToken['kind'];
      iosTokens?: Array<
        Omit<IosActivityToken, 'kind'> &
          Partial<Scope> & {
            kind: ActivityKind;
            sessionId?: string;
            /** Older than the ActivityKit lifetime, as the database clock reports it. */
            expired?: boolean;
            updated_at?: string;
            superseded_at?: string | null;
          }
      >;
      privateKey?: () => Promise<string>;
      beforeApnsDelivery?: (token: string) => Promise<void>;
      beforeApnsResponse?: (token: string) => Promise<void>;
      apnsStatus?: (token: string) => number;
      expoAccessToken?: () => Promise<string>;
      /** A matching query rejects, as a lost database connection would. */
      failQuery?: (sql: string) => boolean;
      /** False makes every `user_push_tokens` read find no row. Default true. */
      expoPushToken?: boolean;
    } = {}
  ) {
    const messages: ExpoPushMessage[] = [];
    const apns: ApnsPayload[] = [];
    const queries: Array<{ sql: string; params: unknown[] }> = [];
    const requestedScopes: Scope[] = [];
    const activityRows = new Map<
      string,
      Partial<Scope> & {
        id: string;
        kind: ActivityKind;
        sessionId?: string;
        expired?: boolean;
        updated_at: string;
        superseded_at?: string | null;
        retired_at?: string | null;
        utsSid?: string | null;
        grant_id?: string | null;
        grant_expires_at?: string | null;
      }
    >(
      (
        options.iosTokens ??
        (options.privateKey
          ? [{ token: 'activity-token', kind: options.iosTokenKind ?? 'ios_activity' }]
          : [])
      ).map(({ token, kind, updated_at, superseded_at, ...scope }, index) => [
        token,
        {
          ...scope,
          id: `row-${index}`,
          kind,
          updated_at: updated_at ?? '2026-08-27 10:00:00+00',
          superseded_at: superseded_at ?? null,
        },
      ])
    );
    const activities = new Map(
      [...activityRows]
        .filter(([, row]) => row.kind === 'ios_activity')
        .map(([token]) => [
          token,
          { ended: false, timestamp: 0, contentState: toGlanceableContentState(snapshot) },
        ])
    );
    const sessions: Array<{
      id: string;
      userId: string;
      organizationId: string | null;
      title?: string | null;
      status?: string | null;
    }> = [
      { id: 'personal', userId: 'usr_1', organizationId: null },
      { id: 'org-a', userId: 'usr_1', organizationId: 'org-1' },
      { id: 'org-b', userId: 'usr_1', organizationId: 'org-1' },
      { id: 'org-c', userId: 'usr_1', organizationId: 'org-2' },
      { id: 'other-personal', userId: 'usr_2', organizationId: null },
      { id: 'foreign', userId: 'usr_2', organizationId: 'org-2' },
    ];
    const db = drizzle(async (sql, params) => {
      queries.push({ sql, params });
      if (options.failQuery?.(sql)) throw new Error('connection reset');
      if (sql.includes('from "cli_sessions_v2"')) {
        const matched = sessions.filter(session => params.includes(session.id));
        // The push builder reads the push-relevant columns; the scope refresh
        // reads ownership. Both are answered from the same seeded rows.
        if (sql.includes('"pr_url"')) {
          return {
            rows: matched.map(session => [
              session.title ?? null,
              session.organizationId,
              null,
              session.status ?? null,
              '2026-08-27 10:00:00+00',
            ]),
          };
        }
        return {
          rows: matched.map(session => [session.id, session.userId, session.organizationId]),
        };
      }
      if (sql.includes('from "user_push_tokens"')) {
        if (options.expoPushToken === false) return { rows: [] };
        // The destination gate selects one id column with a limit.
        if (sql.includes('limit')) return { rows: [['push-row']] };
        return {
          rows: [
            [
              params.includes('android') ? 'ExponentPushToken[android]' : 'ExponentPushToken[ios]',
              null,
            ],
          ],
        };
      }
      // Honor the emitted predicates, including absent guards, rather than
      // making the fake protect rows that the real query would expose or delete.
      const matches = (column: string, value: string | null) => {
        if (sql.includes(`"${column}" is null`)) return value === null;
        const sameValue = (candidate: unknown): boolean => {
          if (column !== 'token' || typeof value !== 'string') return candidate === value;
          return candidate === value || candidate === apnsToken(value);
        };
        const predicate = sql.match(new RegExp(`"${column}" = \\$(\\d+)`));
        if (predicate !== null) {
          return sameValue(params[Number(predicate[1]) - 1]);
        }
        const list = sql.match(new RegExp(`"${column}" in \\(([^)]+)\\)`));
        if (list === null) return true;
        return [...list[1].matchAll(/\$(\d+)/g)].some(match =>
          sameValue(params[Number(match[1]) - 1])
        );
      };
      if (sql.startsWith('delete from "user_activity_tokens"')) {
        for (const [key, row] of activityRows) {
          if (
            matches('id', row.id) &&
            matches('token', key) &&
            matches('kind', row.kind) &&
            matches('updated_at', row.updated_at)
          ) {
            activityRows.delete(key);
          }
        }
        return { rows: [] };
      }
      if (sql.includes('from "user_activity_tokens"') && sql.includes('"grant_expires_at"')) {
        // The unified scoped read emitted by glanceableDeliveryDeps, selecting
        // every glanceable kind for one (user_id, organization_id) scope.
        await options.beforeIosTokens?.();
        const rows = [...activityRows]
          .filter(([, row]) => {
            const kind: string = row.kind;
            if (kind === 'ios_session_activity' || kind === 'android_session_ongoing') {
              return (row.superseded_at ?? null) === null && (row.sessionId ?? null) !== null;
            }
            if (kind === 'ios_widget') {
              return (
                (row.retired_at ?? null) === null &&
                (row.grant_expires_at == null || Date.parse(row.grant_expires_at) > Date.now())
              );
            }
            return (
              kind === 'ios_activity' || kind === 'ios_push_to_start' || kind === 'android_ongoing'
            );
          })
          .filter(
            ([, row]) =>
              matches('user_id', row.userId ?? 'usr_1') &&
              matches('organization_id', row.organizationId ?? null)
          )
          .sort(
            ([, a], [, b]) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id)
          )
          .map(([token, row]) => [
            row.id,
            apnsToken(token),
            row.kind,
            row.updated_at,
            row.sessionId ?? null,
            row.superseded_at ?? null,
            row.retired_at ?? null,
            row.utsSid ?? null,
            row.grant_id ?? null,
            row.grant_expires_at ?? null,
            row.expired ?? false,
          ]);
        return {
          rows: [
            ...rows,
            // These suites have always treated Android as an active destination.
            [
              'android-ongoing',
              'android-ongoing',
              'android_ongoing',
              '1970-01-01T00:00:00.000Z',
              null,
              null,
              null,
              null,
              null,
              null,
              false,
            ],
          ],
        };
      }
      if (
        sql.includes('from "user_activity_tokens"') &&
        params.includes('ios_widget') &&
        params.includes('ios_activity')
      ) {
        // The destination gate: one id for any glanceable kind of this user.
        const anyRow = [...activityRows.values()].find(row =>
          matches('user_id', row.userId ?? 'usr_1')
        );
        return { rows: anyRow === undefined ? [] : [[anyRow.id]] };
      }
      if (sql.includes('from "user_activity_tokens"') && params.includes('ios_widget')) {
        // These suites seed no widget tokens; keep the widget-hint read out of the Live Activity read.
        return { rows: [] };
      }
      if (sql.includes('from "user_activity_tokens"') && params.includes('ios_session_activity')) {
        return {
          rows: [...activityRows]
            .filter(
              ([, row]) =>
                row.kind === 'ios_session_activity' &&
                matches('user_id', row.userId ?? 'usr_1') &&
                matches('organization_id', row.organizationId ?? null)
            )
            .map(([token, row]) => [
              apnsToken(token),
              row.sessionId ?? null,
              row.kind,
              row.id,
              row.updated_at,
              row.expired ?? false,
            ]),
        };
      }
      if (sql.includes('from "user_activity_tokens"')) {
        if (params.includes('android_ongoing')) return { rows: [['subscription']] };
        await options.beforeIosTokens?.();
        return {
          // The real read is ordered `updated_at DESC, id DESC`; honor it so the
          // singleton survivor is deterministic instead of insertion-ordered.
          rows: [...activityRows]
            .filter(
              ([, row]) =>
                row.kind !== 'ios_session_activity' &&
                matches('user_id', row.userId ?? 'usr_1') &&
                matches('organization_id', row.organizationId ?? null)
            )
            .sort(
              ([, a], [, b]) => b.updated_at.localeCompare(a.updated_at) || b.id.localeCompare(a.id)
            )
            .map(([token, row]) => [
              apnsToken(token),
              row.kind,
              row.id,
              row.updated_at,
              row.superseded_at ?? null,
            ]),
        };
      }
      if (sql.includes('from "user_notification_preferences"')) {
        return { rows: [[false, false, false, false, false, false, false]] };
      }
      throw new Error(`Unexpected query: ${sql}`);
    });
    vi.mocked(getWorkerDb).mockReturnValue(db as never);
    vi.mocked(sendPushNotifications).mockImplementation(async incoming => {
      messages.push(...incoming);
      return { ticketTokenPairs: [], staleTokens: [], ticketErrors: [] };
    });
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (typeof init.body !== 'string') throw new Error('Expected a JSON request body');
      const apnsPrefix = 'https://api.push.apple.com/3/device/';
      if (url.startsWith(apnsPrefix)) {
        const token = apnsLabel(url.slice(apnsPrefix.length));
        const request = {
          ...(JSON.parse(init.body) as Omit<ApnsPayload, 'token' | 'priority'>),
          token,
          priority: new Headers(init.headers).get('apns-priority'),
        };
        const status = options.apnsStatus?.(token) ?? 200;
        await options.beforeApnsDelivery?.(token);
        apns.push(request);
        if (status === 200) {
          if (request.aps.event === 'start') {
            activities.set(`started-${apns.length}`, {
              ended: false,
              timestamp: request.aps.timestamp,
              contentState: request.aps['content-state'],
            });
          } else {
            const activity = activities.get(token);
            // ActivityKit never revives an ended activity, even with a newer timestamp.
            if (activity && !activity.ended && request.aps.timestamp > activity.timestamp) {
              activity.ended = request.aps.event === 'end';
              activity.timestamp = request.aps.timestamp;
              activity.contentState = request.aps['content-state'];
            }
          }
        }
        await options.beforeApnsResponse?.(token);
        return new Response(null, { status });
      }
      expect(url).toBe(`${SNAPSHOT_ORIGIN}/api/internal/glanceable-agents-snapshot`);
      const headers = new Headers(init.headers);
      expect(headers.get('accept')).toBe('application/json');
      expect(headers.get('authorization')).toBe(`Bearer ${SNAPSHOT_TOKEN}`);
      expect(headers.has('x-internal-secret')).toBe(false);
      const scope = JSON.parse(init.body) as Scope;
      requestedScopes.push(scope);
      if (scope.organizationId === options.deniedOrganizationId)
        return new Response(null, { status: 403 });
      if (scope.organizationId === options.failedOrganizationId)
        throw new Error('snapshot unavailable');
      return (
        options.response?.(scope) ??
        Response.json({
          ...snapshot,
          scopeKey: scope.organizationId ?? 'personal',
          organizationBound: scope.organizationId !== null,
          running: scope.organizationId === null ? 2 : 7,
        })
      );
    });
    const objectPrefix = crypto.randomUUID();
    const serviceEnv = {
      WORKER_ENV: 'development',
      HYPERDRIVE: { connectionString: 'postgres://unused' },
      KILO_WEB_API_BASE_URL: SNAPSHOT_ORIGIN,
      STS: snapshotSts,
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-test-broker-key',
      EXPO_ACCESS_TOKEN: { get: options.expoAccessToken ?? (async () => 'test-expo-token') },
      APNS_TEAM_ID: 'test-team',
      APNS_KEY_ID: 'test-key',
      APNS_TOPIC: 'test.topic',
      APNS_PRIVATE_KEY: { get: options.privateKey },
      NOTIFICATION_CHANNEL_DO: {
        idFromName: (userId: string) =>
          env.NOTIFICATION_CHANNEL_DO.idFromName(`${objectPrefix}:${userId}`),
        get: (id: DurableObjectId) => ({
          refreshGlanceableSnapshot: (scope: Scope) =>
            runInDurableObject(env.NOTIFICATION_CHANNEL_DO.get(id), async (_instance, state) => {
              // Reconstruct the real class on real durable storage on every call.
              await new NotificationChannelDO(state, serviceEnv as never).refreshGlanceableSnapshot(
                scope
              );
            }),
        }),
      },
    };
    const createService = () =>
      new NotificationsService(createExecutionContext(), serviceEnv as never);
    return {
      service: createService(),
      createService,
      messages,
      apns,
      queries,
      requestedScopes,
      activityRows,
      activities,
      liveActivityProps: () =>
        [...activities.values()]
          .filter(activity => !activity.ended)
          .map(activity => JSON.parse(activity.contentState.props) as Record<string, unknown>),
    };
  }

  function freshSnapshot(overrides: Partial<ActiveAgentsGlanceable> = {}): ActiveAgentsGlanceable {
    return {
      ...snapshot,
      needsInput: 0,
      needsApproval: 0,
      updatedAt: new Date(Date.now()).toISOString(),
      expiresAt: new Date(Date.now() + 28_800_000).toISOString(),
      needsInputSince: new Date(Date.now()).toISOString(),
      ...overrides,
    };
  }

  const personalRefresh = { userId: 'usr_1', cliSessionIds: ['personal'] };

  it('fences a deferred busy read after idle from another entrypoint and reconstructed DO', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let current = freshSnapshot();
    let first = true;
    const { service, createService, messages } = setupService({
      response: async () => {
        const captured = current;
        if (first) {
          first = false;
          started.resolve();
          await release.promise;
        }
        return Response.json({ ...captured, updatedAt: new Date(Date.now()).toISOString() });
      },
    });
    const busy = service.refreshGlanceableSessions(personalRefresh);
    await started.promise;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:01.000Z'));
    current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    await createService().refreshGlanceableSessions(personalRefresh);
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:01:00.000Z'));
    release.resolve();
    await busy;
    expect(messages.map(message => message.data)).toMatchObject([
      {
        status: 'empty',
        running: 0,
        needsInputSince: null,
        updatedAt: '2026-08-27T10:00:01.000Z',
      },
      {
        status: 'empty',
        running: 0,
        needsInputSince: null,
        updatedAt: '2026-08-27T10:00:01.000Z',
      },
    ]);
  });

  it('anchors freshness before a delayed snapshot read instead of extending it at completion', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    const { service, messages } = setupService({
      response: async () => {
        started.resolve();
        await release.promise;
        return Response.json(freshSnapshot());
      },
    });
    const pending = service.refreshGlanceableSessions(personalRefresh);
    await started.promise;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:00.000Z'));
    release.resolve();
    await pending;
    expect(messages.map(message => message.data)).toMatchObject([
      { updatedAt: '2026-08-27T10:00:00.000Z', expiresAt: '2026-08-27T18:00:00.000Z' },
      { updatedAt: '2026-08-27T10:00:00.000Z', expiresAt: '2026-08-27T18:00:00.000Z' },
    ]);
  });

  it('fences a busy delivery delayed during token lookup after a newer idle delivery', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    let current = freshSnapshot();
    const { service, createService, messages } = setupService({
      response: () => Response.json(current),
      beforeIosTokens: async () => {
        if (!first) return;
        first = false;
        started.resolve();
        await release.promise;
      },
    });
    const busy = service.refreshGlanceableSessions(personalRefresh);
    await started.promise;
    current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    await createService().refreshGlanceableSessions(personalRefresh);
    release.resolve();
    await busy;
    expect(messages.map(message => message.data)).toMatchObject([
      { status: 'empty', running: 0, needsInputSince: null },
      { status: 'empty', running: 0, needsInputSince: null },
    ]);
  });

  it('keeps the revision monotonic across retry and reconstructed worker and DO instances', async () => {
    let current = freshSnapshot();
    const { service, createService, messages } = setupService({
      response: () => Response.json(current),
    });
    await service.refreshGlanceableSessions(personalRefresh);
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:00.000Z'));
    current = freshSnapshot({ running: 0, idle: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:20:00.000Z'));
    current = freshSnapshot({ running: 0, needsInput: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(
      messages
        .filter(message => message.to === 'ExponentPushToken[ios]')
        .map(message => message.data)
    ).toMatchObject([
      { running: 2, needsInputSince: '2026-08-27T10:00:00.000Z', revision: 1 },
      // The wait is read from the rows on every build, so each delivery carries
      // its own snapshot's value instead of one latched at the first emit.
      { idle: 1, needsInputSince: '2026-08-27T10:10:00.000Z', revision: 2 },
      { needsInput: 1, needsInputSince: '2026-08-27T10:20:00.000Z', revision: 3 },
    ]);
  });

  it('fences an older empty read behind the newer authoritative reads', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let current = freshSnapshot();
    let deferNext = false;
    const { createService, messages } = setupService({
      response: async () => {
        const captured = current;
        if (deferNext) {
          deferNext = false;
          started.resolve();
          await release.promise;
        }
        return Response.json(captured);
      },
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    // A newer read only reaches the route once the delivery window has elapsed.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    deferNext = true;
    const oldIdle = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    await createService().refreshGlanceableSessions(personalRefresh);
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:00.000Z'));
    current = freshSnapshot();
    await createService().refreshGlanceableSessions(personalRefresh);
    release.resolve();
    await oldIdle;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:20:00.000Z'));
    current = freshSnapshot({ running: 0, idle: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(
      messages
        .filter(message => message.to === 'ExponentPushToken[ios]')
        .map(message => message.data)
    ).toMatchObject([
      { status: 'happy', needsInputSince: '2026-08-27T10:00:00.000Z' },
      { status: 'empty', needsInputSince: null },
      { status: 'happy', needsInputSince: '2026-08-27T10:10:00.000Z' },
      { idle: 1, needsInputSince: '2026-08-27T10:20:00.000Z' },
    ]);
  });

  it('keeps user and organization scopes separate while another scope has a deferred read', async () => {
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    const { createService, messages } = setupService({
      response: async scope => {
        const captured = freshSnapshot({
          scopeKey: `${scope.userId}:${scope.organizationId ?? 'personal'}`,
          organizationBound: scope.organizationId !== null,
        });
        if (first) {
          first = false;
          started.resolve();
          await release.promise;
        }
        return Response.json(captured);
      },
    });
    const personal = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    for (const [userId, cliSessionId, time] of [
      ['usr_1', 'org-a', '2026-08-27T10:01:00.000Z'],
      ['usr_1', 'org-c', '2026-08-27T10:02:00.000Z'],
      ['usr_2', 'other-personal', '2026-08-27T10:03:00.000Z'],
    ]) {
      vi.mocked(Date.now).mockReturnValue(Date.parse(time));
      await createService().refreshGlanceableSessions({ userId, cliSessionIds: [cliSessionId] });
    }
    release.resolve();
    await personal;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:04:00.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(
      messages
        .filter(message => message.to === 'ExponentPushToken[ios]')
        .map(message => message.data)
    ).toMatchObject([
      { scopeKey: 'usr_1:org-1', needsInputSince: '2026-08-27T10:01:00.000Z' },
      { scopeKey: 'usr_1:org-2', needsInputSince: '2026-08-27T10:02:00.000Z' },
      { scopeKey: 'usr_2:personal', needsInputSince: '2026-08-27T10:03:00.000Z' },
      { scopeKey: 'usr_1:personal', needsInputSince: '2026-08-27T10:00:00.000Z' },
      { scopeKey: 'usr_1:personal', needsInputSince: '2026-08-27T10:04:00.000Z' },
    ]);
  });

  it('exempts only the scope whose session moved into permission, not every scope in the batch', async () => {
    // One heartbeat batch can carry the personal session and an org session at
    // once. Only the scope that actually moved into permission may skip the
    // delivery window: exempting the org scope too would wake that device for a
    // counts-only change, the cost the window exists to prevent.
    const { createService, messages } = setupService({
      response: scope =>
        Response.json(
          freshSnapshot({
            scopeKey: `${scope.userId}:${scope.organizationId ?? 'personal'}`,
            organizationBound: scope.organizationId !== null,
            running: scope.organizationId === null ? 1 : 2,
            needsApproval: scope.organizationId === null ? 1 : 0,
          })
        ),
    });
    // Open the delivery window for both scopes.
    await createService().refreshGlanceableSessions({
      userId: 'usr_1',
      cliSessionIds: ['personal'],
    });
    await createService().refreshGlanceableSessions({ userId: 'usr_1', cliSessionIds: ['org-a'] });

    // Inside both windows, only the personal session moved into permission.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:02.000Z'));
    await createService().refreshGlanceableSessions({
      userId: 'usr_1',
      cliSessionIds: ['personal', 'org-a'],
      approvalChangedSessionIds: ['personal'],
    });

    const scopeKeys = messages
      .filter(message => message.to === 'ExponentPushToken[ios]')
      .map(message => (message.data as { scopeKey: string }).scopeKey);
    // The personal scope delivers at once (exempt); the org scope defers to its
    // window, so its counts-only change lands on the trailing refresh instead.
    expect(scopeKeys.filter(scopeKey => scopeKey === 'usr_1:personal')).toHaveLength(2);
    expect(scopeKeys.filter(scopeKey => scopeKey === 'usr_1:org-1')).toHaveLength(1);
  });

  it('recovers delivery after snapshot and delivery failures', async () => {
    let current = freshSnapshot();
    let unavailable = false;
    const { createService, messages } = setupService({
      response: () => (unavailable ? new Response(null, { status: 503 }) : Response.json(current)),
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    unavailable = true;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    unavailable = false;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:00.000Z'));
    current = freshSnapshot({ running: 0, idle: 1 });
    vi.mocked(sendPushNotifications).mockRejectedValueOnce(new Error('Expo unavailable'));
    await createService().refreshGlanceableSessions(personalRefresh);
    // The failed send spent its window: an immediate retry would turn every
    // change inside GLANCEABLE_DELIVERY_MIN_INTERVAL_MS into another build and
    // device wake. The next change recovers once the window elapses.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:20.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(
      messages
        .filter(message => message.to === 'ExponentPushToken[ios]')
        .map(message => message.data)
    ).toMatchObject([
      { running: 2, needsInputSince: '2026-08-27T10:00:00.000Z' },
      { idle: 1, needsInputSince: '2026-08-27T10:10:00.000Z' },
    ]);
  });

  it('delivers nothing from a non-authoritative zero-count response', async () => {
    let current = freshSnapshot();
    const { createService, messages } = setupService({ response: () => Response.json(current) });
    await createService().refreshGlanceableSessions(personalRefresh);
    current = freshSnapshot({ status: 'stale', running: 0, needsInputSince: null });
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:00.000Z'));
    current = freshSnapshot({ running: 0, idle: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(
      messages
        .filter(message => message.to === 'ExponentPushToken[ios]')
        .map(message => message.data)
    ).toMatchObject([
      { running: 2, needsInputSince: '2026-08-27T10:00:00.000Z' },
      { idle: 1, needsInputSince: '2026-08-27T10:10:00.000Z' },
    ]);
  });

  async function generateTestPrivateKeyPem(): Promise<string> {
    const pair = (await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, [
      'sign',
      'verify',
    ])) as CryptoKeyPair;
    // `exportKey` types the return as ArrayBuffer | JsonWebKey; 'pkcs8' always yields the buffer.
    const der = new Uint8Array(
      (await crypto.subtle.exportKey('pkcs8', pair.privateKey)) as ArrayBuffer
    );
    return `-----BEGIN PRIVATE KEY-----\n${btoa(String.fromCharCode(...der))}\n-----END PRIVATE KEY-----`;
  }

  it('ends empty work and starts later eligible work without mobile token cleanup', async () => {
    const pem = await generateTestPrivateKeyPem();
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'old-activity', kind: 'ios_activity' },
      ],
      response: () => Response.json(current),
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect([...activityRows.keys()]).toEqual(['scope-token']);
    expect(apns[0]).toMatchObject({
      token: 'old-activity',
      aps: { event: 'end', 'dismissal-date': Date.parse('2026-08-27T10:00:08.000Z') / 1000 },
    });
    expect(JSON.parse(apns[0].aps['content-state'].props)).toEqual({
      status: 'empty',
      running: 0,
      needsInput: 0,
      needsApproval: 0,
      idle: 0,
      updatedAt: expect.any(String),
      needsInputSince: null,
      scheduled: 0,
      scheduledAt: null,
    });

    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    // Idle work keeps a card alive but never raises one, so the push-to-start
    // token stays unused until an agent works, asks for input, or is scheduled.
    current = freshSnapshot({ running: 0, idle: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([['old-activity', 'end']]);

    // A scheduled-only scope is startable, so the push-to-start token raises a
    // card carrying the scheduled count and wake time instead of nothing. The
    // refresh lands a full window after the idle delivery: a change inside the
    // window is deferred to the trailing alarm, not delivered at once.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:20.000Z'));
    current = freshSnapshot({
      running: 0,
      idle: 0,
      scheduled: 1,
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['old-activity', 'end'],
      ['scope-token', 'start'],
    ]);
    expect(JSON.parse(apns[1].aps['content-state'].props)).toMatchObject({
      scheduled: 1,
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });

    // The app wakes, adopts the pushed card, and registers its update token, so
    // the next eligible change updates that live card in place rather than
    // stacking a second one on the Lock Screen.
    activityRows.set('activity-token', {
      id: 'row-adopted',
      kind: 'ios_activity',
      updated_at: '2026-08-27 10:00:21+00',
    });
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:31.000Z'));
    current = freshSnapshot({ running: 1, idle: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['old-activity', 'end'],
      ['scope-token', 'start'],
      ['activity-token', 'update'],
    ]);
    expect(JSON.parse(apns[2].aps['content-state'].props)).toMatchObject({
      running: 1,
      idle: 1,
      needsInputSince: '2026-08-27T10:00:31.000Z',
    });
    expect([...activityRows.keys()]).toEqual(['scope-token', 'activity-token']);
  });

  it('pushes a followed session card beside the aggregate card and ends it when finished', async () => {
    const pem = await generateTestPrivateKeyPem();
    const key = 'a'.repeat(64);
    let cardRow: Record<string, unknown> = {
      title: 'Deploy the API',
      status: 'permission',
      statusUpdatedAt: '2026-08-27T09:59:00.000Z',
      scheduledAt: null,
      approvalKey: key,
    };
    const { createService, apns, activityRows, messages } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'aggregate-token', kind: 'ios_activity' },
        { token: 'card-token', kind: 'ios_session_activity', sessionId: 'ses_followed' },
      ],
      response: () => {
        const full = freshSnapshot({ running: 1, needsInput: 1, needsApproval: 1 });
        return Response.json({
          ...full,
          // The followed session leaves the aggregate card counts.
          liveActivitySnapshot: { ...full, needsInput: 0, needsApproval: 0, needsInputSince: null },
          sessionCards: [{ sessionId: 'ses_followed', row: cardRow }],
        });
      },
    });
    const cardPushes = () => apns.filter(({ token }) => token === 'card-token');

    await createService().refreshGlanceableSessions(personalRefresh);
    const aggregate = apns.find(({ token }) => token === 'aggregate-token');
    expect(aggregate?.aps['relevance-score']).toBe(
      aggregateLiveActivityRelevance(0, snapshot.newestResultAt)
    );
    expect(JSON.parse(aggregate?.aps['content-state'].props ?? '{}')).toMatchObject({
      running: 1,
      needsInput: 0,
    });
    expect(cardPushes()).toHaveLength(1);
    expect(cardPushes()[0]).toMatchObject({
      priority: '10',
      aps: {
        event: 'update',
        'relevance-score': sessionLiveActivityRelevance('needsInput', '2026-08-27T09:59:00.000Z'),
        'content-state': { name: 'SessionLiveActivity' },
      },
    });
    expect(cardPushes()[0].aps['stale-date']).toBe(Date.now() / 1000 + 1800);
    // The richer session facts are optional and travel with the content; this
    // asserts the core card fields the delivery always carries.
    expect(JSON.parse(cardPushes()[0].aps['content-state'].props)).toMatchObject({
      sessionId: 'ses_followed',
      title: 'Deploy the API',
      statusKind: 'needsInput',
      statusSince: '2026-08-27T09:59:00.000Z',
      scheduledAt: null,
      awaitingPermission: true,
      approvalKey: key,
      updatedAt: expect.any(String),
    });
    // Session card facts never ride a data-only wake.
    for (const message of messages) {
      const data = JSON.stringify(message.data);
      expect(data).not.toContain('Deploy the API');
      expect(data).not.toContain('ses_followed');
      expect(data).not.toContain('liveActivitySnapshot');
    }

    // Content that does not change what the card shows is not pushed again.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(cardPushes()).toHaveLength(1);

    // Back to work: an update outside the iOS budget.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:20.000Z'));
    cardRow = { ...cardRow, status: 'busy', statusUpdatedAt: '2026-08-27T10:00:19.000Z' };
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(cardPushes()).toHaveLength(2);
    expect(cardPushes()[1]).toMatchObject({
      priority: '5',
      aps: {
        event: 'update',
        'relevance-score': sessionLiveActivityRelevance('running', '2026-08-27T10:00:19.000Z'),
      },
    });
    expect(JSON.parse(cardPushes()[1].aps['content-state'].props)).toMatchObject({
      statusKind: 'running',
      awaitingPermission: false,
      approvalKey: null,
    });

    // Finished: end with the Finished content, kept on the Lock Screen 15 min.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:30.000Z'));
    cardRow = { ...cardRow, status: 'idle', statusUpdatedAt: '2026-08-27T10:00:29.000Z' };
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(cardPushes()).toHaveLength(3);
    expect(cardPushes()[2]).toMatchObject({
      priority: '10',
      aps: {
        event: 'end',
        'relevance-score': sessionLiveActivityRelevance('idle', '2026-08-27T10:00:29.000Z'),
        'dismissal-date': Date.parse('2026-08-27T10:15:30.000Z') / 1000,
      },
    });
    expect(JSON.parse(cardPushes()[2].aps['content-state'].props)).toMatchObject({
      statusKind: 'idle',
      statusSince: '2026-08-27T10:00:29.000Z',
    });
    // The accepted end retires the token, so the session counts as unfollowed.
    expect(activityRows.has('card-token')).toBe(false);
    expect(activityRows.has('aggregate-token')).toBe(true);
  });

  it('drops a session card token older than the ActivityKit lifetime without a push', async () => {
    const pem = await generateTestPrivateKeyPem();
    const row = {
      title: 'Old work',
      status: 'busy',
      statusUpdatedAt: '2026-08-27T09:00:00.000Z',
      scheduledAt: null,
      approvalKey: null,
    };
    const { createService, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'old-card', kind: 'ios_session_activity', sessionId: 'ses_old', expired: true },
        { token: 'new-card', kind: 'ios_session_activity', sessionId: 'ses_new' },
      ],
      response: () =>
        Response.json({
          ...freshSnapshot(),
          sessionCards: [
            { sessionId: 'ses_old', row },
            { sessionId: 'ses_new', row },
          ],
        }),
    });

    await createService().refreshGlanceableSessions(personalRefresh);

    expect(apns.map(({ token }) => token)).toEqual(['new-card']);
    expect(activityRows.has('old-card')).toBe(false);
    expect(activityRows.has('new-card')).toBe(true);
  });

  it('ends every session card in a scope the user lost', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { createService, apns, activityRows } = setupService({
      privateKey: async () => pem,
      deniedOrganizationId: 'org-1',
      iosTokens: [
        {
          token: 'org-card',
          kind: 'ios_session_activity',
          sessionId: 'org-a',
          organizationId: 'org-1',
        },
      ],
    });

    await createService().refreshGlanceableSessions({ userId: 'usr_1', cliSessionIds: ['org-a'] });

    expect(apns).toHaveLength(1);
    expect(apns[0]).toMatchObject({
      token: 'org-card',
      priority: '10',
      aps: { event: 'end', 'dismissal-date': Date.now() / 1000 },
    });
    expect(activityRows.has('org-card')).toBe(false);
  });

  it.each([500, 503])(
    'keeps published state and cards on an incomplete snapshot (%i)',
    async status => {
      const pem = await generateTestPrivateKeyPem();
      let incomplete = false;
      const current = freshSnapshot({ running: 1, scopeKey: 'org-1', organizationBound: true });
      const { createService, apns, messages, activityRows, requestedScopes } = setupService({
        privateKey: async () => pem,
        iosTokens: [
          {
            token: 'org-card',
            kind: 'ios_session_activity',
            sessionId: 'org-a',
            organizationId: 'org-1',
          },
        ],
        response: () =>
          incomplete
            ? Response.json(
                { ...current, running: 0, sessionCards: [{ sessionId: 'org-a', row: null }] },
                { status }
              )
            : Response.json({
                ...current,
                sessionCards: [
                  {
                    sessionId: 'org-a',
                    row: {
                      title: 'Running work',
                      status: 'busy',
                      statusUpdatedAt: current.updatedAt,
                      scheduledAt: null,
                      approvalKey: null,
                    },
                  },
                ],
              }),
      });
      const refresh = { userId: 'usr_1', cliSessionIds: ['org-a'] };
      await createService().refreshGlanceableSessions(refresh);
      expect(messages.length).toBeGreaterThan(0);
      expect(apns.map(({ aps }) => aps.event)).toEqual(['update']);
      expect(activityRows.has('org-card')).toBe(true);
      const published = [...messages];
      const readsBeforeFailure = requestedScopes.length;
      incomplete = true;
      vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
      await createService().refreshGlanceableSessions(refresh);
      expect(requestedScopes).toHaveLength(readsBeforeFailure + 1);
      expect(messages).toEqual(published);
      expect(apns.map(({ aps }) => aps.event)).toEqual(['update']);
      expect(activityRows.has('org-card')).toBe(true);
    }
  );

  it('raises one card per push-to-start token, however many refreshes find no activity', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { createService, apns } = setupService({
      privateKey: async () => pem,
      iosTokens: [{ token: 'scope-token', kind: 'ios_push_to_start' }],
      response: () => Response.json(freshSnapshot({ running: 1 })),
    });
    // Nothing registers an activity token while the app never runs, so without
    // the fence every refresh would stack another card on the Lock Screen.
    for (const second of [0, 1, 2]) {
      vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:00.000Z') + second * 10_000);
      await createService().refreshGlanceableSessions(personalRefresh);
    }
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([['scope-token', 'start']]);
  });

  it('releases the push-to-start fence once the app adopts the card it raised', async () => {
    const pem = await generateTestPrivateKeyPem();
    let current = freshSnapshot({ running: 1 });
    const { createService, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [{ token: 'scope-token', kind: 'ios_push_to_start' }],
      response: () => Response.json(current),
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([['scope-token', 'start']]);

    // The app woke, adopted the pushed card, and registered its update token.
    activityRows.set('activity-token', {
      id: 'row-adopted',
      kind: 'ios_activity',
      updated_at: '2026-08-27 10:00:00+00',
    });
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect([...activityRows.keys()]).toEqual(['scope-token']);

    // That end retired the card, so fresh work may raise another one.
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:20.000Z'));
    current = freshSnapshot({ running: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['scope-token', 'start'],
      ['activity-token', 'end'],
      ['scope-token', 'start'],
    ]);
  });

  it('holds the push-to-start fence across a rotated push-to-start token', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { createService, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [{ token: 'scope-token', kind: 'ios_push_to_start' }],
      response: () => Response.json(freshSnapshot({ running: 1 })),
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([['scope-token', 'start']]);

    // The device registers a new push-to-start token while the card the first
    // one raised is still on screen and unadopted. The fence belongs to the
    // scope, so the new token must not raise a second card beside it: a
    // push-to-start carries the alert APNs requires, and that alert is what
    // lights the screen and expands the card.
    activityRows.delete('scope-token');
    activityRows.set('rotated-token', {
      id: 'row-rotated',
      kind: 'ios_push_to_start',
      updated_at: '2026-08-27 10:00:01+00',
    });
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:20.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([['scope-token', 'start']]);
  });

  it('retires a token APNs rejects with 410 on an update, not only on an end', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { service, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'gone-token', kind: 'ios_activity' },
      ],
      apnsStatus: token => (token === 'gone-token' ? 410 : 200),
      response: () => Response.json(freshSnapshot({ running: 1 })),
    });
    // A dead activity row would otherwise absorb every update and keep the
    // push-to-start from raising the card those updates never reach.
    await service.refreshGlanceableSessions(personalRefresh);
    expect([...activityRows.keys()]).toEqual(['scope-token']);
  });

  it('marks every start and update stale after the shared window', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { createService, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [{ token: 'scope-token', kind: 'ios_push_to_start' }],
      response: () => Response.json(freshSnapshot({ running: 1 })),
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    activityRows.set('activity-token', {
      id: 'row-adopted',
      kind: 'ios_activity',
      updated_at: '2026-08-27 10:00:00+00',
    });
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ aps }) => [aps.event, aps['stale-date']])).toEqual([
      ['start', Date.parse('2026-08-27T10:30:00.000Z') / 1000],
      ['update', Date.parse('2026-08-27T10:30:10.000Z') / 1000],
    ]);
  });

  it('retires only successful ends and preserves failed targets and scope subscriptions', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { service, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'ended-token', kind: 'ios_activity' },
        { token: 'failed-token', kind: 'ios_activity' },
      ],
      apnsStatus: token => (token === 'failed-token' ? 503 : 200),
      response: () =>
        Response.json(freshSnapshot({ status: 'empty', running: 0, needsInputSince: null })),
    });
    await service.refreshGlanceableSessions(personalRefresh);
    expect([...activityRows.keys()]).toEqual(['scope-token', 'failed-token']);
  });

  it.each(['identity', 'version'] as const)(
    'preserves a renewed registration %s and unrelated targets after delayed cleanup',
    async renewal => {
      const pem = await generateTestPrivateKeyPem();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let first = true;
      let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
      const { createService, activityRows, activities, liveActivityProps } = setupService({
        privateKey: async () => pem,
        iosTokens: [
          { token: 'scope-token', kind: 'ios_push_to_start' },
          { token: 'activity-token', kind: 'ios_activity' },
        ],
        beforeApnsDelivery: async () => {
          if (!first) return;
          first = false;
          started.resolve();
          await release.promise;
        },
        response: () => Response.json(current),
      });
      const ending = createService().refreshGlanceableSessions(personalRefresh);
      await started.promise;
      try {
        activityRows.set('activity-token', {
          id: renewal === 'identity' ? 'renewed-row' : 'row-1',
          kind: 'ios_activity',
          updated_at: renewal === 'version' ? '2026-08-27 10:00:01+00' : '2026-08-27 10:00:00+00',
        });
        activityRows.set('new-activity', {
          id: 'new-row',
          kind: 'ios_activity',
          updated_at: '2026-08-27 10:00:01+00',
        });
        activities.set('new-activity', {
          ended: false,
          timestamp: 0,
          contentState: toGlanceableContentState(snapshot),
        });
        vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:01.000Z'));
        current = freshSnapshot({ running: 0, needsInput: 1 });
        await createService().refreshGlanceableSessions(personalRefresh);
      } finally {
        release.resolve();
        await ending;
      }
      expect([...activityRows.keys()]).toEqual(['scope-token', 'activity-token', 'new-activity']);
      expect(activities.get('activity-token')?.ended).toBe(true);
      expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
    }
  );

  it.each([
    ['identity', true],
    ['version', true],
    ['reregistration', true],
    ['identity', false],
    ['version', false],
    ['reregistration', false],
  ] as const)(
    'keeps the same native token retired after %s and an end-first delayed response (push-to-start: %s)',
    async (renewal, withPushToStart) => {
      const pem = await generateTestPrivateKeyPem();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let first = true;
      let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
      const renewedRow = {
        id: renewal === 'version' ? `row-${withPushToStart ? 1 : 0}` : 'renewed-row',
        kind: 'ios_activity' as const,
        updated_at: renewal === 'identity' ? '2026-08-27 10:00:00+00' : '2026-08-27 10:00:01+00',
      };
      const iosTokens: IosActivityToken[] = [];
      if (withPushToStart) iosTokens.push({ token: 'scope-token', kind: 'ios_push_to_start' });
      iosTokens.push({ token: 'old-activity', kind: 'ios_activity' });
      const { createService, apns, activityRows, activities, liveActivityProps } = setupService({
        privateKey: async () => pem,
        iosTokens,
        response: () => Response.json(current),
        beforeApnsDelivery: async token => {
          // The same native token renews after selection, before ActivityKit ends it.
          if (token === 'old-activity') activityRows.set(token, renewedRow);
        },
        beforeApnsResponse: async token => {
          if (token !== 'old-activity' || !first) return;
          first = false;
          started.resolve();
          await release.promise;
        },
      });
      const ending = createService().refreshGlanceableSessions(personalRefresh);
      await started.promise;
      try {
        expect(liveActivityProps()).toEqual([]);
        if (renewal === 'reregistration') {
          activityRows.delete('old-activity');
          await createService().refreshGlanceableSessions(personalRefresh);
          activityRows.set('old-activity', renewedRow);
        }
        if (!withPushToStart) {
          activityRows.set('live-activity', { ...renewedRow, id: 'live-row' });
          activities.set('live-activity', {
            ended: false,
            timestamp: 0,
            contentState: toGlanceableContentState(snapshot),
          });
        }
        vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:11.000Z'));
        current = freshSnapshot({ running: 0, needsInput: 1 });
        await createService().refreshGlanceableSessions(personalRefresh);
        expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
        for (const [token, activity] of activities) {
          if (!activity.ended) {
            activityRows.set(token, { ...renewedRow, id: 'live-row' });
          }
        }
      } finally {
        release.resolve();
        await ending;
      }
      expect(activityRows.get('old-activity')).toEqual(renewedRow);
      vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:21.000Z'));
      current = freshSnapshot({ running: 0, idle: 1 });
      await createService().refreshGlanceableSessions(personalRefresh);
      expect(liveActivityProps()).toMatchObject([
        {
          running: 0,
          needsInput: 0,
          idle: 1,
          // Forwarded from this refresh's snapshot, not latched at the earlier one.
          needsInputSince: '2026-08-27T10:00:21.000Z',
        },
      ]);
      const liveToken = withPushToStart ? 'started-2' : 'live-activity';
      expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
        ['old-activity', 'end'],
        withPushToStart ? ['scope-token', 'start'] : [liveToken, 'update'],
        [liveToken, 'update'],
      ]);
      expect([...activityRows.keys()]).toEqual(
        withPushToStart ? ['scope-token', 'old-activity', liveToken] : ['old-activity', liveToken]
      );
    }
  );

  it.each(['end-first', 'start-first'] as const)(
    'keeps fresh work on a live activity with %s delivery and a delayed end response',
    async arrivalOrder => {
      const pem = await generateTestPrivateKeyPem();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let delayed = false;
      const delayEnd = async (token: string) => {
        if (token !== 'old-activity' || delayed) return;
        delayed = true;
        started.resolve();
        await release.promise;
      };
      let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
      const { createService, apns, activityRows, liveActivityProps, messages } = setupService({
        privateKey: async () => pem,
        iosTokens: [
          { token: 'scope-token', kind: 'ios_push_to_start' },
          { token: 'old-activity', kind: 'ios_activity' },
        ],
        response: () => Response.json(current),
        beforeApnsDelivery: arrivalOrder === 'start-first' ? delayEnd : undefined,
        beforeApnsResponse: arrivalOrder === 'end-first' ? delayEnd : undefined,
      });
      const ending = createService().refreshGlanceableSessions(personalRefresh);
      await started.promise;
      try {
        vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:01.000Z'));
        current = freshSnapshot({ running: 0, needsInput: 1 });
        await createService().refreshGlanceableSessions(personalRefresh);
      } finally {
        release.resolve();
        await ending;
      }
      expect(liveActivityProps()).toEqual([
        {
          status: 'happy',
          running: 0,
          needsInput: 1,
          needsApproval: 0,
          idle: 0,
          updatedAt: expect.any(String),
          needsInputSince: '2026-08-27T10:00:01.000Z',
          scheduled: 0,
          scheduledAt: null,
        },
      ]);
      expect([...activityRows.keys()]).toEqual(['scope-token']);
      expect(apns.map(request => request.aps.event)).toEqual(
        arrivalOrder === 'end-first' ? ['end', 'start'] : ['start', 'end']
      );
      // Surfaces dispatch concurrently behind the fence, so the first refresh's
      // Expo wake has already started before the delayed APNs response is superseded.
      expect(messages.map(message => message.data)).toMatchObject([
        { status: 'empty', running: 0, revision: 1 },
        { status: 'empty', running: 0, revision: 1 },
        { status: 'happy', needsInput: 1, revision: 2 },
        { status: 'happy', needsInput: 1, revision: 2 },
      ]);
    }
  );

  it('keeps other users and organizations live while a personal end response is delayed', async () => {
    const pem = await generateTestPrivateKeyPem();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, activityRows, liveActivityProps } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'old-activity', kind: 'ios_activity' },
        { token: 'org-scope', kind: 'ios_push_to_start', organizationId: 'org-1' },
        { token: 'org-activity', kind: 'ios_activity', organizationId: 'org-1' },
        { token: 'other-scope', kind: 'ios_push_to_start', userId: 'usr_2' },
        { token: 'other-activity', kind: 'ios_activity', userId: 'usr_2' },
      ],
      response: scope =>
        Response.json(
          scope.userId === 'usr_2'
            ? freshSnapshot({ running: 3 })
            : scope.organizationId === 'org-1'
              ? freshSnapshot({ running: 7, organizationBound: true })
              : current
        ),
      beforeApnsResponse: async token => {
        if (token !== 'old-activity' || !first) return;
        first = false;
        started.resolve();
        await release.promise;
      },
    });
    const ending = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    try {
      await createService().refreshGlanceableSessions({
        userId: 'usr_1',
        cliSessionIds: ['org-a'],
      });
      await createService().refreshGlanceableSessions({
        userId: 'usr_2',
        cliSessionIds: ['other-personal'],
      });
      current = freshSnapshot({ running: 0, needsInput: 1 });
      await createService().refreshGlanceableSessions(personalRefresh);
    } finally {
      release.resolve();
      await ending;
    }
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['old-activity', 'end'],
      ['org-activity', 'update'],
      ['other-activity', 'update'],
      ['scope-token', 'start'],
    ]);
    expect([...activityRows.keys()]).toEqual([
      'scope-token',
      'org-scope',
      'org-activity',
      'other-scope',
      'other-activity',
    ]);
    expect(liveActivityProps().map(props => [props.running, props.needsInput])).toEqual([
      [7, 0],
      [3, 0],
      [0, 1],
    ]);
  });

  it.each(['', 'invalid-key'])(
    'leaves a live target usable when end credentials are unusable (%s)',
    async unusableKey => {
      const pem = await generateTestPrivateKeyPem();
      let configured = false;
      let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
      const { createService, apns, activityRows, liveActivityProps } = setupService({
        privateKey: async () => (configured ? pem : unusableKey),
        iosTokens: [
          { token: 'scope-token', kind: 'ios_push_to_start' },
          { token: 'activity-token', kind: 'ios_activity' },
        ],
        response: () => Response.json(current),
      });
      await createService().refreshGlanceableSessions(personalRefresh);
      expect(apns).toEqual([]);
      expect([...activityRows.keys()]).toEqual(['scope-token', 'activity-token']);
      configured = true;
      current = freshSnapshot({ running: 0, needsInput: 1 });
      vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
      await createService().refreshGlanceableSessions(personalRefresh);
      expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
      expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
        ['activity-token', 'update'],
      ]);
    }
  );

  it('recovers after a delivered end loses its HTTP response across coordinator reconstruction', async () => {
    const pem = await generateTestPrivateKeyPem();
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, activityRows, activities, liveActivityProps } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'old-activity', kind: 'ios_activity' },
      ],
      response: () => Response.json(current),
      beforeApnsResponse: async token => {
        if (token === 'old-activity') throw new Error('Connection lost after delivery');
      },
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect([...activityRows.keys()]).toEqual(['scope-token', 'old-activity']);
    expect(liveActivityProps()).toEqual([]);

    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    current = freshSnapshot({ running: 0, needsInput: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
    // Simulate the new activity's token registration, not cleanup of the dead token.
    for (const [token, activity] of activities) {
      if (activity.ended) continue;
      activityRows.set(token, {
        id: 'new-row',
        kind: 'ios_activity',
        updated_at: '2026-08-27 10:00:01+00',
      });
    }
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:20.000Z'));
    current = freshSnapshot({ running: 0, idle: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(liveActivityProps()).toMatchObject([
      { running: 0, needsInput: 0, idle: 1, needsInputSince: '2026-08-27T10:00:20.000Z' },
    ]);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['old-activity', 'end'],
      ['scope-token', 'start'],
      ['started-2', 'update'],
    ]);
  });

  it.each([false, true])(
    'updates the live target directly after a rejected end (push-to-start: %s)',
    async withPushToStart => {
      const pem = await generateTestPrivateKeyPem();
      let rejected = true;
      let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
      const iosTokens: IosActivityToken[] = [{ token: 'old-activity', kind: 'ios_activity' }];
      if (withPushToStart) iosTokens.push({ token: 'scope-token', kind: 'ios_push_to_start' });
      const { createService, apns, activityRows, liveActivityProps } = setupService({
        privateKey: async () => pem,
        iosTokens,
        response: () => Response.json(current),
        apnsStatus: () => (rejected ? 503 : 200),
      });
      await createService().refreshGlanceableSessions(personalRefresh);
      rejected = false;
      vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
      current = freshSnapshot({ running: 0, needsInput: 1 });
      await createService().refreshGlanceableSessions(personalRefresh);
      expect(liveActivityProps()).toMatchObject([
        { running: 0, needsInput: 1, needsInputSince: '2026-08-27T10:00:10.000Z' },
      ]);
      expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
        ['old-activity', 'end'],
        ['old-activity', 'update'],
      ]);
      expect([...activityRows.keys()]).toEqual(iosTokens.map(({ token }) => token));
    }
  );

  it('starts fresh work after an unregistered end target across reconstruction', async () => {
    const pem = await generateTestPrivateKeyPem();
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, activityRows, activities, liveActivityProps } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'old-activity', kind: 'ios_activity' },
      ],
      response: () => Response.json(current),
      apnsStatus: token => (token === 'old-activity' ? 410 : 200),
    });
    const oldActivity = activities.get('old-activity');
    if (!oldActivity) throw new Error('Missing native activity fixture');
    oldActivity.ended = true;
    await createService().refreshGlanceableSessions(personalRefresh);

    expect([...activityRows.keys()]).toEqual(['scope-token']);
    // A delayed registration retry cannot make the same inactive native token live.
    activityRows.set('old-activity', {
      id: 'renewed-row',
      kind: 'ios_activity',
      updated_at: '2026-08-27 10:00:01+00',
    });
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    current = freshSnapshot({ running: 0, needsInput: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['old-activity', 'end'],
      ['scope-token', 'start'],
    ]);
  });

  it.each([
    ['older', 'lost'],
    ['older', 'accepted'],
    ['newer', 'lost'],
    ['newer', 'accepted'],
  ] as const)(
    'keeps the other end obligation when the %s attempt rejects (%s response)',
    async (rejectedAttempt, otherResponse) => {
      const pem = await generateTestPrivateKeyPem();
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      const rejectedIndex = rejectedAttempt === 'older' ? 1 : 2;
      let requests = 0;
      let responses = 0;
      let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
      const { createService, apns, activityRows, activities, liveActivityProps } = setupService({
        privateKey: async () => pem,
        iosTokens: [
          { token: 'scope-token', kind: 'ios_push_to_start' },
          { token: 'old-activity', kind: 'ios_activity' },
        ],
        response: () => Response.json(current),
        apnsStatus: token => {
          if (token !== 'old-activity') return 200;
          requests += 1;
          return requests === rejectedIndex ? 503 : 200;
        },
        beforeApnsResponse: async token => {
          if (token !== 'old-activity') return;
          const response = ++responses;
          if (response === 1) {
            started.resolve();
            await release.promise;
          }
          if (response !== rejectedIndex) {
            if (otherResponse === 'lost') throw new Error('Connection lost after delivery');
            // Keep the same token registered after successful version-guarded cleanup.
            activityRows.set(token, {
              id: 'renewed-row',
              kind: 'ios_activity',
              updated_at: '2026-08-27 10:00:01+00',
            });
          }
        },
      });
      const firstEnd = createService().refreshGlanceableSessions(personalRefresh);
      await started.promise;
      try {
        await createService().refreshGlanceableSessions(personalRefresh);
        if (rejectedAttempt === 'older') {
          release.resolve();
          await firstEnd;
        }
        vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
        current = freshSnapshot({ running: 0, needsInput: 1 });
        await createService().refreshGlanceableSessions(personalRefresh);
        expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
      } finally {
        release.resolve();
        await firstEnd;
      }
      expect(activityRows.has('old-activity')).toBe(true);
      for (const [token, activity] of activities) {
        if (!activity.ended) {
          activityRows.set(token, {
            id: 'live-row',
            kind: 'ios_activity',
            updated_at: '2026-08-27 10:00:01+00',
          });
        }
      }
      current = freshSnapshot({ running: 0, idle: 1 });
      vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:20.000Z'));
      await createService().refreshGlanceableSessions(personalRefresh);
      expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 0, idle: 1 }]);
      expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
        ['old-activity', 'end'],
        ['old-activity', 'end'],
        ['scope-token', 'start'],
        ['started-3', 'update'],
      ]);
    }
  );

  it('releases both rejected end attempts when the older response completes last', async () => {
    const pem = await generateTestPrivateKeyPem();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    let rejected = true;
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, liveActivityProps } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'old-activity', kind: 'ios_activity' },
      ],
      response: () => Response.json(current),
      apnsStatus: () => (rejected ? 503 : 200),
      beforeApnsResponse: async () => {
        if (!first) return;
        first = false;
        started.resolve();
        await release.promise;
      },
    });
    const firstEnd = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    try {
      await createService().refreshGlanceableSessions(personalRefresh);
    } finally {
      release.resolve();
      await firstEnd;
    }
    rejected = false;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    current = freshSnapshot({ running: 0, needsInput: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
    expect(apns.map(request => request.aps.event)).toEqual(['end', 'end', 'update']);
  });

  it('keeps a native end obligation across scope renewal and a rejected attempt', async () => {
    const pem = await generateTestPrivateKeyPem();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    let rejected = false;
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, activityRows, liveActivityProps } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'old-activity', kind: 'ios_activity' },
        { token: 'org-scope', kind: 'ios_push_to_start', organizationId: 'org-1' },
      ],
      response: scope =>
        Response.json({
          ...current,
          scopeKey: scope.organizationId ?? 'personal',
          organizationBound: scope.organizationId !== null,
        }),
      apnsStatus: () => (rejected ? 503 : 200),
      beforeApnsResponse: async () => {
        if (!first) return;
        first = false;
        started.resolve();
        await release.promise;
      },
    });
    const firstEnd = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    try {
      activityRows.set('old-activity', {
        id: 'row-0',
        kind: 'ios_activity',
        organizationId: 'org-1',
        updated_at: '2026-08-27 10:00:01+00',
      });
      rejected = true;
      // Both scopes use revision 1. Rejection in one must not release the other's end.
      await createService().refreshGlanceableSessions({
        userId: 'usr_1',
        cliSessionIds: ['org-a'],
      });
      rejected = false;
      vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
      current = freshSnapshot({ running: 0, needsInput: 1 });
      await createService().refreshGlanceableSessions({
        userId: 'usr_1',
        cliSessionIds: ['org-a'],
      });
      expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
    } finally {
      release.resolve();
      await firstEnd;
    }
    expect([...activityRows.keys()]).toEqual(['old-activity', 'org-scope']);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['old-activity', 'end'],
      ['old-activity', 'end'],
      ['org-scope', 'start'],
    ]);
  });

  it('retries a rejected end without starting an empty activity', async () => {
    const pem = await generateTestPrivateKeyPem();
    let rejected = true;
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, activityRows, liveActivityProps } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'scope-token', kind: 'ios_push_to_start' },
        { token: 'old-activity', kind: 'ios_activity' },
      ],
      response: () => Response.json(current),
      apnsStatus: () => (rejected ? 503 : 200),
    });
    await createService().refreshGlanceableSessions(personalRefresh);
    expect([...activityRows.keys()]).toEqual(['scope-token', 'old-activity']);
    rejected = false;
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:10.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(liveActivityProps()).toEqual([]);
    expect([...activityRows.keys()]).toEqual(['scope-token']);
    current = freshSnapshot({ running: 0, needsInput: 1 });
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:00:20.000Z'));
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(liveActivityProps()).toMatchObject([{ running: 0, needsInput: 1 }]);
    expect(apns.map(request => request.aps.event)).toEqual(['end', 'end', 'start']);
  });

  it('fences a terminal send delayed during credentials after fresh work arrives', async () => {
    const pem = await generateTestPrivateKeyPem();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    let current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    const { createService, apns, activityRows } = setupService({
      response: () => Response.json(current),
      privateKey: async () => {
        if (first) {
          first = false;
          started.resolve();
          await release.promise;
        }
        return pem;
      },
    });
    const ending = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    current = freshSnapshot({ running: 0, needsInput: 1 });
    await createService().refreshGlanceableSessions(personalRefresh);
    release.resolve();
    await ending;
    expect(apns.map(request => request.aps.event)).toEqual(['update']);
    expect(JSON.parse(apns[0].aps['content-state'].props)).toMatchObject({
      status: 'happy',
      needsInput: 1,
    });
    expect([...activityRows.keys()]).toEqual(['activity-token']);
  });

  it('keeps an in-flight update timestamp below idle when the older request finishes last', async () => {
    const pem = await generateTestPrivateKeyPem();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    let first = true;
    let current = freshSnapshot();
    const { createService, messages, apns } = setupService({
      response: () => Response.json(current),
      privateKey: async () => pem,
      beforeApnsDelivery: async () => {
        if (first) {
          first = false;
          started.resolve();
          await release.promise;
        }
      },
    });
    const busy = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    await createService().refreshGlanceableSessions(personalRefresh);
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:00.000Z'));
    release.resolve();
    await busy;
    expect(apns.map(request => request.aps.event)).toEqual(['end', 'update']);
    expect(apns.map(request => JSON.parse(request.aps['content-state'].props))).toMatchObject([
      { status: 'empty', running: 0, needsInputSince: null },
      { status: 'happy', running: 2 },
    ]);
    expect(apns[1].aps.timestamp).toBeLessThan(apns[0].aps.timestamp);
    expect(messages.map(message => message.data)).toMatchObject([
      { status: 'happy', running: 2, revision: 1 },
      { status: 'happy', running: 2, revision: 1 },
      { status: 'empty', running: 0, revision: 2 },
      { status: 'empty', running: 0, revision: 2 },
    ]);
  });

  it.each([
    ['ios_push_to_start', 'credentials', null],
    ['ios_push_to_start', 'signing', null],
    ['ios_activity', 'credentials', 'end'],
    ['ios_activity', 'signing', 'end'],
  ] as const)('fences superseded %s delivery after delayed %s', async (kind, delayed, event) => {
    const pem = await generateTestPrivateKeyPem();
    const started = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    if (delayed === 'signing') {
      const sign = crypto.subtle.sign.bind(crypto.subtle);
      vi.spyOn(crypto.subtle, 'sign').mockImplementationOnce(async (...args) => {
        started.resolve();
        await release.promise;
        return sign(...args);
      });
    }
    let first = true;
    let current = freshSnapshot();
    const { createService, messages, apns } = setupService({
      response: () => Response.json(current),
      iosTokenKind: kind,
      privateKey: async () => {
        if (delayed === 'credentials' && first) {
          first = false;
          started.resolve();
          await release.promise;
        }
        return pem;
      },
    });
    const busy = createService().refreshGlanceableSessions(personalRefresh);
    await started.promise;
    current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
    await createService().refreshGlanceableSessions(personalRefresh);
    vi.mocked(Date.now).mockReturnValue(Date.parse('2026-08-27T10:10:00.000Z'));
    release.resolve();
    await busy;

    expect(
      apns.map(request => ({
        event: request.aps.event,
        props: JSON.parse(request.aps['content-state'].props),
      }))
    ).toEqual(
      event === null
        ? []
        : [
            {
              event,
              props: {
                status: 'empty',
                running: 0,
                needsInput: 0,
                needsApproval: 0,
                idle: 0,
                updatedAt: expect.any(String),
                needsInputSince: null,
                scheduled: 0,
                scheduledAt: null,
              },
            },
          ]
    );
    expect(messages.map(message => message.data)).toMatchObject([
      { status: 'happy', running: 2, revision: 1 },
      { status: 'happy', running: 2, revision: 1 },
      { status: 'empty', running: 0, needsInputSince: null, revision: 2 },
      { status: 'empty', running: 0, needsInputSince: null, revision: 2 },
    ]);
  });

  // Credentials are memoized once per refresh: Android's session card and Expo
  // push now share the first read instead of issuing a second one.
  it.each([
    ['ios', 1],
    ['android', 1],
  ] as const)(
    'fences superseded %s delivery after delayed Expo credentials',
    async (platform, delayedRead) => {
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      let reads = 0;
      let current = freshSnapshot();
      const { createService, messages } = setupService({
        response: () => Response.json(current),
        expoAccessToken: async () => {
          reads += 1;
          if (reads === delayedRead) {
            started.resolve();
            await release.promise;
          }
          return 'test-expo-token';
        },
      });
      const busy = createService().refreshGlanceableSessions(personalRefresh);
      await started.promise;
      current = freshSnapshot({ status: 'empty', running: 0, needsInputSince: null });
      await createService().refreshGlanceableSessions(personalRefresh);
      release.resolve();
      await busy;

      // One read per refresh: the busy refresh and the superseding refresh.
      expect(reads).toBe(2);
      expect(
        messages
          .filter(message => message.to === `ExponentPushToken[${platform}]`)
          .map(message => message.data)
      ).toMatchObject([{ status: 'empty', running: 0, needsInputSince: null }]);
    }
  );

  it('delivers distinct personal and organization scopes without attention preferences or presence', async () => {
    const { service, messages, queries, requestedScopes } = setupService();
    await service.refreshGlanceableSessions({
      userId: 'usr_1',
      cliSessionIds: ['personal', 'org-a', 'org-b', 'foreign'],
    });
    // The two scopes are independent surfaces and fan out concurrently, so
    // assert the set, never the completion order.
    expect(requestedScopes).toHaveLength(2);
    expect(requestedScopes).toEqual(
      expect.arrayContaining([
        { userId: 'usr_1', organizationId: null },
        { userId: 'usr_1', organizationId: 'org-1' },
      ])
    );
    const ownershipQuery = queries.find(query => query.sql.includes('from "cli_sessions_v2"'));
    expect(ownershipQuery?.sql).toContain('select "session_id", "kilo_user_id", "organization_id"');
    expect(ownershipQuery?.sql).toContain('"cli_sessions_v2"."session_id" in');
    expect(messages).toHaveLength(4);
    expect(
      messages
        .filter(message => message.to === 'ExponentPushToken[android]')
        .map(message => message.data)
    ).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ scopeKey: 'personal', organizationBound: false, running: 2 }),
        expect.objectContaining({ scopeKey: 'org-1', organizationBound: true, running: 7 }),
      ])
    );
    expect(
      messages.every(
        message => message._contentAvailable && message.sound === null && !message.body
      )
    ).toBe(true);
  });

  it('delivers the personal aggregate for a rowless session without adopting a foreign scope', async () => {
    const { service, messages, requestedScopes } = setupService();
    await service.refreshGlanceableSessions({
      userId: 'usr_1',
      cliSessionIds: ['missing', 'foreign'],
    });
    expect(requestedScopes).toEqual([{ userId: 'usr_1', organizationId: null }]);
    expect(messages.map(message => message.data)).toMatchObject([
      { scopeKey: 'personal', organizationBound: false, running: 2 },
      { scopeKey: 'personal', organizationBound: false, running: 2 },
    ]);
  });

  it('does not treat a foreign-owned row as rowless personal work', async () => {
    const { service, messages, requestedScopes } = setupService();
    await service.refreshGlanceableSessions({ userId: 'usr_1', cliSessionIds: ['foreign'] });
    expect(requestedScopes).toEqual([]);
    expect(messages).toEqual([]);
  });

  it('delivers no private counts when the snapshot route rejects revoked organization access', async () => {
    const { service, messages } = setupService({ deniedOrganizationId: 'org-1' });
    await service.refreshGlanceableSessions({
      userId: 'usr_1',
      cliSessionIds: ['personal', 'org-a'],
    });
    expect(messages).toHaveLength(2);
    expect(messages.map(message => message.data)).toEqual([
      expect.objectContaining({ scopeKey: 'personal', organizationBound: false }),
      expect.objectContaining({ scopeKey: 'personal', organizationBound: false }),
    ]);
  });

  it('does not let a failed scope suppress a successful scope', async () => {
    const { service, messages } = setupService({ failedOrganizationId: 'org-1' });
    await service.refreshGlanceableSessions({
      userId: 'usr_1',
      cliSessionIds: ['org-a', 'personal'],
    });
    expect(messages).toHaveLength(2);
    expect(messages.every(message => message.data?.scopeKey === 'personal')).toBe(true);
  });

  it('keeps a transient snapshot failure best-effort and permits the next refresh', async () => {
    let failed = true;
    const { service, messages } = setupService({
      response: () => (failed ? new Response(null, { status: 503 }) : Response.json(snapshot)),
    });
    await service.refreshGlanceableSessions({ userId: 'usr_1', cliSessionIds: ['personal'] });
    expect(messages).toEqual([]);
    failed = false;
    await service.refreshGlanceableSessions({ userId: 'usr_1', cliSessionIds: ['personal'] });
    const expected = {
      ...snapshot,
      revision: 2,
      updatedAt: '2026-08-27T10:00:00.001Z',
      expiresAt: '2026-08-27T18:00:00.001Z',
    };
    expect(messages.map(message => message.data)).toEqual([expected, expected]);
  });

  it.each([
    () => new Response(JSON.stringify(snapshot), { headers: { 'content-type': 'text/html' } }),
    () => Response.json({ ...snapshot, running: -1 }),
    () => Response.json({ ...snapshot, updatedAt: 'invalid-date' }),
    () => Response.json({ ...snapshot, expiresAt: 'invalid-date' }),
    () => Response.json({ ...snapshot, needsInputSince: 'invalid-date' }),
  ])('rejects an unusable snapshot without poisoning the next refresh', async response => {
    let currentResponse = response;
    const { service, createService, messages } = setupService({
      response: () => currentResponse(),
    });
    await service.refreshGlanceableSessions(personalRefresh);
    expect(messages).toEqual([]);
    currentResponse = () => Response.json(snapshot);
    await createService().refreshGlanceableSessions(personalRefresh);
    expect(messages.map(message => message.data)).toMatchObject([
      { running: 2, needsInputSince: '2026-08-27T09:00:00.000Z' },
      { running: 2, needsInputSince: '2026-08-27T09:00:00.000Z' },
    ]);
  });

  it.each([true, false])(
    'preserves ordinary attention dispatch without an early aggregate (preference: %s)',
    async enabled => {
      const { messages, requestedScopes } = setupService();
      const attention: DispatchPushInput[] = [];
      vi.mocked(getWorkerDb).mockReturnValue(
        drizzle(async sql => ({
          rows: sql.includes('from "user_notification_preferences"')
            ? [[enabled, enabled, enabled, enabled, enabled, enabled, enabled]]
            : [['Attention session', null, null, null, '2026-08-27 10:00:00+00']],
        })) as never
      );
      const ctx = createExecutionContext();
      const service = new NotificationsService(ctx, {
        WORKER_ENV: 'development',
        HYPERDRIVE: { connectionString: 'postgres://unused' },
        KILO_WEB_API_BASE_URL: SNAPSHOT_ORIGIN,
        STS: snapshotSts,
        STS_BROKER_CALLER_HMAC_KEY: 'synthetic-notifications-test-broker-key',
        EXPO_ACCESS_TOKEN: { get: async () => 'test-expo-token' },
        NOTIFICATION_CHANNEL_DO: {
          idFromName: (userId: string) => userId,
          get: () => ({
            dispatchPush: async (input: DispatchPushInput) => {
              attention.push(input);
              return { kind: 'delivered', tokenCount: 1 };
            },
          }),
        },
      } as never);
      const result = await service.sendCloudAgentSessionNotification({
        userId: 'usr_1',
        cliSessionId: 'personal',
        executionId: 'exec-1',
        status: 'completed',
        category: 'attention',
        body: 'Needs input',
        suppressIfViewingSession: true,
      });
      await waitOnExecutionContext(ctx);
      expect(result).toEqual(
        enabled ? { dispatched: true } : { dispatched: false, reason: 'suppressed_preference' }
      );
      expect(attention).toMatchObject(
        enabled
          ? [
              {
                presenceContext: '/presence/cli-session/personal',
                push: {
                  title: 'Attention session',
                  body: 'Needs input',
                  data: { type: 'cloud_agent_session', category: 'attention' },
                },
              },
            ]
          : []
      );
      expect(requestedScopes).toEqual([]);
      expect(messages).toEqual([]);
    }
  );

  it('rejects invalid RPC identity before any database or delivery work', async () => {
    const { service, messages, queries } = setupService();
    await expect(
      service.refreshGlanceableSessions({ userId: '', cliSessionIds: ['personal'] })
    ).rejects.toThrow();
    expect(queries).toEqual([]);
    expect(messages).toEqual([]);
  });

  it.each([
    [
      'session_follow_lookup',
      'from "user_activity_tokens"',
      { cardFollowSessionIds: ['secret-session-id'] },
    ],
    ['session_ownership_lookup', 'from "cli_sessions_v2"', {}],
  ])('rejects a failed %s read with only a fixed label', async (stage, table, extra) => {
    const { service, queries, messages, requestedScopes } = setupService({
      failQuery: sql => sql.includes(table),
    });

    const failure = await service
      .refreshGlanceableSessions({
        userId: 'usr_secret_id',
        cliSessionIds: ['secret-session-id'],
        ...extra,
      })
      .then(
        () => null,
        (error: unknown) => error
      );

    expect(failure).toBeInstanceOf(Error);
    const error = failure instanceof Error ? failure : new Error('missing rejection');
    expect(error.message).toBe(`notifications_${stage}_failed (DrizzleQueryError)`);
    expect(error.cause).toBeUndefined();
    expect(JSON.stringify({ message: error.message, stack: error.stack })).not.toContain('secret');
    // The failing read did bind the ids, so the label is what kept them out.
    expect(JSON.stringify(queries.at(-1)?.params)).toContain('secret');
    expect(requestedScopes).toEqual([]);
    expect(messages).toEqual([]);
  });

  it('skips the DO refresh entirely when the user has no glanceable destination row', async () => {
    const { service, messages, requestedScopes, apns } = setupService({
      expoPushToken: false,
    });

    await service.refreshGlanceableSessions(personalRefresh);

    // No activity row and no push token: no DO call, so no snapshot build
    // (and no STS mint behind it) and no device wake.
    expect(requestedScopes).toEqual([]);
    expect(messages).toEqual([]);
    expect(apns).toEqual([]);
  });

  it('still refreshes to end a superseded activity row when it is the only destination', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { service, apns, requestedScopes } = setupService({
      expoPushToken: false,
      privateKey: async () => pem,
      iosTokens: [
        {
          token: 'superseded-activity',
          kind: 'ios_activity',
          superseded_at: '2026-08-27 10:00:01+00',
        },
      ],
      response: () => Response.json(freshSnapshot({ running: 0, needsInput: 0 })),
    });

    await service.refreshGlanceableSessions(personalRefresh);

    expect(requestedScopes).toEqual([{ userId: 'usr_1', organizationId: null }]);
    expect(apns.map(({ token, aps }) => `${token}:${aps.event}`)).toEqual([
      'superseded-activity:end',
    ]);
  });

  it('never updates two activity rows: the newest is updated and the older is ended and retired', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { service, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        { token: 'old-activity', kind: 'ios_activity', updated_at: '2026-08-27 09:59:00+00' },
        { token: 'new-activity', kind: 'ios_activity', updated_at: '2026-08-27 10:00:00+00' },
      ],
      response: () => Response.json(freshSnapshot({ running: 1 })),
    });
    await service.refreshGlanceableSessions(personalRefresh);
    // Two rows must never leave two stacked cards: one update, one end.
    expect(apns.map(({ token, aps }) => `${token}:${aps.event}`).sort()).toEqual([
      'new-activity:update',
      'old-activity:end',
    ]);
    // The confirmed end retires the older row, so the next pass sees one target.
    expect([...activityRows.keys()]).toEqual(['new-activity']);
  });

  it('keeps a single activity row on exactly one update and no end', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { service, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [{ token: 'activity-token', kind: 'ios_activity' }],
      response: () => Response.json(freshSnapshot({ running: 1 })),
    });
    await service.refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => [token, aps.event])).toEqual([
      ['activity-token', 'update'],
    ]);
    expect([...activityRows.keys()]).toEqual(['activity-token']);
  });

  it('updates the live target behind a superseded row instead of the superseded one', async () => {
    const pem = await generateTestPrivateKeyPem();
    const { service, apns, activityRows } = setupService({
      privateKey: async () => pem,
      iosTokens: [
        {
          token: 'replaced-activity',
          kind: 'ios_activity',
          updated_at: '2026-08-27 10:00:00+00',
          superseded_at: '2026-08-27 10:00:01+00',
        },
        { token: 'live-activity', kind: 'ios_activity', updated_at: '2026-08-27 09:59:00+00' },
      ],
      response: () => Response.json(freshSnapshot({ running: 1 })),
    });
    await service.refreshGlanceableSessions(personalRefresh);
    expect(apns.map(({ token, aps }) => `${token}:${aps.event}`).sort()).toEqual([
      'live-activity:update',
      'replaced-activity:end',
    ]);
    expect([...activityRows.keys()]).toEqual(['live-activity']);
  });
});

describe('apnsSendsForTokens', () => {
  it('sends update only to the activity tokens when one exists, never start to push-to-start', () => {
    expect(
      apnsSendsForTokens(
        [
          { token: 'ptt-token', kind: 'ios_push_to_start' },
          { token: 'activity-token', kind: 'ios_activity' },
        ],
        true,
        true
      )
    ).toEqual([{ token: 'activity-token', event: 'update' }]);
  });

  it('sends start to the push-to-start token when no activity token exists', () => {
    expect(
      apnsSendsForTokens([{ token: 'ptt-token', kind: 'ios_push_to_start' }], true, true)
    ).toEqual([{ token: 'ptt-token', event: 'start' }]);
  });

  it.each([
    [true, ['update', 'end']],
    [false, ['end', 'end']],
  ] as const)(
    'updates only the newest activity and ends the rest without starting another (eligible: %s)',
    (eligible, events) => {
      expect(
        apnsSendsForTokens(
          [
            { token: 'ptt-token', kind: 'ios_push_to_start' },
            { token: 'activity-token-1', kind: 'ios_activity' },
            { token: 'activity-token-2', kind: 'ios_activity' },
          ],
          eligible,
          eligible
        )
      ).toEqual([
        { token: 'activity-token-1', event: events[0] },
        { token: 'activity-token-2', event: events[1] },
      ]);
    }
  );

  it('skips a superseded newest row and updates the live target behind it', () => {
    expect(
      apnsSendsForTokens(
        [
          { token: 'replaced-activity', kind: 'ios_activity', superseded: true },
          { token: 'live-activity', kind: 'ios_activity' },
        ],
        true,
        true
      )
    ).toEqual([
      { token: 'replaced-activity', event: 'end' },
      { token: 'live-activity', event: 'update' },
    ]);
  });

  it('ends every activity when all of them are superseded and starts nothing', () => {
    expect(
      apnsSendsForTokens(
        [
          { token: 'ptt-token', kind: 'ios_push_to_start' },
          { token: 'replaced-activity', kind: 'ios_activity', superseded: true },
        ],
        true,
        true
      )
    ).toEqual([{ token: 'replaced-activity', event: 'end' }]);
  });

  it('does not start an activity for empty work', () => {
    expect(
      apnsSendsForTokens([{ token: 'ptt-token', kind: 'ios_push_to_start' }], false, false)
    ).toEqual([]);
    expect(apnsSendsForTokens([], true, true)).toEqual([]);
  });

  it('does not start an activity for idle-only work', () => {
    expect(
      apnsSendsForTokens([{ token: 'ptt-token', kind: 'ios_push_to_start' }], true, false)
    ).toEqual([]);
  });

  it('still updates an existing activity for idle-only work', () => {
    expect(
      apnsSendsForTokens([{ token: 'activity-token', kind: 'ios_activity' }], true, false)
    ).toEqual([{ token: 'activity-token', event: 'update' }]);
  });
});

describe('toGlanceableContentState', () => {
  it('wraps the renderable counts + status in the expo-widgets name/props envelope', () => {
    const contentState = toGlanceableContentState(snapshot);
    expect(contentState.name).toBe('ActiveAgentsLiveActivity');
    const props = JSON.parse(contentState.props) as Record<string, unknown>;
    expect(props).toEqual({
      status: 'happy',
      running: 2,
      needsInput: 1,
      needsApproval: 1,
      idle: 0,
      updatedAt: snapshot.updatedAt,
      needsInputSince: '2026-08-27T09:00:00.000Z',
      scheduled: 0,
      scheduledAt: null,
    });
  });

  it('carries the scheduled count and soonest wake for a scheduled snapshot', () => {
    const scheduledOnly: ActiveAgentsGlanceable = {
      ...snapshot,
      running: 0,
      needsInput: 0,
      needsApproval: 0,
      idle: 0,
      scheduled: 2,
      scheduledAt: '2026-09-24T09:00:00.000Z',
    };

    expect(JSON.parse(toGlanceableContentState(scheduledOnly).props)).toMatchObject({
      running: 0,
      idle: 0,
      scheduled: 2,
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });
  });

  it('forwards the approvable count and treats an absent field as zero', () => {
    expect(
      (JSON.parse(toGlanceableContentState(snapshot).props) as Record<string, unknown>)
        .needsApproval
    ).toBe(1);
    // A snapshot from a server older than this release omits the field; the
    // Live Activity content state still carries an explicit 0. `toGlanceable
    // ContentState` reads the raw wire shape, so the legacy payload is typed
    // as a Partial of it.
    const legacy: Partial<typeof snapshot> = { ...snapshot };
    delete legacy.needsApproval;
    expect(
      (
        JSON.parse(toGlanceableContentState(legacy as ActiveAgentsGlanceable).props) as Record<
          string,
          unknown
        >
      ).needsApproval
    ).toBe(0);
  });

  it('never leaks snapshot bookkeeping, ids, or titles into the pushed content-state', () => {
    const contentState = toGlanceableContentState(snapshot);
    const raw = JSON.stringify(contentState);
    expect(raw).not.toContain('schemaVersion');
    expect(raw).not.toContain('revision');
    expect(raw).not.toContain('scopeKey');
    expect(raw).not.toContain('deadbeef');
    expect(raw).not.toContain('organizationBound');
    expect(raw).not.toContain('expiresAt');
    expect(raw).not.toContain('accountEpoch');
    expect(raw).not.toContain('title');
  });
});

describe('buildGlanceableExpoMessages', () => {
  it('emits one strictly data-only, collapseId message per Expo token', () => {
    const messages = buildGlanceableExpoMessages(
      [
        { token: 'ExponentPushToken[aaa]', locale: null },
        { token: 'ExponentPushToken[bbb]', locale: 'es' },
      ],
      snapshot,
      'default'
    );

    expect(messages).toHaveLength(2);
    for (const message of messages) {
      expect(message.data).toEqual(snapshot);
      expect(message._contentAvailable).toBe(true);
      // No presentation field may be present: any of these would let Expo/FCM
      // turn the wake into a visible (and empty) OS notification.
      expect(message.title).toBeUndefined();
      expect(message.body).toBeUndefined();
      expect(message.channelId).toBeUndefined();
      expect(message.tag).toBeUndefined();
      expect(message.sound).toBeNull();
      expect(message.priority).toBe('default');
      // The data-message collapse key never presents anything.
      expect(message.collapseId).toBe('deadbeef');
      expect(Object.keys(message).sort()).toEqual([
        '_contentAvailable',
        'collapseId',
        'data',
        'priority',
        'sound',
        'to',
      ]);
    }
    expect(messages.map(m => m.to)).toEqual(['ExponentPushToken[aaa]', 'ExponentPushToken[bbb]']);
  });

  it('never attaches a presentation channel, even when the snapshot waits on input', () => {
    const messages = buildGlanceableExpoMessages(
      [{ token: 'ExponentPushToken[aaa]', locale: null }],
      { ...snapshot, needsInput: 0 },
      'default'
    );

    expect(messages[0].channelId).toBeUndefined();
    expect(messages[0].tag).toBeUndefined();
    expect(messages[0].collapseId).toBe('deadbeef');
  });

  it('builds the iOS wake at default priority and the Android wake at high priority', () => {
    const iosMessages = buildGlanceableExpoMessages(
      [{ token: 'ExponentPushToken[ios]', locale: null }],
      snapshot,
      'default'
    );
    const androidMessages = buildGlanceableExpoMessages(
      [{ token: 'ExponentPushToken[android]', locale: null }],
      snapshot,
      'high'
    );

    expect(iosMessages[0].priority).toBe('default');
    expect(androidMessages[0].priority).toBe('high');
    // Only the transport priority and destination token differ between platforms.
    expect(androidMessages[0]).toEqual({
      ...iosMessages[0],
      to: 'ExponentPushToken[android]',
      priority: 'high',
    });
  });
});

describe('deliverGlanceableSnapshot', () => {
  it('sends independent WidgetKit hints even with no Live Activity targets', async () => {
    const sendIosWidgetHints = vi.fn(async () => undefined);
    const { deps, calls } = fakeDeps({ sendIosWidgetHints });
    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: 'org-1' }, deps);
    expect(sendIosWidgetHints).toHaveBeenCalledExactlyOnceWith('u1', 'org-1', undefined);
    expect(calls.iosSends).toHaveLength(0);
  });

  it('skips all delivery when the snapshot cannot be built', async () => {
    const { deps, calls } = fakeDeps({ buildSnapshot: vi.fn(async () => null) });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(deps.listIosActivityTokens).not.toHaveBeenCalled();
    expect(deps.listIosExpoTokens).not.toHaveBeenCalled();
    expect(deps.hasAndroidOngoingToken).not.toHaveBeenCalled();
    expect(calls.iosSends).toHaveLength(0);
    expect(calls.expoSends).toHaveLength(0);
  });

  describe('with followed sessions', () => {
    const activityRow = {
      token: 'activity-token',
      kind: 'ios_activity' as const,
      id: 'row-0',
      updated_at: snapshot.updatedAt,
    };
    const followedCard = {
      sessionId: 'ses_followed',
      row: {
        title: 'Followed title',
        status: 'busy',
        statusUpdatedAt: '2026-08-27T09:00:00.000Z',
        scheduledAt: null,
        approvalKey: null,
      },
    };

    it('pushes the unfollowed counts with the aggregate relevance and keeps card facts out of wakes', async () => {
      const sendIosLiveActivity = vi.fn<GlanceableDeliveryDeps['sendIosLiveActivity']>(
        async () => undefined
      );
      const { deps, calls } = fakeDeps({
        buildSnapshot: vi.fn(async () => ({
          ...snapshot,
          liveActivitySnapshot: { ...snapshot, running: 1, needsInput: 0, needsApproval: 0 },
          sessionCards: [followedCard],
        })),
        listIosActivityTokens: vi.fn(async () => [activityRow]),
        listIosExpoTokens: vi.fn(async () => [{ token: 'ExponentPushToken[ios]', locale: null }]),
        sendIosLiveActivity,
      });

      await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

      const [tokens, contentState] = sendIosLiveActivity.mock.calls[0];
      expect(tokens).toEqual([{ token: 'activity-token', event: 'update' }]);
      expect(JSON.parse(contentState.props)).toMatchObject({ running: 1, needsInput: 0 });
      expect(sendIosLiveActivity.mock.calls[0][8]).toBe(
        aggregateLiveActivityRelevance(0, snapshot.newestResultAt)
      );
      // The Home widget wake still counts every session.
      expect(calls.expoSends[0][0].data).toMatchObject({ running: 2, needsInput: 1 });
      const wake = JSON.stringify(calls.expoSends);
      expect(wake).not.toContain('Followed title');
      expect(wake).not.toContain('ses_followed');
      expect(wake).not.toContain('liveActivitySnapshot');
    });

    it('uses the needs-input relevance when unfollowed work waits', async () => {
      const sendIosLiveActivity = vi.fn<GlanceableDeliveryDeps['sendIosLiveActivity']>(
        async () => undefined
      );
      const { deps } = fakeDeps({
        listIosActivityTokens: vi.fn(async () => [activityRow]),
        sendIosLiveActivity,
      });
      await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);
      expect(sendIosLiveActivity.mock.calls[0][8]).toBe(
        aggregateLiveActivityRelevance(1, snapshot.newestResultAt)
      );
    });

    it('ends the aggregate card when only idle work is left unfollowed', async () => {
      const { deps, calls } = fakeDeps({
        buildSnapshot: vi.fn(async () => ({
          ...snapshot,
          liveActivitySnapshot: {
            ...snapshot,
            running: 0,
            needsInput: 0,
            needsApproval: 0,
            idle: 1,
            needsInputSince: null,
          },
          sessionCards: [followedCard],
        })),
        listIosActivityTokens: vi.fn(async () => [activityRow]),
      });

      await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

      expect(calls.iosSends[0][0]).toEqual([{ token: 'activity-token', event: 'end' }]);
    });

    it.each([
      ['finished', { ...followedCard, row: { ...followedCard.row, status: 'idle' } }],
      ['gone', { sessionId: 'ses_followed', row: null }],
    ])(
      'keeps idle unfollowed work on the aggregate card when the followed session is %s',
      async (_, card) => {
        const { deps, calls } = fakeDeps({
          buildSnapshot: vi.fn(async () => ({
            ...snapshot,
            liveActivitySnapshot: {
              ...snapshot,
              running: 0,
              needsInput: 0,
              needsApproval: 0,
              idle: 1,
              needsInputSince: null,
            },
            sessionCards: [card],
          })),
          listIosActivityTokens: vi.fn(async () => [activityRow]),
        });

        await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

        expect(calls.iosSends[0][0]).toEqual([{ token: 'activity-token', event: 'update' }]);
      }
    );

    it('pushes the followed session card through the session card IO', async () => {
      const sendIosSessionLiveActivity = vi.fn(async () => true);
      const { deps } = fakeDeps({
        buildSnapshot: vi.fn(async () => ({ ...snapshot, sessionCards: [followedCard] })),
        listIosSessionActivityTokens: vi.fn(async () => [
          { token: 'card-token', sessionId: 'ses_followed' },
        ]),
        sendIosSessionLiveActivity,
      });

      await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

      expect(sendIosSessionLiveActivity).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ token: 'card-token', event: 'update', priority: 5 }),
        Math.floor(Date.parse(snapshot.updatedAt) / 1000),
        undefined
      );
    });
  });

  it('sends update only to the activity tokens when both kinds are registered', async () => {
    const iosTokens: IosActivityToken[] = [
      { token: 'ptt-token', kind: 'ios_push_to_start' },
      { token: 'activity-token', kind: 'ios_activity' },
    ];
    const { deps, calls } = fakeDeps({
      listIosActivityTokens: vi.fn(async () =>
        iosTokens.map((token, index) => ({
          ...token,
          id: `row-${index}`,
          updated_at: snapshot.updatedAt,
        }))
      ),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: 'org-1' }, deps);

    expect(calls.iosSends).toHaveLength(1);
    const [tokens, contentState] = calls.iosSends[0] as [
      { token: string; event: string }[],
      GlanceableApnsContentState,
    ];
    expect(tokens).toEqual([{ token: 'activity-token', event: 'update' }]);
    expect(contentState.name).toBe('ActiveAgentsLiveActivity');
    const props = JSON.parse(contentState.props) as Record<string, unknown>;
    expect(props.status).toBe('happy');
    expect(props.running).toBe(2);
    expect(props.needsInput).toBe(1);
    expect(props.idle).toBe(0);
    expect(props).not.toHaveProperty('type');
    expect(props).not.toHaveProperty('accountEpoch');
    expect(props).not.toHaveProperty('scopeKey');
    expect(calls.expoSends).toHaveLength(0);
  });

  it('sends start to the push-to-start token when no activity token exists', async () => {
    const iosTokens: IosActivityToken[] = [{ token: 'ptt-token', kind: 'ios_push_to_start' }];
    const { deps, calls } = fakeDeps({
      listIosActivityTokens: vi.fn(async () =>
        iosTokens.map((token, index) => ({
          ...token,
          id: `row-${index}`,
          updated_at: snapshot.updatedAt,
        }))
      ),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: 'org-1' }, deps);

    expect(calls.iosSends).toHaveLength(1);
    const [tokens] = calls.iosSends[0] as [
      { token: string; event: string }[],
      GlanceableApnsContentState,
    ];
    expect(tokens).toEqual([{ token: 'ptt-token', event: 'start' }]);
    expect(calls.expoSends).toHaveLength(0);
  });

  it('raises a push-to-start card for a scheduled-only snapshot', async () => {
    const scheduledOnly: ActiveAgentsGlanceable = {
      ...snapshot,
      running: 0,
      needsInput: 0,
      needsApproval: 0,
      idle: 0,
      scheduled: 1,
      scheduledAt: '2026-09-24T09:00:00.000Z',
    };
    const iosTokens: IosActivityToken[] = [{ token: 'ptt-token', kind: 'ios_push_to_start' }];
    const { deps, calls } = fakeDeps({
      buildSnapshot: vi.fn(async () => scheduledOnly),
      listIosActivityTokens: vi.fn(async () =>
        iosTokens.map((token, index) => ({
          ...token,
          id: `row-${index}`,
          updated_at: snapshot.updatedAt,
        }))
      ),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: 'org-1' }, deps);

    expect(calls.iosSends).toHaveLength(1);
    const [tokens, contentState] = calls.iosSends[0] as [
      { token: string; event: string }[],
      GlanceableApnsContentState,
    ];
    expect(tokens).toEqual([{ token: 'ptt-token', event: 'start' }]);
    // The scheduled counts ride in the push: the app rebuilds nothing while it
    // is not running, so a later push would otherwise blank them on the device.
    expect(JSON.parse(contentState.props)).toMatchObject({
      running: 0,
      idle: 0,
      scheduled: 1,
      scheduledAt: '2026-09-24T09:00:00.000Z',
    });
  });

  it('skips Android when no android_ongoing activity token exists', async () => {
    const { deps, calls } = fakeDeps({
      hasAndroidOngoingToken: vi.fn(async () => false),
      listAndroidExpoTokens: vi.fn(async () => [{ token: 'ExponentPushToken[aaa]', locale: null }]),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(deps.listAndroidExpoTokens).not.toHaveBeenCalled();
    expect(calls.expoSends).toHaveLength(0);
  });

  it('sends the Android Expo push only when an ongoing token and Expo tokens both exist', async () => {
    const { deps, calls } = fakeDeps({
      hasAndroidOngoingToken: vi.fn(async () => true),
      listAndroidExpoTokens: vi.fn(async () => [{ token: 'ExponentPushToken[aaa]', locale: null }]),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(calls.expoSends).toHaveLength(1);
    expect(calls.expoSends[0]).toHaveLength(1);
    expect(calls.expoSends[0][0].to).toBe('ExponentPushToken[aaa]');
    expect(calls.expoSends[0][0].collapseId).toBe('deadbeef');
    expect(calls.expoSends[0][0].tag).toBeUndefined();
    expect(calls.expoSends[0][0]._contentAvailable).toBe(true);
    expect(calls.expoSends[0][0].priority).toBe('high');
  });

  it('sends nothing on Android when the user has no Expo tokens even with an ongoing token', async () => {
    const { deps, calls } = fakeDeps({
      hasAndroidOngoingToken: vi.fn(async () => true),
      listAndroidExpoTokens: vi.fn(async () => []),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(deps.sendExpoPush).not.toHaveBeenCalled();
    expect(calls.expoSends).toHaveLength(0);
  });

  it('translates the push-to-start alert with the locale on the iOS Expo rows', async () => {
    const { deps, calls } = fakeDeps({
      listIosActivityTokens: vi.fn(async () => [
        {
          token: 'start-token',
          kind: 'ios_push_to_start' as const,
          id: 'row-0',
          updated_at: '2026-08-27 10:00:00+00',
        },
      ]),
      listIosExpoTokens: vi.fn(async () => [
        { token: 'ExponentPushToken[a]', locale: null },
        { token: 'ExponentPushToken[b]', locale: 'de' },
      ]),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(calls.iosSends[0][2]).toEqual({
      title: 'Kilo',
      body: 'Aktive Agenten haben ein Update',
    });
  });

  it('falls back to English when no iOS Expo row carries a locale', async () => {
    const { deps, calls } = fakeDeps({
      listIosActivityTokens: vi.fn(async () => [
        {
          token: 'start-token',
          kind: 'ios_push_to_start' as const,
          id: 'row-0',
          updated_at: '2026-08-27 10:00:00+00',
        },
      ]),
      listIosExpoTokens: vi.fn(async () => [{ token: 'ExponentPushToken[a]', locale: null }]),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(calls.iosSends[0][2]).toEqual({
      title: 'Kilo',
      body: 'Active agents have an update',
    });
  });

  it('sends the data-only iOS Expo push regardless of the android_ongoing token', async () => {
    const { deps, calls } = fakeDeps({
      hasAndroidOngoingToken: vi.fn(async () => false),
      listIosExpoTokens: vi.fn(async () => [{ token: 'ExponentPushToken[ios]', locale: null }]),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(deps.listIosExpoTokens).toHaveBeenCalledWith('u1', null);
    expect(calls.expoSends).toHaveLength(1);
    expect(calls.expoSends[0]).toHaveLength(1);
    expect(calls.expoSends[0][0].to).toBe('ExponentPushToken[ios]');
    expect(calls.expoSends[0][0]._contentAvailable).toBe(true);
    expect(calls.expoSends[0][0].priority).toBe('default');
    expect(calls.expoSends[0][0].title).toBeUndefined();
    expect(calls.expoSends[0][0].body).toBeUndefined();
    expect(calls.expoSends[0][0].channelId).toBeUndefined();
    expect(calls.expoSends[0][0].tag).toBeUndefined();
    expect(calls.expoSends[0][0].collapseId).toBe('deadbeef');
  });

  it('sends one update to the newest activity and ends the older duplicate', async () => {
    const { deps, calls } = fakeDeps({
      listIosActivityTokens: vi.fn(async () => [
        {
          token: 'new-activity',
          kind: 'ios_activity' as const,
          id: 'row-1',
          updated_at: '2026-08-27 10:00:00+00',
        },
        {
          token: 'old-activity',
          kind: 'ios_activity' as const,
          id: 'row-0',
          updated_at: '2026-08-27 09:00:00+00',
        },
      ]),
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    const [tokens] = calls.iosSends[0] as [
      { token: string; event: string }[],
      GlanceableApnsContentState,
    ];
    expect(tokens).toEqual([
      { token: 'new-activity', event: 'update' },
      { token: 'old-activity', event: 'end' },
    ]);
  });

  async function flushMicrotasks(): Promise<void> {
    for (let i = 0; i < 10; i++) await Promise.resolve();
  }

  it('starts the independent token reads concurrently', async () => {
    const iosExpo = Promise.withResolvers<{ token: string; locale: string | null }[]>();
    const { deps } = fakeDeps({
      listIosExpoTokens: vi.fn(() => iosExpo.promise),
      listIosActivityTokens: vi.fn(async () => []),
      hasAndroidOngoingToken: vi.fn(async () => false),
    });

    const delivery = deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);
    try {
      await flushMicrotasks();
      expect(deps.listIosExpoTokens).toHaveBeenCalledExactlyOnceWith('u1', null);
      expect(deps.listIosActivityTokens).toHaveBeenCalledExactlyOnceWith('u1', null);
      expect(deps.hasAndroidOngoingToken).toHaveBeenCalledExactlyOnceWith('u1', null);
    } finally {
      iosExpo.resolve([]);
      await delivery;
    }
  });

  it('starts every active delivery surface before any of them settles', async () => {
    const live = Promise.withResolvers<void>();
    const card = Promise.withResolvers<boolean>();
    const widget = Promise.withResolvers<void>();
    const expo = Promise.withResolvers<void>();
    const sendIosLiveActivity = vi.fn<GlanceableDeliveryDeps['sendIosLiveActivity']>(
      () => live.promise
    );
    const sendIosSessionLiveActivity = vi.fn<
      NonNullable<GlanceableDeliveryDeps['sendIosSessionLiveActivity']>
    >(() => card.promise);
    const sendIosWidgetHints = vi.fn<NonNullable<GlanceableDeliveryDeps['sendIosWidgetHints']>>(
      () => widget.promise
    );
    const sendExpoPush = vi.fn<GlanceableDeliveryDeps['sendExpoPush']>(() => expo.promise);
    const { deps } = fakeDeps({
      buildSnapshot: vi.fn(async () => ({
        ...snapshot,
        sessionCards: [
          {
            sessionId: 'ses_followed',
            row: {
              title: 'Followed',
              status: 'busy',
              statusUpdatedAt: '2026-08-27T09:00:00.000Z',
              scheduledAt: null,
              approvalKey: null,
            },
          },
        ],
      })),
      listIosActivityTokens: vi.fn(async () => [
        {
          token: 'activity-token',
          kind: 'ios_activity' as const,
          id: 'row-0',
          updated_at: snapshot.updatedAt,
        },
      ]),
      listIosExpoTokens: vi.fn(async () => [{ token: 'ExponentPushToken[ios]', locale: null }]),
      hasAndroidOngoingToken: vi.fn(async () => true),
      listAndroidExpoTokens: vi.fn(async () => [
        { token: 'ExponentPushToken[android]', locale: null },
      ]),
      listIosSessionActivityTokens: vi.fn(async () => [
        { token: 'card-token', sessionId: 'ses_followed' },
      ]),
      sendIosLiveActivity,
      sendIosSessionLiveActivity,
      sendIosWidgetHints,
      sendExpoPush,
    });

    const delivery = deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);
    try {
      await flushMicrotasks();
      expect(sendIosLiveActivity).toHaveBeenCalled();
      expect(sendIosSessionLiveActivity).toHaveBeenCalled();
      expect(sendIosWidgetHints).toHaveBeenCalled();
      expect(sendExpoPush).toHaveBeenCalledTimes(2);
    } finally {
      live.resolve();
      card.resolve(true);
      widget.resolve();
      expo.resolve();
      await delivery;
    }
  });

  it('settles every started surface before rethrowing a rejection', async () => {
    const widget = Promise.withResolvers<void>();
    let settled = false;
    const sendIosLiveActivity = vi.fn<GlanceableDeliveryDeps['sendIosLiveActivity']>(async () => {
      throw new Error('apns down');
    });
    const sendIosWidgetHints = vi.fn<NonNullable<GlanceableDeliveryDeps['sendIosWidgetHints']>>(
      () => widget.promise
    );
    const { deps } = fakeDeps({
      listIosActivityTokens: vi.fn(async () => [
        {
          token: 'activity-token',
          kind: 'ios_activity' as const,
          id: 'row-0',
          updated_at: snapshot.updatedAt,
        },
      ]),
      sendIosLiveActivity,
      sendIosWidgetHints,
    });

    const delivery = deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);
    const outcome = delivery.then(
      () => {
        settled = true;
        return { status: 'fulfilled' as const };
      },
      (error: unknown) => {
        settled = true;
        return { status: 'rejected' as const, error };
      }
    );
    try {
      await flushMicrotasks();
      expect(sendIosLiveActivity).toHaveBeenCalled();
      expect(sendIosWidgetHints).toHaveBeenCalled();
      expect(settled).toBe(false);
    } finally {
      widget.resolve();
    }

    const result = await outcome;
    expect(result.status).toBe('rejected');
    if (result.status === 'rejected') {
      expect(result.error).toMatchObject({ message: 'apns down' });
    }
  });

  it('checks the generation fence after token reads and skips all sends when superseded', async () => {
    const sendIosLiveActivity = vi.fn<GlanceableDeliveryDeps['sendIosLiveActivity']>(
      async () => undefined
    );
    const sendIosWidgetHints = vi.fn<NonNullable<GlanceableDeliveryDeps['sendIosWidgetHints']>>(
      async () => undefined
    );
    const sendExpoPush = vi.fn<GlanceableDeliveryDeps['sendExpoPush']>(async () => undefined);
    const { deps } = fakeDeps({
      listIosActivityTokens: vi.fn(async () => [
        {
          token: 'activity-token',
          kind: 'ios_activity' as const,
          id: 'row-0',
          updated_at: snapshot.updatedAt,
        },
      ]),
      listIosExpoTokens: vi.fn(async () => [{ token: 'ExponentPushToken[ios]', locale: null }]),
      hasAndroidOngoingToken: vi.fn(async () => true),
      listAndroidExpoTokens: vi.fn(async () => [
        { token: 'ExponentPushToken[android]', locale: null },
      ]),
      isCurrent: vi.fn(async () => false),
      sendIosLiveActivity,
      sendIosWidgetHints,
      sendExpoPush,
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(deps.listIosExpoTokens).toHaveBeenCalled();
    expect(deps.listIosActivityTokens).toHaveBeenCalled();
    expect(deps.hasAndroidOngoingToken).toHaveBeenCalled();
    expect(deps.isCurrent).toHaveBeenCalled();
    expect(deps.listAndroidExpoTokens).not.toHaveBeenCalled();
    expect(sendIosLiveActivity).not.toHaveBeenCalled();
    expect(sendIosWidgetHints).not.toHaveBeenCalled();
    expect(sendExpoPush).not.toHaveBeenCalled();
  });

  it('rechecks the generation fence after reading Android Expo tokens', async () => {
    let current = true;
    const sendExpoPush = vi.fn<GlanceableDeliveryDeps['sendExpoPush']>(async () => undefined);
    const { deps } = fakeDeps({
      hasAndroidOngoingToken: vi.fn(async () => true),
      listAndroidExpoTokens: vi.fn(async () => {
        current = false;
        return [{ token: 'ExponentPushToken[android]', locale: null }];
      }),
      isCurrent: vi.fn(async () => current),
      sendExpoPush,
    });

    await deliverGlanceableSnapshot({ userId: 'u1', organizationId: null }, deps);

    expect(deps.listAndroidExpoTokens).toHaveBeenCalledOnce();
    expect(sendExpoPush).not.toHaveBeenCalled();
  });
});
