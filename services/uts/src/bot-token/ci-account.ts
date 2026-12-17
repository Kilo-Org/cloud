import { eq, sql } from 'drizzle-orm';
import {
  ensurableInternalBotAccount,
  type EnsurableInternalBot,
  InternalBotAccountInputSchema,
  type InternalBotAccountResponse,
  UTS_CI_BOT_ACCOUNT_PROVISION_SCOPE,
} from '@kilocode/uts-contracts';
import { readBoundedJson } from '../request-body';
import { jsonResponse } from '../responses';
import {
  BEARER_CHALLENGE,
  INVALID_TOKEN_CHALLENGE,
  REFUSED_CHALLENGE,
  type ServiceTokenVerifier,
} from '../subjects/service-tokens';
import { writeAuditEvent } from '../audit/write';
import { type UtsDb, type WaitUntil, withIdentityStore } from '../db/client';
import { accounts } from '../db/schema';
import { lockAccount, lockSubject } from '../subjects/authority-locks';
import { windowRetryAfter } from '../windows';
import { botAccountRevoked } from './revocation';

/**
 * Bounded caller/account quotas for provisioning, charged after the service-token check and
 * before any primary database work: one workload (or one bot name) cannot flood the identity
 * store with ensure transactions faster than this per isolate.
 */
const BOT_PROVISION_LIMIT_PER_MINUTE = 120;
const botProvisionWindows = new Map<string, { startedAt: number; count: number }>();

/** Seconds until the workload+bot may provision again, or null when it may proceed now. */
export function chargeBotProvisionQuota(
  workload: string,
  bot: string,
  now = Date.now()
): number | null {
  return windowRetryAfter(
    botProvisionWindows,
    BOT_PROVISION_LIMIT_PER_MINUTE,
    `${workload}:${bot}`,
    now
  );
}

type InternalBotEnsure = (bot: EnsurableInternalBot) => Promise<InternalBotAccountResponse | null>;

/** A provision request names one bot: nothing needs more than this. */
const MAX_BODY_BYTES = 4 * 1024;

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
  if (check.status === 'missing') {
    return jsonResponse({ error: 'invalid_token' }, 401, BEARER_CHALLENGE);
  }
  if (check.status === 'invalid') {
    return jsonResponse({ error: 'invalid_token' }, 401, INVALID_TOKEN_CHALLENGE);
  }
  if (check.status !== 'verified' || check.workload !== 'web') {
    return jsonResponse({ error: 'access_denied' }, 403, REFUSED_CHALLENGE);
  }
  return null;
}

export async function handleInternalBotAccount(
  request: Request,
  verify: ServiceTokenVerifier,
  ensure: InternalBotEnsure | null
): Promise<Response> {
  const refusal = await admitWebBotProvision(request, verify);
  if (refusal !== null) return refusal;
  const input = InternalBotAccountInputSchema.safeParse(
    await readBoundedJson(request, MAX_BODY_BYTES)
  );
  if (!input.success) return jsonResponse({ error: 'invalid_request' }, 400);
  const wait = chargeBotProvisionQuota('web', input.data.bot);
  if (wait !== null) {
    return jsonResponse({ error: 'too_many_requests' }, 429, { 'Retry-After': String(wait) });
  }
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

export function ensureInternalBotAccount(
  connectionString: string,
  context: WaitUntil,
  environment: string,
  bot: EnsurableInternalBot
): Promise<InternalBotAccountResponse | null> {
  const {
    userId: accountId,
    email: primaryEmail,
    organizationId: orgId,
  } = ensurableInternalBotAccount(bot);
  return withIdentityStore(connectionString, context, store =>
    store.transaction(async tx => {
      const { ensured, accountCreated, membershipCreated } = await provisionBot(
        tx,
        accountId,
        primaryEmail
      );
      await writeAuditEvent(tx, {
        environment,
        type: ensured
          ? 'ai.kilo.uts.internal_bot_account.ensured'
          : 'ai.kilo.uts.internal_bot_account.denied',
        classUid: 3001,
        activityId: 1,
        outcome: ensured ? 'success' : 'denied',
        accountId,
        actor: { kind: 'workload', id: 'web' },
        attributes: { bot, org: orgId, accountCreated, membershipCreated },
      });
      return ensured ? { outcome: 'ensured', accountCreated, membershipCreated } : null;
    })
  );
}

async function provisionBot(tx: UtsDb, accountId: string, primaryEmail: string) {
  await lockSubject(tx, accountId);
  const {
    rows: [state],
  } = await tx.execute<{ revoked: boolean }>(
    sql`select ${botAccountRevoked(tx, accountId)} as revoked`
  );
  if (state.revoked) return { ensured: false, accountCreated: false, membershipCreated: false };
  const {
    rows: [created],
  } = await tx.execute(sql`
    insert into ${accounts} (id, primary_email) values (${accountId}, ${primaryEmail})
    on conflict do nothing returning id
  `);
  const accountCreated = created !== undefined;
  await lockAccount(tx, accountId, 'update');
  const [account] = await tx
    .select({ status: accounts.status, email: accounts.primaryEmail })
    .from(accounts)
    .where(eq(accounts.id, accountId));
  if (account?.status !== 'active' || account.email !== primaryEmail) {
    return { ensured: false, accountCreated, membershipCreated: false };
  }
  return { ensured: true, accountCreated, membershipCreated: false };
}
