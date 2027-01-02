process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID ||= 'price_legacy_standard_intro';
process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID ||= 'price_legacy_standard';
process.env.STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID ||= 'price_legacy_commit';
process.env.STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID ||= 'price_current_standard';
process.env.STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID ||= 'price_current_commit';
process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_INTRO_PRICE_ID ||= 'price_legacy_standard_intro';
process.env.STRIPE_KILOCLAW_2026_03_19_STANDARD_PRICE_ID ||= 'price_legacy_standard';
process.env.STRIPE_KILOCLAW_2026_03_19_COMMIT_PRICE_ID ||= 'price_legacy_commit';
process.env.STRIPE_KILOCLAW_2026_05_10_STANDARD_PRICE_ID ||= 'price_current_standard';
process.env.STRIPE_KILOCLAW_2026_05_10_COMMIT_PRICE_ID ||= 'price_current_commit';
process.env.KILOCLAW_API_URL ||= 'https://claw.test';

import { afterEach, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { cleanupDbForTest, db } from '@kilocode/web-shared/lib/drizzle';
import { createCallerFactory } from '@kilocode/web-shared/lib/trpc/init';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import {
  device_sessions,
  kiloclaw_inbound_email_aliases,
  kiloclaw_inbound_email_reserved_aliases,
  kiloclaw_instances,
  kiloclaw_subscription_change_log,
  kiloclaw_subscriptions,
} from '@kilocode/db/schema';
import { eq } from 'drizzle-orm';
import jwt from 'jsonwebtoken';
import { NextResponse } from 'next/server';
import type * as UserServerModule from '@kilocode/web-shared/lib/user/server';
import { SessionCheckUnavailableError } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { KILOCLAW_GOOGLE_SETUP_AUDIENCE } from '@/lib/auth/kilo-token-signing';
import {
  LEGACY_KILOCLAW_PRICE_VERSION,
  PersonalSubscriptionCollapseUQConflictError,
} from '@kilocode/db';

(kiloclaw_subscriptions.kiloclaw_price_version as { defaultFn: () => string }).defaultFn = () =>
  LEGACY_KILOCLAW_PRICE_VERSION;

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyMock = jest.Mock<(...args: any[]) => any>;

type KiloClawClientMock = {
  KiloClawInternalClient: AnyMock;
  __getStatusMock: AnyMock;
  __getLatestVersionMock: AnyMock;
  __getLatestVersionForInstanceMock: AnyMock;
  __getFileTreeMock: AnyMock;
  __destroyMock: AnyMock;
  __startMock: AnyMock;
};

jest.mock('@kilocode/web-shared/lib/user/server', () => {
  const actual = jest.requireActual<typeof UserServerModule>(
    '@kilocode/web-shared/lib/user/server'
  );
  return {
    ...actual,
    getUserFromSessionForCredentialIssuance: jest.fn(),
  };
});

jest.mock('@kilocode/web-shared/lib/stripe-client', () => {
  const stripeMock = {
    subscriptions: { retrieve: jest.fn(), update: jest.fn(), list: jest.fn() },
    subscriptionSchedules: {
      create: jest.fn(),
      update: jest.fn(),
      release: jest.fn(),
      retrieve: jest.fn(),
    },
    checkout: {
      sessions: { create: jest.fn(), list: jest.fn(), expire: jest.fn() },
    },
    billingPortal: { sessions: { create: jest.fn() } },
    invoices: { list: jest.fn() },
  };
  return { getStripeClient: async () => stripeMock };
});

jest.mock('@kilocode/web-shared/lib/kiloclaw/stripe-price-ids.server', () => ({
  getStripePriceIdForClawPlan: jest.fn(() => 'price_test_kiloclaw'),
  getStripePriceIdForClawPlanIntro: jest.fn((plan: string) =>
    plan === 'standard' ? 'price_standard_intro' : 'price_commit'
  ),
  getClawPlanForStripePriceId: jest.fn((priceId: string) => {
    if (priceId === 'price_commit') return 'commit';
    if (priceId === 'price_standard') return 'standard';
    if (priceId === 'price_standard_intro') return 'standard';
    return null;
  }),
  getStripePriceIdMetadata: jest.fn((priceId: string) => {
    if (priceId === 'price_commit') {
      return { plan: 'commit', priceVersion: '2026-03-19', isIntro: false };
    }
    if (priceId === 'price_standard') {
      return { plan: 'standard', priceVersion: '2026-03-19', isIntro: false };
    }
    if (priceId === 'price_standard_intro') {
      return { plan: 'standard', priceVersion: '2026-03-19', isIntro: true };
    }
    return null;
  }),
  isIntroPriceId: jest.fn((priceId: string) => priceId === 'price_standard_intro'),
}));

jest.mock('next/headers', () => {
  const fn = jest.fn as (...args: unknown[]) => AnyMock;
  return {
    cookies: fn().mockResolvedValue({ get: fn() }),
    headers: fn().mockReturnValue(new Map()),
  };
});

jest.mock('@kilocode/web-shared/lib/config.server', () => {
  // eslint-disable-next-line @typescript-eslint/consistent-type-imports
  const actual = jest.requireActual<typeof import('@kilocode/web-shared/lib/config.server')>(
    '@kilocode/web-shared/lib/config.server'
  );
  return {
    ...actual,
    KILOCLAW_API_URL: 'https://claw.test',
    KILOCLAW_LEGACY_WORKER_URL: 'https://claw.test',
  };
});

jest.mock('@/lib/kiloclaw/kiloclaw-internal-client', () => {
  const getStatusMock = jest.fn();
  const getLatestVersionMock = jest.fn();
  const getLatestVersionForInstanceMock = jest.fn();
  const getFileTreeMock = jest.fn();
  const destroyMock = jest.fn();
  const startMock = jest.fn();
  return {
    KiloClawInternalClient: jest.fn().mockImplementation(() => ({
      getStatus: getStatusMock,
      getLatestVersion: getLatestVersionMock,
      getLatestVersionForInstance: getLatestVersionForInstanceMock,
      getFileTree: getFileTreeMock,
      start: startMock,
      destroy: destroyMock,
    })),
    KiloClawApiError: class KiloClawApiError extends Error {
      statusCode: number;
      responseBody: string;
      constructor(statusCode: number, responseBody: string) {
        super(`KiloClawApiError: ${statusCode}`);
        this.statusCode = statusCode;
        this.responseBody = responseBody;
      }
    },
    __getStatusMock: getStatusMock,
    __getLatestVersionMock: getLatestVersionMock,
    __getLatestVersionForInstanceMock: getLatestVersionForInstanceMock,
    __getFileTreeMock: getFileTreeMock,
    __destroyMock: destroyMock,
    __startMock: startMock,
  };
});

// Mock the install dispatch lib so installFromSource tests exercise the
// procedure (auth gate + input validation + wiring) without the real
// fetch/verify/kilo-chat path (covered by install-dispatch.test.ts).
jest.mock('@/lib/kiloclaw/install-dispatch', () => {
  const dispatchInstallFromSource = jest.fn();
  return {
    dispatchInstallFromSource,
    __dispatchInstallFromSource: dispatchInstallFromSource,
  };
});

let createCaller: (ctx: {
  user: Awaited<ReturnType<typeof insertTestUser>>;
  authViaToken?: boolean;
  credential?: 'session' | 'uts_session';
  deviceSessionId?: string;
  signedOrganizationId?: string;
  utsPersonalScopeOnly?: true;
}) => {
  listAllInstances: () => Promise<Array<{ id: string; organizationId: string | null }>>;
  getGoogleSetupCommand: () => Promise<{ command: string }>;
  getStatus: () => Promise<unknown>;
  latestVersion: (input?: { currentImageTag?: string }) => Promise<unknown>;
  fileTree: (input?: { path?: string }) => Promise<unknown>;
  getNavState: () => Promise<{ hasActiveInstance: boolean }>;
  validateWeatherLocation: (input: { location: string }) => Promise<{
    location: string;
    currentWeatherText: string;
    status: 'validated' | 'service_unavailable';
  }>;
  cycleInboundEmailAddress: () => Promise<{ inboundEmailAddress: string }>;
  start: () => Promise<{
    ok: true;
    started: boolean;
    previousStatus: string | null;
    currentStatus: string | null;
    startedAt: number | null;
  }>;
  destroy: () => Promise<{ ok: true }>;
  // Method syntax (bivariant params) so the real caller's narrower
  // `source: 'byte'` input stays assignable while tests can pass an arbitrary
  // string for the input-validation case.
  installFromSource(input: { source: string; slug: string; signature: string }): Promise<
    | {
        ok: true;
        conversationId: string;
        messageId: string;
        conversationCreated: boolean;
      }
    | { ok: false; code: 'no_instance' | 'refused' | 'retryable' | 'unconfirmed' }
  >;
};
const kiloclawClientMock = jest.requireMock<KiloClawClientMock>(
  '@/lib/kiloclaw/kiloclaw-internal-client'
);
const { KiloClawApiError: MockKiloClawApiError } = jest.requireMock<{
  KiloClawApiError: new (statusCode: number, responseBody: string) => Error;
}>('@/lib/kiloclaw/kiloclaw-internal-client');
const userServerMock = jest.requireMock<typeof UserServerModule>(
  '@kilocode/web-shared/lib/user/server'
);

const originalInternalApiSecret = process.env.INTERNAL_API_SECRET;

beforeEach(() => {
  process.env.INTERNAL_API_SECRET = 'test-secret';
});

afterEach(() => {
  if (originalInternalApiSecret === undefined) delete process.env.INTERNAL_API_SECRET;
  else process.env.INTERNAL_API_SECRET = originalInternalApiSecret;
});

beforeAll(async () => {
  const mod = await import('@/routers/kiloclaw-router');
  createCaller = createCallerFactory(mod.kiloclawRouter);
});

async function createActivePersonalInstance(userId: string): Promise<string> {
  const instanceId = crypto.randomUUID();
  await db.insert(kiloclaw_instances).values({
    id: instanceId,
    user_id: userId,
    sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
  });
  return instanceId;
}

async function createActiveOrgInstance(userId: string, organizationId: string): Promise<string> {
  const instanceId = crypto.randomUUID();
  await db.insert(kiloclaw_instances).values({
    id: instanceId,
    user_id: userId,
    organization_id: organizationId,
    sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
  });
  return instanceId;
}

function wttrFormat3Response(text: string, status = 200): Response {
  return new Response(text, {
    status,
    headers: { 'Content-Type': 'text/plain' },
  });
}

const WTTR_SERVICE_UNAVAILABLE_MESSAGE =
  "wttr.in is down right now. We'll store your location as entered.";

function wttrLocationResponse(params: {
  areaName: string;
  region?: string;
  country?: string;
}): Response {
  return new Response(
    JSON.stringify({
      nearest_area: [
        {
          areaName: [{ value: params.areaName }],
          region: params.region ? [{ value: params.region }] : [],
          country: params.country ? [{ value: params.country }] : [],
        },
      ],
    }),
    { status: 200, headers: { 'Content-Type': 'application/json' } }
  );
}

describe('kiloclawRouter listAllInstances scope', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    kiloclawClientMock.__getStatusMock.mockReset();
    kiloclawClientMock.__getStatusMock.mockResolvedValue({
      status: 'running',
      botName: null,
      botEmoji: null,
    });
  });

  it('lists every context for a browser session but only the scoped context for delegated credentials', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-listall-test-${Math.random()}@example.com`,
    });
    const organization = await createTestOrganization('ListAll Scope Org', user.id, 0);
    const personalId = await createActivePersonalInstance(user.id);
    const orgId = await createActiveOrgInstance(user.id, organization.id);

    const all = await createCaller({ user }).listAllInstances();
    expect(all.map(instance => instance.id).sort()).toEqual([orgId, personalId].sort());

    const personalOnly = await createCaller({
      user,
      utsPersonalScopeOnly: true,
    }).listAllInstances();
    expect(personalOnly.map(instance => instance.id)).toEqual([personalId]);
    expect(personalOnly.every(instance => instance.organizationId === null)).toBe(true);

    const orgOnly = await createCaller({
      user,
      signedOrganizationId: organization.id,
    }).listAllInstances();
    expect(orgOnly.map(instance => instance.id)).toEqual([orgId]);
  });
});

describe('kiloclawRouter validateWeatherLocation', () => {
  let fetchSpy: jest.SpiedFunction<typeof fetch>;

  beforeEach(async () => {
    await cleanupDbForTest();
    fetchSpy = jest.spyOn(globalThis, 'fetch');
  });

  afterEach(() => {
    fetchSpy.mockRestore();
  });

  it('returns the format=3 preview with a readable nearest-area location', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-test-${Math.random()}@example.com`,
    });
    fetchSpy
      .mockResolvedValueOnce(wttrFormat3Response('Amsterdam: ☁️   +7°C'))
      .mockResolvedValueOnce(
        wttrLocationResponse({
          areaName: 'Binnenstad',
          region: 'North Holland',
          country: 'Netherlands',
        })
      );
    const caller = createCaller({ user });

    const result = await caller.validateWeatherLocation({
      location: ' Amsterdam ',
    });

    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(fetchSpy).toHaveBeenNthCalledWith(
      1,
      'https://wttr.in/Amsterdam?format=3',
      expect.objectContaining({
        headers: expect.objectContaining({ 'User-Agent': 'curl/8.7.1' }),
        signal: expect.any(AbortSignal),
      })
    );
    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://wttr.in/Amsterdam?format=j1',
      expect.objectContaining({
        headers: expect.objectContaining({ 'User-Agent': 'curl/8.7.1' }),
        signal: expect.any(AbortSignal),
      })
    );
    expect(result).toEqual({
      location: 'Amsterdam, The Netherlands',
      currentWeatherText: '☁️   +7°C',
      status: 'validated',
    });
  });

  it('resolves coordinate locations to a readable display location', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-format-test-${Math.random()}@example.com`,
    });
    fetchSpy
      .mockResolvedValueOnce(wttrFormat3Response('53.2167,6.5667: ☀️   +9°C\n'))
      .mockResolvedValueOnce(
        wttrLocationResponse({
          areaName: 'Groningen',
          region: 'Groningen',
          country: 'Netherlands',
        })
      );
    const caller = createCaller({ user });

    const result = await caller.validateWeatherLocation({
      location: '53.2167,6.5667',
    });

    expect(fetchSpy).toHaveBeenNthCalledWith(
      2,
      'https://wttr.in/53.2167%2C6.5667?format=j1',
      expect.objectContaining({
        headers: expect.objectContaining({ 'User-Agent': 'curl/8.7.1' }),
        signal: expect.any(AbortSignal),
      })
    );
    expect(result).toEqual({
      location: 'Groningen, The Netherlands',
      currentWeatherText: '☀️   +9°C',
      status: 'validated',
    });
  });

  it('rejects unknown locations without returning raw input', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-invalid-test-${Math.random()}@example.com`,
    });
    fetchSpy.mockResolvedValue(wttrFormat3Response('Unknown location; please try again.'));
    const caller = createCaller({ user });

    await expect(caller.validateWeatherLocation({ location: 'not-a-real-place' })).rejects.toThrow(
      'Weather location could not be found.'
    );
  });

  it('stores the typed location when wttr returns a malformed service response', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-malformed-test-${Math.random()}@example.com`,
    });
    fetchSpy.mockResolvedValue(wttrFormat3Response('☁️   +7°C'));
    const caller = createCaller({ user });

    await expect(caller.validateWeatherLocation({ location: ' Amsterdam ' })).resolves.toEqual({
      location: 'Amsterdam',
      currentWeatherText: WTTR_SERVICE_UNAVAILABLE_MESSAGE,
      status: 'service_unavailable',
    });
  });

  it('stores the typed location when wttr validation times out', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-timeout-test-${Math.random()}@example.com`,
    });
    const timeoutError = Object.assign(new Error('timeout'), {
      name: 'TimeoutError',
    });
    fetchSpy.mockRejectedValue(timeoutError);
    const caller = createCaller({ user });

    await expect(caller.validateWeatherLocation({ location: 'Amsterdam' })).resolves.toEqual({
      location: 'Amsterdam',
      currentWeatherText: WTTR_SERVICE_UNAVAILABLE_MESSAGE,
      status: 'service_unavailable',
    });
  });

  it('stores the typed location when wttr validation fails upstream', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-upstream-test-${Math.random()}@example.com`,
    });
    fetchSpy.mockRejectedValue(new Error('network down'));
    const caller = createCaller({ user });

    await expect(caller.validateWeatherLocation({ location: 'Amsterdam' })).resolves.toEqual({
      location: 'Amsterdam',
      currentWeatherText: WTTR_SERVICE_UNAVAILABLE_MESSAGE,
      status: 'service_unavailable',
    });
  });

  it('stores the typed location when wttr returns a service error', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-service-error-test-${Math.random()}@example.com`,
    });
    fetchSpy.mockResolvedValue(wttrFormat3Response('Bad Gateway', 502));
    const caller = createCaller({ user });

    await expect(caller.validateWeatherLocation({ location: 'Amsterdam' })).resolves.toEqual({
      location: 'Amsterdam',
      currentWeatherText: WTTR_SERVICE_UNAVAILABLE_MESSAGE,
      status: 'service_unavailable',
    });
  });

  it('rejects non-service wttr errors as unknown locations', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-weather-not-found-status-test-${Math.random()}@example.com`,
    });
    fetchSpy.mockResolvedValue(wttrFormat3Response('Not Found', 404));
    const caller = createCaller({ user });

    await expect(caller.validateWeatherLocation({ location: 'not-a-real-place' })).rejects.toThrow(
      'Weather location could not be found.'
    );
  });
});

describe('kiloclawRouter getStatus', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    kiloclawClientMock.KiloClawInternalClient.mockClear();
    kiloclawClientMock.__getStatusMock.mockReset();
    kiloclawClientMock.__startMock.mockReset();
    kiloclawClientMock.__destroyMock.mockReset();
  });

  it('returns a no-instance sentinel without querying the legacy worker path', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-status-test-${Math.random()}@example.com`,
    });
    const caller = createCaller({ user });

    const result = await caller.getStatus();

    expect(kiloclawClientMock.KiloClawInternalClient).not.toHaveBeenCalled();
    expect(kiloclawClientMock.__getStatusMock).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      userId: user.id,
      sandboxId: null,
      status: null,
      provisionedAt: null,
      lastStartedAt: null,
      lastStoppedAt: null,
      envVarCount: 0,
      secretCount: 0,
      channelCount: 0,
      flyAppName: null,
      flyMachineId: null,
      flyVolumeId: null,
      flyRegion: null,
      machineSize: null,
      instanceType: null,
      volumeSizeGb: null,
      openclawVersion: null,
      imageVariant: null,
      trackedImageTag: null,
      googleConnected: false,
      gmailNotificationsEnabled: false,
      execSecurity: null,
      execAsk: null,
      botName: null,
      botNature: null,
      botVibe: null,
      botEmoji: null,
      userLocation: null,
      userTimezone: null,
      workerUrl: 'https://claw.test',
      name: null,
      instanceId: null,
      inboundEmailAddress: null,
      inboundEmailEnabled: false,
    });
  });

  it('cycles the active inbound email address', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-cycle-test-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    const alias = `cycle-test-${instanceId.slice(0, 8)}`;
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });
    await db.insert(kiloclaw_inbound_email_reserved_aliases).values({ alias });
    await db.insert(kiloclaw_inbound_email_aliases).values({ alias, instance_id: instanceId });
    const caller = createCaller({ user });

    const result = await caller.cycleInboundEmailAddress();

    expect(result.inboundEmailAddress).toMatch(/@kiloclaw\.ai$/);
    expect(result.inboundEmailAddress).not.toBe(`${alias}@kiloclaw.ai`);
    const rows = await db
      .select()
      .from(kiloclaw_inbound_email_aliases)
      .where(eq(kiloclaw_inbound_email_aliases.instance_id, instanceId));
    expect(rows.find(row => row.alias === alias)?.retired_at).not.toBeNull();
    expect(rows.filter(row => row.retired_at === null)).toHaveLength(1);
  });
});

describe('kiloclawRouter latestVersion', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    kiloclawClientMock.KiloClawInternalClient.mockClear();
    kiloclawClientMock.__getLatestVersionMock.mockReset();
    kiloclawClientMock.__getLatestVersionForInstanceMock.mockReset();
  });

  it('passes the active instance row for server-derived rollout lookup', async () => {
    kiloclawClientMock.__getLatestVersionForInstanceMock.mockResolvedValue({
      imageTag: 'candidate-tag',
    });
    const user = await insertTestUser({
      google_user_email: `kiloclaw-latest-version-${crypto.randomUUID()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });

    const caller = createCaller({ user });
    await caller.latestVersion({ currentImageTag: 'current-tag' });

    expect(kiloclawClientMock.__getLatestVersionForInstanceMock).toHaveBeenCalledWith({
      instanceId,
      currentImageTag: 'current-tag',
    });
    expect(kiloclawClientMock.__getLatestVersionMock).not.toHaveBeenCalled();
  });

  it('uses anonymous latest version lookup when the user has no active instance', async () => {
    kiloclawClientMock.__getLatestVersionMock.mockResolvedValue({
      imageTag: 'anonymous-tag',
    });
    const user = await insertTestUser({
      google_user_email: `kiloclaw-latest-version-${crypto.randomUUID()}@example.com`,
    });

    const caller = createCaller({ user });
    const result = await caller.latestVersion({
      currentImageTag: 'current-tag',
    });

    expect(result).toEqual({ imageTag: 'anonymous-tag' });
    expect(kiloclawClientMock.__getLatestVersionMock).toHaveBeenCalledWith();
    expect(kiloclawClientMock.__getLatestVersionForInstanceMock).not.toHaveBeenCalled();
  });
});

describe('kiloclawRouter fileTree', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    kiloclawClientMock.__getFileTreeMock.mockReset();
  });

  it('forwards path-scoped tree requests to the active instance', async () => {
    kiloclawClientMock.__getFileTreeMock.mockResolvedValue({ tree: [] });
    const user = await insertTestUser({
      google_user_email: `kiloclaw-file-tree-${crypto.randomUUID()}@example.com`,
    });
    const instanceId = await createActivePersonalInstance(user.id);
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: instanceId,
      plan: 'trial',
      status: 'trialing',
      trial_ends_at: new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString(),
    });

    const caller = createCaller({ user });
    await caller.fileTree({ path: 'workspace/nested' });

    expect(kiloclawClientMock.__getFileTreeMock).toHaveBeenCalledWith(user.id, {
      instanceId,
      path: 'workspace/nested',
    });
  });
});

describe('kiloclawRouter getNavState', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    kiloclawClientMock.KiloClawInternalClient.mockClear();
    kiloclawClientMock.__getStatusMock.mockReset();
  });

  it('returns absent without querying the KiloClaw worker', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-nav-absent-${Math.random()}@example.com`,
    });
    const caller = createCaller({ user });

    const result = await caller.getNavState();

    expect(result).toEqual({
      hasActiveInstance: false,
      hasCurrentPersonalSubscription: false,
    });
    expect(kiloclawClientMock.KiloClawInternalClient).not.toHaveBeenCalled();
    expect(kiloclawClientMock.__getStatusMock).not.toHaveBeenCalled();
  });

  it('returns active personal instance and canonical subscription presence without worker access', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-nav-present-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: instanceId,
      plan: 'standard',
      status: 'active',
      payment_source: 'credits',
    });
    const caller = createCaller({ user });

    const result = await caller.getNavState();

    expect(result).toEqual({
      hasActiveInstance: true,
      hasCurrentPersonalSubscription: true,
    });
    expect(kiloclawClientMock.KiloClawInternalClient).not.toHaveBeenCalled();
    expect(kiloclawClientMock.__getStatusMock).not.toHaveBeenCalled();
  });

  it('ignores destroyed personal instances without subscription history', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-nav-destroyed-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
      destroyed_at: '2026-05-29T00:00:00.000Z',
    });
    const caller = createCaller({ user });

    const result = await caller.getNavState();

    expect(result).toEqual({
      hasActiveInstance: false,
      hasCurrentPersonalSubscription: false,
    });
  });

  it('does not expose KiloClaw navigation for canceled personal subscription history', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-nav-canceled-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
      destroyed_at: '2026-05-29T00:00:00.000Z',
    });
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: instanceId,
      plan: 'standard',
      status: 'canceled',
      payment_source: 'credits',
    });
    const caller = createCaller({ user });

    const result = await caller.getNavState();

    expect(result).toEqual({
      hasActiveInstance: false,
      hasCurrentPersonalSubscription: false,
    });
  });
});

describe('kiloclawRouter start', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    kiloclawClientMock.KiloClawInternalClient.mockClear();
    kiloclawClientMock.__startMock.mockReset();
  });

  it('clears the inactivity marker after a successful personal trial start', async () => {
    kiloclawClientMock.__startMock.mockResolvedValue({
      ok: true,
      started: true,
      previousStatus: 'stopped',
      currentStatus: 'running',
      startedAt: 1_776_885_000_000,
    });

    const user = await insertTestUser({
      google_user_email: `kiloclaw-start-test-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
      inactive_trial_stopped_at: '2026-04-20T12:00:00.000Z',
    });
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: instanceId,
      plan: 'trial',
      status: 'trialing',
      trial_ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const caller = createCaller({ user });
    const result = await caller.start();

    expect(result).toEqual({
      ok: true,
      started: true,
      previousStatus: 'stopped',
      currentStatus: 'running',
      startedAt: 1_776_885_000_000,
    });
    expect(kiloclawClientMock.__startMock).toHaveBeenCalledWith(user.id, instanceId, {
      skipCooldown: true,
      reason: 'manual_user_request',
    });

    const [updatedInstance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instanceId))
      .limit(1);
    expect(updatedInstance?.inactive_trial_stopped_at).toBeNull();
  });

  it('does not clear the inactivity marker when start is a no-op', async () => {
    kiloclawClientMock.__startMock.mockResolvedValue({
      ok: true,
      started: false,
      previousStatus: 'stopped',
      currentStatus: 'stopped',
      startedAt: null,
    });

    const user = await insertTestUser({
      google_user_email: `kiloclaw-start-noop-test-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
      inactive_trial_stopped_at: '2026-04-20T12:00:00.000Z',
    });
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: instanceId,
      plan: 'trial',
      status: 'trialing',
      trial_ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });

    const caller = createCaller({ user });
    const result = await caller.start();

    expect(result).toEqual({
      ok: true,
      started: false,
      previousStatus: 'stopped',
      currentStatus: 'stopped',
      startedAt: null,
    });

    const [updatedInstance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instanceId))
      .limit(1);
    expect(new Date(String(updatedInstance?.inactive_trial_stopped_at)).toISOString()).toBe(
      '2026-04-20T12:00:00.000Z'
    );
  });
});

describe('kiloclawRouter destroy', () => {
  beforeEach(async () => {
    await cleanupDbForTest();
    kiloclawClientMock.KiloClawInternalClient.mockClear();
    kiloclawClientMock.__destroyMock.mockReset();
    kiloclawClientMock.__destroyMock.mockResolvedValue({ ok: true });
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(
      new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      })
    );
  });

  it('maps personal subscription collapse UQ conflicts to conflict errors', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-destroy-conflict-${Math.random()}@example.com`,
    });
    const otherUser = await insertTestUser({
      google_user_email: `kiloclaw-destroy-conflict-other-${Math.random()}@example.com`,
    });
    const instanceA = crypto.randomUUID();
    const instanceB = crypto.randomUUID();
    const otherUserInstance = crypto.randomUUID();
    const subscriptionA = crypto.randomUUID();
    const subscriptionB = crypto.randomUUID();
    const conflictingSubscription = crypto.randomUUID();

    await db.insert(kiloclaw_instances).values([
      {
        id: instanceA,
        user_id: user.id,
        sandbox_id: `ki_${instanceA.replace(/-/g, '')}`,
        created_at: '2026-04-01T00:00:00.000Z',
        destroyed_at: '2026-04-02T00:00:00.000Z',
      },
      {
        id: instanceB,
        user_id: user.id,
        sandbox_id: `ki_${instanceB.replace(/-/g, '')}`,
        created_at: '2026-04-03T00:00:00.000Z',
      },
      {
        id: otherUserInstance,
        user_id: otherUser.id,
        sandbox_id: `ki_${otherUserInstance.replace(/-/g, '')}`,
        created_at: '2026-04-04T00:00:00.000Z',
      },
    ]);
    await db.insert(kiloclaw_subscriptions).values([
      {
        id: subscriptionA,
        user_id: user.id,
        instance_id: instanceA,
        plan: 'trial',
        status: 'canceled',
        created_at: '2026-04-01T00:00:00.000Z',
        updated_at: '2026-04-01T00:00:00.000Z',
      },
      {
        id: subscriptionB,
        user_id: user.id,
        instance_id: instanceB,
        plan: 'trial',
        status: 'canceled',
        created_at: '2026-04-03T00:00:00.000Z',
        updated_at: '2026-04-03T00:00:00.000Z',
      },
      {
        id: conflictingSubscription,
        user_id: user.id,
        instance_id: otherUserInstance,
        plan: 'trial',
        status: 'canceled',
        transferred_to_subscription_id: subscriptionB,
        created_at: '2026-04-04T00:00:00.000Z',
        updated_at: '2026-04-04T00:00:00.000Z',
      },
    ]);

    await expect(createCaller({ user }).destroy()).rejects.toMatchObject({
      code: 'CONFLICT',
      message:
        'Your subscription state needs support review before this instance can be destroyed.',
      cause: expect.any(PersonalSubscriptionCollapseUQConflictError),
    });
    expect(kiloclawClientMock.__destroyMock).not.toHaveBeenCalled();

    const [instanceAfter] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instanceB))
      .limit(1);
    expect(instanceAfter?.destroyed_at).toBeNull();
  });

  it('clears subscription destruction lifecycle and writes changelog', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-destroy-test-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: instanceId,
      plan: 'standard',
      status: 'active',
      suspended_at: '2026-04-10T00:00:00.000Z',
      destruction_deadline: '2026-04-12T00:00:00.000Z',
    });

    const caller = createCaller({ user });
    const result = await caller.destroy();

    expect(result).toEqual({ ok: true });
    expect(kiloclawClientMock.__destroyMock).toHaveBeenCalledWith(user.id, instanceId, {
      reason: 'manual_user_request',
    });

    const [subscription] = await db
      .select()
      .from(kiloclaw_subscriptions)
      .where(eq(kiloclaw_subscriptions.instance_id, instanceId))
      .limit(1);

    expect(subscription.suspended_at).toBeNull();
    expect(subscription.destruction_deadline).toBeNull();

    const logs = await db
      .select()
      .from(kiloclaw_subscription_change_log)
      .where(eq(kiloclaw_subscription_change_log.subscription_id, subscription.id));

    expect(logs).toHaveLength(1);
    expect(logs[0]).toEqual(
      expect.objectContaining({
        actor_type: 'user',
        actor_id: user.id,
        action: 'status_changed',
        reason: 'instance_destroyed',
      })
    );
    expect(logs[0]?.before_state).toEqual(
      expect.objectContaining({
        suspended_at: expect.stringContaining('2026-04-10'),
        destruction_deadline: expect.stringContaining('2026-04-12'),
      })
    );
    expect(logs[0]?.after_state).toEqual(
      expect.objectContaining({
        suspended_at: null,
        destruction_deadline: null,
      })
    );
  });

  it('maps worker 404 on destroy to NOT_FOUND and restores the destroyed instance row', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-destroy-not-found-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });
    kiloclawClientMock.__destroyMock.mockRejectedValueOnce(
      new MockKiloClawApiError(404, JSON.stringify({ error: 'Worker instance missing' }))
    );

    const caller = createCaller({ user });
    await expect(caller.destroy()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Worker instance missing',
    });

    const [instance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instanceId))
      .limit(1);
    expect(instance?.destroyed_at).toBeNull();
  });

  it('falls back to a safe message for unsafe or unparseable worker 404 bodies', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-destroy-not-found-message-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });
    kiloclawClientMock.__destroyMock.mockRejectedValueOnce(
      new MockKiloClawApiError(
        404,
        JSON.stringify({ error: 'raw internal details', code: 'config_read_failed' })
      )
    );

    const caller = createCaller({ user });
    await expect(caller.destroy()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Instance not provisioned',
    });

    kiloclawClientMock.__destroyMock.mockRejectedValueOnce(
      new MockKiloClawApiError(404, 'not-json')
    );
    await expect(caller.destroy()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Instance not provisioned',
    });

    kiloclawClientMock.__destroyMock.mockRejectedValueOnce(new MockKiloClawApiError(404, ''));
    await expect(caller.destroy()).rejects.toMatchObject({
      code: 'NOT_FOUND',
      message: 'Instance not provisioned',
    });
  });

  it('rethrows non-404 worker errors as-is and restores the destroyed instance row', async () => {
    const user = await insertTestUser({
      google_user_email: `kiloclaw-destroy-500-${Math.random()}@example.com`,
    });
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: user.id,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });
    const failure = new MockKiloClawApiError(500, JSON.stringify({ error: 'Worker exploded' }));
    kiloclawClientMock.__destroyMock.mockRejectedValueOnce(failure);

    const caller = createCaller({ user });
    await expect(caller.destroy()).rejects.toMatchObject({
      code: 'INTERNAL_SERVER_ERROR',
      message: 'KiloClawApiError: 500',
    });

    const [instance] = await db
      .select()
      .from(kiloclaw_instances)
      .where(eq(kiloclaw_instances.id, instanceId))
      .limit(1);
    expect(instance?.destroyed_at).toBeNull();
  });
});

describe('kiloclawRouter installFromSource', () => {
  const installDispatchMock = jest.requireMock<{
    __dispatchInstallFromSource: AnyMock;
  }>('@/lib/kiloclaw/install-dispatch');

  beforeEach(async () => {
    await cleanupDbForTest();
    installDispatchMock.__dispatchInstallFromSource.mockReset();
  });

  // Grant active KiloClaw access (a trialing subscription) so the
  // clawAccessProcedure gate passes. Mirrors the `start` tests' fixture.
  async function grantClawAccess(userId: string): Promise<void> {
    const instanceId = crypto.randomUUID();
    await db.insert(kiloclaw_instances).values({
      id: instanceId,
      user_id: userId,
      sandbox_id: `ki_${instanceId.replace(/-/g, '')}`,
    });
    await db.insert(kiloclaw_subscriptions).values({
      user_id: userId,
      instance_id: instanceId,
      plan: 'trial',
      status: 'trialing',
      trial_ends_at: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
    });
  }

  it('rejects a caller without active KiloClaw access (FORBIDDEN) and never dispatches', async () => {
    const user = await insertTestUser({
      google_user_email: `install-noaccess-${Math.random()}@example.com`,
    });
    const caller = createCaller({ user });

    await expect(
      caller.installFromSource({
        source: 'byte',
        slug: 'deep-research',
        signature: 'sig',
      })
    ).rejects.toMatchObject({ code: 'FORBIDDEN' });
    expect(installDispatchMock.__dispatchInstallFromSource).not.toHaveBeenCalled();
  });

  it('dispatches for an entitled caller and returns the dispatch result', async () => {
    const user = await insertTestUser({
      google_user_email: `install-access-${Math.random()}@example.com`,
    });
    await grantClawAccess(user.id);
    installDispatchMock.__dispatchInstallFromSource.mockResolvedValue({
      ok: true,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      conversationCreated: true,
    });
    const caller = createCaller({ user });

    const result = await caller.installFromSource({
      source: 'byte',
      slug: 'deep-research',
      signature: 'sig',
    });

    expect(result).toEqual({
      ok: true,
      conversationId: 'conv_1',
      messageId: 'msg_1',
      conversationCreated: true,
    });
    expect(installDispatchMock.__dispatchInstallFromSource).toHaveBeenCalledWith({
      userId: user.id,
      source: 'byte',
      slug: 'deep-research',
      expectedSignature: 'sig',
    });
  });

  it('rejects an unregistered source via input validation, without dispatching', async () => {
    const user = await insertTestUser({
      google_user_email: `install-badsource-${Math.random()}@example.com`,
    });
    await grantClawAccess(user.id);
    const caller = createCaller({ user });

    await expect(
      caller.installFromSource({
        source: 'hacker',
        slug: 'deep-research',
        signature: 'sig',
      })
    ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
    expect(installDispatchMock.__dispatchInstallFromSource).not.toHaveBeenCalled();
  });
});

describe('kiloclawRouter getGoogleSetupCommand', () => {
  const mockCredentialSession = jest.mocked(userServerMock.getUserFromSessionForCredentialIssuance);

  beforeEach(() => {
    mockCredentialSession.mockReset();
  });

  it.each(['11111111-1111-4111-8111-111111111111', undefined])(
    'emits :v2 with verified scoped setup token preserving authenticated device context %s',
    async deviceSessionId => {
      await cleanupDbForTest();
      const user = await insertTestUser({ api_token_pepper: 'setup-command-pepper' });
      if (deviceSessionId) {
        await db.insert(device_sessions).values({ id: deviceSessionId, kilo_user_id: user.id });
      }
      mockCredentialSession.mockResolvedValue({ user, authFailedResponse: null });
      const instanceId = await createActivePersonalInstance(user.id);
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        plan: 'trial',
        status: 'trialing',
        trial_ends_at: new Date(Date.now() + 86400000).toISOString(),
      });
      const result = await createCaller({
        user,
        credential: 'session',
        deviceSessionId,
      }).getGoogleSetupCommand();
      const token = result.command.match(/--token="([^"]+)"/)?.[1];
      expect(token).toBeDefined();
      if (!token) throw new Error('Expected setup command credential');
      const verified = await userServerMock.getUserFromInstanceSetupBearer(
        new Headers({ Authorization: `Bearer ${token}` }),
        KILOCLAW_GOOGLE_SETUP_AUDIENCE
      );
      expect(verified).toMatchObject({
        user: expect.objectContaining({ id: user.id }),
        instanceId,
        organizationId: null,
      });
      const decoded = jwt.decode(token);
      if (
        !decoded ||
        typeof decoded === 'string' ||
        typeof decoded.exp !== 'number' ||
        typeof decoded.iat !== 'number'
      ) {
        throw new Error('Expected setup credential lifetime');
      }
      expect(decoded.deviceSessionId).toBe(deviceSessionId);
      expect(decoded.aud).toBe(KILOCLAW_GOOGLE_SETUP_AUDIENCE);
      expect(decoded.exp - decoded.iat).toBe(3600);
      expect(result.command).toContain('docker pull ghcr.io/kilo-org/google-setup:v2');
      expect(result.command).toContain(
        'docker run -it --network host ghcr.io/kilo-org/google-setup:v2'
      );
      expect(result.command).toContain(`--instance-id=${instanceId}`);
    }
  );

  it('rejects with NOT_FOUND when the anchored personal instance is destroyed', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser({ api_token_pepper: 'setup-no-instance-pepper' });
    mockCredentialSession.mockResolvedValue({ user, authFailedResponse: null });
    const destroyedInstanceId = await createActivePersonalInstance(user.id);
    await db
      .update(kiloclaw_instances)
      .set({ destroyed_at: new Date().toISOString() })
      .where(eq(kiloclaw_instances.id, destroyedInstanceId));
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: destroyedInstanceId,
      plan: 'trial',
      status: 'trialing',
      trial_ends_at: new Date(Date.now() + 86400000).toISOString(),
    });
    await expect(
      createCaller({ user, credential: 'session' }).getGoogleSetupCommand()
    ).rejects.toMatchObject({
      code: 'NOT_FOUND',
    });
  });

  it('rejects missing browser credential provenance, stale sessions, and preserves retry metadata when unavailable', async () => {
    await cleanupDbForTest();
    const user = await insertTestUser({ api_token_pepper: 'setup-stale-session-pepper' });
    const instanceId = await createActivePersonalInstance(user.id);
    await db.insert(kiloclaw_subscriptions).values({
      user_id: user.id,
      instance_id: instanceId,
      plan: 'trial',
      status: 'trialing',
      trial_ends_at: new Date(Date.now() + 86400000).toISOString(),
    });

    await expect(createCaller({ user }).getGoogleSetupCommand()).rejects.toMatchObject({
      code: 'FORBIDDEN',
    });
    expect(mockCredentialSession).not.toHaveBeenCalled();

    mockCredentialSession.mockResolvedValueOnce({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Unauthorized' },
        { status: 401 }
      ),
    });
    await expect(
      createCaller({ user, credential: 'session' }).getGoogleSetupCommand()
    ).rejects.toMatchObject({
      code: 'UNAUTHORIZED',
    });

    mockCredentialSession.mockResolvedValueOnce({
      user: null,
      authFailedResponse: NextResponse.json(
        { success: false, error: 'Unavailable' },
        { status: 503 }
      ),
      sessionCheckUnavailable: { retryAfterSeconds: 5 },
    });
    const unavailableError = await createCaller({ user, credential: 'session' })
      .getGoogleSetupCommand()
      .catch((error: unknown) => error);
    expect(unavailableError).toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
    expect((unavailableError as { cause?: unknown }).cause).toBeInstanceOf(
      SessionCheckUnavailableError
    );
    expect(
      (unavailableError as { cause: SessionCheckUnavailableError }).cause.retryAfterSeconds
    ).toBe(5);
  });

  it.each([
    ['bare runtime bearer token', undefined],
    ['device-session bearer token', '11111111-1111-4111-8111-111111111111'],
  ])(
    'rejects %s from minting setup tokens without a browser session',
    async (_label, deviceSessionId) => {
      await cleanupDbForTest();
      const user = await insertTestUser({ api_token_pepper: 'setup-runtime-reject-pepper' });
      const instanceId = await createActivePersonalInstance(user.id);
      await db.insert(kiloclaw_subscriptions).values({
        user_id: user.id,
        instance_id: instanceId,
        plan: 'trial',
        status: 'trialing',
        trial_ends_at: new Date(Date.now() + 86400000).toISOString(),
      });
      await expect(
        createCaller({ user, authViaToken: true, deviceSessionId }).getGoogleSetupCommand()
      ).rejects.toMatchObject({ code: 'FORBIDDEN' });
      expect(mockCredentialSession).not.toHaveBeenCalled();
    }
  );
});
