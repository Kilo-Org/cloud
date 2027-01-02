import { randomUUID } from 'node:crypto';
import jwt from 'jsonwebtoken';
import { vi } from 'vitest';
import { createDrizzleClient } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  kilocode_users,
  organization_memberships,
  organizations,
} from '@kilocode/db/schema';
import { eq, inArray } from 'drizzle-orm';
import type { Env } from '../../src/types.js';

export type RecordedRequest = { url: string; headers: Record<string, string> };

export function createKiloFacadePayerFixture(options: {
  callerPrefix: string;
  userName: string;
  organizationName: string;
}) {
  const connectionString = process.env.POSTGRES_URL;
  if (!connectionString) throw new Error('Set POSTGRES_URL to the isolated local test database');
  const client = createDrizzleClient({ connectionString, ssl: false });

  const callerId = `${options.callerPrefix}${randomUUID()}`;
  const organizationId = randomUUID();
  const organizationKiloSessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`;
  const organizationCloudAgentSessionId = `workspace_${randomUUID()}`;
  const personalKiloSessionId = `ses_${randomUUID().replace(/-/g, '').slice(0, 26)}`;
  const personalCloudAgentSessionId = `workspace_${randomUUID()}`;

  const authToken = jwt.sign({ sub: callerId }, randomUUID());

  const originalFetch = globalThis.fetch;
  let recorded: RecordedRequest[] = [];
  let balanceAnswer: { balance: number; isDepleted: boolean } = {
    balance: 12,
    isDepleted: false,
  };

  function sessionMetadata(cloudAgentSessionId: string, sessionOrganizationId: string | null) {
    return {
      metadataSchemaVersion: 2,
      identity: {
        sessionId: cloudAgentSessionId,
        userId: callerId,
        ...(sessionOrganizationId === null ? {} : { orgId: sessionOrganizationId }),
      },
      auth: {},
      agent: { model: 'kilo/anthropic/claude-sonnet-4' },
      lifecycle: { version: 1, timestamp: 1 },
    };
  }

  function envStub(sessionStubFor: (sessionId: string) => unknown): Env {
    return {
      HYPERDRIVE: { connectionString },
      SANDBOX_SESSION: {
        idFromName: (name: string) => name,
        get: (name: string) => sessionStubFor(name.split(':').pop() ?? ''),
      },
      SESSION_INGEST: {
        resolveCloudAgentRootSessionForKiloSession: vi.fn(),
        getCloudAgentRootSessionSnapshot: vi.fn(),
        listCloudAgentRootSessions: vi.fn(),
        getCloudAgentRootSessionMessages: vi.fn(),
      },
      KILOCODE_BACKEND_BASE_URL: 'https://backend.test',
    } as unknown as Env;
  }

  function resolveRoot({ kiloSessionId }: { kiloSessionId: string }) {
    if (kiloSessionId === organizationKiloSessionId) {
      return Promise.resolve({ cloudAgentSessionId: organizationCloudAgentSessionId });
    }
    if (kiloSessionId === personalKiloSessionId) {
      return Promise.resolve({ cloudAgentSessionId: personalCloudAgentSessionId });
    }
    return Promise.resolve(null);
  }

  function balanceRequests(): RecordedRequest[] {
    return recorded.filter(entry => new URL(entry.url).pathname.endsWith('/balance'));
  }

  function catalogueRequests(): RecordedRequest[] {
    return recorded.filter(entry => new URL(entry.url).pathname.endsWith('/models/validate'));
  }

  async function installFetchAndSeed(): Promise<void> {
    await client.db.insert(kilocode_users).values({
      id: callerId,
      google_user_email: `${randomUUID()}@example.test`,
      google_user_name: options.userName,
      google_user_image_url: '',
      stripe_customer_id: '',
    });
    await client.db.insert(organizations).values({
      id: organizationId,
      name: options.organizationName,
      created_by_kilo_user_id: callerId,
    });
    await client.db.insert(organization_memberships).values({
      organization_id: organizationId,
      kilo_user_id: callerId,
      role: 'owner',
    });
    await client.db.insert(cli_sessions_v2).values([
      {
        session_id: organizationKiloSessionId,
        kilo_user_id: callerId,
        cloud_agent_session_id: organizationCloudAgentSessionId,
        cloud_agent_session_scope_id: organizationCloudAgentSessionId,
        organization_id: organizationId,
      },
      {
        session_id: personalKiloSessionId,
        kilo_user_id: callerId,
        cloud_agent_session_id: personalCloudAgentSessionId,
        cloud_agent_session_scope_id: personalCloudAgentSessionId,
        organization_id: null,
      },
    ]);

    globalThis.fetch = async (input: RequestInfo | URL, init?: RequestInit) => {
      const request = new Request(input, init);
      recorded.push({
        url: request.url,
        headers: Object.fromEntries(request.headers.entries()),
      });
      const pathname = new URL(request.url).pathname;
      if (pathname.endsWith('/models/validate')) {
        return Response.json({ valid: true });
      }
      if (pathname.endsWith('/balance')) {
        return Response.json(balanceAnswer);
      }
      throw new Error(`Unexpected outbound request ${request.method} ${request.url}`);
    };
  }

  function resetRecording(): void {
    recorded = [];
    balanceAnswer = { balance: 12, isDepleted: false };
  }

  async function teardown(): Promise<void> {
    globalThis.fetch = originalFetch;
    await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, callerId));
    await client.db
      .delete(organization_memberships)
      .where(eq(organization_memberships.kilo_user_id, callerId));
    await client.db.delete(organizations).where(inArray(organizations.id, [organizationId]));
    await client.db.delete(kilocode_users).where(eq(kilocode_users.id, callerId));
    await client.pool.end();
  }

  return {
    connectionString,
    client,
    callerId,
    organizationId,
    organizationKiloSessionId,
    organizationCloudAgentSessionId,
    personalKiloSessionId,
    personalCloudAgentSessionId,
    authToken,
    sessionMetadata,
    envStub,
    resolveRoot,
    balanceRequests,
    catalogueRequests,
    installFetchAndSeed,
    resetRecording,
    teardown,
    get recorded() {
      return recorded;
    },
    get balanceAnswer() {
      return balanceAnswer;
    },
    set balanceAnswer(value: { balance: number; isDepleted: boolean }) {
      balanceAnswer = value;
    },
  };
}
