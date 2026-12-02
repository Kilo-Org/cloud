import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it, jest } from '@jest/globals';
import { exportJWK, generateKeyPair, SignJWT, type CryptoKey } from 'jose';
import { eq, inArray } from 'drizzle-orm';
import {
  agent_configs,
  kilocode_users,
  organization_memberships,
  organizations,
  security_findings,
} from '@kilocode/db/schema';
import { JWKS_PATH, LOCAL_STS_ISSUER } from '@kilocode/sts-contracts';
import type * as StsContracts from '@kilocode/sts-contracts';
import { db } from '@kilocode/web-shared/lib/drizzle';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { POST } from './route';

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/constants'),
  APP_URL: 'http://localhost:3000',
}));
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/config.server'),
  STS_URL: jest.requireActual<typeof StsContracts>('@kilocode/sts-contracts').LOCAL_STS_ISSUER,
}));
jest.mock('@kilocode/web-shared/lib/internal-api-secret', () => ({
  readInternalApiSecret: async () => 'fixture-only-legacy-key',
}));

const scope = 'web:security-analysis.principal.resolve';
const org = randomUUID();
const otherOrg = randomUUID();
const finding = randomUUID();
const fixedFinding = randomUUID();
const orgIds = [org, otherOrg];
const userIds: string[] = [];
const input = { org, target: `finding:${finding}`, grant_id: randomUUID() };
const blockedAt = '2024-01-01T00:00:00Z';
const deploymentNames = ['VERCEL_ENV', 'VERCEL_TARGET_ENV'] as const;
const savedDeployment = Object.fromEntries(deploymentNames.map(name => [name, process.env[name]]));
let key: CryptoKey;
let olderOwner: string;
let newerOwner: string;
let member: string;

async function bearer(workload = 'uts', grantedScope = scope) {
  const now = Math.floor(Date.now() / 1000);
  return `Bearer ${await new SignJWT({
    client_id: workload,
    req: workload,
    env: 'staging',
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
  userIds.push(user.id);
  await db
    .insert(organization_memberships)
    .values({ organization_id, kilo_user_id: user.id, role });
  return user.id;
}

const enabledConfig = { auto_analysis_enabled: true };

beforeAll(async () => {
  for (const name of deploymentNames) delete process.env[name];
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

  await db.insert(organizations).values(orgIds.map(id => ({ id, name: 'Principal fixture' })));
  newerOwner = await addUser(org, 'owner', '2023-01-01T00:00:00Z');
  olderOwner = await addUser(org, 'owner', '2022-01-01T00:00:00Z');
  member = await addUser(org, 'member', '2021-01-01T00:00:00Z');
  await addUser(org, 'owner', '2020-01-01T00:00:00Z', { blocked_at: blockedAt });
  await addUser(org, 'owner', '2019-01-01T00:00:00Z', { blocked_reason: 'fixture' });
  await addUser(otherOrg, 'owner', '2018-01-01T00:00:00Z');
  await db.insert(agent_configs).values(
    orgIds.map(owned_by_organization_id => ({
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
});

afterAll(async () => {
  jest.restoreAllMocks();
  for (const name of deploymentNames) {
    const saved = savedDeployment[name];
    if (saved === undefined) delete process.env[name];
    else process.env[name] = saved;
  }
  await db
    .delete(organization_memberships)
    .where(inArray(organization_memberships.organization_id, orgIds));
  await db.delete(organizations).where(inArray(organizations.id, orgIds));
  if (userIds.length) await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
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
      await db.update(agent_configs).set({ is_enabled: true, config: enabledConfig }).where(ownConfig);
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
