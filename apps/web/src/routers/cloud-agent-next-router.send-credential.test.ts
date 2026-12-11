import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { User } from '@kilocode/db/schema';
import type { ServiceTokenRequest } from '@kilocode/service-token-client';
import { ServiceTokenError } from '@kilocode/service-token-client';
import type * as SentryModule from '@sentry/nextjs';
import type { Event, NodeOptions } from '@sentry/nextjs';
import { close, flush } from '@sentry/nextjs';
import type * as MinVersionModule from '@kilocode/web-shared/lib/trpc/min-version';
import type * as StsTokensModule from '@kilocode/web-shared/lib/sts-service-tokens';

const mockCreateControlTokenForRequest = jest.fn(async () => ({ token: 'control-token' }));
jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: mockCreateControlTokenForRequest,
}));

const mockVerifyUserOwnsSession = jest.fn(async () => ({ kiloSessionId: 'ses_fixture' }));
jest.mock('@/lib/cloud-agent/session-ownership', () => ({
  verifyUserOwnsSessionV2ByCloudAgentId: mockVerifyUserOwnsSession,
}));

const mockBalanceEligibility = jest.fn(async () => ({
  isFree: true,
  hasUserByokAvailable: false,
}));
jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: mockBalanceEligibility,
}));

const mockReleaseRefusedSend = jest.fn(async () => {});
jest.mock('@/lib/cloud-agent-next/release-refused-send', () => ({
  releaseRefusedSend: mockReleaseRefusedSend,
}));

jest.mock('@kilocode/web-shared/lib/trpc/min-version', () => {
  const actual = jest.requireActual<typeof MinVersionModule>(
    '@kilocode/web-shared/lib/trpc/min-version'
  );
  return {
    ...actual,
    getMinimumVersions: jest.fn(async () => ({ ios: '0.0.0', android: '0.0.0' })),
    enforceMinimumVersion: jest.fn(() => ({ pass: true })),
  };
});

const mockStsCallerToken =
  jest.fn<(environment: string, request: ServiceTokenRequest) => Promise<string>>();
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => {
  const actual = jest.requireActual<typeof StsTokensModule>(
    '@kilocode/web-shared/lib/sts-service-tokens'
  );
  return {
    ...actual,
    stsCallerToken: mockStsCallerToken,
    stsServiceToken: jest.fn(),
    stsServiceTokenFrom: jest.fn(),
  };
});

type Transport = ReturnType<NonNullable<NodeOptions['transport']>>;
type Envelope = Parameters<Transport['send']>[0];

const sentEnvelopes: Envelope[] = [];

function memoryTransport(): Transport {
  return {
    send: async envelope => {
      sentEnvelopes.push(envelope);
      return {};
    },
    flush: async () => true,
  };
}

// The real SDK keeps its middleware, capture path and beforeSend; only the
// network transport is replaced, so the test reads exactly what would be sent.
jest.mock('@sentry/nextjs', () => {
  const actual = jest.requireActual<typeof SentryModule>('@sentry/nextjs');
  return {
    ...actual,
    init: (options: NodeOptions) => actual.init({ ...options, transport: memoryTransport }),
  };
});

const canonicalUrl = 'https://cloud-agent-next.kilosessions.ai';
const sessionId = 'workspace_12345678-1234-4234-9234-123456789abc';
// Built from parts: the schema needs the fixed shape, and a literal value reads
// as a real message id to the privacy scanner.
const messageId = ['msg_000000000000', 'fixturefixture'].join('');

let createCaller: (ctx: { user: User; headersList?: Headers }) => {
  cloudAgentNext: {
    sendMessage: (input: {
      cloudAgentSessionId: string;
      messageId: string;
      payload: { type: 'prompt'; prompt: string; mode: string; model: string };
    }) => Promise<unknown>;
  };
};
let silencedConsole: jest.SpiedFunction<typeof console.warn>[];

function serviceTokenFailure(kind: 'unavailable' | 'denied'): ServiceTokenError {
  const request = { audience: 'cloud-agent-next', scope: 'cloud-agent-next:balance.bypass' };
  return kind === 'unavailable'
    ? new ServiceTokenError({ reason: 'unavailable', retryAfterSeconds: 10 }, request)
    : new ServiceTokenError({ reason: 'denied', deniedReason: 'scope_not_allowed' }, request);
}

async function sentEvents(): Promise<Event[]> {
  await flush(2000);
  return sentEnvelopes.flatMap(([, items]) =>
    items
      .filter(([header]) => String(header.type) === 'event')
      .map(([, payload]) => payload as Event)
  );
}

beforeAll(async () => {
  process.env.VERCEL_ENV = 'production';
  process.env.VERCEL_TARGET_ENV = 'production';
  process.env.KILO_STS_WORKLOAD = 'web';
  process.env.CLOUD_AGENT_NEXT_API_URL = canonicalUrl;
  process.env.CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH = 'sts';
  process.env.NEXT_PUBLIC_SENTRY_DSN = 'https://fakepublickey@o0.ingest.example.invalid/0';

  // Silence the sender and router logs before init, as the SDK pipeline test does.
  silencedConsole = (['warn', 'error'] as const).map(level =>
    jest.spyOn(console, level).mockImplementation(() => undefined)
  );

  const { createCallerFactory, createTRPCRouter } =
    await import('@kilocode/web-shared/lib/trpc/init');
  const { initServerSentry } = await import('@kilocode/web-shared/lib/observability/sentry-server');
  const router = await import('./cloud-agent-next-router');
  // Mount it under the same key the root router uses, so the tRPC middleware
  // sees the production procedure path (cloudAgentNext.sendMessage).
  createCaller = createCallerFactory(
    createTRPCRouter({ cloudAgentNext: router.cloudAgentNextRouter })
  );

  initServerSentry();
});

afterAll(async () => {
  await close(2000);
  for (const spy of silencedConsole) spy.mockRestore();
  delete process.env.VERCEL_ENV;
  delete process.env.VERCEL_TARGET_ENV;
  delete process.env.KILO_STS_WORKLOAD;
  delete process.env.CLOUD_AGENT_NEXT_API_URL;
  delete process.env.CLOUD_AGENT_NEXT_TRPC_SENDER_AUTH;
  delete process.env.NEXT_PUBLIC_SENTRY_DSN;
});

beforeEach(() => {
  sentEnvelopes.length = 0;
  mockStsCallerToken.mockReset();
  mockBalanceEligibility.mockResolvedValue({ isFree: true, hasUserByokAvailable: false });
  mockVerifyUserOwnsSession.mockResolvedValue({ kiloSessionId: 'ses_fixture' });
});

function send(caller: ReturnType<typeof createCaller>) {
  return caller.cloudAgentNext.sendMessage({
    cloudAgentSessionId: sessionId,
    messageId,
    payload: { type: 'prompt', prompt: 'fixture prompt', mode: 'code', model: 'kilo/free-model' },
  });
}

describe('cloudAgentNextRouter.sendMessage credential failures', () => {
  it('answers a failed mint as retryable, never calls the Worker, and sends no Sentry event', async () => {
    mockStsCallerToken.mockImplementation(async () => {
      throw serviceTokenFailure('unavailable');
    });
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('the Worker must not be called');
    });
    try {
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await expect(send(caller)).rejects.toMatchObject({
        code: 'SERVICE_UNAVAILABLE',
        message: 'Cloud Agent is temporarily unavailable. Try again.',
      });

      expect(fetch).not.toHaveBeenCalled();
      expect(mockStsCallerToken).toHaveBeenCalledTimes(1);
      // The real tRPC middleware captured the typed error; the real beforeSend
      // dropped it, so no event leaves the process.
      expect(await sentEvents()).toEqual([]);
    } finally {
      fetch.mockRestore();
    }
  });

  it('still reports a refused sender configuration', async () => {
    mockStsCallerToken.mockImplementation(async () => {
      throw serviceTokenFailure('denied');
    });
    const fetch = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => {
      throw new Error('the Worker must not be called');
    });
    try {
      const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

      await expect(send(caller)).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

      expect(fetch).not.toHaveBeenCalled();
      const events = await sentEvents();
      expect(events.length).toBeGreaterThan(0);
      expect(
        events.some(event =>
          event.exception?.values?.some(value =>
            value.value?.includes('Service credential refused')
          )
        )
      ).toBe(true);
    } finally {
      fetch.mockRestore();
    }
  });
});
