import 'server-only';
import { NEXTAUTH_URL } from '@kilocode/web-shared/lib/config.server';
import {
  decodeBrowserSessionCookie,
  existingBrowserSessionSetup,
} from '@kilocode/web-shared/lib/uts-bff/browser-session';
import {
  isBrowserSessionBindingCurrent,
  utsBrowserSessionServingEnvironment,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { readBrowserAuthority } from '@kilocode/web-shared/lib/uts-bff/web-browser-authority';
import { stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import {
  UTS_ENDPOINTS,
  UTS_WORK_GRANT_REVOKE_PATH,
  UTS_WORK_GRANT_REVOKE_SCOPE,
  type WorkflowGrantRequest,
} from '@kilocode/uts-contracts';
import { matchesUtsEnvironment } from '@kilocode/web-shared/lib/sts-deployment';
import {
  github_app_installations,
  kilocode_users,
  organization_memberships,
  organizations,
  platform_bot_grants,
  platform_integrations,
  user_auth_provider,
  uts_web_authority_outbox,
  uts_web_authority_versions,
  type User,
} from '@kilocode/db/schema';
import {
  db,
  type DrizzleConnection,
  type DrizzleTransaction,
} from '@kilocode/web-shared/lib/drizzle';
import { and, eq, exists, inArray, isNotNull, isNull, lte, or, sql } from 'drizzle-orm';
import { webStsDeployment } from '@/lib/internal-api-auth';

export type BotPlatform = 'slack' | 'github' | 'discord';

type Installation = {
  platform: BotPlatform;
  integrationId: string;
  subject: string;
  organizationId: string | null;
};

function organizationMatches(
  column:
    | typeof platform_integrations.owned_by_organization_id
    | typeof platform_bot_grants.organization_id,
  id: string | null
) {
  return id === null ? isNull(column) : eq(column, id);
}

function currentInstallation(input: Installation) {
  return and(
    eq(platform_integrations.id, input.integrationId),
    eq(platform_integrations.platform, input.platform),
    eq(platform_integrations.integration_status, 'active'),
    isNull(platform_integrations.auth_invalid_at),
    organizationMatches(platform_integrations.owned_by_organization_id, input.organizationId),
    input.organizationId === null
      ? eq(platform_integrations.owned_by_user_id, input.subject)
      : and(
          isNull(platform_integrations.owned_by_user_id),
          exists(
            db
              .select({ id: organizations.id })
              .from(organizations)
              .innerJoin(
                organization_memberships,
                eq(organization_memberships.organization_id, organizations.id)
              )
              .where(
                and(
                  eq(organizations.id, input.organizationId),
                  isNull(organizations.deleted_at),
                  eq(organization_memberships.kilo_user_id, input.subject),
                  inArray(organization_memberships.role, ['owner', 'admin', 'member'])
                )
              )
          )
        ),
    input.platform === 'github'
      ? and(
          isNull(platform_integrations.github_disconnected_at),
          exists(
            db
              .select({ id: github_app_installations.id })
              .from(github_app_installations)
              .where(
                and(
                  eq(github_app_installations.id, platform_integrations.github_installation_id),
                  eq(
                    github_app_installations.installation_id,
                    platform_integrations.platform_installation_id
                  ),
                  eq(github_app_installations.lifecycle_state, 'active'),
                  isNull(github_app_installations.auth_invalid_at),
                  isNull(github_app_installations.deleted_at)
                )
              )
          )
        )
      : undefined
  );
}

function activeGrantWhere(
  input: Installation & ({ grantId: string } | { providerAccountId: string }),
  environment: string
) {
  return and(
    currentInstallation(input),
    eq(platform_bot_grants.platform, input.platform),
    input.platform === 'discord'
      ? sql`${platform_bot_grants.provider_installation_id} = coalesce(${platform_integrations.platform_installation_id}, ${platform_integrations.platform_account_id})`
      : eq(
          platform_bot_grants.provider_installation_id,
          platform_integrations.platform_installation_id
        ),
    eq(platform_bot_grants.environment, environment),
    eq(platform_bot_grants.kilo_user_id, input.subject),
    organizationMatches(platform_bot_grants.organization_id, input.organizationId),
    isNull(platform_bot_grants.revoked_at),
    'grantId' in input
      ? eq(platform_bot_grants.grant_id, input.grantId)
      : eq(platform_bot_grants.provider_account_id, input.providerAccountId),
    isNull(kilocode_users.blocked_at),
    or(isNull(kilocode_users.blocked_reason), eq(kilocode_users.blocked_reason, '')),
    sql`${kilocode_users.personal_account_disabled} IS NOT TRUE`,
    input.platform === 'discord'
      ? exists(
          db
            .select({ id: user_auth_provider.kilo_user_id })
            .from(user_auth_provider)
            .where(
              and(
                eq(user_auth_provider.provider, 'discord'),
                eq(user_auth_provider.provider_account_id, platform_bot_grants.provider_account_id),
                eq(user_auth_provider.kilo_user_id, input.subject)
              )
            )
        )
      : undefined
  );
}

async function activeGrant(
  input: Installation & ({ grantId: string } | { providerAccountId: string })
) {
  const environment = utsBrowserSessionServingEnvironment();
  if (!environment) return null;
  const [row] = await db
    .select({ id: platform_bot_grants.grant_id })
    .from(platform_bot_grants)
    .innerJoin(
      platform_integrations,
      eq(platform_bot_grants.platform_integration_id, platform_integrations.id)
    )
    .innerJoin(kilocode_users, eq(platform_bot_grants.kilo_user_id, kilocode_users.id))
    .where(activeGrantWhere(input, environment))
    .limit(1);
  return row?.id ?? null;
}

export function lookupBotGrant(
  input: Installation & { providerAccountId: string }
): Promise<string | null> {
  return activeGrant(input);
}

const consent = {
  slack: {
    purpose: 'slack-bot',
    scopes: [
      'kilo-gateway:slack.inference',
      'cloud-agent-next:slack.session.launch',
      'cloud-agent-next:slack.session.continue',
    ],
  },
  github: {
    purpose: 'github-bot',
    scopes: [
      'kilo-gateway:github-bot.inference',
      'cloud-agent-next:github-bot.session.launch',
      'cloud-agent-next:github-bot.session.continue',
    ],
  },
  discord: {
    purpose: 'discord-bot',
    scopes: [
      'cloud-agent-next:discord.session.launch',
      'cloud-agent-next:discord.session.continue',
    ],
  },
} satisfies Record<BotPlatform, Pick<WorkflowGrantRequest, 'purpose' | 'scopes'>>;

type BotGrantRow = Pick<
  typeof platform_bot_grants.$inferSelect,
  'grant_id' | 'platform_integration_id'
>;

const BOT_GRANT_REVOCATION_BATCH_SIZE = 20;
const BOT_GRANT_REVOCATION_MAX_BATCHES = 5;

type RevocationBatchOutcome = 'continue' | 'stop';

async function flushRevocations(
  issuer: string,
  token: string,
  rows: BotGrantRow[]
): Promise<RevocationBatchOutcome> {
  const acknowledgedIds: string[] = [];
  const notFound: BotGrantRow[] = [];
  const retainedIds: string[] = [];
  let non404Failures = 0;

  const results = await Promise.allSettled(
    rows.map(async row => {
      const response = await fetch(`${issuer}${UTS_WORK_GRANT_REVOKE_PATH}`, {
        method: 'POST',
        redirect: 'error',
        cache: 'no-store',
        signal: AbortSignal.timeout(3_000),
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          grant_id: row.grant_id,
          target: `installation:${row.platform_integration_id}`,
        }),
      });
      await response.body?.cancel();
      return response.status;
    })
  );
  results.forEach((result, index) => {
    const row = rows[index];
    if (!row) return;
    if (result.status === 'rejected') {
      non404Failures += 1;
      retainedIds.push(row.grant_id);
      return;
    }
    if (result.value === 204) acknowledgedIds.push(row.grant_id);
    else if (result.value === 404) notFound.push(row);
    else {
      non404Failures += 1;
      retainedIds.push(row.grant_id);
    }
  });

  if (acknowledgedIds.length > 0) {
    try {
      await db
        .delete(platform_bot_grants)
        .where(
          and(
            inArray(platform_bot_grants.grant_id, acknowledgedIds),
            isNotNull(platform_bot_grants.revoked_at)
          )
        );
    } catch {
      retainedIds.push(...acknowledgedIds);
    }
  }

  if (notFound.length > 0) {
    let deletedIds: Set<string> | null = null;
    try {
      // An acknowledged terminal authority version means the issuer already cascaded
      // this author's grants, so a 404 is safe to retire.
      const deleted = await db
        .delete(platform_bot_grants)
        .where(
          and(
            inArray(
              platform_bot_grants.grant_id,
              notFound.map(row => row.grant_id)
            ),
            isNotNull(platform_bot_grants.revoked_at),
            sql`EXISTS (
          SELECT FROM ${uts_web_authority_versions} v
          WHERE v.stream = 'user'
            AND v.subject = coalesce(${platform_bot_grants.kilo_user_id}, ${platform_bot_grants.authorizer_id})
            AND v.deleted AND NOT EXISTS (
              SELECT FROM ${uts_web_authority_outbox} q
              WHERE q.stream = v.stream AND q.subject = v.subject AND q.source_version = v.source_version
            )
        )`
          )
        )
        .returning({ grant_id: platform_bot_grants.grant_id });
      deletedIds = new Set(deleted.map(row => row.grant_id));
    } catch {
      deletedIds = null;
    }
    for (const row of notFound) {
      if (!deletedIds?.has(row.grant_id)) retainedIds.push(row.grant_id);
    }
  }

  if (retainedIds.length > 0) {
    try {
      await db
        .update(platform_bot_grants)
        .set({ revoke_due_at: sql`now() + interval '25 hours'` })
        .where(
          and(
            inArray(platform_bot_grants.grant_id, retainedIds),
            isNotNull(platform_bot_grants.revoked_at)
          )
        );
    } catch {
      // Best effort; the next run retries the rows.
    }
    console.warn('bot_grant_revoke_unavailable');
  }

  return non404Failures === rows.length && rows.length > 0 ? 'stop' : 'continue';
}

type EnrollBotGrantInput = Installation & {
  providerAccountId: string;
  providerInstallationId: string;
};

function eligibleEnrollmentUserWhere(subject: string) {
  return and(
    eq(kilocode_users.id, subject),
    isNull(kilocode_users.blocked_at),
    or(isNull(kilocode_users.blocked_reason), eq(kilocode_users.blocked_reason, '')),
    sql`${kilocode_users.personal_account_disabled} IS NOT TRUE`
  );
}

function enrollmentInstallationWhere(input: EnrollBotGrantInput, connection: DrizzleConnection) {
  return and(
    currentInstallation(input),
    input.platform === 'discord'
      ? and(
          sql`coalesce(${platform_integrations.platform_installation_id}, ${platform_integrations.platform_account_id}) = ${input.providerInstallationId}`,
          exists(
            connection
              .select({ id: user_auth_provider.kilo_user_id })
              .from(user_auth_provider)
              .where(
                and(
                  eq(user_auth_provider.provider, 'discord'),
                  eq(user_auth_provider.provider_account_id, input.providerAccountId),
                  eq(user_auth_provider.kilo_user_id, input.subject)
                )
              )
          )
        )
      : eq(platform_integrations.platform_installation_id, input.providerInstallationId)
  );
}

function enrollmentActorWhere(
  input: Installation & { providerAccountId: string },
  environment: string
) {
  return and(
    eq(platform_bot_grants.environment, environment),
    eq(platform_bot_grants.platform_integration_id, input.integrationId),
    eq(platform_bot_grants.provider_account_id, input.providerAccountId)
  );
}

async function enrollmentEligible(
  connection: DrizzleConnection,
  input: EnrollBotGrantInput,
  environment: string,
  binding: string,
  lock: boolean
): Promise<boolean> {
  const userQuery = connection
    .select({ pepper: kilocode_users.web_session_pepper })
    .from(kilocode_users)
    .where(eligibleEnrollmentUserWhere(input.subject));
  const [user] = lock ? await userQuery.for('no key update') : await userQuery;
  if (!user || !isBrowserSessionBindingCurrent(binding, user.pepper)) return false;

  const installationQuery = connection
    .select({ id: platform_integrations.id })
    .from(platform_integrations)
    .where(enrollmentInstallationWhere(input, connection));
  const [installation] = lock ? await installationQuery.for('update') : await installationQuery;
  if (!installation) return false;

  const [current] = await connection
    .select({ subject: platform_bot_grants.kilo_user_id })
    .from(platform_bot_grants)
    .where(and(enrollmentActorWhere(input, environment), isNull(platform_bot_grants.revoked_at)));
  return !current || current.subject === input.subject;
}

export async function enrollBotGrant(
  request: Request,
  input: EnrollBotGrantInput
): Promise<'linked' | 'denied' | 'unavailable'> {
  const setup = existingBrowserSessionSetup();
  if (!setup) return 'unavailable';
  const authority = await readBrowserAuthority(
    request.headers.get('cookie'),
    NEXTAUTH_URL.startsWith('https://')
  );
  if (authority.kind === 'unavailable') return 'unavailable';
  if (
    authority.kind !== 'current' ||
    authority.authority.family !== 'uts' ||
    authority.authority.user_id !== input.subject
  )
    return 'denied';
  const credential = decodeBrowserSessionCookie(authority.credential);
  if (!credential) return 'denied';
  if (!(await enrollmentEligible(db, input, setup.environment, credential.binding, false))) {
    return 'denied';
  }
  const answer = await setup.client.createWorkflowGrant(credential.handle, {
    ...consent[input.platform],
    target: `installation:${input.integrationId}`,
    ...(input.organizationId === null ? {} : { org: input.organizationId }),
  });
  if (answer.kind !== 'ok') {
    const denied =
      answer.kind === 'invalid_session' || (answer.kind === 'failed' && answer.httpStatus === 403);
    return denied ? 'denied' : 'unavailable';
  }
  const grantId = answer.value;
  return db.transaction(async tx => {
    if (!(await enrollmentEligible(tx, input, setup.environment, credential.binding, true))) {
      await tx
        .insert(platform_bot_grants)
        .values({
          grant_id: grantId,
          environment: setup.environment,
          platform_integration_id: input.integrationId,
          platform: input.platform,
          provider_installation_id: input.providerInstallationId,
          provider_account_id: input.providerAccountId,
          kilo_user_id: null,
          authorizer_id: input.subject,
          organization_id: input.organizationId,
          revoked_at: sql`now()`,
        })
        .onConflictDoNothing();
      return 'denied';
    }
    const actor = enrollmentActorWhere(input, setup.environment);
    await tx
      .update(platform_bot_grants)
      .set({ revoked_at: sql`now()` })
      .where(and(actor, isNull(platform_bot_grants.revoked_at)));
    await tx.insert(platform_bot_grants).values({
      grant_id: grantId,
      environment: setup.environment,
      platform_integration_id: input.integrationId,
      platform: input.platform,
      provider_installation_id: input.providerInstallationId,
      provider_account_id: input.providerAccountId,
      kilo_user_id: input.subject,
      authorizer_id: input.subject,
      organization_id: input.organizationId,
    });
    return 'linked';
  });
}

export async function revokeBotGrant(input: {
  integrationId: string;
  providerAccountId: string;
  subject: string;
  grantId: string;
}): Promise<void> {
  const environment = utsBrowserSessionServingEnvironment();
  if (!environment) return;
  await db
    .update(platform_bot_grants)
    .set({ revoked_at: sql`now()` })
    .where(
      and(
        eq(platform_bot_grants.environment, environment),
        isNull(platform_bot_grants.revoked_at),
        eq(platform_bot_grants.platform_integration_id, input.integrationId),
        eq(platform_bot_grants.provider_account_id, input.providerAccountId),
        eq(platform_bot_grants.kilo_user_id, input.subject),
        eq(platform_bot_grants.grant_id, input.grantId)
      )
    );
}
export async function validateBotGrant(
  input: Installation & { grantId: string }
): Promise<boolean> {
  return (await activeGrant(input)) !== null;
}

export async function validateBotGrantPayer(
  input: Installation & { grantId: string }
): Promise<User | null> {
  const environment = utsBrowserSessionServingEnvironment();
  if (!environment) return null;
  const [row] = await db
    .select({ user: kilocode_users })
    .from(platform_bot_grants)
    .innerJoin(
      platform_integrations,
      eq(platform_bot_grants.platform_integration_id, platform_integrations.id)
    )
    .innerJoin(kilocode_users, eq(platform_bot_grants.kilo_user_id, kilocode_users.id))
    .where(activeGrantWhere(input, environment))
    .limit(1);
  return row?.user ?? null;
}

export async function retireInstallationBotGrants(
  tx: DrizzleTransaction,
  ids: string[]
): Promise<void> {
  if (ids.length === 0) return;
  await tx
    .update(platform_bot_grants)
    .set({ revoked_at: sql`now()` })
    .where(
      and(
        inArray(platform_bot_grants.platform_integration_id, ids),
        isNull(platform_bot_grants.revoked_at)
      )
    );
}

export async function flushPendingBotGrantRevocations(): Promise<void> {
  const environment = utsBrowserSessionServingEnvironment();
  const deployment = await webStsDeployment();
  if (!environment || !deployment || !matchesUtsEnvironment(deployment, environment)) return;
  const selectBatch = () =>
    db
      .select({
        grant_id: platform_bot_grants.grant_id,
        platform_integration_id: platform_bot_grants.platform_integration_id,
      })
      .from(platform_bot_grants)
      .where(
        and(
          eq(platform_bot_grants.environment, environment),
          isNotNull(platform_bot_grants.revoked_at),
          lte(platform_bot_grants.revoke_due_at, sql`now()`)
        )
      )
      .orderBy(platform_bot_grants.revoke_due_at, platform_bot_grants.grant_id)
      .limit(BOT_GRANT_REVOCATION_BATCH_SIZE);

  let rows = await selectBatch();
  if (rows.length === 0) return;

  let token: string;
  try {
    token = await stsServiceTokenFrom(deployment.issuer, {
      audience: 'uts',
      scope: UTS_WORK_GRANT_REVOKE_SCOPE,
    });
  } catch {
    console.warn('bot_grant_revoke_unavailable');
    return;
  }

  const issuer = UTS_ENDPOINTS[environment].issuer;
  for (let batch = 0; batch < BOT_GRANT_REVOCATION_MAX_BATCHES && rows.length > 0; batch++) {
    const outcome = await flushRevocations(issuer, token, rows);
    if (outcome === 'stop' || rows.length < BOT_GRANT_REVOCATION_BATCH_SIZE) break;
    rows = await selectBatch();
  }
}

export async function retireBotActorLink(input: {
  integrationId: string;
  providerAccountId: string;
  subject: string;
}): Promise<void> {
  const environment = utsBrowserSessionServingEnvironment();
  if (!environment) return;
  const [observed] = await db
    .select({ grantId: platform_bot_grants.grant_id })
    .from(platform_bot_grants)
    .where(
      and(
        eq(platform_bot_grants.environment, environment),
        eq(platform_bot_grants.platform_integration_id, input.integrationId),
        eq(platform_bot_grants.provider_account_id, input.providerAccountId),
        eq(platform_bot_grants.kilo_user_id, input.subject),
        isNull(platform_bot_grants.revoked_at)
      )
    );
  if (observed) await revokeBotGrant({ ...input, grantId: observed.grantId });
}
