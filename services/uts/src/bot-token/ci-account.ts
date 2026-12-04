import { and, eq, sql } from 'drizzle-orm';
import {
  BOUNCER_WATCH_BOT,
  CiBotAccountInputSchema,
  type EnsurableInternalBot,
  InternalBotAccountInputSchema,
  type InternalBotAccountResponse,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
} from '@kilocode/uts-contracts';
import { jsonResponse } from '../responses';
import type { ServiceTokenVerifier } from '../subjects/service-tokens';
import { writeAuditEvent } from '../audit/write';
import { type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, orgMemberships, revocations } from '../db/schema';
import { lockAccount, lockMembership } from '../subjects/authority-locks';

async function admitWebBotProvision(request: Request, verify: ServiceTokenVerifier) {
  if (request.method !== 'POST') {
    return jsonResponse({ error: 'method_not_allowed' }, 405, { Allow: 'POST' });
  }
  const check = await verify(
    request.headers.get('Authorization'),
    UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE
  );
  if (check.status === 'unavailable') {
    return jsonResponse({ error: 'temporarily_unavailable' }, 503, {
      'Retry-After': String(check.retryAfterSeconds),
    });
  }
  if (check.status === 'missing' || check.status === 'invalid') {
    return jsonResponse({ error: 'invalid_token' }, 401, { 'WWW-Authenticate': 'Bearer' });
  }
  if (check.status !== 'verified' || check.workload !== 'web') {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  return null;
}

export async function handleInternalBotAccount(
  request: Request,
  mode: string | undefined,
  verify: ServiceTokenVerifier,
  ensure: ((bot: EnsurableInternalBot) => Promise<InternalBotAccountResponse | null>) | null
): Promise<Response> {
  if (mode !== 'on') return jsonResponse({ error: 'not_found' }, 404);
  const refusal = await admitWebBotProvision(request, verify);
  if (refusal !== null) return refusal;
  const input = InternalBotAccountInputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
  try {
    if (ensure !== null) {
      const result = await ensure(input.data.bot);
      return result === null
        ? jsonResponse({ error: 'account_unusable' }, 409)
        : jsonResponse(result, 200);
    }
  } catch (error) {
    console.error('UTS internal bot account provisioning failed', {
      kind: error instanceof Error ? error.name : 'unknown',
    });
  }
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
}

export async function handleCiBotAccount(
  request: Request,
  payerOrganizationIds: ReadonlyArray<string | undefined>,
  verify: ServiceTokenVerifier,
  ensure: ((organizationId: string) => Promise<boolean>) | null
): Promise<Response> {
  const payers = payerOrganizationIds.flatMap(organizationId => {
    const payer = CiBotAccountInputSchema.safeParse({ organizationId });
    return payer.success ? [payer.data.organizationId] : [];
  });
  if (payers.length === 0) return jsonResponse({ error: 'not_found' }, 404);
  const refusal = await admitWebBotProvision(request, verify);
  if (refusal !== null) return refusal;
  const input = CiBotAccountInputSchema.safeParse(await request.json().catch(() => null));
  if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
  if (!payers.includes(input.data.organizationId)) {
    return jsonResponse({ error: 'access_denied' }, 403);
  }
  try {
    if (ensure !== null) {
      return (await ensure(input.data.organizationId))
        ? jsonResponse({ outcome: 'ensured' }, 200)
        : jsonResponse({ error: 'account_unusable' }, 409);
    }
  } catch (error) {
    console.error('UTS CI bot account provisioning failed', {
      kind: error instanceof Error ? error.name : 'unknown',
    });
  }
  return jsonResponse({ error: 'temporarily_unavailable' }, 503, { 'Retry-After': '60' });
}

export function ensureCiBotAccount(
  connectionString: string,
  context: WaitUntil,
  organizationId: string
) {
  const orgId = organizationId.toLowerCase();
  return withIdentityStore(connectionString, context, store => store.transaction(async tx =>
    (await provisionBot(tx, orgId, `bot-ci-${orgId}`, `ci-bot-${orgId}@kilocode.internal`)).ensured
  ));
}

export function ensureInternalBotAccount(
  connectionString: string,
  context: WaitUntil,
  environment: string,
  bot: EnsurableInternalBot
): Promise<InternalBotAccountResponse | null> {
  const orgId = BOUNCER_WATCH_BOT.organizationId;
  const accountId = `bot-internal-${bot}`;
  const primaryEmail = `${bot}-internal-bot@kilocode.internal`;
  return withIdentityStore(connectionString, context, store => store.transaction(async tx => {
    const { ensured, accountCreated, membershipCreated } = await provisionBot(tx, orgId, accountId, primaryEmail);
    await writeAuditEvent(tx, {
      environment,
      type: ensured ? 'ai.kilo.uts.internal_bot_account.ensured' : 'ai.kilo.uts.internal_bot_account.denied',
      classUid: 3001, activityId: 1, outcome: ensured ? 'success' : 'denied', accountId,
      actor: { kind: 'workload', id: 'web' },
      attributes: { bot, org: orgId, orgRole: 'member', accountCreated, membershipCreated },
    });
    return ensured ? { outcome: 'ensured', accountCreated, membershipCreated } : null;
  }));
}

async function provisionBot(tx: UtsDb, orgId: string, accountId: string, primaryEmail: string) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('uts.subject:' || ${accountId}, 0))`);
  const { rows: [state] } = await tx.execute<{ revoked: boolean }>(sql`
    select uts.ensurable_bot_tombstoned(${accountId}) or exists (
      select 1 from ${revocations}
      where ${revocations.kind} = 'subject' and ${revocations.subjectId} = ${accountId}
    ) as revoked
  `);
  if (state.revoked) return { ensured: false, accountCreated: false, membershipCreated: false };
  const { rows: [created] } = await tx.execute(sql`
    insert into ${accounts} (id, primary_email) values (${accountId}, ${primaryEmail})
    on conflict (id) do nothing returning id
  `);
  const accountCreated = created !== undefined;
  await lockAccount(tx, accountId, 'update');
  const [account] = await tx.select({ status: accounts.status, email: accounts.primaryEmail })
    .from(accounts).where(eq(accounts.id, accountId));
  if (account?.status !== 'active' || account.email !== primaryEmail) {
    return { ensured: false, accountCreated, membershipCreated: false };
  }
  await lockMembership(tx, orgId, accountId, 'update');
  const [membership] = await tx.select({ status: orgMemberships.status, role: orgMemberships.role })
    .from(orgMemberships).where(and(eq(orgMemberships.orgId, orgId), eq(orgMemberships.accountId, accountId)));
  if (membership !== undefined) {
    return {
      ensured: membership.status === 'active' && membership.role === 'member',
      accountCreated, membershipCreated: false,
    };
  }
  await tx.execute(sql`
    insert into ${orgMemberships} (org_id, account_id, role, event_version)
    values (${orgId}, ${accountId}, 'member', 0)
  `);
  return { ensured: true, accountCreated, membershipCreated: true };
}
