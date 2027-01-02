import { beforeEach, describe, expect, it, vi } from 'vitest';
import type * as SecretsModule from '../secrets.js';
import type * as SharedStreamTicket from '../shared/stream-ticket.js';

const mocks = vi.hoisted(() => ({
  assertWorkspaceEntitled: vi.fn(),
  requireRunning: vi.fn(),
  getSandboxControlStub: vi.fn(),
  readCloudAgentStreamTicketSecret: vi.fn(),
}));

vi.mock('./admission.js', () => ({ assertWorkspaceEntitled: mocks.assertWorkspaceEntitled }));
vi.mock('./workspaces.js', () => ({ requireRunning: mocks.requireRunning }));
vi.mock('../sandbox-control/stub.js', () => ({
  getSandboxControlStub: mocks.getSandboxControlStub,
}));
vi.mock('../secrets.js', async importOriginal => {
  const actual = await importOriginal<typeof SecretsModule>();
  mocks.readCloudAgentStreamTicketSecret.mockImplementation(
    (...args: Parameters<typeof actual.readCloudAgentStreamTicketSecret>) =>
      actual.readCloudAgentStreamTicketSecret(...args)
  );
  return {
    ...actual,
    readCloudAgentStreamTicketSecret: mocks.readCloudAgentStreamTicketSecret,
  };
});

import { validatePreviewEntryTicket } from '../auth.js';
import type { Env } from '../types.js';
import type { V1Auth } from './auth.js';
import { V1Failure } from './errors.js';
import { createPreview } from './previews.js';
import type { SandboxHandle } from './workspaces.js';

const USER_ID = 'user-1';
const WORKTREE_ID = 'worktree_22222222-2222-4222-8222-222222222222';
const PORT = 5173;
const ALLOCATION_GENERATION = 'alloc-gen-1';
const DEDICATED_SECRET = 'dedicated-stream-ticket-secret';
const NEXTAUTH_SECRET = 'legacy-nextauth-secret';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeAuth(): V1Auth {
  return {
    principal: { userId: USER_ID, orgId: null },
    scope: 'sandboxes:write',
    token: 'internal-token',
    revalidate: async () => true,
    credential: 'pat',
    previewCredential: {
      kind: 'pat',
      patId: 'pat-1',
      exp: Math.floor(Date.now() / 1000) + 3600,
    },
  } as unknown as V1Auth;
}

function makeHandle(): SandboxHandle {
  return {
    sandboxId: 'ses_sandbox123',
    row: {
      userId: USER_ID,
      worktreeId: WORKTREE_ID,
    },
    runtime: null,
  } as unknown as SandboxHandle;
}

function makeEnv(secrets: {
  ENVIRONMENT?: string;
  STS?: { getBundle: ReturnType<typeof vi.fn> };
  STS_BROKER_CALLER_HMAC_KEY?: string;
  CLOUD_AGENT_STREAM_TICKET_SECRET?: string;
  NEXTAUTH_SECRET?: string;
}): Env {
  return {
    WORKER_URL: 'https://agent.kilo.test',
    PREVIEW_HOST_SUFFIX: 'preview.test',
    ...secrets,
  } as unknown as Env;
}

describe('createPreview', () => {
  beforeEach(() => {
    mocks.assertWorkspaceEntitled.mockReset();
    mocks.assertWorkspaceEntitled.mockResolvedValue(undefined);
    mocks.requireRunning.mockReset();
    mocks.getSandboxControlStub.mockReset();
    mocks.getSandboxControlStub.mockReturnValue({
      previewTarget: vi.fn(async () => ({
        status: 'ok' as const,
        allocationGeneration: ALLOCATION_GENERATION,
        coordinates: { provider: 'cloudflare-containers' as const },
      })),
    });
    mocks.readCloudAgentStreamTicketSecret.mockClear();
  });

  it('starts entitlement, target lookup, and ticket secret read concurrently', async () => {
    const entitlement = deferred<void>();
    const targetLookup = deferred<{
      status: 'ok';
      allocationGeneration: string;
      coordinates: { provider: 'cloudflare-containers' };
    }>();
    const secret = deferred<string | null>();
    mocks.assertWorkspaceEntitled.mockReturnValueOnce(entitlement.promise);
    const previewTarget = vi.fn(() => targetLookup.promise);
    mocks.getSandboxControlStub.mockReturnValue({ previewTarget });
    mocks.readCloudAgentStreamTicketSecret.mockImplementationOnce(() => secret.promise);

    const pending = createPreview(
      makeEnv({ CLOUD_AGENT_STREAM_TICKET_SECRET: DEDICATED_SECRET }),
      makeAuth(),
      makeHandle(),
      { port: PORT }
    );

    expect(mocks.assertWorkspaceEntitled).toHaveBeenCalledTimes(1);
    expect(previewTarget).toHaveBeenCalledTimes(1);
    expect(mocks.readCloudAgentStreamTicketSecret).toHaveBeenCalledTimes(1);

    targetLookup.resolve({
      status: 'ok',
      allocationGeneration: ALLOCATION_GENERATION,
      coordinates: { provider: 'cloudflare-containers' },
    });
    secret.resolve(DEDICATED_SECRET);
    entitlement.resolve();

    const link = await pending;
    const ticket = new URL(link.url).searchParams.get('ticket');
    expect(validatePreviewEntryTicket(ticket, [DEDICATED_SECRET])).toMatchObject({
      success: true,
      claims: { allocationGeneration: ALLOCATION_GENERATION, port: PORT },
    });
  });

  it('keeps the entitlement refusal when a concurrent target lookup also rejects', async () => {
    const entitlementError = new V1Failure(403, 'not_entitled', 'Workspace is not entitled');
    const entitlement = deferred<void>();
    const targetLookup = deferred<never>();
    const secret = deferred<string | null>();
    mocks.assertWorkspaceEntitled.mockReturnValueOnce(entitlement.promise);
    mocks.getSandboxControlStub.mockReturnValue({
      previewTarget: vi.fn(() => targetLookup.promise),
    });
    mocks.readCloudAgentStreamTicketSecret.mockImplementationOnce(() => secret.promise);

    const pending = createPreview(
      makeEnv({ CLOUD_AGENT_STREAM_TICKET_SECRET: DEDICATED_SECRET }),
      makeAuth(),
      makeHandle(),
      { port: PORT }
    );

    targetLookup.reject(new Error('target lookup failed'));
    entitlement.reject(entitlementError);
    secret.resolve(DEDICATED_SECRET);

    await expect(pending).rejects.toBe(entitlementError);
  });

  it('signs with CLOUD_AGENT_STREAM_TICKET_SECRET when both secrets are present', async () => {
    const env = makeEnv({
      CLOUD_AGENT_STREAM_TICKET_SECRET: DEDICATED_SECRET,
      NEXTAUTH_SECRET,
    });

    const link = await createPreview(env, makeAuth(), makeHandle(), { port: PORT });
    const ticket = new URL(link.url).searchParams.get('ticket');

    expect(validatePreviewEntryTicket(ticket, [DEDICATED_SECRET])).toMatchObject({
      success: true,
      claims: {
        userId: USER_ID,
        worktreeId: WORKTREE_ID,
        port: PORT,
        allocationGeneration: ALLOCATION_GENERATION,
      },
    });
    expect(validatePreviewEntryTicket(ticket, [NEXTAUTH_SECRET])).toEqual({
      success: false,
      error: 'Invalid ticket signature',
    });
  });

  it.each([
    ['absent', { NEXTAUTH_SECRET }],
    ['empty', { CLOUD_AGENT_STREAM_TICKET_SECRET: '', NEXTAUTH_SECRET }],
    ['whitespace-only', { CLOUD_AGENT_STREAM_TICKET_SECRET: '   \t ', NEXTAUTH_SECRET }],
  ])(
    'falls back to NEXTAUTH_SECRET when CLOUD_AGENT_STREAM_TICKET_SECRET is %s',
    async (_label, secrets) => {
      const env = makeEnv(secrets);

      const link = await createPreview(env, makeAuth(), makeHandle(), { port: PORT });
      const ticket = new URL(link.url).searchParams.get('ticket');

      expect(validatePreviewEntryTicket(ticket, [NEXTAUTH_SECRET])).toMatchObject({
        success: true,
        claims: {
          userId: USER_ID,
          worktreeId: WORKTREE_ID,
          port: PORT,
          allocationGeneration: ALLOCATION_GENERATION,
        },
      });
    }
  );

  it.each([
    ['absent', {}],
    ['empty', { CLOUD_AGENT_STREAM_TICKET_SECRET: '', NEXTAUTH_SECRET: '' }],
    ['whitespace-only', { CLOUD_AGENT_STREAM_TICKET_SECRET: '   ', NEXTAUTH_SECRET: ' \t ' }],
  ])(
    'throws V1Failure(503, preview_unavailable) when both secrets are %s',
    async (_label, secrets) => {
      const env = makeEnv(secrets);

      const error = await createPreview(env, makeAuth(), makeHandle(), { port: PORT }).catch(
        err => err
      );

      expect(error).toBeInstanceOf(V1Failure);
      expect(error).toMatchObject({
        status: 503,
        code: 'preview_unavailable',
      });
    }
  );

  it('validates the ticket claims through the shared stream ticket payload schema', async () => {
    vi.resetModules();
    vi.doMock('../shared/stream-ticket.js', async importOriginal => {
      const actual = await importOriginal<typeof SharedStreamTicket>();
      const streamTicketPayloadSchema = {
        parse: () => {
          throw new Error('sentinel schema parse');
        },
      } as unknown as typeof actual.streamTicketPayloadSchema;
      return { ...actual, streamTicketPayloadSchema };
    });
    try {
      const freshPreviews = await import('./previews.js');
      await expect(
        freshPreviews.createPreview(
          makeEnv({ CLOUD_AGENT_STREAM_TICKET_SECRET: DEDICATED_SECRET }),
          makeAuth(),
          makeHandle(),
          { port: PORT }
        )
      ).rejects.toThrow('sentinel schema parse');
    } finally {
      vi.doUnmock('../shared/stream-ticket.js');
      vi.resetModules();
    }
  });

  it('fails closed in production when STS serves NEXTAUTH_SECRET without CLOUD_AGENT_STREAM_TICKET_SECRET', async () => {
    const getBundle = vi.fn(async () => ({
      status: 'ok' as const,
      workload: 'cloud-agent-next',
      environment: 'production' as const,
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-12-23T00:00:00.000Z',
      secrets: { NEXTAUTH_SECRET: { value: NEXTAUTH_SECRET, version: 1 } },
      missing: ['CLOUD_AGENT_STREAM_TICKET_SECRET'],
    }));
    const env = makeEnv({
      ENVIRONMENT: 'production',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    });

    const error = await createPreview(env, makeAuth(), makeHandle(), { port: PORT }).catch(
      err => err
    );

    expect(error).toBeInstanceOf(V1Failure);
    expect(error).toMatchObject({
      status: 503,
      code: 'preview_unavailable',
    });
    expect(getBundle).toHaveBeenCalled();
  });
});
