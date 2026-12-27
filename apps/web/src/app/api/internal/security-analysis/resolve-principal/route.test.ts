import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { eq, inArray } from 'drizzle-orm';
import {
  agent_configs,
  github_app_installations,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_integrations,
  security_analysis_queue,
  security_findings,
  work_grant_root_retirements,
} from '@kilocode/db/schema';
import { JWKS_PATH, LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import type * as StsContracts from '@kilocode/sts-contracts';
import { UTS_WORK_GRANT_LINK_PATH, UTS_WORK_GRANT_LINK_SCOPE } from '@kilocode/uts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import type { verifyGitHubInstallationRepository as VerifyRepository } from '@/lib/integrations/platforms/github/adapter';
import type * as InternalApiAuth from '@/lib/internal-api-auth';
import type { WebStsDeployment } from '@/lib/internal-api-auth';
import type { POST as PrincipalPost } from './route';
import type { POST as LinkPost } from '../../work-grants/validate-link/route';

jest.mock('@/lib/integrations/platforms/github/adapter', () => ({
  verifyGitHubInstallationRepository: jest.fn(),
}));

let verifyRepository: jest.MockedFunction<typeof VerifyRepository>;
jest.mock('@/lib/internal-api-auth', () => {
  const actual = jest.requireActual<typeof InternalApiAuth>('@/lib/internal-api-auth');
  const deployment: WebStsDeployment = {
    environment: 'development',
    issuer: jest.requireActual<typeof StsContracts>('@kilocode/sts-contracts').LOCAL_STS_ISSUER,
    origin: 'http://localhost:3000',
  };
  return {
    ...actual,
    webStsDeployment: async () => deployment,
    verifyInternalServiceCall: async (
      request: Request,
      grants: Parameters<typeof actual.verifyServiceToken>[2],
      _unavailableBody: Record<string, unknown>
    ) => {
      const auth = await actual.verifyServiceToken(
        request,
        deployment,
        grants,
        actual.internalMetadataUrl(deployment.origin)
      );
      return auth.ok ? { ok: true, deployment } : { ok: false, response: auth.response };
    },
  };
});

const scope = 'web:security-analysis.principal.resolve';
const org = randomUUID();
const otherOrg = randomUUID();
const finding = randomUUID();
const fixedFinding = randomUUID();
const orgIds = [org, otherOrg];
const input = { org, target: `finding:${finding}`, grant_id: randomUUID() };
const configId = randomUUID();
const root = `security-config:${configId}`;
const rootGrantId = randomUUID();
const integrationId = randomUUID();
const installationId = randomUUID();
const providerInstallationId = '4242424111';
const repository = { id: 64431, full_name: 'fixture/repo', name: 'repo', private: true };
const securityLinkState = {
  uts_work_grants: { [root]: rootGrantId },
  uts_work_grant_integrations: { [root]: integrationId },
};
const claimToken = randomUUID();
const attemptTarget = (claim: string) =>
  `${input.target}:${createHash('sha256').update(claim).digest('hex')}`;
const blockedAt = '2024-01-01T00:00:00Z';
let key: CryptoKey;
let olderOwner: string;
let newerOwner: string;
let POST: typeof PrincipalPost;
let validateLink: typeof LinkPost;
let member: string;

async function bearer(workload = 'uts', grantedScope = scope) {
  const now = Math.floor(Date.now() / 1000);
  return `Bearer ${await new SignJWT({
    client_id: workload,
    req: workload,
    env: 'development',
    scope: grantedScope,
  })
    .setProtectedHeader({ alg: 'EdDSA', typ: 'at+jwt', kid: 'principal-route-test' })
    .setIssuer(LOCAL_STS_ISSUER)
    .setSubject(`service:${workload}`)
    .setAudience('web')
    .setJti(randomUUID())
    .setIssuedAt(now)
    .setExpirationTime(now + 300)
    .sign(key)}`;
}

function resolve(body: unknown, headers: Record<string, string>) {
  return POST(
    new Request('http://localhost:3000/api/internal/security-analysis/resolve-principal', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify(body),
    })
  );
}

async function addUser(
  organization_id: string,
  role: 'owner' | 'member',
  created_at: string,
  blocked: { blocked_at?: string; blocked_reason?: string } = {}
) {
  const user = await insertTestUser({ created_at, ...blocked });
  await db
    .insert(organization_memberships)
    .values({ organization_id, kilo_user_id: user.id, role });
  return user.id;
}

const enabledConfig = { auto_analysis_enabled: true };

beforeAll(async () => {
  const pair = await generateKeyPair('EdDSA', { crv: 'Ed25519' });
  key = pair.privateKey;
  const jwks = {
    keys: [{ ...(await exportJWK(pair.publicKey)), kid: 'principal-route-test', alg: 'EdDSA' }],
  };
  jest.spyOn(globalThis, 'fetch').mockImplementation(async resource => {
    const url = resource instanceof Request ? resource.url : String(resource);
    if (url === `${LOCAL_STS_ISSUER}${JWKS_PATH}`) return Response.json(jwks);
    throw new Error('Unexpected network request in principal resolution test');
  });
  // Load the routes after Jest has installed the loopback deployment fixture.
  POST = (await import('./route')).POST;
  validateLink = (await import('../../work-grants/validate-link/route')).POST;

  await db.insert(organizations).values(orgIds.map(id => ({ id, name: 'Principal fixture' })));
  newerOwner = await addUser(org, 'owner', '2023-01-01T00:00:00Z');
  olderOwner = await addUser(org, 'owner', '2022-01-01T00:00:00Z');
  member = await addUser(org, 'member', '2021-01-01T00:00:00Z');
  await addUser(org, 'owner', '2020-01-01T00:00:00Z', { blocked_at: blockedAt });
  await addUser(org, 'owner', '2019-01-01T00:00:00Z', { blocked_reason: 'fixture' });
  await addUser(otherOrg, 'owner', '2018-01-01T00:00:00Z');
  await db.insert(github_app_installations).values({
    id: installationId,
    installation_id: providerInstallationId,
    github_app_type: 'standard',
    lifecycle_state: 'active',
    repositories: [repository],
  });
  await db.insert(platform_integrations).values({
    id: integrationId,
    owned_by_organization_id: org,
    platform: 'github',
    integration_type: 'app',
    integration_status: 'active',
    platform_installation_id: providerInstallationId,
    github_installation_id: installationId,
    github_app_type: 'standard',
    github_connection_role: 'workflow',
  });
  verifyRepository = jest.mocked(
    (await import('@/lib/integrations/platforms/github/adapter')).verifyGitHubInstallationRepository
  );
  verifyRepository.mockImplementation(
    async candidate =>
      candidate.integrationId === integrationId &&
      candidate.installationId === providerInstallationId &&
      candidate.repositoryId === repository.id &&
      candidate.repositoryFullName === repository.full_name
  );
  await db.insert(agent_configs).values(
    orgIds.map(owned_by_organization_id => ({
      ...(owned_by_organization_id === org
        ? { id: configId, runtime_state: securityLinkState }
        : {}),
      owned_by_organization_id,
      agent_type: 'security_scan',
      platform: 'github',
      created_by: olderOwner,
      config: enabledConfig,
    }))
  );
  await db.insert(security_findings).values(
    [finding, fixedFinding].map(id => ({
      id,
      owned_by_organization_id: org,
      platform_integration_id: integrationId,
      repo_full_name: 'fixture/repo',
      source: 'dependabot',
      source_id: id,
      severity: 'low',
      package_name: 'fixture-package',
      package_ecosystem: 'npm',
      title: 'Fixture finding',
      status: id === finding ? 'open' : 'fixed',
    }))
  );
  await db.insert(security_analysis_queue).values({
    finding_id: finding,
    owned_by_organization_id: org,
    queue_status: 'running',
    claim_token: claimToken,
    severity_rank: 1,
    queued_at: new Date().toISOString(),
  });
});

afterAll(() => {
  jest.restoreAllMocks();
});

it('validates only the enrolled root on an active job under the actual owner', async () => {
  const requestBody = {
    ...input,
    target: attemptTarget(claimToken),
    grant_id: rootGrantId,
    root,
    scope: 'cloud-agent-next:security-analysis.control',
  };
  async function request(
    body: unknown,
    workload = 'uts',
    grantScope: string = UTS_WORK_GRANT_LINK_SCOPE
  ) {
    return validateLink(
      new Request(`http://localhost:3000${UTS_WORK_GRANT_LINK_PATH}`, {
        method: 'POST',
        headers: {
          authorization: await bearer(workload, grantScope),
          'content-type': 'application/json',
        },
        body: JSON.stringify(body),
      })
    );
  }
  expect((await request(requestBody)).status).toBe(204);
  const installation = eq(github_app_installations.id, installationId);
  const config = eq(agent_configs.id, configId);
  const integration = eq(platform_integrations.id, integrationId);
  try {
    await db.update(platform_integrations).set({ github_connection_role: null }).where(integration);
    expect((await request(requestBody)).status).toBe(204);
    verifyRepository.mockResolvedValueOnce(false);
    expect((await request(requestBody)).status).toBe(404);
    expect(verifyRepository).toHaveBeenLastCalledWith({
      integrationId,
      installationId: providerInstallationId,
      appType: 'standard',
      repositoryId: repository.id,
      repositoryFullName: repository.full_name,
    });
  } finally {
    await db
      .update(platform_integrations)
      .set({ github_connection_role: 'workflow' })
      .where(integration);
  }
  try {
    await db
      .update(github_app_installations)
      .set({ repositories: [{ ...repository, id: 112 }] })
      .where(installation);
    expect((await request(requestBody)).status).toBe(404);
    await db
      .update(github_app_installations)
      .set({ repositories: [repository], lifecycle_state: 'suspended' })
      .where(installation);
    expect((await request(requestBody)).status).toBe(404);
    await db
      .update(github_app_installations)
      .set({ lifecycle_state: 'active' })
      .where(installation);
    await db
      .update(agent_configs)
      .set({
        config: {
          ...enabledConfig,
          repository_selection_mode: 'selected',
          selected_repository_ids: [],
        },
      })
      .where(config);
    expect((await request(requestBody)).status).toBe(404);
    await db
      .update(agent_configs)
      .set({
        config: enabledConfig,
        runtime_state: {
          ...securityLinkState,
          uts_work_grant_integrations: { [root]: randomUUID() },
        },
      })
      .where(config);
    expect((await request(requestBody)).status).toBe(404);
    await db
      .update(agent_configs)
      .set({
        runtime_state: {
          ...securityLinkState,
          uts_work_grant_removed_repository_ids: { [root]: [String(repository.id)] },
        },
      })
      .where(config);
    expect((await request(requestBody)).status).toBe(404);
  } finally {
    await db
      .update(github_app_installations)
      .set({ repositories: [repository], lifecycle_state: 'active' })
      .where(installation);
    await db
      .update(agent_configs)
      .set({ config: enabledConfig, runtime_state: securityLinkState })
      .where(config);
  }
  expect((await request(requestBody)).status).toBe(204);
  const revocation = { grant_id: rootGrantId, target: root };
  expect((await request(revocation)).status).toBe(404);
  try {
    await db.insert(work_grant_root_retirements).values(revocation);
    expect((await request(revocation)).status).toBe(204);
    expect((await request(revocation, 'cloud-agent-next')).status).toBe(403);
    expect((await request({ ...revocation, target: requestBody.target })).status).toBe(400);
    expect((await request({ ...revocation, grant_id: randomUUID() })).status).toBe(404);
  } finally {
    await db
      .delete(work_grant_root_retirements)
      .where(eq(work_grant_root_retirements.grant_id, rootGrantId));
  }
  expect((await request(requestBody, 'cloud-agent-next')).status).toBe(403);
  expect((await request(requestBody, 'uts', scope)).status).toBe(403);
  expect((await request({ ...requestBody, user_id: olderOwner })).status).toBe(400);
  expect((await request({ ...requestBody, grant_id: randomUUID() })).status).toBe(404);
  expect((await request({ ...requestBody, root: `security-config:${randomUUID()}` })).status).toBe(
    404
  );
  expect((await request({ ...requestBody, org: otherOrg })).status).toBe(404);
  const legacyClaim = 'legacy-claim';
  await db
    .update(security_analysis_queue)
    .set({ claim_token: legacyClaim })
    .where(eq(security_analysis_queue.finding_id, finding));
  expect((await request({ ...requestBody, target: attemptTarget(legacyClaim) })).status).toBe(404);
  const nextClaim = randomUUID();
  await db
    .update(security_analysis_queue)
    .set({ claim_token: nextClaim })
    .where(eq(security_analysis_queue.finding_id, finding));
  expect((await request(requestBody)).status).toBe(404);
  const nextRequest = { ...requestBody, target: attemptTarget(nextClaim) };
  expect((await request(nextRequest)).status).toBe(204);
  await db
    .update(security_analysis_queue)
    .set({ queue_status: 'completed' })
    .where(eq(security_analysis_queue.finding_id, finding));
  expect((await request(nextRequest)).status).toBe(404);
});

describe('security analysis principal resolution', () => {
  it('admits only the UTS workload with the principal resolution scope', async () => {
    for (const header of ['x-internal-api-key', 'x-internal-secret']) {
      expect((await resolve(input, { [header]: 'fixture-only-legacy-key' })).status).toBe(401);
    }
    const wrongWorkload = await bearer('cloud-agent-next');
    expect((await resolve(input, { authorization: wrongWorkload })).status).toBe(403);
    const wrongScope = await bearer('uts', 'web:security-analysis.callback');
    expect((await resolve(input, { authorization: wrongScope })).status).toBe(403);
    const response = await resolve(input, { authorization: await bearer() });
    expect(response.status).toBe(200);
    expect(response.headers.get('cache-control')).toBe('no-store');
    expect(await response.json()).toEqual({ subject: olderOwner });
  });

  it('refuses a different tenant, a missing target, and a fixed finding', async () => {
    const headers = { authorization: await bearer() };
    for (const body of [
      { ...input, org: otherOrg },
      { ...input, target: `finding:${randomUUID()}` },
      { ...input, target: `finding:${fixedFinding}` },
    ]) {
      const response = await resolve(body, headers);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
    }
  });

  it('rejects a soft-deleted organization for principal resolution and security work-grant links', async () => {
    const headers = { authorization: await bearer() };
    const linkHeaders = { authorization: await bearer('uts', UTS_WORK_GRANT_LINK_SCOPE) };
    const linkBody = {
      org,
      target: attemptTarget(claimToken),
      grant_id: rootGrantId,
      root,
      scope: 'cloud-agent-next:security-analysis.control',
    };
    const deployment = await (await import('@/lib/internal-api-auth')).webStsDeployment();
    if (!deployment) throw new Error('missing STS deployment fixture');
    const requestLink = () =>
      validateLink(
        new Request(`${deployment.origin}${UTS_WORK_GRANT_LINK_PATH}`, {
          method: 'POST',
          headers: { ...linkHeaders, 'content-type': 'application/json' },
          body: JSON.stringify(linkBody),
        })
      );
    const orgRow = eq(organizations.id, org);
    const queueRow = eq(security_analysis_queue.finding_id, finding);
    await db
      .update(security_analysis_queue)
      .set({ claim_token: claimToken, queue_status: 'running' })
      .where(queueRow);
    try {
      expect((await resolve(input, headers)).status).toBe(200);
      expect((await requestLink()).status).toBe(204);
      await db.update(organizations).set({ deleted_at: '2024-01-01T00:00:00Z' }).where(orgRow);
      const response = await resolve(input, headers);
      expect(response.status).toBe(404);
      expect(await response.json()).toEqual({ error: 'not_found' });
      expect((await requestLink()).status).toBe(404);
    } finally {
      await db.update(organizations).set({ deleted_at: null }).where(orgRow);
    }
    expect((await resolve(input, headers)).status).toBe(200);
    expect((await requestLink()).status).toBe(204);
  });

  it('requires both an enabled security scan config and auto analysis', async () => {
    const ownConfig = eq(agent_configs.owned_by_organization_id, org);
    const headers = { authorization: await bearer() };
    try {
      await db.update(agent_configs).set({ is_enabled: false }).where(ownConfig);
      expect((await resolve(input, headers)).status).toBe(404);
      await db
        .update(agent_configs)
        .set({ is_enabled: true, config: { auto_analysis_enabled: false } })
        .where(ownConfig);
      expect((await resolve(input, headers)).status).toBe(404);
    } finally {
      await db
        .update(agent_configs)
        .set({ is_enabled: true, config: enabledConfig })
        .where(ownConfig);
    }
  });

  it('falls back to an active member only when no eligible owner remains', async () => {
    const headers = { authorization: await bearer() };
    const owners = inArray(kilocode_users.id, [olderOwner, newerOwner]);
    const memberRow = eq(kilocode_users.id, member);
    try {
      await db.update(kilocode_users).set({ blocked_at: blockedAt }).where(owners);
      const response = await resolve(input, headers);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ subject: member });
      await db.update(kilocode_users).set({ blocked_at: blockedAt }).where(memberRow);
      expect((await resolve(input, headers)).status).toBe(404);
    } finally {
      await db
        .update(kilocode_users)
        .set({ blocked_at: null })
        .where(inArray(kilocode_users.id, [olderOwner, newerOwner, member]));
    }
  });
});
