import { afterAll, beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { EventEmitter } from 'events';
import type { PlatformIntegration, User } from '@kilocode/db/schema';
import type * as SentryModule from '@sentry/nextjs';
import type { Event, NodeOptions } from '@sentry/nextjs';
import { close, flush } from '@sentry/nextjs';

import type * as HttpsModule from 'https';
import type * as MinimumVersionModule from '@kilocode/web-shared/lib/trpc/min-version';
import type * as TrpcInitModule from '@kilocode/web-shared/lib/trpc/init';
import type * as UtilsServerModule from '@kilocode/web-shared/lib/utils.server';
import type * as ZodModule from 'zod';
import { INTEGRATION_STATUS } from '@/lib/integrations/core/constants';

const ORGANIZATION_ID = '22222222-2222-4222-8222-222222222222';

const mockEnsureOrganizationAccess = jest.fn<(...args: unknown[]) => Promise<'member'>>(
  async () => 'member'
);
const mockRequireActiveSubscription = jest.fn();
const mockCreateControlTokenForRequest = jest.fn(async () => ({ token: 'control-token' }));
const mockBalanceEligibility = jest.fn(async () => ({
  isFree: true,
  hasUserByokAvailable: false,
}));
const mockCreateCloudAgentNextClientForModel = jest.fn(() => ({}));
const mockReleaseRefusedSend = jest.fn(async () => {});
const mockGetIntegrationForOrganization =
  jest.fn<(organizationId: string, platform: string) => Promise<PlatformIntegration | null>>();
const mockGetValidGitLabToken = jest.fn(async () => 'gitlab-token');
const mockUpdateRepositoriesForIntegration = jest.fn(async () => {});
const mockLogExceptInTest = jest.fn<(...args: unknown[]) => void>();

jest.mock('@kilocode/web-shared/lib/utils.server', () => ({
  ...jest.requireActual<typeof UtilsServerModule>('@kilocode/web-shared/lib/utils.server'),
  logExceptInTest: mockLogExceptInTest,
}));

jest.mock('@/lib/auth/resource-delegation', () => ({
  createControlTokenForRequest: mockCreateControlTokenForRequest,
}));

jest.mock('@/lib/cloud-agent-next/balance-check-eligibility', () => ({
  computeCloudAgentNextBalanceCheckEligibility: mockBalanceEligibility,
}));

jest.mock('@/lib/cloud-agent-next/cloud-agent-client', () => ({
  createCloudAgentNextClient: jest.fn(),
  createCloudAgentNextClientForModel: mockCreateCloudAgentNextClientForModel,
  rethrowCloudAgentError: jest.fn(),
  rethrowCloudAgentInterruptError: jest.fn(),
}));

jest.mock('@/lib/cloud-agent-next/release-refused-send', () => ({
  releaseRefusedSend: mockReleaseRefusedSend,
}));

jest.mock('@/lib/r2/cloud-agent-attachments', () => ({
  generateCloudAgentAttachmentUploadUrl: jest.fn(),
}));

jest.mock('@/lib/r2/cloud-agent-pending-uploads', () => ({
  linkAttachmentsForDispatch: jest.fn(),
  releasePendingUploads: jest.fn(),
}));

jest.mock('@/lib/integrations/gitlab-service', () => ({
  getGitLabIntegration: jest.fn(),
  getValidGitLabToken: mockGetValidGitLabToken,
}));

jest.mock('@/lib/integrations/db/platform-integrations', () => ({
  getIntegrationForOrganization: mockGetIntegrationForOrganization,
  getIntegrationForOwner: jest.fn(),
  updateRepositoriesForIntegration: mockUpdateRepositoriesForIntegration,
}));

jest.mock('@kilocode/web-shared/lib/trpc/min-version', () => {
  const actual = jest.requireActual<typeof MinimumVersionModule>(
    '@kilocode/web-shared/lib/trpc/min-version'
  );
  return {
    ...actual,
    getMinimumVersions: jest.fn(async () => ({ ios: '0.0.0', android: '0.0.0' })),
    enforceMinimumVersion: jest.fn(() => ({ pass: true })),
  };
});

jest.mock('@kilocode/web-shared/routers/organizations/utils', () => {
  const trpcInit = jest.requireActual<typeof TrpcInitModule>('@kilocode/web-shared/lib/trpc/init');
  const zod = jest.requireActual<typeof ZodModule>('zod');
  const OrganizationIdInputSchema = zod.object({ organizationId: zod.uuid().toLowerCase() });
  const organizationProcedure = trpcInit.baseProcedure
    .input(OrganizationIdInputSchema)
    .use(async ({ ctx, input, next }) => {
      await mockEnsureOrganizationAccess(ctx, input.organizationId);
      return next();
    });

  return {
    OrganizationIdInputSchema,
    ensureOrganizationAccess: mockEnsureOrganizationAccess,
    organizationMemberProcedure: organizationProcedure,
    organizationMemberMutationProcedure: organizationProcedure.use(({ next }) => {
      mockRequireActiveSubscription();
      return next();
    }),
    organizationMemberOnlyMutationProcedure: organizationProcedure,
  };
});

jest.mock('dns/promises', () => ({
  lookup: jest.fn(),
}));

jest.mock('https', () => ({
  ...jest.requireActual<typeof HttpsModule>('https'),
  request: jest.fn(),
}));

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

const mockFetch = jest.fn<typeof fetch>();
global.fetch = mockFetch;
type MockLookup = (
  hostname: string,
  options: { all: boolean; verbatim: boolean }
) => Promise<Array<{ address: string; family: number }>>;

const mockLookup = jest.requireMock<{ lookup: jest.Mock<MockLookup> }>('dns/promises').lookup;
const mockHttpsRequest = jest.requireMock<{
  request: jest.Mock<(...args: unknown[]) => unknown>;
}>('https').request;

const buildIntegration = (overrides: Partial<PlatformIntegration> = {}): PlatformIntegration =>
  ({
    id: '33333333-3333-4333-8333-333333333333',
    platform: 'gitlab',
    integration_status: INTEGRATION_STATUS.ACTIVE,
    suspended_at: null,
    auth_invalid_at: null,
    auth_invalid_reason: null,
    github_disconnected_at: null,
    metadata: {},
    repositories: [],
    repositories_synced_at: null,
    ...overrides,
  }) as PlatformIntegration;

function mockSelfHostedError(error: Error): void {
  mockHttpsRequest.mockImplementationOnce(() => {
    const request = new EventEmitter() as EventEmitter & {
      write: jest.Mock;
      end: jest.Mock;
      destroy: jest.Mock;
      setTimeout: jest.Mock;
    };
    request.write = jest.fn();
    request.destroy = jest.fn();
    request.setTimeout = jest.fn();
    request.end = jest.fn(() => request.emit('error', error));
    return request as never;
  });
}

async function sentEvents(): Promise<Event[]> {
  await flush(2000);
  return sentEnvelopes.flatMap(([, items]) =>
    items
      .filter(([header]) => String(header.type) === 'event')
      .map(([, payload]) => payload as Event)
  );
}

/**
 * The exception text and its linked causes. Source context is excluded: the
 * test file's own lines are not part of the report the SDK composes.
 */
function exceptionText(events: Event[]): string {
  return events
    .flatMap(event => event.exception?.values?.map(value => value.value ?? '') ?? [])
    .join(' | ');
}

/**
 * The whole captured event without stack frames. Sentry adds source context
 * lines around each frame, and the test file's own literals would otherwise
 * look like a leak.
 */
function eventWithoutStackTrace(event: Event): Event {
  const values = event.exception?.values;
  if (!values) return event;
  return {
    ...event,
    exception: {
      ...event.exception,
      values: values.map(value => {
        const copy = { ...value };
        delete copy.stacktrace;
        return copy;
      }),
    },
  };
}

function reportedText(events: Event[]): string {
  return JSON.stringify(events.map(eventWithoutStackTrace));
}

/** The structured lines this path owns; the adapter's plain status line is not one. */
function loggedFailureLines(): unknown[] {
  return jest.mocked(mockLogExceptInTest).mock.calls.flatMap(([message]) => {
    if (typeof message !== 'string') return [];
    try {
      const parsed: unknown = JSON.parse(message);
      return typeof parsed === 'object' &&
        parsed !== null &&
        'event' in parsed &&
        parsed.event === 'gitlab.repositories_fetch_failed'
        ? [parsed]
        : [];
    } catch {
      return [];
    }
  });
}

const gitlabInput = {
  organizationId: ORGANIZATION_ID,
  prompt: 'fixture prompt',
  mode: 'code',
  model: 'kilo/test-model',
  gitlabProject: 'group/project',
};

type PrepareCaller = {
  organizations: {
    cloudAgentNext: {
      prepareSession: (input: typeof gitlabInput) => Promise<unknown>;
    };
  };
};

let createCaller: (ctx: { user: User }) => PrepareCaller;
let silencedConsole: jest.SpiedFunction<typeof console.warn>[] | undefined;

beforeAll(async () => {
  process.env.NEXT_PUBLIC_SENTRY_DSN = 'https://fakepublickey@o0.ingest.example.invalid/0';
  silencedConsole = (['warn', 'error'] as const).map(level =>
    jest.spyOn(console, level).mockImplementation(() => undefined)
  );

  const { createCallerFactory, createTRPCRouter } =
    await import('@kilocode/web-shared/lib/trpc/init');
  const { initServerSentry } = await import('@kilocode/web-shared/lib/observability/sentry-server');
  const router = await import('./organization-cloud-agent-next-router');
  createCaller = createCallerFactory(
    createTRPCRouter({
      organizations: createTRPCRouter({ cloudAgentNext: router.organizationCloudAgentNextRouter }),
    })
  ) as unknown as typeof createCaller;
  initServerSentry();
});

afterAll(async () => {
  try {
    await close(2000);
  } finally {
    for (const spy of silencedConsole ?? []) spy.mockRestore();
    delete process.env.NEXT_PUBLIC_SENTRY_DSN;
  }
});

beforeEach(() => {
  sentEnvelopes.length = 0;
  jest.clearAllMocks();
  mockFetch.mockReset();
  mockHttpsRequest.mockReset();
  mockLookup.mockResolvedValue([{ address: '93.184.216.34', family: 4 }]);
  mockGetValidGitLabToken.mockResolvedValue('gitlab-token');
  mockGetIntegrationForOrganization.mockResolvedValue(buildIntegration());
  mockBalanceEligibility.mockResolvedValue({ isFree: true, hasUserByokAvailable: false });
});

function prepare(caller: PrepareCaller): Promise<unknown> {
  return caller.organizations.cloudAgentNext.prepareSession(gitlabInput);
}

describe('organizationCloudAgentNextRouter.prepareSession GitLab failure reports', () => {
  it('sends one event for a real adapter 429 and answers the retry copy', async () => {
    mockFetch.mockResolvedValue(new Response(null, { status: 429 }));
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(prepare(caller)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: expect.stringContaining('Try again'),
    });

    const events = await sentEvents();
    expect(events).toHaveLength(1);
    const text = exceptionText(events);
    expect(text).toContain('GitLab project listing failed with status 429');
    expect(loggedFailureLines()).toEqual([
      {
        event: 'gitlab.repositories_fetch_failed',
        kind: 'gitlab_status',
        gitlabStatus: 429,
        retryable: true,
      },
    ]);
  });

  it('sends one event for an unexpected certificate failure without the certificate details', async () => {
    mockGetIntegrationForOrganization.mockResolvedValue(
      buildIntegration({ metadata: { gitlab_instance_url: 'https://gitlab.example.test' } })
    );
    mockSelfHostedError(
      Object.assign(new Error('unable to verify the first certificate'), {
        hostname: 'gitlab.example.test',
        cert: { subject: { CN: 'private-ca.example.test' } },
      })
    );
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(prepare(caller)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: expect.stringContaining('Check this organization'),
    });

    const events = await sentEvents();
    expect(events).toHaveLength(1);
    const text = exceptionText(events);
    expect(text).toContain('GitLab repository read failed with Error');
    expect(loggedFailureLines()).toEqual([
      {
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'Error',
        retryable: false,
      },
    ]);
    const reported = `${reportedText(events)} | ${JSON.stringify(loggedFailureLines())}`;
    expect(reported).not.toContain('gitlab.example.test');
    expect(reported).not.toContain('private-ca.example.test');
  });

  it('names an invalid project listing without its body or a second event', async () => {
    mockFetch.mockResolvedValue(
      new Response(JSON.stringify({ marker: 'private-project-name' }), { status: 200 })
    );
    const caller = createCaller({ user: { id: 'user-1', is_admin: false } as User });

    await expect(prepare(caller)).rejects.toMatchObject({
      code: 'SERVICE_UNAVAILABLE',
      message: expect.stringContaining('Check this organization'),
    });

    const events = await sentEvents();
    expect(events).toHaveLength(1);
    expect(loggedFailureLines()).toEqual([
      {
        event: 'gitlab.repositories_fetch_failed',
        kind: 'other',
        errorName: 'GitLabProjectsResponseError',
        reason: 'invalid_response',
        retryable: false,
      },
    ]);
    const reported = `${reportedText(events)} | ${JSON.stringify(loggedFailureLines())}`;
    expect(reported).not.toContain('private-project-name');
  });
});
