import { randomUUID } from 'node:crypto';
import { db } from '@kilocode/web-shared/lib/drizzle';
import type { RedisClient } from '@kilocode/web-shared/lib/redis';
import {
  kilocode_users,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import {
  defineTestUserInsert,
  insertTestUser,
} from '@kilocode/web-shared/tests/helpers/user.helper';
import { eq, inArray, sql } from 'drizzle-orm';
import { PgDialect } from 'drizzle-orm/pg-core';
import {
  STRANDED_GRANT_SWEEP_LIMIT,
  bindGitHubForgeGrant,
  githubForgeGrantRetirementDue,
  githubForgeGrantRetirementPending,
  resolveGitHubForgeGrant,
  retireGitHubForgeGrants,
  strandedGrantQueueCondition,
  strandedGrantSweepRotationCursor,
} from './forge-grant';
import { storeGitHubIdentity } from './identity-store';
import { revokeStoredGitHubUserAuthorization } from './user-authorization';

const mockServingEnvironment = jest.fn();
const mockUtsConnection = jest.fn();
const mockStsServiceTokenFrom = jest.fn();
const mockGetDeferredRedisClient = jest.fn<Promise<RedisClient>, []>();
const forgeGrantRedisValues = new Map<string, { value: string; ex?: number }>();
const forgeGrantRedisGet = jest.fn(
  async (key: string) => forgeGrantRedisValues.get(key)?.value ?? null
);
const forgeGrantRedis = {
  get: forgeGrantRedisGet,
  set: jest.fn(async (key: string, value: string, opts?: { ex?: number }) => {
    forgeGrantRedisValues.set(key, { value, ex: opts?.ex });
    return 'OK';
  }),
  del: jest.fn(async (key: string) => Number(forgeGrantRedisValues.delete(key))),
} as unknown as RedisClient;
jest.mock('@/lib/internal-api-auth', () => ({ webStsDeployment: jest.fn() }));
jest.mock('@kilocode/web-shared/lib/redis', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/redis'),
  getDeferredRedisClient: () => mockGetDeferredRedisClient(),
}));
jest.mock('@kilocode/web-shared/lib/uts-bff/browser-session-config', () => ({
  ...jest.requireActual('@kilocode/web-shared/lib/uts-bff/browser-session-config'),
  utsBrowserSessionServingEnvironment: (...args: unknown[]) => mockServingEnvironment(...args),
}));
jest.mock('../git-forge-grants', () => ({
  ...jest.requireActual('../git-forge-grants'),
  gitForgeUtsConnection: (...args: unknown[]) => mockUtsConnection(...args),
}));
jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceTokenFrom: (...args: unknown[]) => mockStsServiceTokenFrom(...args),
}));

async function liveAuthorization() {
  const user = await insertTestUser();
  const generation = randomUUID();
  const [authorization] = await db
    .insert(user_github_app_tokens)
    .values({
      kilo_user_id: user.id,
      github_app_type: 'standard',
      credential_source: 'github_app',
      github_user_id: randomUUID(),
      github_login: 'fixture-login',
      access_token_encrypted: 'opaque',
      access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      refresh_token_encrypted: 'opaque',
      refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      connection_generation: generation,
    })
    .returning({
      id: user_github_app_tokens.id,
      githubUserId: user_github_app_tokens.github_user_id,
    });
  return {
    user,
    generation,
    authorizationId: authorization.id,
    githubUserId: authorization.githubUserId,
  };
}

async function bindGrant(authorizationId: string, generation: string, environment: string) {
  const grantId = randomUUID();
  await db.insert(user_github_forge_grants).values({
    authorization_id: authorizationId,
    connection_generation: generation,
    grant_id: grantId,
    environment,
  });
  return grantId;
}

beforeEach(() => {
  mockServingEnvironment.mockReturnValue('development');
  mockUtsConnection.mockReset();
  mockStsServiceTokenFrom.mockReset();
  mockGetDeferredRedisClient.mockReset();
  mockGetDeferredRedisClient.mockResolvedValue(forgeGrantRedis);
  forgeGrantRedisGet.mockReset();
  forgeGrantRedisGet.mockImplementation(
    async (key: string) => forgeGrantRedisValues.get(key)?.value ?? null
  );
  forgeGrantRedisValues.clear();
});

it('reports no connection when the user has no live standard authorization', async () => {
  const user = await insertTestUser();

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'not_connected' });
});

it('reports an unenrolled connection when the generation carries no grant', async () => {
  const { user, authorizationId } = await liveAuthorization();

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({
    kind: 'unenrolled',
    authorizationId,
  });
});

it('reports the binding for the live generation and environment', async () => {
  const { user, generation, authorizationId } = await liveAuthorization();
  const grantId = await bindGrant(authorizationId, generation, 'development');

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'bound', grantId });
});

it('refuses a grant bound to another environment', async () => {
  const { user, generation, authorizationId } = await liveAuthorization();
  await bindGrant(authorizationId, generation, 'production');

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'refused' });
});

it('ignores a grant bound to another generation', async () => {
  const { user, authorizationId } = await liveAuthorization();
  await bindGrant(authorizationId, randomUUID(), 'development');

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({
    kind: 'unenrolled',
    authorizationId,
  });
});

it('reports no connection for a revoked authorization even when a grant remains', async () => {
  const { user, generation, authorizationId } = await liveAuthorization();
  await bindGrant(authorizationId, generation, 'development');
  await db
    .update(user_github_app_tokens)
    .set({ revoked_at: new Date().toISOString() })
    .where(eq(user_github_app_tokens.id, authorizationId));

  await expect(resolveGitHubForgeGrant(user.id)).resolves.toEqual({ kind: 'not_connected' });
});

it('refuses to resolve without a configured UTS environment', async () => {
  mockServingEnvironment.mockReturnValue(null);

  await expect(resolveGitHubForgeGrant('any-user')).rejects.toThrow(
    'GitHub forge issuer is not configured'
  );
});

it('reports a retired grant as pending by default without an environment flag', async () => {
  const { generation, authorizationId } = await liveAuthorization();
  const grantId = await bindGrant(authorizationId, generation, 'development');
  const input = { grantId, generation, environment: 'development' as const };
  const saved = process.env.GITHUB_USER_FORGE_RETIREMENTS;
  delete process.env.GITHUB_USER_FORGE_RETIREMENTS;
  try {
    await expect(githubForgeGrantRetirementPending(input)).resolves.toBe(false);
    await db
      .update(user_github_app_tokens)
      .set({ revoked_at: new Date().toISOString() })
      .where(eq(user_github_app_tokens.id, authorizationId));
    await expect(
      githubForgeGrantRetirementPending({ ...input, generation: randomUUID() })
    ).resolves.toBe(false);
    await expect(
      githubForgeGrantRetirementPending({ ...input, environment: 'production' })
    ).resolves.toBe(false);
    await expect(githubForgeGrantRetirementPending(input)).resolves.toBe(true);
  } finally {
    if (saved === undefined) delete process.env.GITHUB_USER_FORGE_RETIREMENTS;
    else process.env.GITHUB_USER_FORGE_RETIREMENTS = saved;
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});

it('revokes a retired grant by default when UTS confirms it', async () => {
  const { generation, authorizationId } = await liveAuthorization();
  const grantId = await bindGrant(authorizationId, generation, 'development');
  await db
    .update(user_github_app_tokens)
    .set({ connection_generation: randomUUID() })
    .where(eq(user_github_app_tokens.id, authorizationId));
  mockUtsConnection.mockResolvedValue({
    environment: 'development',
    issuer: 'https://uts.test',
    sts: 'https://sts.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('service-token');
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  const saved = process.env.GITHUB_USER_FORGE_RETIREMENTS;
  delete process.env.GITHUB_USER_FORGE_RETIREMENTS;
  try {
    await retireGitHubForgeGrants(authorizationId);
    expect(mockStsServiceTokenFrom).toHaveBeenCalledWith('https://sts.test', {
      audience: 'uts',
      scope: expect.any(String),
    });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(String(url)).toBe('https://uts.test/internal/work-grants/revoke');
    expect(JSON.parse(String(init?.body))).toEqual({
      grant_id: grantId,
      target: `github-user-authorization:${generation}`,
    });
    await expect(
      db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId))
    ).resolves.toHaveLength(0);
  } finally {
    fetchSpy.mockRestore();
    if (saved === undefined) delete process.env.GITHUB_USER_FORGE_RETIREMENTS;
    else process.env.GITHUB_USER_FORGE_RETIREMENTS = saved;
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});

it('backs off a retired grant when UTS does not confirm revocation', async () => {
  const { generation, authorizationId } = await liveAuthorization();
  const grantId = await bindGrant(authorizationId, generation, 'development');
  await db
    .update(user_github_app_tokens)
    .set({ connection_generation: randomUUID() })
    .where(eq(user_github_app_tokens.id, authorizationId));
  mockUtsConnection.mockResolvedValue({
    environment: 'development',
    issuer: 'https://uts.test',
    sts: 'https://sts.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('service-token');
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(null, { status: 500 }));
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await retireGitHubForgeGrants(authorizationId);
    const [row] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, grantId));
    expect(row).toBeDefined();
    expect(new Date(row.next_retire_attempt_at).getTime()).toBeGreaterThan(Date.now());
    expect(warnSpy).toHaveBeenCalledWith('github_forge_grant.retirement_unavailable');
  } finally {
    fetchSpy.mockRestore();
    warnSpy.mockRestore();
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});

it('bounds retirement polls to queued rows below infinity', () => {
  const predicate = githubForgeGrantRetirementDue();
  if (!predicate) throw new Error('missing retirement predicate');
  const compiled = new PgDialect().sqlToQuery(predicate).sql;
  expect(compiled).toContain(
    `"user_github_forge_grants"."next_retire_attempt_at" < 'infinity'::timestamptz`
  );
  expect(compiled).toContain(`"user_github_forge_grants"."next_retire_attempt_at" <= now()`);
});

it('rechecks infinity and the retired authorization before queueing swept grants', () => {
  const grantId = randomUUID();
  const condition = strandedGrantQueueCondition([grantId]);
  if (!condition) throw new Error('missing queue condition');
  const compiled = new PgDialect().sqlToQuery(condition);
  expect(compiled.sql).toContain(
    `"user_github_forge_grants"."next_retire_attempt_at" = 'infinity'::timestamptz`
  );
  expect(compiled.sql).toContain('not exists');
  expect(compiled.params).toContain(grantId);
});

it('binds active grants at infinity so unscoped retirement polls skip them while live', async () => {
  const { generation, authorizationId } = await liveAuthorization();
  const grantId = randomUUID();
  await db.transaction(tx =>
    bindGitHubForgeGrant(tx, authorizationId, generation, {
      grantId,
      environment: 'production',
    })
  );
  const [bound] = await db
    .select()
    .from(user_github_forge_grants)
    .where(eq(user_github_forge_grants.grant_id, grantId));
  expect(bound.next_retire_attempt_at).toBe('infinity');

  mockUtsConnection.mockResolvedValue({
    environment: 'production',
    issuer: 'https://uts.test',
    sts: 'https://sts.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('service-token');
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await retireGitHubForgeGrants();
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(
      db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId))
    ).resolves.toHaveLength(1);

    await db
      .update(user_github_forge_grants)
      .set({ next_retire_attempt_at: sql`now()` })
      .where(eq(user_github_forge_grants.grant_id, grantId));
    await db
      .update(user_github_app_tokens)
      .set({ connection_generation: randomUUID() })
      .where(eq(user_github_app_tokens.id, authorizationId));
    await retireGitHubForgeGrants();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect(
      db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId))
    ).resolves.toHaveLength(0);
  } finally {
    fetchSpy.mockRestore();
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});

it('bounds each retirement sweep to a cursor window before checking authorizations', async () => {
  const environment = 'production';
  const cursorKey = `github-forge-grant-retirement:cursor:${environment}`;
  const grantIds = Array.from({ length: STRANDED_GRANT_SWEEP_LIMIT + 1 }, () =>
    randomUUID()
  ).sort();
  const lastGrantId = grantIds.at(-1);
  if (lastGrantId === undefined) throw new Error('missing grant id');
  await db.insert(user_github_forge_grants).values(
    grantIds.map(grantId => ({
      grant_id: grantId,
      authorization_id: randomUUID(),
      connection_generation: randomUUID(),
      environment,
      next_retire_attempt_at: sql`'infinity'::timestamptz`,
    }))
  );
  mockUtsConnection.mockResolvedValue({
    environment,
    issuer: 'https://uts.test',
    sts: 'https://sts.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('service-token');
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await retireGitHubForgeGrants();
    expect(forgeGrantRedisValues.get(cursorKey)).toEqual({
      value: grantIds[STRANDED_GRANT_SWEEP_LIMIT - 1],
      ex: 7 * 24 * 60 * 60,
    });
    const [lastAfterFirstTick] = await db
      .select({ next_retire_attempt_at: user_github_forge_grants.next_retire_attempt_at })
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, lastGrantId));
    expect(lastAfterFirstTick?.next_retire_attempt_at).toBe('infinity');

    await retireGitHubForgeGrants();
    expect(forgeGrantRedisValues.has(cursorKey)).toBe(false);
    const [lastAfterSecondTick] = await db
      .select({ next_retire_attempt_at: user_github_forge_grants.next_retire_attempt_at })
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, lastGrantId));
    expect(lastAfterSecondTick?.next_retire_attempt_at).not.toBe('infinity');
  } finally {
    fetchSpy.mockRestore();
    await db
      .delete(user_github_forge_grants)
      .where(inArray(user_github_forge_grants.grant_id, grantIds));
  }
});

it('rotates the stranded grant sweep window when the Redis cursor is unavailable', async () => {
  const environment = 'production';
  const strandedGrantId = 'ffffffff-ffff-4fff-bfff-ffffffffffff';
  const strandedGeneration = randomUUID();
  const blocking = Array.from({ length: STRANDED_GRANT_SWEEP_LIMIT }, () => ({
    grantId: `00000000-0000-4000-8000-${randomUUID().replaceAll('-', '').slice(0, 12)}`,
    authorizationId: randomUUID(),
    generation: randomUUID(),
    userId: `test-user-forge-sweep-${randomUUID()}`,
  }));
  const lastBlockingGrantId = blocking
    .map(row => row.grantId)
    .reduce((max, grantId) => (grantId > max ? grantId : max));
  let now = Date.UTC(2026, 0, 1);
  for (let attempt = 0; attempt < 10_000; attempt++) {
    const candidate = strandedGrantSweepRotationCursor(now);
    if (candidate > lastBlockingGrantId && candidate < strandedGrantId) break;
    now += 60_000;
  }
  const pivot = strandedGrantSweepRotationCursor(now);
  if (pivot <= lastBlockingGrantId || pivot >= strandedGrantId) {
    throw new Error('missing rotating pivot between blocking and stranded grants');
  }
  expect(strandedGrantSweepRotationCursor(now + 60_000)).not.toBe(pivot);
  await db.insert(kilocode_users).values(
    blocking.map(row =>
      defineTestUserInsert({
        id: row.userId,
        google_user_email: `${row.userId}@example.com`,
      })
    )
  );
  await db.insert(user_github_app_tokens).values(
    blocking.map(row => ({
      id: row.authorizationId,
      kilo_user_id: row.userId,
      github_app_type: 'standard' as const,
      credential_source: 'github_app' as const,
      github_user_id: randomUUID(),
      github_login: `forge-sweep-${row.grantId.slice(-4)}`,
      access_token_encrypted: 'opaque',
      access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
      refresh_token_encrypted: 'opaque',
      refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
      connection_generation: row.generation,
    }))
  );
  await db.insert(user_github_forge_grants).values([
    ...blocking.map(row => ({
      grant_id: row.grantId,
      authorization_id: row.authorizationId,
      connection_generation: row.generation,
      environment,
      next_retire_attempt_at: sql`'infinity'::timestamptz`,
    })),
    {
      grant_id: strandedGrantId,
      authorization_id: randomUUID(),
      connection_generation: strandedGeneration,
      environment,
      next_retire_attempt_at: sql`'infinity'::timestamptz`,
    },
  ]);
  mockUtsConnection.mockResolvedValue({
    environment,
    issuer: 'https://uts.test',
    sts: 'https://sts.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('service-token');
  mockGetDeferredRedisClient.mockRejectedValueOnce(new Error('redis unavailable'));
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  const nowSpy = jest.spyOn(Date, 'now').mockReturnValue(now);
  try {
    await retireGitHubForgeGrants();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
      grant_id: strandedGrantId,
      target: `github-user-authorization:${strandedGeneration}`,
    });

    await db.insert(user_github_forge_grants).values({
      grant_id: strandedGrantId,
      authorization_id: randomUUID(),
      connection_generation: strandedGeneration,
      environment,
      next_retire_attempt_at: sql`'infinity'::timestamptz`,
    });
    forgeGrantRedisGet.mockRejectedValueOnce(new Error('redis read unavailable'));
    await retireGitHubForgeGrants();
    expect(fetchSpy).toHaveBeenCalledTimes(2);
    expect(JSON.parse(String(fetchSpy.mock.calls[1]?.[1]?.body))).toEqual({
      grant_id: strandedGrantId,
      target: `github-user-authorization:${strandedGeneration}`,
    });

    const remainingBlocking = await db
      .select({ next_retire_attempt_at: user_github_forge_grants.next_retire_attempt_at })
      .from(user_github_forge_grants)
      .where(
        inArray(
          user_github_forge_grants.grant_id,
          blocking.map(row => row.grantId)
        )
      );
    expect(remainingBlocking).toHaveLength(STRANDED_GRANT_SWEEP_LIMIT);
    expect(remainingBlocking.every(row => row.next_retire_attempt_at === 'infinity')).toBe(true);
  } finally {
    nowSpy.mockRestore();
    fetchSpy.mockRestore();
    await db
      .delete(user_github_forge_grants)
      .where(
        inArray(user_github_forge_grants.grant_id, [
          ...blocking.map(row => row.grantId),
          strandedGrantId,
        ])
      );
    await db.delete(user_github_app_tokens).where(
      inArray(
        user_github_app_tokens.id,
        blocking.map(row => row.authorizationId)
      )
    );
    await db.delete(kilocode_users).where(
      inArray(
        kilocode_users.id,
        blocking.map(row => row.userId)
      )
    );
  }
});

it('recovers an infinity grant whose authorization was removed by an old writer', async () => {
  const { generation, authorizationId } = await liveAuthorization();
  const grantId = randomUUID();
  await db.transaction(tx =>
    bindGitHubForgeGrant(tx, authorizationId, generation, {
      grantId,
      environment: 'production',
    })
  );
  await db.delete(user_github_app_tokens).where(eq(user_github_app_tokens.id, authorizationId));
  mockUtsConnection.mockResolvedValue({
    environment: 'production',
    issuer: 'https://uts.test',
    sts: 'https://sts.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('service-token');
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await retireGitHubForgeGrants();
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(JSON.parse(String(fetchSpy.mock.calls[0]?.[1]?.body))).toEqual({
      grant_id: grantId,
      target: `github-user-authorization:${generation}`,
    });
    await expect(
      db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId))
    ).resolves.toHaveLength(0);
  } finally {
    fetchSpy.mockRestore();
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});

it('queues infinity grants for a revoked authorization on scoped retirement', async () => {
  const { generation, authorizationId } = await liveAuthorization();
  const grantId = randomUUID();
  await db.transaction(tx =>
    bindGitHubForgeGrant(tx, authorizationId, generation, {
      grantId,
      environment: 'development',
    })
  );
  await db
    .update(user_github_app_tokens)
    .set({ revoked_at: new Date().toISOString() })
    .where(eq(user_github_app_tokens.id, authorizationId));
  mockUtsConnection.mockResolvedValue({
    environment: 'development',
    issuer: 'https://uts.test',
    sts: 'https://sts.test',
  });
  mockStsServiceTokenFrom.mockResolvedValue('service-token');
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response(null, { status: 204 }));
  try {
    await retireGitHubForgeGrants(authorizationId);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    await expect(
      db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId))
    ).resolves.toHaveLength(0);
  } finally {
    fetchSpy.mockRestore();
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});

it('queues the previous active grant when a connection is replaced', async () => {
  const { user, generation, authorizationId, githubUserId } = await liveAuthorization();
  const previousGrantId = randomUUID();
  await db.transaction(tx =>
    bindGitHubForgeGrant(tx, authorizationId, generation, {
      grantId: previousGrantId,
      environment: 'development',
    })
  );
  mockUtsConnection.mockResolvedValue(null);
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  const nextGrantId = randomUUID();
  try {
    await expect(
      storeGitHubIdentity(
        {
          kilo_user_id: user.id,
          github_app_type: 'standard',
          credential_source: 'github_app',
          github_user_id: githubUserId,
          github_login: 'reconnected',
          access_token_encrypted: 'opaque-next',
          access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
          refresh_token_encrypted: 'opaque-next',
          refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        },
        { authorizationId, credentialVersion: 1 },
        async () => ({ grantId: nextGrantId, environment: 'development' as const })
      )
    ).resolves.toMatchObject({ status: 'connected' });

    const [previous] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, previousGrantId));
    const [next] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, nextGrantId));
    expect(previous.next_retire_attempt_at).not.toBe('infinity');
    expect(new Date(previous.next_retire_attempt_at).getTime()).toBeLessThanOrEqual(Date.now());
    expect(next.next_retire_attempt_at).toBe('infinity');
  } finally {
    warnSpy.mockRestore();
    await db
      .delete(user_github_forge_grants)
      .where(eq(user_github_forge_grants.authorization_id, authorizationId));
  }
});

it('queues an active grant when the stored authorization is revoked', async () => {
  const { generation, authorizationId, githubUserId } = await liveAuthorization();
  const grantId = randomUUID();
  await db.transaction(tx =>
    bindGitHubForgeGrant(tx, authorizationId, generation, {
      grantId,
      environment: 'development',
    })
  );
  mockUtsConnection.mockResolvedValue(null);
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await revokeStoredGitHubUserAuthorization(githubUserId, 'standard', 'github_app_authorization');
    const [grant] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, grantId));
    expect(grant.next_retire_attempt_at).not.toBe('infinity');
    expect(new Date(grant.next_retire_attempt_at).getTime()).toBeLessThanOrEqual(Date.now());
  } finally {
    warnSpy.mockRestore();
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});

it('queues only grants belonging to the revoked authorization', async () => {
  const revoked = await liveAuthorization();
  const unrelated = await liveAuthorization();
  const revokedGrantId = randomUUID();
  const unrelatedGrantId = randomUUID();
  await db.transaction(async tx => {
    await bindGitHubForgeGrant(tx, revoked.authorizationId, revoked.generation, {
      grantId: revokedGrantId,
      environment: 'development',
    });
    await bindGitHubForgeGrant(tx, unrelated.authorizationId, unrelated.generation, {
      grantId: unrelatedGrantId,
      environment: 'development',
    });
  });
  mockUtsConnection.mockResolvedValue(null);
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await revokeStoredGitHubUserAuthorization(
      revoked.githubUserId,
      'standard',
      'github_app_authorization'
    );
    const [queuedGrant] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, revokedGrantId));
    expect(queuedGrant.next_retire_attempt_at).not.toBe('infinity');
    expect(new Date(queuedGrant.next_retire_attempt_at).getTime()).toBeLessThanOrEqual(Date.now());
    const [untouchedGrant] = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.grant_id, unrelatedGrantId));
    expect(untouchedGrant.next_retire_attempt_at).toBe('infinity');
  } finally {
    warnSpy.mockRestore();
    await db
      .delete(user_github_forge_grants)
      .where(inArray(user_github_forge_grants.grant_id, [revokedGrantId, unrelatedGrantId]));
  }
});

it('leaves a retired grant pending when the UTS connection is unavailable', async () => {
  const { generation, authorizationId } = await liveAuthorization();
  const grantId = await bindGrant(authorizationId, generation, 'development');
  await db
    .update(user_github_app_tokens)
    .set({ connection_generation: randomUUID() })
    .where(eq(user_github_app_tokens.id, authorizationId));
  mockUtsConnection.mockResolvedValue(null);
  const fetchSpy = jest.spyOn(global, 'fetch');
  const warnSpy = jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  try {
    await retireGitHubForgeGrants(authorizationId);
    expect(fetchSpy).not.toHaveBeenCalled();
    await expect(
      db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId))
    ).resolves.toHaveLength(1);
    expect(warnSpy).toHaveBeenCalledWith('github_forge_grant.retirement_unavailable');
  } finally {
    fetchSpy.mockRestore();
    warnSpy.mockRestore();
    await db.delete(user_github_forge_grants).where(eq(user_github_forge_grants.grant_id, grantId));
  }
});
