import { describe, test, expect, beforeAll, afterEach } from '@jest/globals';
import { createCallerForUser, createUtsBearerCallerForUser } from '@/routers/test-utils';
import { insertTestUser } from '@kilocode/web-shared/tests/helpers/user.helper';
import { createTestOrganization } from '@kilocode/web-shared/tests/helpers/organization.helper';
import { addUserToOrganization } from '@kilocode/web-shared/lib/organizations/organizations';
import { db, pool } from '@kilocode/web-shared/lib/drizzle';
import {
  agent_environment_profiles,
  agent_environment_profile_vars,
  agent_environment_profile_commands,
  agent_environment_profile_agents,
  agent_environment_profile_repo_bindings,
  cloud_agent_webhook_triggers,
  cli_sessions_v2,
} from '@kilocode/db/schema';
import { and, eq } from 'drizzle-orm';
import {
  bindProfileToRepo,
  createProfileWithContent,
  getCommandsForSession,
  MASKED_SECRET_VALUE,
  MAX_OWNER_PROFILES,
  MAX_PROFILE_COMMANDS,
  MAX_PROFILE_COMMAND_LENGTH,
  MAX_PROFILE_KILO_COMMANDS,
  MAX_PROFILE_VARS,
  setCommands,
} from '@kilocode/cloud-agent-profile';
import { AGENT_ENV_VARS_PUBLIC_KEY } from '@kilocode/web-shared/lib/config.server';
import type { User, Organization } from '@kilocode/db/schema';
import type * as ProfileModule from '@kilocode/cloud-agent-profile';
import type { PoolClient } from 'pg';
import { DrizzleQueryError } from 'drizzle-orm';
import { TRPCError } from '@trpc/server';

/**
 * The router reaches `createProfileWithContent`, `createCustomSkill` and
 * `updateSkill` through the package namespace, so replacing those exports puts
 * a driver-shaped failure at the service boundary. Every other export stays the
 * real module, and the default implementations are the real services, so no
 * other case in this file changes.
 *
 * The factory delegates through arrow closures, so it reads no `const` binding
 * while the mock registers: the module is first required during this file's own
 * imports, before the declarations below have run.
 */
jest.mock('@kilocode/cloud-agent-profile', () => {
  const actual: Record<string, unknown> = jest.requireActual('@kilocode/cloud-agent-profile');
  return {
    ...actual,
    createProfileWithContent: (...args: Parameters<typeof realCreateProfileWithContent>) =>
      createProfileWithContentMock(...args),
    createCustomSkill: (...args: Parameters<typeof realCreateCustomSkill>) =>
      createCustomSkillMock(...args),
    updateSkill: (...args: Parameters<typeof realUpdateSkill>) => updateSkillMock(...args),
  };
});

const realProfileModule = jest.requireActual<typeof ProfileModule>('@kilocode/cloud-agent-profile');
const realCreateProfileWithContent = realProfileModule.createProfileWithContent;
const realCreateCustomSkill = realProfileModule.createCustomSkill;
const realUpdateSkill = realProfileModule.updateSkill;

const createProfileWithContentMock = jest.fn(realCreateProfileWithContent);
const createCustomSkillMock = jest.fn(realCreateCustomSkill);
const updateSkillMock = jest.fn(realUpdateSkill);

// A queued once-value that a case never reached would fire inside the next one.
afterEach(() => {
  createProfileWithContentMock.mockReset();
  createProfileWithContentMock.mockImplementation(realCreateProfileWithContent);
  createCustomSkillMock.mockReset();
  createCustomSkillMock.mockImplementation(realCreateCustomSkill);
  updateSkillMock.mockReset();
  updateSkillMock.mockImplementation(realUpdateSkill);
});

/** A `pg` driver error: SQLSTATE and index name on the same object. */
function postgresConstraintError(code: string, constraint: string): Error {
  const error = new Error('duplicate key value violates unique constraint');
  return Object.assign(error, { code, constraint });
}

/**
 * The error a service call rejects with once Drizzle has wrapped a driver
 * failure twice: the transaction wraps the failing statement, and the failing
 * statement wraps the driver error that carries the index name.
 */
function wrappedConstraintError(code: string, constraint: string): DrizzleQueryError {
  const statement = new DrizzleQueryError(
    'insert into "agent_environment_profile_vars" ("profile_id", "key") values ($1, $2)',
    ['profile', 'DUPLICATE_KEY'],
    postgresConstraintError(code, constraint)
  );
  return new DrizzleQueryError('insert into "agent_environment_profiles"', [], statement);
}

const sleep = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

/**
 * Poll `pg_locks` until `expected` other backends of this test connection are
 * blocked on a lock. Observing the lock waits proves the operations actually
 * overlapped instead of assuming it from a fixed sleep.
 */
async function waitForBlockedLockWaiters(client: PoolClient, expected: number): Promise<void> {
  const deadline = Date.now() + 10_000;
  for (;;) {
    const { rows } = await client.query<{ n: number }>(
      `SELECT count(DISTINCT locked.pid)::int AS n
         FROM pg_locks locked
         JOIN pg_stat_activity activity ON activity.pid = locked.pid
        WHERE NOT locked.granted
          AND activity.datname = current_database()
          AND activity.application_name = current_setting('application_name')
          AND locked.pid <> pg_backend_pid()`
    );
    if (rows[0].n >= expected) return;
    if (Date.now() > deadline) {
      const diagnostics = await client.query<{ wait: string | null; query: string }>(
        `SELECT wait_event_type || ':' || coalesce(wait_event, '') AS wait, query
           FROM pg_stat_activity
          WHERE datname = current_database() AND pid <> pg_backend_pid()`
      );
      throw new Error(
        `timed out waiting for ${expected} lock waiters; activity: ${JSON.stringify(diagnostics.rows)}`
      );
    }
    await sleep(20);
  }
}

/** Release a held test transaction even when an assertion failed mid-test. */
async function rollbackQuietly(client: PoolClient): Promise<void> {
  try {
    await client.query('ROLLBACK');
  } catch {
    // Already committed or rolled back; nothing left to release.
  }
}

describe('Agent Profiles Router', () => {
  let ownerUser: User;
  let adminUser: User;
  let memberUser: User;
  let billingManagerUser: User;
  let otherUser: User;
  let organizationA: Organization;

  beforeAll(async () => {
    // Create test users
    ownerUser = await insertTestUser({
      google_user_email: 'agent-profiles-owner@example.com',
      google_user_name: 'Agent Profiles Owner',
    });

    adminUser = await insertTestUser({
      google_user_email: 'agent-profiles-admin@example.com',
      google_user_name: 'Agent Profiles Admin',
    });

    memberUser = await insertTestUser({
      google_user_email: 'agent-profiles-member@example.com',
      google_user_name: 'Agent Profiles Member',
    });

    billingManagerUser = await insertTestUser({
      google_user_email: 'agent-profiles-billing@example.com',
      google_user_name: 'Agent Profiles Billing Manager',
    });

    otherUser = await insertTestUser({
      google_user_email: 'agent-profiles-other@example.com',
      google_user_name: 'Other User',
    });

    // Create test organization
    organizationA = await createTestOrganization('Agent Profiles Test Org', ownerUser.id, 100000);

    // Add members to organization
    await addUserToOrganization(organizationA.id, adminUser.id, 'admin');
    await addUserToOrganization(organizationA.id, memberUser.id, 'member');
    await addUserToOrganization(organizationA.id, billingManagerUser.id, 'billing_manager');
  });

  afterEach(async () => {
    // Trigger rows hold the profile FK (`ON DELETE RESTRICT`), so they go first.
    await db
      .delete(cloud_agent_webhook_triggers)
      .where(eq(cloud_agent_webhook_triggers.user_id, ownerUser.id));

    // Clean up profiles after each test
    // First delete vars and commands (due to FK constraints)
    const profiles = await db
      .select({ id: agent_environment_profiles.id })
      .from(agent_environment_profiles);

    for (const profile of profiles) {
      await db.delete(cli_sessions_v2).where(eq(cli_sessions_v2.profile_id, profile.id));
      await db
        .delete(agent_environment_profile_vars)
        .where(eq(agent_environment_profile_vars.profile_id, profile.id));
      await db
        .delete(agent_environment_profile_commands)
        .where(eq(agent_environment_profile_commands.profile_id, profile.id));
    }

    // Then delete profiles
    await db
      .delete(agent_environment_profiles)
      .where(eq(agent_environment_profiles.owned_by_user_id, ownerUser.id));
    await db
      .delete(agent_environment_profiles)
      .where(eq(agent_environment_profiles.owned_by_user_id, memberUser.id));
    await db
      .delete(agent_environment_profiles)
      .where(eq(agent_environment_profiles.owned_by_user_id, otherUser.id));
    await db
      .delete(agent_environment_profiles)
      .where(eq(agent_environment_profiles.owned_by_organization_id, organizationA.id));
  });

  describe('User Profiles', () => {
    describe('create', () => {
      test('should create a new user profile', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const result = await caller.agentProfiles.create({
          name: 'My Profile',
          description: 'Test profile description',
        });

        expect(result.id).toBeDefined();

        // Verify profile exists in database
        const [dbProfile] = await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, result.id));

        expect(dbProfile).toBeDefined();
        expect(dbProfile.name).toBe('My Profile');
        expect(dbProfile.description).toBe('Test profile description');
        expect(dbProfile.owned_by_user_id).toBe(ownerUser.id);
        expect(dbProfile.owned_by_organization_id).toBeNull();
      });

      test('should create profile without description', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const result = await caller.agentProfiles.create({
          name: 'Minimal Profile',
        });

        expect(result.id).toBeDefined();

        const [dbProfile] = await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, result.id));

        expect(dbProfile.description).toBeNull();
      });

      test('should allow an organization member to create a personal profile', async () => {
        const caller = await createCallerForUser(memberUser.id);

        const result = await caller.agentProfiles.create({
          name: 'Member Personal Profile',
        });

        const [dbProfile] = await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, result.id));

        expect(dbProfile.owned_by_user_id).toBe(memberUser.id);
        expect(dbProfile.owned_by_organization_id).toBeNull();
      });

      /**
       * Creating a profile together with its content is one transaction: the
       * vars, the commands and the default flag land with the profile row, or
       * a rejected payload leaves nothing behind.
       */
      describe('with content', () => {
        /** Every var row held by any profile this owner has. */
        async function countOwnerVars(userId: string): Promise<number> {
          const rows = await db
            .select({ id: agent_environment_profile_vars.id })
            .from(agent_environment_profile_vars)
            .innerJoin(
              agent_environment_profiles,
              eq(agent_environment_profile_vars.profile_id, agent_environment_profiles.id)
            )
            .where(eq(agent_environment_profiles.owned_by_user_id, userId));
          return rows.length;
        }

        /** The var rows one profile holds, keyed by nothing else. */
        async function countProfileVars(profileId: string): Promise<number> {
          const rows = await db
            .select({ id: agent_environment_profile_vars.id })
            .from(agent_environment_profile_vars)
            .where(eq(agent_environment_profile_vars.profile_id, profileId));
          return rows.length;
        }

        test('stores vars, commands and the default flag in one create', async () => {
          const caller = await createCallerForUser(ownerUser.id);

          const { id } = await caller.agentProfiles.create({
            name: 'Composite Profile',
            vars: [
              { key: 'PLAIN_VAR', value: 'plain-value', isSecret: false },
              { key: 'SECRET_VAR', value: 'the-plaintext', isSecret: true },
            ],
            commands: ['npm ci', 'npm run build'],
            setAsDefault: true,
          });

          const profile = await caller.agentProfiles.get({ profileId: id });
          expect(profile.vars.map(variable => variable.key)).toEqual(['PLAIN_VAR', 'SECRET_VAR']);
          expect(profile.vars.find(variable => variable.key === 'PLAIN_VAR')?.value).toBe(
            'plain-value'
          );
          expect(profile.vars.find(variable => variable.key === 'SECRET_VAR')?.value).toBe('***');
          expect(profile.commands.map(row => row.command)).toEqual(['npm ci', 'npm run build']);
          expect(profile.isDefault).toBe(true);

          const storedSecret = await db
            .select({
              value: agent_environment_profile_vars.value,
              isSecret: agent_environment_profile_vars.is_secret,
            })
            .from(agent_environment_profile_vars)
            .where(eq(agent_environment_profile_vars.profile_id, id));
          const secretRow = storedSecret.find(row => row.isSecret);
          expect(secretRow).toBeDefined();
          expect(secretRow?.value).not.toBe('the-plaintext');
          expect(() => JSON.parse(secretRow?.value ?? '')).not.toThrow();
          expect(JSON.parse(secretRow?.value ?? '{}')).toMatchObject({
            algorithm: expect.any(String),
            encryptedData: expect.any(String),
            encryptedDEK: expect.any(String),
          });
        });

        test('leaves no profile when a var key is invalid or duplicated', async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const varsBefore = await countOwnerVars(ownerUser.id);

          await expect(
            caller.agentProfiles.create({
              name: 'Invalid Key Profile',
              vars: [
                { key: 'GOOD_KEY', value: 'value', isSecret: false },
                { key: 'bad-key', value: 'value', isSecret: false },
              ],
            })
          ).rejects.toThrow('Invalid environment variable key');

          await expect(
            caller.agentProfiles.create({
              name: 'Duplicate Key Profile',
              vars: [
                { key: 'SAME_KEY', value: 'first', isSecret: false },
                { key: 'SAME_KEY', value: 'second', isSecret: true },
              ],
            })
          ).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: 'Duplicate environment variable key',
          });

          const listed = await caller.agentProfiles.list({});
          expect(listed.some(profile => profile.name === 'Invalid Key Profile')).toBe(false);
          expect(listed.some(profile => profile.name === 'Duplicate Key Profile')).toBe(false);
          expect(await countOwnerVars(ownerUser.id)).toBe(varsBefore);
        });

        test('stores a network secret with its delivery mode and policy', async () => {
          const caller = await createCallerForUser(ownerUser.id);

          const { id } = await caller.agentProfiles.create({
            name: 'Network Secret Profile',
            vars: [
              { key: 'PLAIN_VAR', value: 'plain-value', isSecret: false },
              {
                key: 'SERVICE_TOKEN',
                value: 'the-network-plaintext',
                isSecret: true,
                networkSecret: { allowedHosts: ['registry.example.com'], locations: ['header'] },
              },
            ],
          });

          const rows = await db
            .select({
              key: agent_environment_profile_vars.key,
              value: agent_environment_profile_vars.value,
              isSecret: agent_environment_profile_vars.is_secret,
              delivery: agent_environment_profile_vars.delivery,
              allowedHosts: agent_environment_profile_vars.allowed_hosts,
              locations: agent_environment_profile_vars.injection_locations,
            })
            .from(agent_environment_profile_vars)
            .where(eq(agent_environment_profile_vars.profile_id, id));

          const networkRow = rows.find(row => row.key === 'SERVICE_TOKEN');
          expect(networkRow).toMatchObject({
            isSecret: true,
            delivery: 'network',
            allowedHosts: ['registry.example.com'],
            locations: ['header'],
          });
          expect(networkRow?.value).not.toBe('the-network-plaintext');
          expect(JSON.parse(networkRow?.value ?? '{}')).toMatchObject({
            network: {
              algorithm: 'rsa-aes-256-gcm',
              encryptedData: expect.any(String),
              encryptedDEK: expect.any(String),
            },
          });

          // The env variable of the same payload keeps env delivery.
          expect(rows.find(row => row.key === 'PLAIN_VAR')).toMatchObject({
            delivery: 'env',
            allowedHosts: null,
            locations: null,
          });

          const profile = await caller.agentProfiles.get({ profileId: id });
          expect(profile.vars.find(variable => variable.key === 'SERVICE_TOKEN')?.value).toBe(
            '***'
          );
          expect(profile.vars.find(variable => variable.key === 'SERVICE_TOKEN')?.delivery).toBe(
            'network'
          );
        });

        test('refuses a create past the network secret cap without storing a profile', async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const varsBefore = await countOwnerVars(ownerUser.id);
          // The environment var cap is higher than the network secret cap, so a
          // payload this long reaches the delivery rule instead of the var cap.
          const tooManySecrets = Array.from({ length: 21 }, (_, index) => ({
            key: `SECRET_${String(index)}`,
            value: 'value',
            isSecret: true,
            networkSecret: {
              allowedHosts: ['registry.example.com'],
              locations: ['header' as const],
            },
          }));

          await expect(
            caller.agentProfiles.create({
              name: 'Over Cap Network Secrets',
              vars: tooManySecrets,
            })
          ).rejects.toMatchObject({
            code: 'BAD_REQUEST',
            message: 'Maximum 20 network secrets allowed',
          });

          const listed = await caller.agentProfiles.list({});
          expect(listed.some(profile => profile.name === 'Over Cap Network Secrets')).toBe(false);
          expect(await countOwnerVars(ownerUser.id)).toBe(varsBefore);
        });

        test('leaves the previous default intact when a var write fails', async () => {
          const caller = await createCallerForUser(ownerUser.id);

          const { id: previousDefaultId } = await caller.agentProfiles.create({
            name: 'Previous Default',
            setAsDefault: true,
          });

          // A secret with no configured public key throws after the profile row
          // is inserted, so only the transaction rollback can keep the old state.
          await expect(
            createProfileWithContent(db, '', { type: 'user', id: ownerUser.id }, ownerUser.id, {
              name: 'Broken Default',
              vars: [{ key: 'SECRET_VAR', value: 'the-plaintext', isSecret: true }],
              setAsDefault: true,
            })
          ).rejects.toThrow('Agent environment encryption key not configured');

          const previousDefault = await caller.agentProfiles.get({
            profileId: previousDefaultId,
          });
          expect(previousDefault.isDefault).toBe(true);

          const listed = await caller.agentProfiles.list({});
          expect(listed.some(profile => profile.name === 'Broken Default')).toBe(false);
        });

        test('refuses an over-cap var list without storing a profile', async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const varsBefore = await countOwnerVars(ownerUser.id);
          const overCapVars = Array.from({ length: MAX_PROFILE_VARS + 1 }, (_, index) => ({
            key: `VAR_${String(index)}`,
            value: 'value',
            isSecret: false,
          }));

          // The routing schema bounds the payload, so a list this long never
          // reaches the service through the procedure.
          await expect(
            caller.agentProfiles.create({ name: 'Over Cap Profile', vars: overCapVars })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

          // The service holds the same cap for callers that bypass the schema.
          await expect(
            createProfileWithContent(
              db,
              AGENT_ENV_VARS_PUBLIC_KEY,
              { type: 'user', id: ownerUser.id },
              ownerUser.id,
              { name: 'Over Cap Profile', vars: overCapVars }
            )
          ).rejects.toMatchObject({
            code: 'PRECONDITION_FAILED',
            message: `Profiles are limited to ${String(MAX_PROFILE_VARS)} variables`,
          });

          const listed = await caller.agentProfiles.list({});
          expect(listed.some(profile => profile.name === 'Over Cap Profile')).toBe(false);
          expect(await countOwnerVars(ownerUser.id)).toBe(varsBefore);
        });

        test('refuses an over-cap command list without storing a profile', async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const overCapCommands = Array.from({ length: MAX_PROFILE_COMMANDS + 1 }, () => 'npm ci');

          // The routing schema bounds the payload, so a list this long never
          // reaches the service through the procedure.
          await expect(
            caller.agentProfiles.create({ name: 'Over Cap Commands', commands: overCapCommands })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

          // The service holds the same cap for callers that bypass the schema.
          await expect(
            createProfileWithContent(
              db,
              AGENT_ENV_VARS_PUBLIC_KEY,
              { type: 'user', id: ownerUser.id },
              ownerUser.id,
              { name: 'Over Cap Commands', commands: overCapCommands }
            )
          ).rejects.toMatchObject({
            code: 'PRECONDITION_FAILED',
            message: `Profiles are limited to ${String(MAX_PROFILE_COMMANDS)} setup commands`,
          });

          const listed = await caller.agentProfiles.list({});
          expect(listed.some(profile => profile.name === 'Over Cap Commands')).toBe(false);
        });

        test('refuses a command past the length cap without storing a profile', async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const tooLong = ['x'.repeat(MAX_PROFILE_COMMAND_LENGTH + 1)];

          await expect(
            caller.agentProfiles.create({ name: 'Long Command', commands: tooLong })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

          await expect(
            createProfileWithContent(
              db,
              AGENT_ENV_VARS_PUBLIC_KEY,
              { type: 'user', id: ownerUser.id },
              ownerUser.id,
              { name: 'Long Command', commands: tooLong }
            )
          ).rejects.toMatchObject({
            code: 'PRECONDITION_FAILED',
            message: `Setup commands are limited to ${String(MAX_PROFILE_COMMAND_LENGTH)} characters`,
          });

          const listed = await caller.agentProfiles.list({});
          expect(listed.some(profile => profile.name === 'Long Command')).toBe(false);
        });

        test('refuses a duplicate name with CONFLICT and leaves the first profile intact', async () => {
          const caller = await createCallerForUser(ownerUser.id);

          const { id: firstId } = await caller.agentProfiles.create({
            name: 'Duplicate Name Profile',
            vars: [
              { key: 'PLAIN_VAR', value: 'plain-value', isSecret: false },
              { key: 'OTHER_VAR', value: 'other-value', isSecret: false },
            ],
            commands: ['npm ci'],
          });
          const varsBefore = await countProfileVars(firstId);

          await expect(
            caller.agentProfiles.create({
              name: 'Duplicate Name Profile',
              vars: [{ key: 'DIFFERENT_VAR', value: 'different-value', isSecret: false }],
              commands: ['npm run build'],
              setAsDefault: true,
            })
          ).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'A profile with this name already exists',
          });

          const listed = await caller.agentProfiles.list({});
          expect(listed.filter(profile => profile.name === 'Duplicate Name Profile')).toHaveLength(
            1
          );
          expect(await countProfileVars(firstId)).toBe(varsBefore);

          const firstProfile = await caller.agentProfiles.get({ profileId: firstId });
          expect(firstProfile.vars.map(variable => variable.key)).toEqual([
            'OTHER_VAR',
            'PLAIN_VAR',
          ]);
          expect(firstProfile.commands.map(row => row.command)).toEqual(['npm ci']);
        });

        test('replaces an existing default when a create sets the default', async () => {
          const caller = await createCallerForUser(ownerUser.id);

          const { id: previousDefaultId } = await caller.agentProfiles.create({
            name: 'Existing Default',
            setAsDefault: true,
          });

          const { id: newDefaultId } = await caller.agentProfiles.create({
            name: 'New Default',
            setAsDefault: true,
          });

          // One default per owner, enforced by the partial unique index; the
          // count asserts the create's clear-then-set left exactly one.
          const defaults = await db
            .select({ id: agent_environment_profiles.id })
            .from(agent_environment_profiles)
            .where(
              and(
                eq(agent_environment_profiles.owned_by_user_id, ownerUser.id),
                eq(agent_environment_profiles.is_default, true)
              )
            );
          expect(defaults.map(row => row.id)).toEqual([newDefaultId]);

          const listed = await caller.agentProfiles.list({});
          const defaultProfiles = listed.filter(profile => profile.isDefault);
          expect(defaultProfiles).toHaveLength(1);
          expect(defaultProfiles[0]?.id).toBe(newDefaultId);

          const previousDefault = await caller.agentProfiles.get({ profileId: previousDefaultId });
          expect(previousDefault.isDefault).toBe(false);
        });
      });

      /**
       * A create answers a CONFLICT whose sentence names the real problem. Only
       * the per-owner profile name index earns the duplicate-name sentence;
       * every other 23505 on this path must keep a different sentence, or the
       * dialog tells the user to rename a profile that collided on a variable
       * key.
       *
       * The var-key index cannot collide through the procedure: the payload
       * rules reject a duplicate key, and a new profile holds no other rows. The
       * refusal is injected at the service boundary in the shape Drizzle throws,
       * with the index name two `.cause` levels below the top error.
       */
      describe('constraint refusals', () => {
        async function ownerProfileIds(userId: string): Promise<string[]> {
          const rows = await db
            .select({ id: agent_environment_profiles.id })
            .from(agent_environment_profiles)
            .where(eq(agent_environment_profiles.owned_by_user_id, userId));
          return rows.map(row => row.id);
        }

        test('answers a non-name unique violation without the name sentence', async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const profilesBefore = await ownerProfileIds(ownerUser.id);

          createProfileWithContentMock.mockRejectedValueOnce(
            wrappedConstraintError('23505', 'UQ_agent_env_profile_vars_profile_key')
          );

          const refusal = await caller.agentProfiles
            .create({
              name: 'Var Key Collision',
              vars: [{ key: 'API_KEY', value: 'value', isSecret: false }],
            })
            .then(
              () => null,
              (error: unknown) => error
            );

          expect(refusal).toBeInstanceOf(TRPCError);
          if (!(refusal instanceof TRPCError)) throw new Error('create must reject a TRPCError');

          // Pre-fix every 23505 answered the duplicate-name sentence, which sent
          // the user to rename a profile that collided on a variable key.
          expect(refusal.code).toBe('CONFLICT');
          expect(refusal.message.length).toBeGreaterThan(0);
          expect(refusal.message).not.toBe('A profile with this name already exists');

          expect(await ownerProfileIds(ownerUser.id)).toEqual(profilesBefore);

          const listed = await caller.agentProfiles.list({});
          expect(listed.some(profile => profile.name === 'Var Key Collision')).toBe(false);
        });

        test('keeps the duplicate-name sentence for the profile name index', async () => {
          const caller = await createCallerForUser(ownerUser.id);

          createProfileWithContentMock.mockRejectedValueOnce(
            wrappedConstraintError('23505', 'UQ_agent_env_profiles_user_name')
          );

          await expect(
            caller.agentProfiles.create({ name: 'Name Collision' })
          ).rejects.toMatchObject({
            code: 'CONFLICT',
            message: 'A profile with this name already exists',
          });
        });
      });
    });

    describe('skill name conflicts', () => {
      const SKILL_NAME_CONSTRAINT = 'UQ_agent_env_profile_skills_profile_name';
      const SKILL_ID = '11111111-1111-4111-8111-111111111111';

      for (const [label, makeError] of [
        ['direct PG error', () => postgresConstraintError('23505', SKILL_NAME_CONSTRAINT)],
        ['Drizzle-wrapped error', () => wrappedConstraintError('23505', SKILL_NAME_CONSTRAINT)],
      ] as const) {
        test(`createCustomSkill maps a ${label} to CONFLICT`, async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const { id: profileId } = await caller.agentProfiles.create({
            name: 'Skill Create Conflict',
          });
          createCustomSkillMock.mockRejectedValueOnce(makeError());

          await expect(
            caller.agentProfiles.createCustomSkill({
              profileId,
              name: 'deploy',
              rawMarkdown: '# deploy',
            })
          ).rejects.toMatchObject({
            code: 'CONFLICT',
            message: "A skill named 'deploy' already exists in this profile",
          });
        });

        test(`updateSkill maps a ${label} to CONFLICT`, async () => {
          const caller = await createCallerForUser(ownerUser.id);
          const { id: profileId } = await caller.agentProfiles.create({
            name: 'Skill Rename Conflict',
          });
          updateSkillMock.mockRejectedValueOnce(makeError());

          await expect(
            caller.agentProfiles.updateSkill({
              profileId,
              skillId: SKILL_ID,
              name: 'deploy',
            })
          ).rejects.toMatchObject({
            code: 'CONFLICT',
            message: "A skill named 'deploy' already exists in this profile",
          });
        });
      }

      test('skill writes propagate unrelated database errors', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Skill Unrelated Error',
        });
        const databaseError = Object.assign(new Error('connection terminated'), {
          code: '08006',
        });

        createCustomSkillMock.mockRejectedValueOnce(databaseError);
        await expect(
          caller.agentProfiles.createCustomSkill({
            profileId,
            name: 'deploy',
            rawMarkdown: '# deploy',
          })
        ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

        createCustomSkillMock.mockRejectedValueOnce(
          postgresConstraintError('23505', 'UQ_agent_env_profile_vars_profile_key')
        );
        await expect(
          caller.agentProfiles.createCustomSkill({
            profileId,
            name: 'deploy',
            rawMarkdown: '# deploy',
          })
        ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });

        updateSkillMock.mockRejectedValueOnce(databaseError);
        await expect(
          caller.agentProfiles.updateSkill({
            profileId,
            skillId: SKILL_ID,
            name: 'deploy',
          })
        ).rejects.toMatchObject({ code: 'INTERNAL_SERVER_ERROR' });
      });
    });

    describe('list', () => {
      test('should return empty array when user has no profiles', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const result = await caller.agentProfiles.list({});

        expect(result).toEqual([]);
      });

      test('should return user profiles with counts', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        // Create a profile
        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Test Profile',
        });

        // Add a var
        await caller.agentProfiles.setVar({
          profileId,
          key: 'TEST_VAR',
          value: 'test-value',
          isSecret: false,
        });

        // Add commands
        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['npm install', 'npm test'],
        });

        const result = await caller.agentProfiles.list({});

        expect(result).toHaveLength(1);
        expect(result[0].name).toBe('Test Profile');
        expect(result[0].varCount).toBe(1);
        expect(result[0].commandCount).toBe(2);
      });

      test('should only return profiles owned by the user', async () => {
        const callerA = await createCallerForUser(ownerUser.id);
        const callerB = await createCallerForUser(otherUser.id);

        // Create profiles for both users
        await callerA.agentProfiles.create({ name: 'Owner Profile' });
        await callerB.agentProfiles.create({ name: 'Other Profile' });

        // Each user should only see their own profiles
        const resultA = await callerA.agentProfiles.list({});
        const resultB = await callerB.agentProfiles.list({});

        expect(resultA).toHaveLength(1);
        expect(resultA[0].name).toBe('Owner Profile');

        expect(resultB).toHaveLength(1);
        expect(resultB[0].name).toBe('Other Profile');
      });
    });

    describe('get', () => {
      test('should return profile with vars and commands', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Full Profile',
          description: 'A complete profile',
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'API_KEY',
          value: 'secret-key',
          isSecret: true,
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'DEBUG',
          value: 'true',
          isSecret: false,
        });

        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['npm install'],
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.id).toBe(profileId);
        expect(result.name).toBe('Full Profile');
        expect(result.description).toBe('A complete profile');
        expect(result.lastUsedAt).toBeNull();
        expect(result.vars).toHaveLength(2);
        expect(result.commands).toHaveLength(1);

        // Secret value should be masked
        const secretVar = result.vars.find(v => v.key === 'API_KEY');
        expect(secretVar?.value).toBe('***');
        expect(secretVar?.isSecret).toBe(true);

        // Non-secret value should be visible
        const debugVar = result.vars.find(v => v.key === 'DEBUG');
        expect(debugVar?.value).toBe('true');
        expect(debugVar?.isSecret).toBe(false);
      });

      test.each(['personal', 'organization'] as const)(
        'should return the latest session activity for a %s profile',
        async ownerType => {
          const caller = await createCallerForUser(ownerUser.id);
          const organizationId = ownerType === 'organization' ? organizationA.id : undefined;
          const { id: profileId } = await caller.agentProfiles.create({
            name: 'Used Profile',
            organizationId,
          });
          const { id: otherProfileId } = await caller.agentProfiles.create({
            name: 'Other Profile',
            organizationId,
          });
          await db.insert(cli_sessions_v2).values([
            {
              session_id: `${profileId}-older`,
              kilo_user_id: ownerUser.id,
              profile_id: profileId,
              organization_id: organizationId,
              created_at: '2026-04-28 01:16:12.945+00',
              last_activity_at: '2026-04-29 01:16:12.945+00',
              updated_at: '2026-05-02 01:16:12.945+00',
            },
            {
              session_id: `${profileId}-latest`,
              kilo_user_id: ownerType === 'organization' ? memberUser.id : ownerUser.id,
              profile_id: profileId,
              organization_id: organizationId,
              created_at: '2026-04-29 00:00:00+00',
              last_activity_at: '2026-04-30 01:16:12.945+00',
            },
            {
              session_id: `${otherProfileId}-unrelated`,
              kilo_user_id: ownerUser.id,
              profile_id: otherProfileId,
              created_at: '2026-05-01 01:16:12.945+00',
            },
          ]);

          const result = await caller.agentProfiles.get({ profileId, organizationId });

          expect(result.lastUsedAt).toBe('2026-04-30T01:16:12.945Z');
        }
      );

      test('should use session creation when activity has not been recorded', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({
          name: 'New Session Profile',
        });
        await db.insert(cli_sessions_v2).values({
          session_id: `${profileId}-new`,
          kilo_user_id: ownerUser.id,
          profile_id: profileId,
          created_at: '2026-04-29 01:16:12.945+00',
          updated_at: '2026-05-01 01:16:12.945+00',
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.lastUsedAt).toBe('2026-04-29T01:16:12.945Z');
      });

      test('should throw NOT_FOUND for non-existent profile', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const nonExistentId = '00000000-0000-0000-0000-000000000000';

        await expect(caller.agentProfiles.get({ profileId: nonExistentId })).rejects.toThrow(
          'Profile not found'
        );
      });

      test('should throw NOT_FOUND when accessing another user profile', async () => {
        const callerA = await createCallerForUser(ownerUser.id);
        const callerB = await createCallerForUser(otherUser.id);

        const { id: profileId } = await callerA.agentProfiles.create({
          name: 'Private Profile',
        });

        await expect(callerB.agentProfiles.get({ profileId })).rejects.toThrow('Profile not found');
      });
    });

    describe('overview', () => {
      test('should count a profile collection without transferring it', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Heavy Profile',
          description: 'Counts only',
        });
        await caller.agentProfiles.setVar({
          profileId,
          key: 'PLAIN',
          value: 'value',
          isSecret: false,
        });
        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['npm install', 'npm test'],
        });
        await caller.agentProfiles.createCustomSkill({
          profileId,
          name: 'heavy-skill',
          rawMarkdown: `# Heavy\n\n${'body '.repeat(2000)}`,
        });
        await caller.agentProfiles.createAgent({
          profileId,
          slug: 'helper',
          name: 'Helper',
          config: {},
        });

        const overview = await caller.agentProfiles.overview({ profileId });

        expect(overview).toMatchObject({
          id: profileId,
          name: 'Heavy Profile',
          description: 'Counts only',
          varCount: 1,
          commandCount: 2,
          skillCount: 1,
          agentCount: 1,
          mcpServerCount: 0,
          kiloCommandCount: 0,
          instructionCount: 0,
          lastUsedAt: null,
        });
        // The overview answers counts; the collection payloads stay behind
        // `get`, so the response cannot grow with their contents.
        expect(Object.keys(overview).sort()).toEqual(
          [
            'agentCount',
            'commandCount',
            'createdAt',
            'description',
            'id',
            'instructionCount',
            'isDefault',
            'kiloCommandCount',
            'lastUsedAt',
            'mcpServerCount',
            'name',
            'skillCount',
            'updatedAt',
            'varCount',
          ].sort()
        );
      });

      test('should report the latest session activity for a profile overview', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Used Profile',
        });
        await db.insert(cli_sessions_v2).values([
          {
            session_id: `${profileId}-older`,
            kilo_user_id: ownerUser.id,
            profile_id: profileId,
            created_at: '2026-04-28 01:16:12.945+00',
            last_activity_at: '2026-04-29 01:16:12.945+00',
            updated_at: '2026-05-02 01:16:12.945+00',
          },
          {
            session_id: `${profileId}-latest`,
            kilo_user_id: ownerUser.id,
            profile_id: profileId,
            created_at: '2026-04-29 00:00:00+00',
            last_activity_at: '2026-04-30 01:16:12.945+00',
          },
        ]);

        const overview = await caller.agentProfiles.overview({ profileId });

        expect(overview.lastUsedAt).toBe('2026-04-30T01:16:12.945Z');
      });

      test('should throw NOT_FOUND when accessing another user profile', async () => {
        const callerA = await createCallerForUser(ownerUser.id);
        const callerB = await createCallerForUser(otherUser.id);

        const { id: profileId } = await callerA.agentProfiles.create({ name: 'Private Profile' });

        await expect(callerB.agentProfiles.overview({ profileId })).rejects.toThrow(
          'Profile not found'
        );
      });

      test('should allow org members to read an org profile overview', async () => {
        const ownerCaller = await createCallerForUser(ownerUser.id);
        const memberCaller = await createCallerForUser(memberUser.id);

        const { id: profileId } = await ownerCaller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Shared Org Profile',
        });
        await ownerCaller.agentProfiles.setCommands({
          organizationId: organizationA.id,
          profileId,
          commands: ['npm ci'],
        });

        const overview = await memberCaller.agentProfiles.overview({
          organizationId: organizationA.id,
          profileId,
        });

        expect(overview.name).toBe('Shared Org Profile');
        expect(overview.commandCount).toBe(1);
      });
    });

    describe('agents', () => {
      test('should return only the profile agents', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({ name: 'Agent Profile' });
        await caller.agentProfiles.createAgent({
          profileId,
          slug: 'reviewer',
          name: 'Reviewer',
          config: { mode: 'subagent' },
        });
        await caller.agentProfiles.createCustomSkill({
          profileId,
          name: 'unread-skill',
          rawMarkdown: '# Body',
        });

        const agents = await caller.agentProfiles.agents({ profileId });

        expect(agents.map(agent => agent.slug)).toEqual(['reviewer']);
        expect(agents[0]?.config).toEqual({ mode: 'subagent' });
      });

      test('should throw NOT_FOUND when accessing another user profile', async () => {
        const callerA = await createCallerForUser(ownerUser.id);
        const callerB = await createCallerForUser(otherUser.id);

        const { id: profileId } = await callerA.agentProfiles.create({ name: 'Private Profile' });

        await expect(callerB.agentProfiles.agents({ profileId })).rejects.toThrow(
          'Profile not found'
        );
      });
    });

    describe('effectiveAgents', () => {
      test('resolves an explicit profile and its agents in slug order', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Custom modes' });
        await caller.agentProfiles.createAgent({
          profileId,
          slug: 'reviewer',
          name: 'Reviewer',
          config: {},
        });
        await caller.agentProfiles.createAgent({
          profileId,
          slug: 'helper',
          name: 'Helper',
          config: {},
        });

        const result = await caller.agentProfiles.effectiveAgents({ profileId });

        expect(result).toMatchObject({ profileId, ownerType: 'user' });
        expect(result.agents.map(agent => agent.slug)).toEqual(['helper', 'reviewer']);
      });

      test('resolves the personal default when no profile is recorded', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        await expect(caller.agentProfiles.effectiveAgents({})).resolves.toEqual({
          profileId: null,
          ownerType: null,
          agents: [],
        });

        const { id: profileId } = await caller.agentProfiles.create({ name: 'Default modes' });
        await caller.agentProfiles.createAgent({
          profileId,
          slug: 'default-agent',
          name: 'Default Agent',
          config: {},
        });
        await caller.agentProfiles.setAsDefault({ profileId });

        const result = await caller.agentProfiles.effectiveAgents({});

        expect(result).toMatchObject({ profileId, ownerType: 'user' });
        expect(result.agents.map(agent => agent.slug)).toEqual(['default-agent']);
      });

      test('throws NOT_FOUND for a missing or another user profile', async () => {
        const callerA = await createCallerForUser(ownerUser.id);
        const callerB = await createCallerForUser(otherUser.id);
        const { id: profileId } = await callerA.agentProfiles.create({ name: 'Private modes' });

        await expect(callerA.agentProfiles.effectiveAgents({ profileId })).resolves.toMatchObject({
          profileId,
        });
        await expect(callerB.agentProfiles.effectiveAgents({ profileId })).rejects.toThrow(
          'Profile not found'
        );
      });
    });

    describe('section reads', () => {
      test('vars returns the masked list for the profile alone', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Vars Profile' });
        await caller.agentProfiles.setVar({
          profileId,
          key: 'PLAIN',
          value: 'visible',
          isSecret: false,
        });
        await caller.agentProfiles.setVar({
          profileId,
          key: 'SECRET',
          value: 'hidden',
          isSecret: true,
        });
        await caller.agentProfiles.setCommands({ profileId, commands: ['npm ci'] });

        const vars = await caller.agentProfiles.vars({ profileId });

        expect(vars.map(variable => variable.key)).toEqual(['PLAIN', 'SECRET']);
        expect(vars.find(variable => variable.key === 'PLAIN')?.value).toBe('visible');
        expect(vars.find(variable => variable.key === 'SECRET')?.value).toBe('***');
      });

      test.each([
        'vars',
        'commands',
        'mcpServers',
        'skills',
        'kiloCommands',
        'instructions',
      ] as const)(
        '%s keeps answering when another collection holds a row the whole-profile read refuses',
        async procedure => {
          const caller = await createCallerForUser(ownerUser.id);
          const { id: profileId } = await caller.agentProfiles.create({ name: 'Mixed Profile' });
          await caller.agentProfiles.setVar({
            profileId,
            key: 'API_BASE',
            value: 'http://localhost:3000',
            isSecret: false,
          });
          // An agent config the response contract rejects (a variant is
          // model-specific). It is not part of any other collection's read.
          await db.insert(agent_environment_profile_agents).values({
            profile_id: profileId,
            slug: 'legacy',
            name: 'Legacy',
            config: { variant: 'fast' },
          });

          await expect(caller.agentProfiles.get({ profileId })).rejects.toThrow();

          const result = await caller.agentProfiles[procedure]({ profileId });
          expect(Array.isArray(result)).toBe(true);
        }
      );

      test('vars lists six variables including secrets', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Full Profile' });
        const keys = ['ALPHA', 'BETA', 'GAMMA', 'DELTA', 'EPSILON', 'ZETA'];
        for (const [index, key] of keys.entries()) {
          await caller.agentProfiles.setVar({
            profileId,
            key,
            value: `value-${String(index)}`,
            isSecret: index % 2 === 1,
          });
        }

        const vars = await caller.agentProfiles.vars({ profileId });

        expect(vars).toHaveLength(keys.length);
        expect(
          vars.map(variable => ({
            key: variable.key,
            value: variable.value,
            isSecret: variable.isSecret,
          }))
        ).toEqual([
          { key: 'ALPHA', value: 'value-0', isSecret: false },
          { key: 'BETA', value: '***', isSecret: true },
          { key: 'DELTA', value: '***', isSecret: true },
          { key: 'EPSILON', value: 'value-4', isSecret: false },
          { key: 'GAMMA', value: 'value-2', isSecret: false },
          { key: 'ZETA', value: '***', isSecret: true },
        ]);
      });

      test('instructions lists the rules files ordered by name', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Rules Profile' });
        await caller.agentProfiles.createInstruction({
          profileId,
          name: 'zeta-rules',
          content: 'Last alphabetically.',
        });
        await caller.agentProfiles.createInstruction({
          profileId,
          name: 'alpha-rules',
          content: 'First alphabetically.',
        });

        const instructions = await caller.agentProfiles.instructions({ profileId });

        expect(instructions.map(instruction => instruction.name)).toEqual([
          'alpha-rules',
          'zeta-rules',
        ]);
        expect(instructions.map(instruction => instruction.content)).toEqual([
          'First alphabetically.',
          'Last alphabetically.',
        ]);
      });

      test.each([
        'vars',
        'commands',
        'mcpServers',
        'skills',
        'kiloCommands',
        'instructions',
      ] as const)('%s refuses another user profile', async procedure => {
        const callerA = await createCallerForUser(ownerUser.id);
        const callerB = await createCallerForUser(otherUser.id);
        const { id: profileId } = await callerA.agentProfiles.create({ name: 'Private' });

        await expect(callerB.agentProfiles[procedure]({ profileId })).rejects.toThrow(
          'Profile not found'
        );
      });
    });

    describe('update', () => {
      test('should update profile name and description', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Original Name',
          description: 'Original description',
        });

        await caller.agentProfiles.update({
          profileId,
          name: 'Updated Name',
          description: 'Updated description',
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.name).toBe('Updated Name');
        expect(result.description).toBe('Updated description');
      });
    });

    describe('delete', () => {
      test('should delete profile and cascade to vars and commands', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'To Delete',
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'VAR',
          value: 'value',
          isSecret: false,
        });

        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['cmd'],
        });

        const result = await caller.agentProfiles.delete({ profileId });

        expect(result.success).toBe(true);

        // Verify profile is deleted
        const profiles = await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, profileId));

        expect(profiles).toHaveLength(0);

        // Verify vars are deleted (cascade)
        const vars = await db
          .select()
          .from(agent_environment_profile_vars)
          .where(eq(agent_environment_profile_vars.profile_id, profileId));

        expect(vars).toHaveLength(0);

        // Verify commands are deleted (cascade)
        const commands = await db
          .select()
          .from(agent_environment_profile_commands)
          .where(eq(agent_environment_profile_commands.profile_id, profileId));

        expect(commands).toHaveLength(0);
      });

      test('should refuse to delete a profile a webhook trigger references', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Triggered Profile',
        });

        await db.insert(cloud_agent_webhook_triggers).values({
          trigger_id: 'agent-profiles-test-trigger',
          user_id: ownerUser.id,
          github_repo: 'kilo-org/test-repo',
          profile_id: profileId,
        });

        await expect(caller.agentProfiles.delete({ profileId })).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
        });

        // The profile survives the refusal, so the caller can detach the trigger.
        const profiles = await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, profileId));

        expect(profiles).toHaveLength(1);
      });
    });

    describe('setAsDefault', () => {
      test('should set profile as default', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Default Profile',
        });

        await caller.agentProfiles.setAsDefault({ profileId });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.isDefault).toBe(true);
      });

      test('should clear previous default when setting new default', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profile1Id } = await caller.agentProfiles.create({
          name: 'Profile 1',
        });

        const { id: profile2Id } = await caller.agentProfiles.create({
          name: 'Profile 2',
        });

        // Set profile 1 as default
        await caller.agentProfiles.setAsDefault({ profileId: profile1Id });

        // Set profile 2 as default
        await caller.agentProfiles.setAsDefault({ profileId: profile2Id });

        // Profile 1 should no longer be default
        const result1 = await caller.agentProfiles.get({ profileId: profile1Id });
        expect(result1.isDefault).toBe(false);

        // Profile 2 should be default
        const result2 = await caller.agentProfiles.get({ profileId: profile2Id });
        expect(result2.isDefault).toBe(true);
      });
    });

    describe('setVar', () => {
      test('should add a new variable', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Var Test',
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'NEW_VAR',
          value: 'new-value',
          isSecret: false,
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.vars).toHaveLength(1);
        expect(result.vars[0].key).toBe('NEW_VAR');
        expect(result.vars[0].value).toBe('new-value');
      });

      test('should update existing variable', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Var Update Test',
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'VAR',
          value: 'original',
          isSecret: false,
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'VAR',
          value: 'updated',
          isSecret: false,
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.vars).toHaveLength(1);
        expect(result.vars[0].value).toBe('updated');
      });

      test('should mask secret values in response', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Secret Test',
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'SECRET',
          value: 'super-secret-value',
          isSecret: true,
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.vars[0].value).toBe('***');
        expect(result.vars[0].isSecret).toBe(true);
      });

      test('should apply the key rules to a new key', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Key Contract Test',
        });

        await expect(
          caller.agentProfiles.setVar({
            profileId,
            key: 'api key',
            value: 'value',
            isSecret: false,
          })
        ).rejects.toThrow('Invalid environment variable key');

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.vars).toHaveLength(0);
      });

      test('should apply the reserved-name rule to a new key', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Reserved Key Test',
        });

        await expect(
          caller.agentProfiles.setVar({
            profileId,
            key: 'KILO_PROFILE',
            value: 'value',
            isSecret: false,
          })
        ).rejects.toThrow('Reserved environment variable key');

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.vars).toHaveLength(0);
      });

      test('should hold a profile at the variable cap', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Var Cap Test',
        });

        await db.insert(agent_environment_profile_vars).values(
          Array.from({ length: MAX_PROFILE_VARS }, (_, index) => ({
            profile_id: profileId,
            key: `VAR_${String(index)}`,
            value: 'value',
            is_secret: false,
          }))
        );

        await expect(
          caller.agentProfiles.setVar({
            profileId,
            key: 'OVER_CAP',
            value: 'value',
            isSecret: false,
          })
        ).rejects.toThrow(`Profiles are limited to ${String(MAX_PROFILE_VARS)} variables`);

        const stored = await db
          .select({ key: agent_environment_profile_vars.key })
          .from(agent_environment_profile_vars)
          .where(eq(agent_environment_profile_vars.profile_id, profileId));
        expect(stored).toHaveLength(MAX_PROFILE_VARS);
        expect(stored.some(row => row.key === 'OVER_CAP')).toBe(false);

        await caller.agentProfiles.setVar({
          profileId,
          key: 'VAR_0',
          value: 'rotated',
          isSecret: false,
        });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.vars).toHaveLength(MAX_PROFILE_VARS);
        expect(result.vars.find(variable => variable.key === 'VAR_0')?.value).toBe('rotated');
      });
    });

    describe('deleteVar', () => {
      test('should delete a variable', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Delete Var Test',
        });

        await caller.agentProfiles.setVar({
          profileId,
          key: 'TO_DELETE',
          value: 'value',
          isSecret: false,
        });

        await caller.agentProfiles.deleteVar({
          profileId,
          key: 'TO_DELETE',
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.vars).toHaveLength(0);
      });

      test('should throw NOT_FOUND for non-existent variable', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'No Var Test',
        });

        await expect(
          caller.agentProfiles.deleteVar({
            profileId,
            key: 'NON_EXISTENT',
          })
        ).rejects.toThrow('Environment variable not found');
      });
    });

    describe('setCommands', () => {
      test('should set commands', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Commands Test',
        });

        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['npm install', 'npm run build', 'npm test'],
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.commands).toHaveLength(3);
        expect(result.commands[0].sequence).toBe(0);
        expect(result.commands[0].command).toBe('npm install');
        expect(result.commands[1].sequence).toBe(1);
        expect(result.commands[1].command).toBe('npm run build');
        expect(result.commands[2].sequence).toBe(2);
        expect(result.commands[2].command).toBe('npm test');
      });

      test('round-trips a multi-line script through the stored commands', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Multi-line Command Test',
        });
        const script = [
          'if [ -f pnpm-lock.yaml ]; then',
          '  pnpm install --frozen-lockfile',
          'fi',
          '',
        ].join('\n');

        await caller.agentProfiles.setCommands({ profileId, commands: [script] });

        // The list read keeps every line break the editor sent.
        const result = await caller.agentProfiles.get({ profileId });
        expect(result.commands.map(row => row.command)).toEqual([script]);

        // The session preparation read is what a starting session runs, so it
        // has to hand over the same script the profile holds.
        await expect(getCommandsForSession(db, profileId)).resolves.toEqual([script]);
      });

      test('should replace existing commands', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Replace Commands Test',
        });

        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['old command 1', 'old command 2'],
        });

        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['new command'],
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.commands).toHaveLength(1);
        expect(result.commands[0].command).toBe('new command');
      });

      test('should clear commands when empty array provided', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Clear Commands Test',
        });

        await caller.agentProfiles.setCommands({
          profileId,
          commands: ['some command'],
        });

        await caller.agentProfiles.setCommands({
          profileId,
          commands: [],
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.commands).toHaveLength(0);
      });

      test('refuses an over-cap list at the schema and keeps the stored commands', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Cap Commands Test' });

        await caller.agentProfiles.setCommands({ profileId, commands: ['keep me'] });

        const overCap = Array.from({ length: MAX_PROFILE_COMMANDS + 1 }, () => 'npm ci');
        await expect(
          caller.agentProfiles.setCommands({ profileId, commands: overCap })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

        // A request cannot spend its outer bound on rows that store nothing.
        const padded = Array.from({ length: MAX_PROFILE_COMMANDS + 2 }, () => '');
        await expect(
          caller.agentProfiles.setCommands({ profileId, commands: padded })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

        // Bypassing the schema puts the same payload before the service, which
        // refuses it before the delete so the stored list survives.
        await expect(
          setCommands(db, profileId, overCap, { type: 'user', id: ownerUser.id })
        ).rejects.toMatchObject({
          code: 'PRECONDITION_FAILED',
          message: `Profiles are limited to ${String(MAX_PROFILE_COMMANDS)} setup commands`,
        });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.commands.map(row => row.command)).toEqual(['keep me']);
      });

      test('accepts a full list that also carries a blank row', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Blank At Cap Test' });

        // A stored list can hold a row from before the service dropped blanks,
        // so the widest shape a client can re-send is the cap plus the row an
        // edit appends. The blank row is dropped, and the real commands fit.
        const atCap = Array.from({ length: MAX_PROFILE_COMMANDS }, (_, index) => `cmd ${index}`);
        await caller.agentProfiles.setCommands({ profileId, commands: [...atCap, ''] });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.commands.map(row => row.command)).toEqual(atCap);
      });
    });

    describe('reorderKiloCommands', () => {
      test('persists the requested order', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Reorder Test' });

        const one = await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'one',
          template: 'One',
        });
        const two = await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'two',
          template: 'Two',
        });
        const three = await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'three',
          template: 'Three',
        });

        await caller.agentProfiles.reorderKiloCommands({
          profileId,
          orderedIds: [three.id, one.id, two.id],
        });

        const result = await caller.agentProfiles.get({ profileId });

        expect(result.kiloCommands.map(command => command.id)).toEqual([three.id, one.id, two.id]);
        expect(result.kiloCommands.map(command => command.sortOrder)).toEqual([0, 1, 2]);
      });

      test('rejects a list longer than the profile command limit', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Reorder Limit Test' });

        const orderedIds = Array.from(
          { length: MAX_PROFILE_KILO_COMMANDS + 1 },
          (_, index) => `00000000-0000-4000-8000-${String(index).padStart(12, '0')}`
        );

        await expect(
          caller.agentProfiles.reorderKiloCommands({ profileId, orderedIds })
        ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
      });

      test('rejects a command from another profile and keeps the stored order', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Reorder Owner Test' });
        const { id: otherProfileId } = await caller.agentProfiles.create({
          name: 'Reorder Other Test',
        });

        const first = await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'first',
          template: 'First',
        });
        const second = await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'second',
          template: 'Second',
        });
        const foreign = await caller.agentProfiles.createKiloCommand({
          profileId: otherProfileId,
          name: 'foreign',
          template: 'Foreign',
        });

        await caller.agentProfiles.reorderKiloCommands({
          profileId,
          orderedIds: [second.id, first.id],
        });

        await expect(
          caller.agentProfiles.reorderKiloCommands({
            profileId,
            orderedIds: [first.id, foreign.id],
          })
        ).rejects.toMatchObject({ code: 'CONFLICT' });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.kiloCommands.map(command => command.id)).toEqual([second.id, first.id]);
      });
    });

    describe('kiloCommandNameConflicts', () => {
      test('refuses a second command under a name the profile already uses', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'Command Dup Test' });

        await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'release-notes',
          template: 'Draft the notes',
        });

        await expect(
          caller.agentProfiles.createKiloCommand({
            profileId,
            name: 'release-notes',
            template: 'Draft the notes again',
          })
        ).rejects.toMatchObject({
          code: 'CONFLICT',
          message: 'A command with this name already exists in this profile',
        });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.kiloCommands.map(command => command.name)).toEqual(['release-notes']);
      });

      test('refuses a rename onto a name another command owns and keeps the old name', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({
          name: 'Command Rename Test',
        });

        const { id: commandId } = await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'release-notes',
          template: 'Draft the notes',
        });
        const { id: otherId } = await caller.agentProfiles.createKiloCommand({
          profileId,
          name: 'deploy',
          template: 'Ship it',
        });

        await expect(
          caller.agentProfiles.updateKiloCommand({
            profileId,
            commandId,
            name: 'deploy',
          })
        ).rejects.toMatchObject({ code: 'CONFLICT' });

        // Saving a command under its own name stays allowed.
        await caller.agentProfiles.updateKiloCommand({
          profileId,
          commandId,
          name: 'release-notes',
          template: 'Draft the notes for the next release',
        });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.kiloCommands.map(command => [command.id, command.name])).toEqual([
          [otherId, 'deploy'],
          [commandId, 'release-notes'],
        ]);
        expect(result.kiloCommands.find(command => command.id === commandId)?.template).toBe(
          'Draft the notes for the next release'
        );
      });
    });

    describe('mcpServers', () => {
      test('refuses a second server under a name the profile already uses', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'MCP Duplicate Test' });

        const server = {
          name: 'docs',
          type: 'remote',
          enabled: true,
          config: { url: 'https://docs.example.com/mcp' },
        } as const;

        await caller.agentProfiles.createMcp({ profileId, server });

        await expect(caller.agentProfiles.createMcp({ profileId, server })).rejects.toMatchObject({
          code: 'CONFLICT',
        });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.mcpServers.map(item => item.name)).toEqual(['docs']);
      });

      test('refuses a rename onto a name another server owns and keeps the old name', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: profileId } = await caller.agentProfiles.create({ name: 'MCP Rename Test' });

        const { id: mcpServerId } = await caller.agentProfiles.createMcp({
          profileId,
          server: {
            name: 'docs',
            type: 'remote',
            enabled: true,
            config: { url: 'https://docs.example.com/mcp' },
          },
        });
        const { id: otherId } = await caller.agentProfiles.createMcp({
          profileId,
          server: {
            name: 'search',
            type: 'remote',
            enabled: true,
            config: { url: 'https://search.example.com/mcp' },
          },
        });

        await expect(
          caller.agentProfiles.updateMcp({
            profileId,
            mcpServerId,
            server: {
              name: 'search',
              type: 'remote',
              enabled: true,
              config: { url: 'https://docs.example.com/mcp' },
            },
          })
        ).rejects.toMatchObject({ code: 'CONFLICT' });

        // Saving a server under its own name stays allowed.
        await caller.agentProfiles.updateMcp({
          profileId,
          mcpServerId,
          server: {
            name: 'docs',
            type: 'remote',
            enabled: true,
            config: { url: 'https://docs.example.com/v2' },
          },
        });

        const result = await caller.agentProfiles.get({ profileId });
        expect(result.mcpServers.map(item => [item.id, item.name])).toEqual([
          [mcpServerId, 'docs'],
          [otherId, 'search'],
        ]);
      });
    });
  });

  describe('Organization Profiles', () => {
    describe('create', () => {
      test('should create organization profile', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const result = await caller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Org Profile',
          description: 'Organization profile',
        });

        expect(result.id).toBeDefined();

        const [dbProfile] = await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, result.id));

        expect(dbProfile.owned_by_organization_id).toBe(organizationA.id);
        expect(dbProfile.owned_by_user_id).toBeNull();
      });

      test('should allow org admins to create profiles', async () => {
        const caller = await createCallerForUser(adminUser.id);

        const result = await caller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Admin Created Profile',
        });

        const [dbProfile] = await db
          .select()
          .from(agent_environment_profiles)
          .where(eq(agent_environment_profiles.id, result.id));

        expect(dbProfile.owned_by_organization_id).toBe(organizationA.id);
        expect(dbProfile.owned_by_user_id).toBeNull();
      });

      test('should deny org members creating profiles', async () => {
        const caller = await createCallerForUser(memberUser.id);
        await expect(
          caller.agentProfiles.create({
            organizationId: organizationA.id,
            name: 'Member Created Profile',
          })
        ).rejects.toThrow(
          'You do not have the required organizational role to access this feature'
        );
      });

      test('should deny billing managers creating profiles', async () => {
        const caller = await createCallerForUser(billingManagerUser.id);

        await expect(
          caller.agentProfiles.create({
            organizationId: organizationA.id,
            name: 'Billing Created Profile',
          })
        ).rejects.toThrow(
          'You do not have the required organizational role to access this feature'
        );
      });

      test('should throw UNAUTHORIZED for non-members', async () => {
        const caller = await createCallerForUser(otherUser.id);

        await expect(
          caller.agentProfiles.create({
            organizationId: organizationA.id,
            name: 'Unauthorized Profile',
          })
        ).rejects.toThrow('You do not have access to this organization');
      });
    });

    describe('list', () => {
      test('should list organization profiles', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        await caller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Org Profile 1',
        });

        await caller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Org Profile 2',
        });

        const result = await caller.agentProfiles.list({
          organizationId: organizationA.id,
        });

        expect(result).toHaveLength(2);
      });

      test('should not mix user and org profiles', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        // Create user profile
        await caller.agentProfiles.create({
          name: 'User Profile',
        });

        // Create org profile
        await caller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Org Profile',
        });

        // List user profiles
        const userProfiles = await caller.agentProfiles.list({});
        expect(userProfiles).toHaveLength(1);
        expect(userProfiles[0].name).toBe('User Profile');

        // List org profiles
        const orgProfiles = await caller.agentProfiles.list({
          organizationId: organizationA.id,
        });
        expect(orgProfiles).toHaveLength(1);
        expect(orgProfiles[0].name).toBe('Org Profile');
      });
    });

    describe('effectiveAgents', () => {
      test('prefers the personal default over the organization default in org context', async () => {
        const caller = await createCallerForUser(ownerUser.id);
        const { id: orgProfileId } = await caller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Org default modes',
        });
        await caller.agentProfiles.createAgent({
          organizationId: organizationA.id,
          profileId: orgProfileId,
          slug: 'org-agent',
          name: 'Org Agent',
          config: {},
        });
        await caller.agentProfiles.setAsDefault({
          organizationId: organizationA.id,
          profileId: orgProfileId,
        });

        const { id: personalProfileId } = await caller.agentProfiles.create({
          name: 'Personal default modes',
        });
        await caller.agentProfiles.createAgent({
          profileId: personalProfileId,
          slug: 'personal-agent',
          name: 'Personal Agent',
          config: {},
        });
        await caller.agentProfiles.setAsDefault({ profileId: personalProfileId });

        const defaultResult = await caller.agentProfiles.effectiveAgents({
          organizationId: organizationA.id,
        });
        expect(defaultResult).toMatchObject({
          profileId: personalProfileId,
          ownerType: 'user',
        });
        expect(defaultResult.agents.map(agent => agent.slug)).toEqual(['personal-agent']);

        const memberCaller = await createCallerForUser(memberUser.id);
        const explicitResult = await memberCaller.agentProfiles.effectiveAgents({
          organizationId: organizationA.id,
          profileId: orgProfileId,
        });
        expect(explicitResult).toMatchObject({
          profileId: orgProfileId,
          ownerType: 'organization',
        });
        expect(explicitResult.agents.map(agent => agent.slug)).toEqual(['org-agent']);
      });

      test.each(['signedOrganizationId', 'utsSignedOrganizationId'] as const)(
        '%s credentials resolve only the organization default and refuse personal profiles',
        async scopeKey => {
          const caller = await createCallerForUser(ownerUser.id);
          const { id: personalProfileId } = await caller.agentProfiles.create({
            name: 'Delegated personal default',
          });
          await caller.agentProfiles.createAgent({
            profileId: personalProfileId,
            slug: 'personal-agent',
            name: 'Personal Agent',
            config: {},
          });
          await caller.agentProfiles.setAsDefault({ profileId: personalProfileId });

          const { id: orgProfileId } = await caller.agentProfiles.create({
            organizationId: organizationA.id,
            name: 'Delegated org default',
          });
          await caller.agentProfiles.createAgent({
            organizationId: organizationA.id,
            profileId: orgProfileId,
            slug: 'org-agent',
            name: 'Org Agent',
            config: {},
          });
          await caller.agentProfiles.setAsDefault({
            organizationId: organizationA.id,
            profileId: orgProfileId,
          });

          const scopedCaller = await createUtsBearerCallerForUser(
            ownerUser.id,
            scopeKey === 'signedOrganizationId'
              ? { signedOrganizationId: organizationA.id }
              : { utsSignedOrganizationId: organizationA.id }
          );

          const result = await scopedCaller.agentProfiles.effectiveAgents({
            organizationId: organizationA.id,
          });
          expect(result).toMatchObject({
            profileId: orgProfileId,
            ownerType: 'organization',
          });
          expect(result.agents.map(agent => agent.slug)).toEqual(['org-agent']);

          await expect(
            scopedCaller.agentProfiles.effectiveAgents({
              organizationId: organizationA.id,
              profileId: personalProfileId,
            })
          ).rejects.toThrow('Profile not found');
        }
      );
    });

    describe('access control', () => {
      test('should allow all org members to read org profiles', async () => {
        const ownerCaller = await createCallerForUser(ownerUser.id);
        const memberCaller = await createCallerForUser(memberUser.id);

        const { id: profileId } = await ownerCaller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Shared Org Profile',
        });

        // Member can get the profile
        const result = await memberCaller.agentProfiles.get({
          organizationId: organizationA.id,
          profileId,
        });

        expect(result.name).toBe('Shared Org Profile');

        // Member can list org profiles
        const listed = await memberCaller.agentProfiles.list({
          organizationId: organizationA.id,
        });
        expect(listed.some(profile => profile.id === profileId)).toBe(true);
      });

      test('should prevent non-members from accessing org profiles', async () => {
        const ownerCaller = await createCallerForUser(ownerUser.id);
        const otherCaller = await createCallerForUser(otherUser.id);

        const { id: profileId } = await ownerCaller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Private Org Profile',
        });

        await expect(
          otherCaller.agentProfiles.get({
            organizationId: organizationA.id,
            profileId,
          })
        ).rejects.toThrow('You do not have access to this organization');
      });

      describe('profile mutations are reserved for organization managers', () => {
        async function createOrgProfile(): Promise<string> {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const { id } = await ownerCaller.agentProfiles.create({
            organizationId: organizationA.id,
            name: 'Managed Org Profile',
          });
          return id;
        }

        async function expectMemberRejected(attempt: Promise<unknown>): Promise<void> {
          await expect(attempt).rejects.toThrow(
            'You do not have the required organizational role to access this feature'
          );
        }

        test('update: rejects a member and allows an admin', async () => {
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.update({
              organizationId: organizationA.id,
              profileId,
              name: 'Renamed by member',
            })
          );
        });

        test('delete: rejects a member and allows an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.delete({ organizationId: organizationA.id, profileId })
          );

          await ownerCaller.agentProfiles.delete({ organizationId: organizationA.id, profileId });
        });

        test('setAsDefault and clearDefault: reject a member and allow an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.setAsDefault({ organizationId: organizationA.id, profileId })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.clearDefault({
              organizationId: organizationA.id,
              profileId,
            })
          );

          await ownerCaller.agentProfiles.setAsDefault({
            organizationId: organizationA.id,
            profileId,
          });
          await ownerCaller.agentProfiles.clearDefault({
            organizationId: organizationA.id,
            profileId,
          });
        });

        test('setVar and setCommands: reject a member and allow an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.setVar({
              organizationId: organizationA.id,
              profileId,
              key: 'MEMBER_VAR',
              value: 'member-value',
              isSecret: false,
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.setCommands({
              organizationId: organizationA.id,
              profileId,
              commands: ['echo member'],
            })
          );

          await ownerCaller.agentProfiles.setVar({
            organizationId: organizationA.id,
            profileId,
            key: 'ADMIN_VAR',
            value: 'admin-value',
            isSecret: false,
          });
          await ownerCaller.agentProfiles.setCommands({
            organizationId: organizationA.id,
            profileId,
            commands: ['echo admin'],
          });
        });

        test('MCP server create and update: reject a member and allow an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.createMcp({
              organizationId: organizationA.id,
              profileId,
              server: {
                name: 'member-server',
                type: 'remote',
                enabled: true,
                config: { type: 'remote', url: 'https://member.example.com/mcp' },
              } as never,
            })
          );

          const { id: mcpServerId } = await ownerCaller.agentProfiles.createMcp({
            organizationId: organizationA.id,
            profileId,
            server: {
              name: 'admin-server',
              type: 'remote',
              enabled: true,
              config: { type: 'remote', url: 'https://admin.example.com/mcp' },
            } as never,
          });

          await expectMemberRejected(
            memberCaller.agentProfiles.updateMcp({
              organizationId: organizationA.id,
              profileId,
              mcpServerId,
              server: {
                name: 'admin-server',
                type: 'remote',
                enabled: true,
                config: { type: 'remote', url: 'https://member.example.com/mcp' },
              } as never,
            })
          );
        });

        test('MCP masked header values survive an unchanged URL and are refused on a URL change', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const profileId = await createOrgProfile();

          const { id: mcpServerId } = await ownerCaller.agentProfiles.createMcp({
            organizationId: organizationA.id,
            profileId,
            server: {
              name: 'secret-server',
              type: 'remote',
              enabled: true,
              config: {
                type: 'remote',
                url: 'https://gateway.example.com/mcp',
                headers: { Authorization: 'Bearer original-value' },
              } as never,
            },
          });

          // Same URL with the masked placeholder round-trips the stored value.
          await ownerCaller.agentProfiles.updateMcp({
            organizationId: organizationA.id,
            profileId,
            mcpServerId,
            server: {
              name: 'secret-server',
              type: 'remote',
              enabled: true,
              config: {
                type: 'remote',
                url: 'https://gateway.example.com/mcp',
                headers: { Authorization: MASKED_SECRET_VALUE },
              } as never,
            },
          });

          // A different URL with the masked placeholder is refused; the value
          // must be submitted again for the new destination.
          await expect(
            ownerCaller.agentProfiles.updateMcp({
              organizationId: organizationA.id,
              profileId,
              mcpServerId,
              server: {
                name: 'secret-server',
                type: 'remote',
                enabled: true,
                config: {
                  type: 'remote',
                  url: 'https://other.example.com/mcp',
                  headers: { Authorization: MASKED_SECRET_VALUE },
                } as never,
              },
            })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        });

        test('local command changes and transport changes require fresh MCP values', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const profileId = await createOrgProfile();

          const { id: mcpServerId } = await ownerCaller.agentProfiles.createMcp({
            organizationId: organizationA.id,
            profileId,
            server: {
              name: 'local-server',
              type: 'local',
              enabled: true,
              config: {
                type: 'local',
                command: ['node', 'server.js', '--config', 'my config.json'],
                environment: { API_KEY: 'original-value' },
              } as never,
            },
          });

          // An unchanged command array keeps the stored value, including an
          // argument that contains a space.
          await ownerCaller.agentProfiles.updateMcp({
            organizationId: organizationA.id,
            profileId,
            mcpServerId,
            server: {
              name: 'local-server',
              type: 'local',
              enabled: false,
              config: {
                type: 'local',
                command: ['node', 'server.js', '--config', 'my config.json'],
                environment: { API_KEY: MASKED_SECRET_VALUE },
              } as never,
            },
          });

          await expect(
            ownerCaller.agentProfiles.updateMcp({
              organizationId: organizationA.id,
              profileId,
              mcpServerId,
              server: {
                name: 'local-server',
                type: 'local',
                enabled: true,
                config: {
                  type: 'local',
                  command: ['node', 'other.js'],
                  environment: { API_KEY: MASKED_SECRET_VALUE },
                } as never,
              },
            })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });

          // Switching transport is a destination change too.
          await expect(
            ownerCaller.agentProfiles.updateMcp({
              organizationId: organizationA.id,
              profileId,
              mcpServerId,
              server: {
                name: 'local-server',
                type: 'remote',
                enabled: true,
                config: {
                  type: 'remote',
                  url: 'https://gateway.example.com/mcp',
                  headers: { Authorization: MASKED_SECRET_VALUE },
                } as never,
              },
            })
          ).rejects.toMatchObject({ code: 'BAD_REQUEST' });
        });

        test('skills: reject a member and allow an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.createSkillsShSkill({
              organizationId: organizationA.id,
              profileId,
              source: 'anthropics/skills@frontend-design',
            })
          );
          const adminCaller = await createCallerForUser(adminUser.id);
          await expect(
            adminCaller.agentProfiles.createSkillsShSkill({
              organizationId: organizationA.id,
              profileId,
              source: 'anthropics/skills@frontend-design',
            })
          ).resolves.toEqual({ id: expect.any(String) });

          await expectMemberRejected(
            memberCaller.agentProfiles.createCustomSkill({
              organizationId: organizationA.id,
              profileId,
              name: 'member-skill',
              rawMarkdown: '# Member skill\n',
            })
          );

          const { id: skillId } = await ownerCaller.agentProfiles.createCustomSkill({
            organizationId: organizationA.id,
            profileId,
            name: 'admin-skill',
            rawMarkdown: '# Admin skill\n',
          });

          await expectMemberRejected(
            memberCaller.agentProfiles.setSkillEnabled({
              organizationId: organizationA.id,
              profileId,
              skillId,
              enabled: false,
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.updateSkill({
              organizationId: organizationA.id,
              profileId,
              skillId,
              name: 'member-renamed-skill',
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.deleteSkill({
              organizationId: organizationA.id,
              profileId,
              skillId,
            })
          );

          await ownerCaller.agentProfiles.setSkillEnabled({
            organizationId: organizationA.id,
            profileId,
            skillId,
            enabled: false,
          });
          await ownerCaller.agentProfiles.updateSkill({
            organizationId: organizationA.id,
            profileId,
            skillId,
            name: 'admin-renamed-skill',
          });
          await ownerCaller.agentProfiles.deleteSkill({
            organizationId: organizationA.id,
            profileId,
            skillId,
          });
        });

        test('agents: reject a member and allow an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.createAgent({
              organizationId: organizationA.id,
              profileId,
              slug: 'member-agent',
              name: 'Member Agent',
              config: {},
            })
          );

          const { id: agentId } = await ownerCaller.agentProfiles.createAgent({
            organizationId: organizationA.id,
            profileId,
            slug: 'admin-agent',
            name: 'Admin Agent',
            config: {},
          });

          await expectMemberRejected(
            memberCaller.agentProfiles.updateAgent({
              organizationId: organizationA.id,
              profileId,
              agentId,
              name: 'Member Renamed Agent',
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.deleteAgent({
              organizationId: organizationA.id,
              profileId,
              agentId,
            })
          );

          await ownerCaller.agentProfiles.updateAgent({
            organizationId: organizationA.id,
            profileId,
            agentId,
            name: 'Admin Renamed Agent',
          });
          await ownerCaller.agentProfiles.deleteAgent({
            organizationId: organizationA.id,
            profileId,
            agentId,
          });
        });

        test('agents: authority is decided before a duplicate slug is reported', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await ownerCaller.agentProfiles.createAgent({
            organizationId: organizationA.id,
            profileId,
            slug: 'shared-agent',
            name: 'Shared Agent',
            config: {},
          });

          await expectMemberRejected(
            memberCaller.agentProfiles.createAgent({
              organizationId: organizationA.id,
              profileId,
              slug: 'shared-agent',
              name: 'Duplicate Agent',
              config: {},
            })
          );
        });

        test('kilo commands: reject a member and allow an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.createKiloCommand({
              organizationId: organizationA.id,
              profileId,
              name: 'member-command',
              template: 'echo member',
            })
          );

          const { id: commandId } = await ownerCaller.agentProfiles.createKiloCommand({
            organizationId: organizationA.id,
            profileId,
            name: 'admin-command',
            template: 'echo admin',
          });

          await expectMemberRejected(
            memberCaller.agentProfiles.updateKiloCommand({
              organizationId: organizationA.id,
              profileId,
              commandId,
              template: 'echo member',
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.setKiloCommandEnabled({
              organizationId: organizationA.id,
              profileId,
              commandId,
              enabled: false,
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.reorderKiloCommands({
              organizationId: organizationA.id,
              profileId,
              orderedIds: [commandId],
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.deleteKiloCommand({
              organizationId: organizationA.id,
              profileId,
              commandId,
            })
          );

          await ownerCaller.agentProfiles.updateKiloCommand({
            organizationId: organizationA.id,
            profileId,
            commandId,
            template: 'echo admin updated',
          });
          await ownerCaller.agentProfiles.setKiloCommandEnabled({
            organizationId: organizationA.id,
            profileId,
            commandId,
            enabled: false,
          });
          await ownerCaller.agentProfiles.reorderKiloCommands({
            organizationId: organizationA.id,
            profileId,
            orderedIds: [commandId],
          });
          await ownerCaller.agentProfiles.deleteKiloCommand({
            organizationId: organizationA.id,
            profileId,
            commandId,
          });
        });

        test('instructions: reject a member and allow an admin', async () => {
          const ownerCaller = await createCallerForUser(ownerUser.id);
          const memberCaller = await createCallerForUser(memberUser.id);
          const profileId = await createOrgProfile();

          await expectMemberRejected(
            memberCaller.agentProfiles.createInstruction({
              organizationId: organizationA.id,
              profileId,
              name: 'member-rules',
              content: 'Follow the member rules.',
            })
          );

          const { id: instructionId } = await ownerCaller.agentProfiles.createInstruction({
            organizationId: organizationA.id,
            profileId,
            name: 'admin-rules',
            content: 'Follow the admin rules.',
          });

          await expectMemberRejected(
            memberCaller.agentProfiles.updateInstruction({
              organizationId: organizationA.id,
              profileId,
              instructionId,
              content: 'Follow the member rules.',
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.setInstructionEnabled({
              organizationId: organizationA.id,
              profileId,
              instructionId,
              enabled: false,
            })
          );
          await expectMemberRejected(
            memberCaller.agentProfiles.deleteInstruction({
              organizationId: organizationA.id,
              profileId,
              instructionId,
            })
          );

          await ownerCaller.agentProfiles.updateInstruction({
            organizationId: organizationA.id,
            profileId,
            instructionId,
            content: 'Follow the updated admin rules.',
          });
          await ownerCaller.agentProfiles.setInstructionEnabled({
            organizationId: organizationA.id,
            profileId,
            instructionId,
            enabled: false,
          });
          await ownerCaller.agentProfiles.deleteInstruction({
            organizationId: organizationA.id,
            profileId,
            instructionId,
          });
        });
      });

      /**
       * Every row `listCombined` returns opens with the scope its bucket
       * implies, and only that scope: the mobile Profiles list navigates with
       * the scope `ownerType` implies, so a row the list shows must read back
       * through `get`. The opposite scope is NOT_FOUND rather than a
       * different profile, which is what the client's stale-row state reports.
       */
      test('every listed profile reads back with its own bucket scope', async () => {
        const caller = await createCallerForUser(ownerUser.id);

        const { id: orgProfileId } = await caller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Listed Org Profile',
        });
        const { id: personalProfileId } = await caller.agentProfiles.create({
          name: 'Listed Personal Profile',
        });

        const combined = await caller.agentProfiles.listCombined({
          organizationId: organizationA.id,
        });
        // Each bucket holds only its own owner, tagged so the client can derive
        // the scope to send.
        expect(combined.orgProfiles).toHaveLength(1);
        expect(combined.orgProfiles[0]?.id).toBe(orgProfileId);
        expect(combined.orgProfiles[0]?.ownerType).toBe('organization');
        expect(combined.personalProfiles).toHaveLength(1);
        expect(combined.personalProfiles[0]?.id).toBe(personalProfileId);
        expect(combined.personalProfiles[0]?.ownerType).toBe('user');

        // A full profile's collections survive the read the list's counts came
        // from: the overview renders those counts, so a listed profile that
        // fails to read back is the reported defect.
        await caller.agentProfiles.setCommands({
          organizationId: organizationA.id,
          profileId: orgProfileId,
          commands: Array.from({ length: 20 }, (_, index) => `${'x'.repeat(480)}-${index}`),
        });

        // Read back every listed row with the scope its owner tag implies.
        for (const row of combined.orgProfiles) {
          const detail = await caller.agentProfiles.get({
            organizationId: organizationA.id,
            profileId: row.id,
          });
          expect(detail.id).toBe(row.id);
          expect(detail.name).toBe(row.name);
        }
        for (const row of combined.personalProfiles) {
          const detail = await caller.agentProfiles.get({ profileId: row.id });
          expect(detail.id).toBe(row.id);
          expect(detail.name).toBe(row.name);
        }

        const withCommands = await caller.agentProfiles.get({
          organizationId: organizationA.id,
          profileId: orgProfileId,
        });
        expect(withCommands.commands).toHaveLength(20);

        // The opposite scope never resolves to that row.
        await expect(caller.agentProfiles.get({ profileId: orgProfileId })).rejects.toThrow(
          'Profile not found'
        );
        await expect(
          caller.agentProfiles.get({
            organizationId: organizationA.id,
            profileId: personalProfileId,
          })
        ).rejects.toThrow('Profile not found');
      });
    });
  });

  describe('Repository bindings', () => {
    async function createOrgProfile(): Promise<string> {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const { id } = await ownerCaller.agentProfiles.create({
        organizationId: organizationA.id,
        name: 'Bound Org Profile',
      });
      return id;
    }

    async function orgBindings() {
      return db
        .select()
        .from(agent_environment_profile_repo_bindings)
        .where(
          eq(agent_environment_profile_repo_bindings.owned_by_organization_id, organizationA.id)
        );
    }

    test('rejects a member bind and allows an admin bind', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const memberCaller = await createCallerForUser(memberUser.id);
      const profileId = await createOrgProfile();

      await expect(
        memberCaller.agentProfiles.bindToRepo({
          organizationId: organizationA.id,
          profileId,
          repoFullName: 'acme/web',
          platform: 'github',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');

      await ownerCaller.agentProfiles.bindToRepo({
        organizationId: organizationA.id,
        profileId,
        repoFullName: 'acme/web',
        platform: 'github',
      });
      expect(await orgBindings()).toHaveLength(1);
    });

    test('rejects a member unbind and allows an admin unbind', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const memberCaller = await createCallerForUser(memberUser.id);
      const profileId = await createOrgProfile();
      await ownerCaller.agentProfiles.bindToRepo({
        organizationId: organizationA.id,
        profileId,
        repoFullName: 'acme/web',
        platform: 'github',
      });

      await expect(
        memberCaller.agentProfiles.unbindRepo({
          organizationId: organizationA.id,
          repoFullName: 'acme/web',
          platform: 'github',
        })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');

      await ownerCaller.agentProfiles.unbindRepo({
        organizationId: organizationA.id,
        repoFullName: 'acme/web',
        platform: 'github',
      });
      expect(await orgBindings()).toHaveLength(0);
    });

    test('denies a member deleting a bound profile but lets an admin', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const memberCaller = await createCallerForUser(memberUser.id);
      const profileId = await createOrgProfile();
      await ownerCaller.agentProfiles.bindToRepo({
        organizationId: organizationA.id,
        profileId,
        repoFullName: 'acme/web',
        platform: 'github',
      });

      await expect(
        memberCaller.agentProfiles.delete({ organizationId: organizationA.id, profileId })
      ).rejects.toThrow('You do not have the required organizational role to access this feature');

      await ownerCaller.agentProfiles.delete({ organizationId: organizationA.id, profileId });
      expect(await orgBindings()).toHaveLength(0);
      const profile = await db
        .select()
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.id, profileId));
      expect(profile).toHaveLength(0);
    });

    test('removes the binding when its profile is deleted', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      const profileId = await createOrgProfile();
      await ownerCaller.agentProfiles.bindToRepo({
        organizationId: organizationA.id,
        profileId,
        repoFullName: 'acme/web',
        platform: 'github',
      });
      expect(await orgBindings()).toHaveLength(1);

      await ownerCaller.agentProfiles.delete({ organizationId: organizationA.id, profileId });
      expect(await orgBindings()).toHaveLength(0);
    });

    test('serializes an admin delete behind a concurrent bind on the profile row lock', async () => {
      const adminCaller = await createCallerForUser(ownerUser.id);
      const profileId = await createOrgProfile();
      const owner = { type: 'organization' as const, id: organizationA.id };

      let pendingDelete: Promise<unknown> | undefined;
      await db.transaction(async tx => {
        // The bind holds the profile row lock for the whole transaction.
        await bindProfileToRepo(tx, owner, 'acme/race', 'github', profileId);
        // Start the delete while the binding is still uncommitted; the row
        // lock makes it wait instead of observing zero bindings.
        pendingDelete = adminCaller.agentProfiles.delete({
          organizationId: organizationA.id,
          profileId,
        });
        // Real wall-clock pause, deliberate: the pending delete must observe
        // the uncommitted binding, and fake timers do not control Postgres.
        await new Promise(resolve => setTimeout(resolve, 200));
      });

      await pendingDelete;

      const bindings = await db
        .select()
        .from(agent_environment_profile_repo_bindings)
        .where(eq(agent_environment_profile_repo_bindings.profile_id, profileId));
      expect(bindings).toHaveLength(0);
      const profile = await db
        .select()
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.id, profileId));
      expect(profile).toHaveLength(0);
    });
  });

  /**
   * Profile creation is bounded per owner. Rows are seeded directly so each
   * test starts at the count it needs, and two callers run on their own pool
   * connections so the owner lock is exercised for real.
   */
  describe('profile creation limit', () => {
    const LIMIT_MESSAGE = `Profiles are limited to ${MAX_OWNER_PROFILES} per user or organization`;

    async function seedProfiles(
      owner: { userId: string } | { organizationId: string },
      count: number
    ): Promise<string[]> {
      if (count === 0) return [];
      const rows = await db
        .insert(agent_environment_profiles)
        .values(
          Array.from({ length: count }, (_, index) => ({
            owned_by_user_id: 'userId' in owner ? owner.userId : null,
            owned_by_organization_id: 'organizationId' in owner ? owner.organizationId : null,
            name: `Seeded Profile ${index}`,
          }))
        )
        .returning({ id: agent_environment_profiles.id });
      return rows.map(row => row.id);
    }

    async function countProfiles(
      owner: { userId: string } | { organizationId: string }
    ): Promise<number> {
      const rows = await db
        .select({ id: agent_environment_profiles.id })
        .from(agent_environment_profiles)
        .where(
          'userId' in owner
            ? eq(agent_environment_profiles.owned_by_user_id, owner.userId)
            : eq(agent_environment_profiles.owned_by_organization_id, owner.organizationId)
        );
      return rows.length;
    }

    test('rejects a create at the cap without storing a row', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await seedProfiles({ userId: ownerUser.id }, MAX_OWNER_PROFILES);

      await expect(caller.agentProfiles.create({ name: 'One Too Many' })).rejects.toMatchObject({
        code: 'PRECONDITION_FAILED',
        message: LIMIT_MESSAGE,
      });

      expect(await countProfiles({ userId: ownerUser.id })).toBe(MAX_OWNER_PROFILES);
    }, 30000);

    test('stores a create one below the cap', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      await seedProfiles({ userId: ownerUser.id }, MAX_OWNER_PROFILES - 1);

      const created = await caller.agentProfiles.create({ name: 'Last Free Slot' });

      const stored = await db
        .select({ name: agent_environment_profiles.name })
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.id, created.id));
      expect(stored).toEqual([{ name: 'Last Free Slot' }]);
      expect(await countProfiles({ userId: ownerUser.id })).toBe(MAX_OWNER_PROFILES);
    }, 30000);

    test('lets exactly one of two parallel creates fill the last slot', async () => {
      await seedProfiles({ userId: ownerUser.id }, MAX_OWNER_PROFILES - 1);
      const firstCaller = await createCallerForUser(ownerUser.id);
      const secondCaller = await createCallerForUser(ownerUser.id);

      const holder = await pool.connect();
      let results: PromiseSettledResult<{ id: string }>[];
      try {
        // Hold the owner's creation lock from a separate connection, so both
        // creates must queue behind it before either counts. Observing the
        // queue proves the two creates overlap inside the owner lock instead
        // of relying on a fixed sleep to catch a race.
        await holder.query('BEGIN');
        await holder.query(
          `SELECT pg_catalog.pg_advisory_xact_lock(
             pg_catalog.hashtextextended('agent-environment-profile-creation:user:' || $1, 0)
           )`,
          [ownerUser.id]
        );

        const both = Promise.allSettled([
          firstCaller.agentProfiles.create({ name: 'Parallel First' }),
          secondCaller.agentProfiles.create({ name: 'Parallel Second' }),
        ]);

        await waitForBlockedLockWaiters(holder, 2);
        await holder.query('COMMIT');
        results = await both;
      } finally {
        await rollbackQuietly(holder);
        holder.release();
      }

      const fulfilled = results.filter(result => result.status === 'fulfilled');
      const rejected = results.filter(result => result.status === 'rejected');
      expect(fulfilled).toHaveLength(1);
      expect(rejected).toHaveLength(1);
      expect(rejected[0]).toMatchObject({ reason: { code: 'PRECONDITION_FAILED' } });
      expect(String(rejected[0]?.reason)).toContain(LIMIT_MESSAGE);

      // The loser stored nothing, so the owner holds exactly the cap.
      expect(await countProfiles({ userId: ownerUser.id })).toBe(MAX_OWNER_PROFILES);
      const stored = await db
        .select({ name: agent_environment_profiles.name })
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.owned_by_user_id, ownerUser.id));
      const winners = stored.filter(row => row.name.startsWith('Parallel'));
      expect(winners).toHaveLength(1);
    }, 30000);

    test('counts the cap per owner, so a full owner does not block another', async () => {
      const fullOwnerCaller = await createCallerForUser(ownerUser.id);
      const otherCaller = await createCallerForUser(otherUser.id);
      await seedProfiles({ userId: ownerUser.id }, MAX_OWNER_PROFILES);

      await expect(
        fullOwnerCaller.agentProfiles.create({ name: 'Blocked Profile' })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });

      await expect(
        otherCaller.agentProfiles.create({ name: 'Unaffected Profile' })
      ).resolves.toMatchObject({ id: expect.any(String) });
      expect(await countProfiles({ userId: otherUser.id })).toBe(1);
    }, 30000);

    test('bounds organization profiles at the same cap', async () => {
      const ownerCaller = await createCallerForUser(ownerUser.id);
      await seedProfiles({ organizationId: organizationA.id }, MAX_OWNER_PROFILES - 1);

      await expect(
        ownerCaller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Org Last Free Slot',
        })
      ).resolves.toMatchObject({ id: expect.any(String) });
      expect(await countProfiles({ organizationId: organizationA.id })).toBe(MAX_OWNER_PROFILES);

      await expect(
        ownerCaller.agentProfiles.create({
          organizationId: organizationA.id,
          name: 'Org One Too Many',
        })
      ).rejects.toMatchObject({ code: 'PRECONDITION_FAILED', message: LIMIT_MESSAGE });
      expect(await countProfiles({ organizationId: organizationA.id })).toBe(MAX_OWNER_PROFILES);
    }, 30000);

    test('keeps an owner at the cap able to read and update its profiles', async () => {
      const caller = await createCallerForUser(ownerUser.id);
      const [profileId] = await seedProfiles({ userId: ownerUser.id }, MAX_OWNER_PROFILES);

      const overview = await caller.agentProfiles.overview({ profileId: profileId! });
      expect(overview.id).toBe(profileId);

      const listed = await caller.agentProfiles.list({});
      expect(listed).toHaveLength(MAX_OWNER_PROFILES);

      await expect(
        caller.agentProfiles.update({ profileId: profileId!, name: 'Renamed At The Cap' })
      ).resolves.toEqual({ success: true });
      const stored = await db
        .select({ name: agent_environment_profiles.name })
        .from(agent_environment_profiles)
        .where(eq(agent_environment_profiles.id, profileId!));
      expect(stored).toEqual([{ name: 'Renamed At The Cap' }]);
    }, 30000);
  });
});
