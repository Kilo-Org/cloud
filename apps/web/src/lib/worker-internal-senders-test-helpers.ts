import { afterEach, beforeEach } from '@jest/globals';
import {
  SESSION_INGEST_PRODUCTION_ORIGIN,
  type MintRequest,
  type MintResult,
} from '@kilocode/sts-contracts';
import type { UserDeletionRequest, UserDeletionStep } from '@kilocode/db/schema';
import type { InternalDispatchSpendAlertRequest } from '@kilocode/notifications/schemas';
import { SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE } from '@kilocode/app-shared/security-agent';
import { SECURITY_SERVICE_UNAVAILABLE_MESSAGE } from '@/lib/security-agent/services/security-worker-request';
import type { DeletionHandlerContext } from '@/lib/user/deletion-queue/deletion-types';

export const SECRET = 'legacy-internal-secret';
export const PRODUCTION = { VERCEL_ENV: 'production', VERCEL_TARGET_ENV: 'production' };
export const STAGING = { VERCEL_ENV: 'preview', VERCEL_TARGET_ENV: 'staging' };
/** Edges whose receiver admits only STS in every environment: they have no switch left. */
export const ALWAYS_STS: Record<string, true> = {
  'security sync sender': true,
  'security auto-analysis sender': true,
  'model eval ingest sender': true,
  'session sync user erase sender': true,
};
/** Edges that keep a non-production legacy credential. */
export const PRODUCTION_STS: Record<string, true> = {
  WEBHOOK_AGENT_URL: true,
  NOTIFICATIONS_WORKER_URL: true,
};
export const URLS = {
  SECURITY_SYNC_WORKER_URL: 'https://security-sync.kilosessions.ai',
  SECURITY_AUTO_ANALYSIS_WORKER_URL: 'https://security-auto-analysis.kilosessions.ai',
  MODEL_EVAL_INGEST_URL: 'https://model-eval-ingest.engineering-e11.workers.dev',
  WEBHOOK_AGENT_URL: 'https://hooks.kilosessions.ai',
  NOTIFICATIONS_WORKER_URL: 'https://notifications.kiloapps.io',
  SESSION_INGEST_WORKER_URL: SESSION_INGEST_PRODUCTION_ORIGIN,
  SESSION_SYNC_WORKER_URL: 'https://session-sync.kiloapps.io',
};
export const OWNER = { organizationId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa' };
export const USER_ID = 'usr_erase';

/** Why a call has no credential: a refused switch, no STS token, or an empty legacy secret. */
export type Failure = 'refused' | 'no_token' | 'secret_missing';

/** One route: its policy, what one call sends, and how a call without a credential ends. */
export type Edge = {
  name: string;
  variable: string;
  url: string;
  legacyHeader: string;
  target: { audience: string; scope: string };
  /** The Worker's success answer; a fresh body per call. */
  answer: () => Response;
  /**
   * Imports the client and returns one call. Dynamic on purpose: a client resolves its policy at
   * module load, so each case imports it afresh after `jest.resetModules` with its own config.
   */
  load: () => Promise<() => Promise<unknown>>;
  /** Asserts the settled outcome of a call that had no credential. */
  expectFailure: (result: Promise<unknown>, failure: Failure) => Promise<void>;
  /** The longest the call waits for a mint; `null` where the caller's own deadline bounds it. */
  mintBudgetMs: number | null;
  /** Security routes answer an empty legacy secret with the not-configured precondition. */
  security: boolean;
  /** Whether a refused switch logs the shared refusal line before the call settles. */
  refusalLogged?: boolean;
};

/** Each refusal is definitive and carries the exact sentence the clients map. */
export async function securityFailure(result: Promise<unknown>, failure: Failure): Promise<void> {
  const error = await result.then(
    () => null,
    (caught: unknown) => caught
  );
  expect(error).toMatchObject({
    name: 'TRPCError',
    code: 'PRECONDITION_FAILED',
    message:
      failure === 'no_token'
        ? SECURITY_SERVICE_UNAVAILABLE_MESSAGE
        : SECURITY_SERVICE_NOT_CONFIGURED_MESSAGE,
  });
}

export async function rejects(result: Promise<unknown>): Promise<void> {
  await expect(result).rejects.toThrow();
}

export function resolvesTo(value: unknown) {
  return async (result: Promise<unknown>) => {
    await expect(result).resolves.toEqual(value);
  };
}

const commandAccepted = () =>
  Response.json(
    { success: true, accepted: true, commandId: 'cmd-1', runId: 'run-1', messageId: 'msg-1' },
    { status: 202 }
  );

const context: DeletionHandlerContext = {
  requestId: 'request-1',
  stepKey: 'cli_v2_sessions' as DeletionHandlerContext['stepKey'],
  claimToken: 'claim-1',
  deadlineAt: Date.now() + 3_600_000,
  remainingMs: () => 3_600_000,
  signal: new AbortController().signal,
};

const spendAlert: Omit<InternalDispatchSpendAlertRequest, 'kind'> = {
  recipientUserIds: ['user-1'],
  scope: 'organization',
  organizationId: 'org-1',
  alertKind: 'threshold',
  scopeName: 'Acme',
  amountUsd: 5,
  thresholdUsd: 5,
  dedupeKey: 'org:org-1:threshold:push:2026-01-01T00:00:00.000Z:armed',
};

const SECURITY_SYNC_TARGET = { audience: 'security-sync' };
const AUTO_ANALYSIS_TARGET = {
  audience: 'security-auto-analysis',
  scope: 'security-auto-analysis:internal.call',
};
const WEBHOOK_TARGET = {
  audience: 'webhook-agent-ingest',
  scope: 'webhook-agent-ingest:internal.call',
};
const NOTIFICATIONS_TARGET = { audience: 'notifications', scope: 'notifications:internal.call' };

export const EDGES: Edge[] = [
  {
    name: 'security-sync manual sync',
    variable: 'security sync sender',
    url: `${URLS.SECURITY_SYNC_WORKER_URL}/internal/manual-sync`,
    legacyHeader: 'x-internal-api-key',
    target: { ...SECURITY_SYNC_TARGET, scope: 'security-sync:manual-sync.enqueue' },
    answer: commandAccepted,
    load: async () => {
      const { submitManualSecuritySync } =
        await import('@/lib/security-agent/services/manual-sync-client');
      return () => submitManualSecuritySync({ owner: OWNER, actor: { id: 'user-1' } });
    },
    expectFailure: securityFailure,
    mintBudgetMs: 8_000,
    security: true,
  },
  {
    name: 'security-sync dismiss finding',
    variable: 'security sync sender',
    url: `${URLS.SECURITY_SYNC_WORKER_URL}/internal/dismiss-finding`,
    legacyHeader: 'x-internal-api-key',
    target: { ...SECURITY_SYNC_TARGET, scope: 'security-sync:dismiss-finding.enqueue' },
    answer: commandAccepted,
    load: async () => {
      const { submitManualFindingDismissal } =
        await import('@/lib/security-agent/services/manual-dismiss-client');
      return () =>
        submitManualFindingDismissal({
          owner: OWNER,
          actor: { id: 'user-1' },
          findingId: 'finding-1',
          installationId: 'installation-1',
          reason: 'fix_started',
        });
    },
    expectFailure: securityFailure,
    mintBudgetMs: 8_000,
    security: true,
  },
  {
    name: 'security-auto-analysis manual analysis',
    variable: 'security auto-analysis sender',
    url: `${URLS.SECURITY_AUTO_ANALYSIS_WORKER_URL}/internal/manual-analysis-start`,
    legacyHeader: 'x-internal-api-key',
    target: AUTO_ANALYSIS_TARGET,
    answer: () =>
      Response.json({ success: true, accepted: true, commandId: 'cmd-1' }, { status: 202 }),
    load: async () => {
      const { submitManualAnalysisStart } =
        await import('@/lib/security-agent/services/manual-analysis-client');
      return () =>
        submitManualAnalysisStart({ findingId: 'finding-1', owner: OWNER, actorUserId: 'user-1' });
    },
    expectFailure: securityFailure,
    mintBudgetMs: 8_000,
    security: true,
  },
  {
    name: 'security-auto-analysis remediation start',
    variable: 'security auto-analysis sender',
    url: `${URLS.SECURITY_AUTO_ANALYSIS_WORKER_URL}/internal/remediation/start`,
    legacyHeader: 'x-internal-api-key',
    target: AUTO_ANALYSIS_TARGET,
    answer: () =>
      Response.json(
        {
          success: true,
          accepted: true,
          admitted: true,
          remediationId: 'remediation-1',
          attemptId: 'attempt-1',
          attemptNumber: 1,
        },
        { status: 202 }
      ),
    load: async () => {
      const { submitManualRemediationStart } =
        await import('@/lib/security-agent/services/manual-remediation-client');
      return () =>
        submitManualRemediationStart({
          findingId: 'finding-1',
          owner: OWNER,
          actorUserId: 'user-1',
        });
    },
    expectFailure: securityFailure,
    mintBudgetMs: 8_000,
    security: true,
  },
  {
    name: 'security-auto-analysis remediation cancel',
    variable: 'security auto-analysis sender',
    url: `${URLS.SECURITY_AUTO_ANALYSIS_WORKER_URL}/internal/remediation/cancel`,
    legacyHeader: 'x-internal-api-key',
    target: AUTO_ANALYSIS_TARGET,
    answer: () => Response.json({ success: true, status: 'cancelled' }),
    load: async () => {
      const { submitRemediationCancellation } =
        await import('@/lib/security-agent/services/manual-remediation-client');
      return () =>
        submitRemediationCancellation({
          attemptId: 'attempt-1',
          owner: OWNER,
          actorUserId: 'user-1',
        });
    },
    expectFailure: securityFailure,
    mintBudgetMs: 8_000,
    security: true,
  },
  {
    name: 'security-auto-analysis apply auto-remediation',
    variable: 'security auto-analysis sender',
    url: `${URLS.SECURITY_AUTO_ANALYSIS_WORKER_URL}/internal/apply-auto-remediation`,
    legacyHeader: 'x-internal-api-key',
    target: AUTO_ANALYSIS_TARGET,
    answer: () =>
      Response.json({ success: true, accepted: true, commandId: 'cmd-1' }, { status: 202 }),
    load: async () => {
      const { submitApplyAutoRemediation } =
        await import('@/lib/security-agent/services/manual-remediation-client');
      return () =>
        submitApplyAutoRemediation({ commandId: 'cmd-1', owner: OWNER, actorUserId: 'user-1' });
    },
    expectFailure: securityFailure,
    mintBudgetMs: 8_000,
    security: true,
  },
  {
    name: 'model-eval-ingest sync',
    variable: 'model eval ingest sender',
    url: `${URLS.MODEL_EVAL_INGEST_URL}/internal/sync`,
    legacyHeader: 'x-internal-api-key',
    target: { audience: 'model-eval-ingest', scope: 'model-eval-ingest:internal.call' },
    answer: () =>
      Response.json({ success: true, inserted: 0, alreadyHad: 0, cacheRecomputes: 0, fetched: 0 }),
    load: async () => {
      const { syncModelEvalPromotions } = await import('@/lib/model-eval-ingest-client');
      return () => syncModelEvalPromotions();
    },
    expectFailure: rejects,
    mintBudgetMs: 8_000,
    security: false,
  },
  {
    name: 'webhook-agent-ingest trigger read',
    variable: 'WEBHOOK_AGENT_URL',
    url: `${URLS.WEBHOOK_AGENT_URL}/api/triggers/org/${OWNER.organizationId}/trigger-1`,
    legacyHeader: 'x-internal-api-key',
    target: WEBHOOK_TARGET,
    answer: () =>
      Response.json({
        success: true,
        data: {
          triggerId: 'trigger-1',
          namespace: `org/${OWNER.organizationId}`,
          userId: null,
          orgId: OWNER.organizationId,
          createdAt: '2026-01-01T00:00:00.000Z',
          isActive: true,
          targetType: 'cloud_agent',
          githubRepo: 'owner/repo',
          mode: null,
          model: null,
          promptTemplate: 'Run task',
          webhookAuthConfigured: false,
          activationMode: 'webhook',
        },
      }),
    load: async () => {
      const { getWorkerTrigger } = await import('@/lib/webhook-agent/webhook-agent-client');
      return () => getWorkerTrigger(undefined, OWNER.organizationId, 'trigger-1');
    },
    // A refused switch leaves no destination, so the client answers unconfigured without
    // reaching the credential read; only a mint failure throws.
    expectFailure: async (result, failure) => {
      if (failure === 'no_token') await rejects(result);
      else
        await resolvesTo({
          found: 'error',
          error: 'Webhook agent worker is not configured',
          status: 503,
        })(result);
    },
    refusalLogged: false,
    mintBudgetMs: 8_000,
    security: false,
  },
  {
    name: 'webhook-agent-ingest scheduled trigger invocation',
    variable: 'WEBHOOK_AGENT_URL',
    url: `${URLS.WEBHOOK_AGENT_URL}/api/triggers/org/${OWNER.organizationId}/trigger-1/invoke`,
    legacyHeader: 'x-internal-api-key',
    target: WEBHOOK_TARGET,
    answer: () =>
      Response.json(
        { success: true, data: { requestId: '11111111-1111-4111-8111-111111111111' } },
        { status: 202 }
      ),
    load: async () => {
      const { invokeWorkerScheduledTrigger } =
        await import('@/lib/webhook-agent/webhook-agent-client');
      return () => invokeWorkerScheduledTrigger(undefined, OWNER.organizationId, 'trigger-1');
    },
    expectFailure: async (result, failure) => {
      if (failure === 'no_token')
        await resolvesTo({
          success: false,
          error: 'Scheduled trigger invocation failed',
          status: 502,
        })(result);
      else
        await resolvesTo({
          success: false,
          error: 'Webhook agent worker is not configured',
          status: 503,
        })(result);
    },
    refusalLogged: false,
    mintBudgetMs: 30_000,
    security: false,
  },
  {
    name: 'session-sync user erase',
    variable: 'session sync user erase sender',
    url: `${URLS.SESSION_SYNC_WORKER_URL}/internal/users/${USER_ID}/erase`,
    legacyHeader: 'x-internal-secret',
    target: { audience: 'session-sync', scope: 'session-sync:internal.call' },
    // Not 202: the handler stops after the erase call, before any database work.
    answer: () => new Response(null, { status: 503 }),
    load: async () => {
      const { handleCliV2Sessions } = await import('@/lib/user/deletion-queue/handlers/cli-v2');
      return () =>
        handleCliV2Sessions({
          request: { id: 'request-1', user_id: USER_ID } as UserDeletionRequest,
          step: { progress_json: {} } as UserDeletionStep,
          context,
        });
    },
    // A refused switch needs attention like a missing secret; no token throws into a retry.
    expectFailure: async (result, failure) => {
      if (failure === 'no_token') await rejects(result);
      else {
        await resolvesTo({ kind: 'needs_attention', errorCode: 'configuration_missing' })(result);
      }
    },
    // The deletion runner's task deadline bounds the step.
    mintBudgetMs: null,
    security: false,
  },
  {
    name: 'notifications dispatch',
    variable: 'NOTIFICATIONS_WORKER_URL',
    url: `${URLS.NOTIFICATIONS_WORKER_URL}/internal/v1/dispatch`,
    legacyHeader: 'x-internal-secret',
    target: NOTIFICATIONS_TARGET,
    answer: () => Response.json({ perRecipient: [] }),
    load: async () => {
      const { dispatchSpendAlertPush } =
        await import('@kilocode/web-shared/lib/notifications-worker-client');
      return () => dispatchSpendAlertPush(spendAlert);
    },
    expectFailure: resolvesTo(false),
    mintBudgetMs: 30_000,
    security: false,
  },
  {
    name: 'notifications glanceable refresh',
    variable: 'NOTIFICATIONS_WORKER_URL',
    url: `${URLS.NOTIFICATIONS_WORKER_URL}/internal/v1/glanceable-refresh`,
    legacyHeader: 'x-internal-secret',
    target: NOTIFICATIONS_TARGET,
    answer: () => new Response(null, { status: 202 }),
    load: async () => {
      const { refreshGlanceableScope } =
        await import('@kilocode/web-shared/lib/notifications-worker-client');
      return () => refreshGlanceableScope({ userId: 'user-1', organizationId: null });
    },
    expectFailure: resolvesTo(undefined),
    mintBudgetMs: 10_000,
    security: false,
  },
];

const SECURITY_EDGE_NAMES: Record<string, true> = {
  'security-sync manual sync': true,
  'security-sync dismiss finding': true,
  'security-auto-analysis manual analysis': true,
  'security-auto-analysis remediation start': true,
  'session-sync user erase': true,
};
export const SECURITY_EDGES = EDGES.filter(edge => SECURITY_EDGE_NAMES[edge.name] === true);
export const PLATFORM_EDGES = EDGES.filter(edge => SECURITY_EDGE_NAMES[edge.name] !== true);

const runtimeNames = [
  'VERCEL_ENV',
  'VERCEL_TARGET_ENV',
  'KILO_STS_WORKLOAD',
  'INTERNAL_API_SECRET',
] as const;
const savedRuntime = Object.fromEntries(runtimeNames.map(name => [name, process.env[name]]));

export function setRuntime(values: Partial<Record<(typeof runtimeNames)[number], string>>): void {
  for (const name of runtimeNames) {
    const value = values[name];
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
}

/** Loads `edge`'s client and returns one call of it. */
export async function load(
  edge: Edge,
  secret = SECRET,
  urls: Partial<typeof URLS> = {}
): Promise<() => Promise<unknown>> {
  jest.resetModules();
  process.env.INTERNAL_API_SECRET = secret;
  jest.doMock('@kilocode/web-shared/lib/config.server', () => ({
    ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
    ...URLS,
    ...urls,
  }));
  jest.doMock('@/lib/web-config.server', () => ({
    SESSION_SYNC_WORKER_URL: urls.SESSION_SYNC_WORKER_URL ?? URLS.SESSION_SYNC_WORKER_URL,
  }));
  const call = await edge.load();
  jest.dontMock('@kilocode/web-shared/lib/config.server');
  jest.dontMock('@/lib/web-config.server');
  return call;
}

function issued(request: MintRequest): MintResult {
  return {
    status: 'ok',
    tokens: request.tokens.map(({ audience, scope }) => ({
      status: 'issued',
      audience,
      scope,
      token: `token:${scope}`,
      jti: crypto.randomUUID(),
      expiresAt: Math.floor(Date.now() / 1000) + 300,
    })),
  };
}

export type SenderSpies = {
  mockFetch: jest.SpiedFunction<typeof fetch>;
  consoleError: jest.SpyInstance;
};

export function registerSenderLifecycle({
  mockMint,
  mockAssertion,
  assignSpies,
}: {
  mockMint: {
    mockReset: () => unknown;
    mockImplementation: (implementation: (request: MintRequest) => Promise<MintResult>) => unknown;
  };
  mockAssertion: { mockClear: () => unknown };
  assignSpies: (spies: SenderSpies) => void;
}): void {
  beforeEach(() => {
    mockMint.mockReset();
    mockAssertion.mockClear();
    mockMint.mockImplementation(async request => issued(request));
    globalThis.__kilocodeServerSecretRead = undefined;
    setRuntime(PRODUCTION);
    const mockFetch = jest
      .spyOn(globalThis, 'fetch')
      .mockRejectedValue(new Error('Unexpected fetch'));
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => {});
    jest.spyOn(console, 'warn').mockImplementation(() => {});
    assignSpies({ mockFetch, consoleError });
  });

  afterEach(() => {
    jest.useRealTimers();
    setRuntime(savedRuntime);
    jest.restoreAllMocks();
  });
}
