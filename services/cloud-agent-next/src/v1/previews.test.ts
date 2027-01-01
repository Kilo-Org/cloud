import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  assertWorkspaceEntitled: vi.fn(),
  requireRunning: vi.fn(),
  getSandboxControlStub: vi.fn(),
}));

vi.mock('./admission.js', () => ({ assertWorkspaceEntitled: mocks.assertWorkspaceEntitled }));
vi.mock('./workspaces.js', () => ({ requireRunning: mocks.requireRunning }));
vi.mock('../sandbox-control/stub.js', () => ({
  getSandboxControlStub: mocks.getSandboxControlStub,
}));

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
  let reject!: (reason?: unknown) => void;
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

  it('starts entitlement, preview target, and ticket signing lookup before awaiting any result', async () => {
    const entitlement = deferred<void>();
    const target = deferred<{
      status: 'ok';
      allocationGeneration: string;
      coordinates: { provider: 'cloudflare-containers' };
    }>();
    const bundle = deferred<{
      status: 'ok';
      workload: 'cloud-agent-next';
      environment: 'production';
      etag: string;
      stale: boolean;
      fetchedAt: string;
      secrets: Record<string, { value: string; version: number }>;
      missing: string[];
    }>();
    mocks.assertWorkspaceEntitled.mockReturnValue(entitlement.promise);
    const previewTarget = vi.fn(() => target.promise);
    mocks.getSandboxControlStub.mockReturnValue({ previewTarget });
    const getBundle = vi.fn(() => bundle.promise);
    const env = makeEnv({
      ENVIRONMENT: 'production',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    });

    const pending = createPreview(env, makeAuth(), makeHandle(), { port: PORT });
    await vi.waitFor(() => expect(getBundle).toHaveBeenCalledTimes(1));

    expect(mocks.assertWorkspaceEntitled).toHaveBeenCalledTimes(1);
    expect(previewTarget).toHaveBeenCalledTimes(1);

    entitlement.resolve(undefined);
    target.resolve({
      status: 'ok',
      allocationGeneration: ALLOCATION_GENERATION,
      coordinates: { provider: 'cloudflare-containers' },
    });
    bundle.resolve({
      status: 'ok',
      workload: 'cloud-agent-next',
      environment: 'production',
      etag: '"0123456789abcdef"',
      stale: false,
      fetchedAt: '2026-12-23T00:00:00.000Z',
      secrets: {
        CLOUD_AGENT_STREAM_TICKET_SECRET: { value: DEDICATED_SECRET, version: 1 },
      },
      missing: [],
    });

    const link = await pending;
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
  });

  it('reports the entitlement failure before faster target and signing failures', async () => {
    const entitlementError = new V1Failure(403, 'forbidden', 'not entitled');
    const targetError = new Error('target lookup failed');
    const signingError = new Error('ticket signing lookup failed');
    mocks.assertWorkspaceEntitled.mockRejectedValue(entitlementError);
    const previewTarget = vi.fn(async () => {
      throw targetError;
    });
    mocks.getSandboxControlStub.mockReturnValue({ previewTarget });
    const getBundle = vi.fn(async () => {
      throw signingError;
    });
    const env = makeEnv({
      ENVIRONMENT: 'production',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    });

    await expect(createPreview(env, makeAuth(), makeHandle(), { port: PORT })).rejects.toBe(
      entitlementError
    );
    expect(previewTarget).toHaveBeenCalledTimes(1);
    await vi.waitFor(() => expect(getBundle).toHaveBeenCalledTimes(1));
  });

  it('reports target failure before a rejected ticket signing lookup', async () => {
    const target = deferred<{
      status: 'not_running';
      coordinates: { provider: 'cloudflare-containers' };
    }>();
    mocks.getSandboxControlStub.mockReturnValue({
      previewTarget: vi.fn(() => target.promise),
    });
    const getBundle = vi.fn(async () => {
      throw new Error('ticket signing lookup failed');
    });
    const env = makeEnv({
      ENVIRONMENT: 'production',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    });

    const pending = createPreview(env, makeAuth(), makeHandle(), { port: PORT });
    await vi.waitFor(() => expect(getBundle).toHaveBeenCalledTimes(1));
    target.resolve({ status: 'not_running', coordinates: { provider: 'cloudflare-containers' } });

    await expect(pending).rejects.toMatchObject({
      status: 409,
      code: 'sandbox_not_running',
    });
  });

  it('returns an early failure without waiting for remaining reads to settle', async () => {
    const entitlement = deferred<void>();
    const target = deferred<unknown>();
    const bundle = deferred<unknown>();
    mocks.assertWorkspaceEntitled.mockReturnValue(entitlement.promise);
    mocks.getSandboxControlStub.mockReturnValue({
      previewTarget: vi.fn(() => target.promise),
    });
    const getBundle = vi.fn(() => bundle.promise);
    const env = makeEnv({
      ENVIRONMENT: 'production',
      STS: { getBundle },
      STS_BROKER_CALLER_HMAC_KEY: 'synthetic-cloud-agent-next-test-broker-key',
    });

    const pending = createPreview(env, makeAuth(), makeHandle(), { port: PORT });
    await vi.waitFor(() => expect(getBundle).toHaveBeenCalledTimes(1));
    const entitlementError = new V1Failure(403, 'forbidden', 'not entitled');
    entitlement.reject(entitlementError);

    await expect(pending).rejects.toBe(entitlementError);

    target.reject(new Error('late target failure'));
    bundle.reject(new Error('late signing failure'));
    await new Promise(resolve => setTimeout(resolve, 0));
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
