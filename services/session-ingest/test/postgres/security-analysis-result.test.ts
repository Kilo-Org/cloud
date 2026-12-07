import { createDrizzleClient, type DrizzleClient } from '@kilocode/db/client';
import {
  cli_sessions_v2,
  kilocode_users,
  organization_memberships,
  organizations,
  security_analysis_queue,
  security_findings,
} from '@kilocode/db/schema';
import {
  STS_ISSUERS,
  STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
} from '@kilocode/sts-contracts';
import { eq } from 'drizzle-orm';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { securityAnalysisResultApi } from '../../src/routes/security-analysis-result';
import { serviceClaims, signToken, testSigner } from '../../src/sts-token.test-fixture';

const readResult = vi.hoisted(() => vi.fn(async () => ({ kind: 'value', text: 'Fixture result' })));
vi.mock('../../src/dos/SessionIngestDO', () => ({
  getSessionIngestDO: () => ({ readLatestAssistantResult: readResult }),
}));

const actor = `result-fixture-${crypto.randomUUID()}`;
const organizationId = crypto.randomUUID();
type FixtureTarget = {
  findingId: string;
  claim: string;
  cloudAgentSessionId: string;
  kiloSessionId: string;
};

function target(): FixtureTarget {
  return {
    findingId: crypto.randomUUID(),
    claim: crypto.randomUUID(),
    cloudAgentSessionId: `agent_${crypto.randomUUID()}`,
    kiloSessionId: `ses_${crypto.randomUUID().replaceAll('-', '').slice(0, 26)}`,
  };
}
const personal = target();
const organization = target();
const beforeActivation = target();
const issuer = STS_ISSUERS.production;
let client: DrizzleClient | undefined;
let connectionString: string;
let bearer: string;

async function seed(fixture: FixtureTarget, org: string | null, resultReadAuth?: 'sts') {
  if (!client) throw new Error('Fixture database not ready');
  const owner = { owned_by_organization_id: org, owned_by_user_id: org ? null : actor };
  await client.db.insert(security_findings).values({
    ...owner,
    id: fixture.findingId,
    repo_full_name: 'fixtures/project',
    source: 'dependabot',
    source_id: fixture.findingId,
    severity: 'high',
    package_name: 'test-dependency',
    package_ecosystem: 'npm',
    title: 'Synthetic analysis',
    analysis_status: 'running',
    session_id: fixture.cloudAgentSessionId,
    cli_session_id: fixture.kiloSessionId,
    analysis: { triggeredByUserId: actor, analyzedAt: new Date().toISOString(), resultReadAuth },
  });
  await client.db.insert(security_analysis_queue).values({
    ...owner,
    finding_id: fixture.findingId,
    queue_status: 'running',
    severity_rank: 1,
    claim_token: fixture.claim,
    queued_at: new Date().toISOString(),
  });
  await client.db.insert(cli_sessions_v2).values({
    organization_id: org,
    kilo_user_id: actor,
    session_id: fixture.kiloSessionId,
    cloud_agent_session_id: fixture.cloudAgentSessionId,
  });
}

beforeAll(async () => {
  connectionString = process.env.POSTGRES_URL ?? '';
  if (
    !connectionString ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(new URL(connectionString).hostname)
  ) {
    throw new Error('Set POSTGRES_URL to a migrated loopback test database');
  }
  client = createDrizzleClient({ connectionString, ssl: false });
  await client.db.insert(kilocode_users).values({
    id: actor,
    google_user_email: `${actor}@example.invalid`,
    google_user_name: 'Fixture actor',
    google_user_image_url: '',
    stripe_customer_id: `cus_${actor}`,
  });
  await client.db
    .insert(organizations)
    .values({ id: organizationId, name: 'Fixture organization' });
  await client.db.insert(organization_memberships).values({
    organization_id: organizationId,
    kilo_user_id: actor,
    role: 'member',
  });
  await seed(personal, null, 'sts');
  await seed(organization, organizationId, 'sts');
  await seed(beforeActivation, null);
  const signer = await testSigner();
  bearer = await signToken(
    signer,
    serviceClaims({
      issuer,
      workload: 'security-auto-analysis',
      ...STS_SESSION_INGEST_SECURITY_ANALYSIS_RESULT_READ,
    })
  );
  vi.stubGlobal('fetch', (input: RequestInfo | URL) => {
    const url = input instanceof Request ? input.url : String(input);
    if (url !== `${issuer}/.well-known/jwks.json`)
      throw new Error('Unexpected fixture network request');
    return Promise.resolve(Response.json(signer.jwks));
  });
});

afterAll(async () => {
  vi.unstubAllGlobals();
  if (!client) return;
  await client.db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.kilo_user_id, actor));
  await client.db.delete(organizations).where(eq(organizations.id, organizationId));
  await client.db.delete(kilocode_users).where(eq(kilocode_users.id, actor));
  await client.pool.end();
});

function request(fixture: FixtureTarget) {
  return securityAnalysisResultApi.request(
    '/internal/security-analysis/result',
    {
      method: 'POST',
      headers: { Authorization: `Bearer ${bearer}`, 'Content-Type': 'application/json' },
      body: JSON.stringify(fixture),
    },
    { STS_ENVIRONMENT: 'production', HYPERDRIVE: { connectionString } }
  );
}

it('does not open a transcript for an attempt created before scoped reads were enabled', async () => {
  readResult.mockClear();
  expect((await request(beforeActivation)).status).toBe(404);
  expect(readResult).not.toHaveBeenCalled();
});

it('rechecks a personal actor immediately after they are blocked', async () => {
  if (!client) throw new Error('Fixture database not ready');
  expect((await request(personal)).status).toBe(200);
  readResult.mockClear();
  await client.db
    .update(kilocode_users)
    .set({ blocked_reason: 'fixture' })
    .where(eq(kilocode_users.id, actor));
  try {
    expect((await request(personal)).status).toBe(404);
    expect(readResult).not.toHaveBeenCalled();
  } finally {
    await client.db
      .update(kilocode_users)
      .set({ blocked_reason: null })
      .where(eq(kilocode_users.id, actor));
  }
});

it('rechecks the exact database session pair and organization access on each read', async () => {
  if (!client) throw new Error('Fixture database not ready');
  expect((await request(organization)).status).toBe(200);
  readResult.mockClear();
  await client.db
    .update(cli_sessions_v2)
    .set({ cloud_agent_session_id: `agent_${crypto.randomUUID()}` })
    .where(eq(cli_sessions_v2.session_id, organization.kiloSessionId));
  expect((await request(organization)).status).toBe(404);
  await client.db
    .update(cli_sessions_v2)
    .set({ cloud_agent_session_id: organization.cloudAgentSessionId })
    .where(eq(cli_sessions_v2.session_id, organization.kiloSessionId));
  expect((await request(organization)).status).toBe(200);
  readResult.mockClear();
  await client.db
    .delete(organization_memberships)
    .where(eq(organization_memberships.organization_id, organizationId));
  expect((await request(organization)).status).toBe(404);
  expect(readResult).not.toHaveBeenCalled();
});
