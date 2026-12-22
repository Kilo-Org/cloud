import { generateKeyPairSync } from 'node:crypto';
import { and, eq, inArray, sql } from 'drizzle-orm';
import { db } from '@kilocode/web-shared/lib/drizzle';
import {
  kilocode_users,
  user_github_app_tokens,
  user_github_forge_grants,
} from '@kilocode/db/schema';
import { createSoftDeletedBlockedReason } from '@kilocode/db/user-soft-delete-reasons';
import { insertTestUser as insertFixtureUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import {
  lockGitHubIdentity,
  lockGitHubIdentityWrites,
  tryLockGitHubGrant,
  tryLockGitHubIdentityWrites,
} from '@kilocode/db/github-identity';
import { connectProvidedGitHubToken, ProvidedGitHubTokenInputSchema } from './provided-token';
import { githubForgeGrantRetirementPending } from './forge-grant';
import {
  getGitHubUserAuthorizationStatus,
  revokeStoredGitHubUserAuthorization,
} from './user-authorization';

const mockKeys = generateKeyPairSync('rsa', {
  modulusLength: 2048,
  publicKeyEncoding: { type: 'spki', format: 'pem' },
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
});
let mockEncryptionConfigured = true;
jest.mock('@kilocode/web-shared/lib/config.server', () => ({
  isConfirmedProductionRuntime: () => false,
  USER_GITHUB_APP_TOKEN_ACTIVE_KEY_ID: 'identity-test',
  get USER_GITHUB_APP_TOKEN_ACTIVE_PUBLIC_KEY() {
    return mockEncryptionConfigured ? Buffer.from(mockKeys.publicKey).toString('base64') : '';
  },
}));

const createdUsers: string[] = [];
async function insertTestUser() {
  const user = await insertFixtureUser();
  createdUsers.push(user.id);
  return user;
}
const sentinel = 'ghp_SENTINELSECRET123456789012345678901234';
const replacement = 'gho_REPLACEMENT12345678901234567890123456';
const absent = { authorizationId: null, credentialVersion: null };

async function current(userId: string) {
  const state = await getGitHubUserAuthorizationStatus(userId);
  return {
    authorizationId: state.authorizationId,
    credentialVersion: state.credentialVersion,
  };
}
async function rows(userId: string) {
  return db
    .select()
    .from(user_github_app_tokens)
    .where(eq(user_github_app_tokens.kilo_user_id, userId));
}

describe('provided personal GitHub identity', () => {
  let request: jest.SpyInstance;
  beforeEach(() => {
    request = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async () =>
        Response.json({ id: 8080, login: 'token-user', site_admin: false })
      );
  });
  afterEach(async () => {
    mockEncryptionConfigured = true;
    jest.restoreAllMocks();
    const userIds = createdUsers.splice(0);
    if (userIds.length > 0)
      await db.delete(kilocode_users).where(inArray(kilocode_users.id, userIds));
  });

  it.each([
    'ghs_installation',
    'ghu_appuser',
    'ghr_refresh',
    'managed:github',
    'ghp_a b',
    'ghp_a\n',
    'ghp_a\x00',
    'x'.repeat(10001),
  ])('rejects unsupported or malformed input without reflecting it', token => {
    const parsed = ProvidedGitHubTokenInputSchema.safeParse({ token, expected: absent });
    expect(parsed.success).toBe(false);
    if (!parsed.success) expect(parsed.error.message).toContain('invalid_github_token_request');
    expect(request).not.toHaveBeenCalled();
  });

  it('authenticates only /user, encrypts the credential, and returns metadata with unknown expiry', async () => {
    const user = await insertTestUser();
    const result = await connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent });
    expect(result).toMatchObject({
      status: 'connected',
      credentialSource: 'provided_token',
      expiresAt: null,
    });
    expect(JSON.stringify(result)).not.toContain(sentinel);
    expect(request).toHaveBeenCalledTimes(1);
    expect(request).toHaveBeenCalledWith(
      'https://api.github.com/user',
      expect.objectContaining({ method: 'GET', redirect: 'error', signal: expect.any(AbortSignal) })
    );
    const [row] = await rows(user.id);
    expect(row.access_token_encrypted).not.toContain(sentinel);
    expect(JSON.parse(row.access_token_encrypted)).toMatchObject({
      scheme: 'github-user-token-rsa-aes-256-gcm',
    });
    expect(row.github_user_id).toBe('8080');
    expect(row.github_login).toBe('token-user');
    expect(row.access_token_expires_at).toBeNull();
    expect(row.refresh_token_encrypted).toBeNull();
    expect(row.refresh_token_expires_at).toBeNull();
  });

  it('records reliable expiry metadata', async () => {
    const user = await insertTestUser();
    const expiresAt = new Date(Date.now() + 3600000).toISOString();
    request.mockResolvedValueOnce(
      Response.json(
        { id: 8081, login: 'expiry-user' },
        { headers: { 'GitHub-Authentication-Token-Expiration': expiresAt } }
      )
    );
    await expect(
      connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent })
    ).resolves.toMatchObject({ expiresAt });
  });

  it.each([401, 403, 404, 429, 500, 302])(
    'preserves a working credential after validation HTTP %s and omits provider secrets',
    async status => {
      const user = await insertTestUser();
      await connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent });
      const before = await rows(user.id);
      request.mockResolvedValueOnce(new Response(sentinel, { status }));
      await expect(
        connectProvidedGitHubToken(user.id, {
          token: replacement,
          expected: await current(user.id),
        })
      ).rejects.not.toThrow(sentinel);
      expect(await rows(user.id)).toEqual(before);
    }
  );

  it('rejects oversized and malformed provider responses without storing credentials', async () => {
    const user = await insertTestUser();
    for (const body of [
      sentinel,
      JSON.stringify({ id: 8080, login: 'x', padding: 'x'.repeat(65536) }),
    ]) {
      request.mockResolvedValueOnce(new Response(body));
      await expect(
        connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent })
      ).rejects.toThrow('temporarily_unavailable');
      expect(await rows(user.id)).toHaveLength(0);
    }
  });

  it.each([
    { id: 0, login: 'token-user' },
    { id: -1, login: 'token-user' },
    { id: 1.5, login: 'token-user' },
    { id: Number.MAX_SAFE_INTEGER + 1, login: 'token-user' },
    { id: '8080', login: 'token-user' },
    { id: 8080, login: '' },
    { id: 8080, login: 'x'.repeat(101) },
  ])(
    'rejects an invalid authenticated GitHub user identity %p without storing credentials',
    async body => {
      const user = await insertTestUser();
      request.mockResolvedValueOnce(Response.json(body));
      await expect(
        connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent })
      ).rejects.toThrow('temporarily_unavailable');
      expect(await rows(user.id)).toHaveLength(0);
    }
  );

  it('serializes competing initial connections and replacements', async () => {
    const user = await insertTestUser();
    const initial = await Promise.allSettled(
      [sentinel, replacement].map(token =>
        connectProvidedGitHubToken(user.id, { token, expected: absent })
      )
    );
    expect(initial.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    const expected = await current(user.id);
    const replacements = await Promise.allSettled(
      [sentinel, replacement].map(token => connectProvidedGitHubToken(user.id, { token, expected }))
    );
    expect(replacements.filter(result => result.status === 'fulfilled')).toHaveLength(1);
    expect((await rows(user.id))[0].credential_version).toBe(2);
  });

  it('keeps numeric GitHub account ownership exclusive across sources', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    await connectProvidedGitHubToken(first.id, { token: sentinel, expected: absent });
    await expect(
      connectProvidedGitHubToken(second.id, { token: replacement, expected: absent })
    ).resolves.toEqual({ status: 'already_connected_to_another_account' });
    request.mockResolvedValueOnce(Response.json({ id: 999, login: 'another' }));
    await expect(
      connectProvidedGitHubToken(first.id, {
        token: replacement,
        expected: await current(first.id),
      })
    ).resolves.toEqual({ status: 'disconnect_existing_identity_first' });
  });

  it('rejects persistence after token validation pauses across account deletion', async () => {
    const user = await insertTestUser();
    let resume: (response: Response) => void = () => {
      throw new Error('not paused');
    };
    request.mockReturnValueOnce(
      new Promise<Response>(resolve => {
        resume = resolve;
      })
    );
    const pending = connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent });
    await db
      .update(kilocode_users)
      .set({ blocked_reason: createSoftDeletedBlockedReason() })
      .where(eq(kilocode_users.id, user.id));
    resume(Response.json({ id: 8080, login: 'token-user' }));
    await expect(pending).rejects.toThrow('connection_conflict');
    expect(await rows(user.id)).toHaveLength(0);
  });

  it('never locks the Kilo user while an identity writer holds its lock across GitHub calls', async () => {
    const user = await insertTestUser();
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let acquired: () => void = () => {};
    const locked = new Promise<void>(resolve => {
      acquired = resolve;
    });
    const writer = db.transaction(async tx => {
      await lockGitHubIdentity(tx, user.id, absent);
      acquired();
      await held;
    });
    await locked;
    try {
      await db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        await tx
          .update(kilocode_users)
          .set({ microdollars_used: 1 })
          .where(eq(kilocode_users.id, user.id));
      });
      await db.transaction(async tx => {
        await tx.execute(sql`SET LOCAL lock_timeout = '2s'`);
        await tx.select().from(kilocode_users).where(eq(kilocode_users.id, user.id)).for('update');
      });
      // Account cleanup takes the same identity lock and must still wait for the writer.
      await expect(
        db.transaction(async tx => {
          await tx.execute(sql`SET LOCAL lock_timeout = '200ms'`);
          await lockGitHubIdentityWrites(tx, user.id);
        })
      ).rejects.toMatchObject({ cause: expect.objectContaining({ code: '55P03' }) });
    } finally {
      release();
      await writer;
    }
  });

  it('mints forge consent while the identity and grant advisory locks are free', async () => {
    const user = await insertTestUser();
    const grantId = crypto.randomUUID();
    let locksFree = false;
    try {
      await expect(
        connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent }, async () => {
          locksFree = await db.transaction(async tx => {
            const identityFree = await tryLockGitHubIdentityWrites(tx, user.id);
            const grantFree = await tryLockGitHubGrant(tx, '8080');
            return identityFree && grantFree;
          });
          return { grantId, environment: 'development' };
        })
      ).resolves.toMatchObject({ status: 'connected' });
      expect(locksFree).toBe(true);
    } finally {
      await db
        .delete(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId));
    }
  });

  it('fails fast on a held identity lock and queues the minted grant for retirement', async () => {
    const user = await insertTestUser();
    const grantId = crypto.randomUUID();
    let release: () => void = () => {};
    const held = new Promise<void>(resolve => {
      release = resolve;
    });
    let acquired: () => void = () => {};
    const locked = new Promise<void>(resolve => {
      acquired = resolve;
    });
    const writer = db.transaction(async tx => {
      await lockGitHubIdentity(tx, user.id, absent);
      acquired();
      await held;
    });
    await locked;
    let blockTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      const outcome = await Promise.race([
        connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent }, async () => ({
          grantId,
          environment: 'development',
        })).then(
          result => ({ kind: 'resolved' as const, result }),
          error => ({ kind: 'rejected' as const, error })
        ),
        new Promise<{ kind: 'blocked' }>(resolve => {
          blockTimer = setTimeout(() => resolve({ kind: 'blocked' }), 1_000);
        }),
      ]);
      expect(outcome.kind).toBe('rejected');
      if (outcome.kind === 'rejected') {
        expect(String(outcome.error)).toContain('connection_conflict');
      }
      const queued = await db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId));
      expect(queued).toHaveLength(1);
    } finally {
      if (blockTimer !== undefined) clearTimeout(blockTimer);
      release();
      await writer;
      await db
        .delete(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId));
    }
  });

  it('retires a minted grant when the commit returns a non-connected status', async () => {
    const first = await insertTestUser();
    const second = await insertTestUser();
    const grantId = crypto.randomUUID();
    let resumeConsent: () => void = () => {};
    const consentPaused = new Promise<void>(resolve => {
      resumeConsent = resolve;
    });
    let consentEntered: () => void = () => {};
    const entered = new Promise<void>(resolve => {
      consentEntered = resolve;
    });
    try {
      const pending = connectProvidedGitHubToken(
        second.id,
        { token: sentinel, expected: absent },
        async () => {
          consentEntered();
          await consentPaused;
          return { grantId, environment: 'development' };
        }
      );
      await entered;
      await connectProvidedGitHubToken(first.id, { token: sentinel, expected: absent });
      resumeConsent();
      await expect(pending).resolves.toEqual({
        status: 'already_connected_to_another_account',
      });
      const [queued] = await db
        .select()
        .from(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId));
      expect(queued).toMatchObject({ grant_id: grantId, environment: 'development' });
    } finally {
      await db
        .delete(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId));
    }
  });

  it('rejects stale, deleting, and conflicting identities before requesting forge consent', async () => {
    const user = await insertTestUser();
    const consent = jest.fn(async () => ({
      grantId: crypto.randomUUID(),
      environment: 'development' as const,
    }));
    await expect(
      connectProvidedGitHubToken(
        user.id,
        {
          token: sentinel,
          expected: { authorizationId: crypto.randomUUID(), credentialVersion: 1 },
        },
        consent
      )
    ).rejects.toThrow('connection_conflict');
    expect(consent).not.toHaveBeenCalled();

    await db
      .update(kilocode_users)
      .set({ blocked_reason: createSoftDeletedBlockedReason() })
      .where(eq(kilocode_users.id, user.id));
    await expect(
      connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent }, consent)
    ).rejects.toThrow('connection_conflict');
    expect(consent).not.toHaveBeenCalled();

    const first = await insertTestUser();
    const second = await insertTestUser();
    await connectProvidedGitHubToken(first.id, { token: sentinel, expected: absent });
    await expect(
      connectProvidedGitHubToken(second.id, { token: sentinel, expected: absent }, consent)
    ).resolves.toEqual({ status: 'already_connected_to_another_account' });
    expect(consent).not.toHaveBeenCalled();
  });

  it('ignores App revocation events for provided credentials', async () => {
    const user = await insertTestUser();
    await connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent });
    await expect(
      revokeStoredGitHubUserAuthorization('8080', 'standard', 'provider_revoked')
    ).resolves.toBeNull();
    expect((await getGitHubUserAuthorizationStatus(user.id)).connected).toBe(true);
  });

  it('binds the connect consent to the connection and replaces or ends it with the connection', async () => {
    const user = await insertTestUser();
    const bindings = async () =>
      db
        .select({
          authorizationId: user_github_forge_grants.authorization_id,
          grantId: user_github_forge_grants.grant_id,
        })
        .from(user_github_forge_grants)
        .innerJoin(
          user_github_app_tokens,
          and(
            eq(user_github_app_tokens.id, user_github_forge_grants.authorization_id),
            eq(
              user_github_app_tokens.connection_generation,
              user_github_forge_grants.connection_generation
            )
          )
        )
        .where(eq(user_github_app_tokens.kilo_user_id, user.id));
    const first = crypto.randomUUID();
    const connected = await connectProvidedGitHubToken(
      user.id,
      { token: sentinel, expected: absent },
      async () => ({ grantId: first, environment: 'development' })
    );
    if (connected.status !== 'connected') throw new Error('not connected');
    expect(await bindings()).toEqual([
      { authorizationId: connected.authorizationId, grantId: first },
    ]);

    // A reconnect is a new consent: its grant replaces the earlier one.
    const second = crypto.randomUUID();
    await connectProvidedGitHubToken(
      user.id,
      { token: replacement, expected: await current(user.id) },
      async () => ({ grantId: second, environment: 'development' })
    );
    expect((await bindings()).map(({ grantId }) => grantId)).toEqual([second]);

    await connectProvidedGitHubToken(user.id, {
      token: sentinel,
      expected: await current(user.id),
    });
    expect(await bindings()).toEqual([]);
    const retired = await db
      .select()
      .from(user_github_forge_grants)
      .where(eq(user_github_forge_grants.authorization_id, connected.authorizationId));
    try {
      expect(retired.map(row => row.grant_id).sort()).toEqual([first, second].sort());
    } finally {
      await db
        .delete(user_github_forge_grants)
        .where(eq(user_github_forge_grants.authorization_id, connected.authorizationId));
    }
  });

  it('only authorizes retirement for the exact generation after its connection is revoked', async () => {
    const user = await insertTestUser();
    const githubUserId = crypto.randomUUID();
    const generation = crypto.randomUUID();
    const [row] = await db
      .insert(user_github_app_tokens)
      .values({
        kilo_user_id: user.id,
        credential_source: 'github_app',
        github_user_id: githubUserId,
        github_login: 'app-user',
        access_token_encrypted: 'opaque',
        access_token_expires_at: new Date(Date.now() + 3_600_000).toISOString(),
        refresh_token_encrypted: 'opaque',
        refresh_token_expires_at: new Date(Date.now() + 86_400_000).toISOString(),
        connection_generation: generation,
      })
      .returning({ id: user_github_app_tokens.id });
    const grantId = crypto.randomUUID();
    await db.insert(user_github_forge_grants).values({
      authorization_id: row.id,
      grant_id: grantId,
      connection_generation: generation,
      environment: 'development',
    });
    const input = { grantId, generation, environment: 'development' } as const;
    const saved = process.env.GITHUB_USER_FORGE_RETIREMENTS;
    try {
      process.env.GITHUB_USER_FORGE_RETIREMENTS = 'on';
      expect(await githubForgeGrantRetirementPending(input)).toBe(false);
      delete process.env.GITHUB_USER_FORGE_RETIREMENTS;
      await revokeStoredGitHubUserAuthorization(githubUserId, 'standard', 'provider_revoked');
      expect(await githubForgeGrantRetirementPending(input)).toBe(false);
      process.env.GITHUB_USER_FORGE_RETIREMENTS = 'on';
      expect(
        await githubForgeGrantRetirementPending({ ...input, generation: crypto.randomUUID() })
      ).toBe(false);
      expect(await githubForgeGrantRetirementPending({ ...input, environment: 'production' })).toBe(
        false
      );
      expect(await githubForgeGrantRetirementPending(input)).toBe(true);
    } finally {
      if (saved === undefined) delete process.env.GITHUB_USER_FORGE_RETIREMENTS;
      else process.env.GITHUB_USER_FORGE_RETIREMENTS = saved;
      await db
        .delete(user_github_forge_grants)
        .where(eq(user_github_forge_grants.grant_id, grantId));
    }
  });

  it('enforces source and refresh constraints in PostgreSQL', async () => {
    const user = await insertTestUser();
    await connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent });
    for (const change of [
      { refresh_token_encrypted: 'impossible' },
      { credential_source: 'github_app' as const },
      { github_app_type: 'lite' as const },
    ]) {
      await expect(
        db
          .update(user_github_app_tokens)
          .set(change)
          .where(and(eq(user_github_app_tokens.kilo_user_id, user.id)))
      ).rejects.toThrow();
    }
  });
  it('omits the sentinel from logs and errors across encryption, conflict, and upstream failures', async () => {
    const logs = [
      jest.spyOn(console, 'error').mockImplementation(() => {}),
      jest.spyOn(console, 'warn').mockImplementation(() => {}),
      jest.spyOn(console, 'log').mockImplementation(() => {}),
    ];
    const user = await insertTestUser();
    await connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent });
    const before = await rows(user.id);
    const failures: unknown[] = [];
    const capture = async (operation: Promise<unknown>) => {
      try {
        await operation;
      } catch (error) {
        failures.push(error);
      }
    };
    await capture(connectProvidedGitHubToken(user.id, { token: sentinel, expected: absent }));
    request.mockRejectedValueOnce(new Error(sentinel));
    await capture(
      connectProvidedGitHubToken(user.id, { token: sentinel, expected: await current(user.id) })
    );
    mockEncryptionConfigured = false;
    await capture(
      connectProvidedGitHubToken(user.id, { token: sentinel, expected: await current(user.id) })
    );
    expect(failures).toHaveLength(3);
    expect(failures.map(error => String(error)).join(' ')).not.toContain(sentinel);
    expect(JSON.stringify(failures)).not.toContain(sentinel);
    expect(JSON.stringify(logs.map(log => log.mock.calls))).not.toContain(sentinel);
    expect(await rows(user.id)).toEqual(before);
  });
});
