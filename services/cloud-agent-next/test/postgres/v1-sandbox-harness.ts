import { randomUUID } from 'node:crypto';
import { vi } from 'vitest';
import { eq } from 'drizzle-orm';
import { Hono } from 'hono';
import { createDrizzleClient } from '@kilocode/db/client';
import { kilocode_users, organizations } from '@kilocode/db/schema';
import type { WorkspaceSpecRecord } from '../../src/control-plane/sandbox/workspace-spec.js';
import type { HonoContext } from '../../src/hono-context.js';
import type { Env } from '../../src/types.js';
import { registerV1Routes } from '../../src/v1/routes.js';
import type { V1WorkspaceControl, V1WorkspaceSummary } from '../../src/v1/workspace-peer.js';

export function requireLocalPostgresUrl(): string {
  const connectionString = process.env.POSTGRES_URL;
  if (
    !connectionString ||
    !['localhost', '127.0.0.1', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Sandbox admission tests require a migrated local test database');
  }
  return connectionString;
}

export function createV1DatabaseFixture() {
  const connectionString = requireLocalPostgresUrl();
  const client = createDrizzleClient({ connectionString, ssl: false });
  const userId = `oauth/test-${randomUUID()}`;
  const orgId = randomUUID();

  async function seed(): Promise<void> {
    await client.db.insert(kilocode_users).values({
      id: userId,
      google_user_email: `${randomUUID()}@example.test`,
      google_user_name: 'Sandbox fixture',
      google_user_image_url: '',
      stripe_customer_id: '',
    });
    await client.db.insert(organizations).values({ id: orgId, name: 'Test tenant' });
  }

  async function teardown(options: {
    clearRows: () => Promise<void>;
    extraCleanup?: () => Promise<void>;
  }): Promise<void> {
    await options.clearRows();
    await options.extraCleanup?.();
    await client.db.delete(organizations).where(eq(organizations.id, orgId));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, userId));
    await client.pool.end();
  }

  return { connectionString, client, userId, orgId, seed, teardown };
}

export function createV1WorkspaceStubs(options: {
  adopted: {
    desiredState: WorkspaceSpecRecord['desiredState'];
    status: V1WorkspaceSummary['status'];
  };
  prepareMarksReady: boolean;
}) {
  const summaries = new Map<string, V1WorkspaceSummary>();
  const readSummary = vi.fn(
    async (sandboxId: string): Promise<V1WorkspaceSummary> =>
      summaries.get(sandboxId) ?? { workspace: null, status: 'unknown' as const }
  );
  const adopt = vi.fn(
    async (sandboxId: string, input: Pick<WorkspaceSpecRecord, 'workspaceId' | 'spec'>) => {
      const workspace = {
        ...input,
        contract: 'sandbox_v1',
        origin: 'sandbox-v1',
        desiredState: options.adopted.desiredState,
        specRevision: 1,
        lastError: null,
      } as WorkspaceSpecRecord;
      summaries.set(sandboxId, { workspace, status: options.adopted.status });
      return { specRevision: workspace.specRevision, spec: workspace.spec };
    }
  );
  const prepare = vi.fn(
    async (
      sandboxId: string,
      _input?: Parameters<V1WorkspaceControl['prepareV1WorkspaceSandbox']>[0]
    ): Promise<{ error?: { code: string; message: string; retryable: boolean } }> => {
      const workspace = summaries.get(sandboxId)?.workspace;
      if (workspace === undefined || workspace === null) throw new Error('Workspace missing');
      if (options.prepareMarksReady) {
        workspace.desiredState = 'ready';
        summaries.set(sandboxId, { workspace, status: 'active' });
      }
      return {};
    }
  );

  return { summaries, readSummary, adopt, prepare };
}

export function createV1BranchFetchMock(options: {
  allowedHosts: readonly string[];
  defaultBranch: string;
}) {
  const originalFetch = globalThis.fetch;
  let answer: { status: number; branch?: string } = { status: 200, branch: options.defaultBranch };
  let urls: string[] = [];

  function install(): void {
    globalThis.fetch = async (input: RequestInfo | URL) => {
      const url = new URL(
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
      );
      if (!options.allowedHosts.includes(url.hostname)) {
        throw new Error(`Unexpected outbound request ${url.toString()}`);
      }
      urls.push(url.toString());
      return answer.status === 200
        ? Response.json({ default_branch: answer.branch ?? options.defaultBranch })
        : new Response('unavailable', { status: answer.status });
    };
  }

  function reset(): void {
    answer = { status: 200, branch: options.defaultBranch };
    urls = [];
  }

  return {
    install,
    reset,
    restore: () => {
      globalThis.fetch = originalFetch;
    },
    get answer() {
      return answer;
    },
    set answer(value: { status: number; branch?: string }) {
      answer = value;
    },
    get urls() {
      return urls;
    },
  };
}

export function createV1Http(env: Env) {
  const app = new Hono<HonoContext>();
  registerV1Routes(app);
  const ctx = { waitUntil() {}, passThroughOnException() {}, props: {} };
  return function http(
    method: string,
    path: string,
    body?: unknown,
    key?: string,
    options?: HeadersInit
  ) {
    const headers = new Headers({ 'content-type': 'application/json' });
    new Headers(options).forEach((value, name) => headers.set(name, value));
    if (key !== undefined) headers.set('idempotency-key', key);
    return app.request(
      `https://example.test${path}`,
      { method, headers, body: typeof body === 'string' ? body : JSON.stringify(body) },
      env,
      ctx
    );
  };
}
