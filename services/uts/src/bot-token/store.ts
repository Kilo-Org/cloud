import {
  gatewayCiBotAccountId,
  INTERNAL_BOT_ORGANIZATION_ROLES,
  isGatewayCiBotAccountId,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts, authorityHolds } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { orgMembershipOf, type OrgsDirectory } from '../sso-authority/ports';
import { lockSubject } from '../subjects/authority-locks';
import {
  assertAuthorityVersionFence,
  lockSelectedOrgAuthority,
  orgAuthorityUnavailable,
} from '../subjects/selected-sso';
import { botAccountRevoked } from './revocation';

export type BotTokenInput = {
  environment: UtsEnvironment;
  workload: string;
  accountId: string;
  orgId: string;
  scope: string;
  lifetimeSeconds: number;
};

export type BotTokenResult =
  | { outcome: 'issued'; tokenId: string }
  | { outcome: 'account_inactive' | 'membership_denied' };

export type BotTokenStore = { mint(input: BotTokenInput): Promise<BotTokenResult> };

/** Runs `work` with the bot-token store of one identity-store connection. */
export type BotTokenAccess = <Result>(
  work: (store: BotTokenStore) => Promise<Result>
) => Promise<Result>;

type RunBotTokenTransaction = <Result>(
  work: (tx: UtsDb) => PromiseLike<Result>
) => Promise<Result>;

function botTokenStore(orgs: OrgsDirectory, runTransaction: RunBotTokenTransaction): BotTokenStore {
  return {
    async mint(input) {
      if (
        !Number.isInteger(input.lifetimeSeconds) ||
        input.lifetimeSeconds < 60 ||
        input.lifetimeSeconds > 3600 ||
        !/^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9_.-]{0,62}$/.test(input.scope) ||
        !/^(?:bot-internal-[a-z0-9][a-z0-9-]{0,40}|bot-(?:webhook|ci)-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/.test(
          input.accountId
        ) ||
        !/^[a-z][a-z0-9-]{0,62}$/.test(input.workload)
      )
        throw new IdentityStoreError('permanent', {
          sqlState: '22023',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        });
      const ciBot = isGatewayCiBotAccountId(input.accountId);
      const orgId = input.orgId.toLowerCase();
      // Gateway CI bots have no membership row: their registered workload and payer confer
      // the member role, and neither can be chosen by the caller.
      const ciMember =
        ciBot &&
        gatewayCiBotAccountId(input.workload) === input.accountId &&
        orgId === KILO_CI_BOT_PAYER_ORGANIZATION_ID;
      const membership = ciBot ? null : await orgMembershipOf(orgs, input.accountId, orgId);
      // Every bot class keeps its `active` status after a subject revocation, so the durable
      // revocation is read for every bot (not only ensurable ones), under the subject lock
      // that orders it against this mint.
      const revocable = true;
      return runTransaction<BotTokenResult>(async tx => {
        let accountStatus: string | undefined | null;
        let revoked = false;
        if (revocable) {
          // The exclusive subject lock fences the prepared-hold check as the shared one would.
          // The statement after it (never the lock's own snapshot) reads the account standing
          // and the prepared-hold existence in one round trip: the anchor keeps the row when
          // the account is absent, so a prepared hold still answers the retryable refusal.
          await lockSubject(tx, input.accountId);
          const { rows } = await tx.execute<{
            account_status: string | null;
            revoked: boolean;
            held: boolean;
          }>(sql`
            SELECT a.status AS account_status,
              (${botAccountRevoked(tx, input.accountId)}) AS revoked,
              EXISTS (
                SELECT 1 FROM ${authorityHolds} AS h
                WHERE h.subject = ${input.accountId} AND h.state = 'prepared'
              ) AS held
            FROM (SELECT 1) AS anchor
            LEFT JOIN ${accounts} AS a ON a.id = ${input.accountId}`);
          const row = rows[0];
          if (row?.held === true) orgAuthorityUnavailable();
          await assertAuthorityVersionFence(
            tx,
            input.accountId,
            membership === null || membership.kind === 'unavailable'
              ? undefined
              : membership.authorityVersion
          );
          accountStatus = row?.account_status;
          revoked = row?.revoked ?? false;
        } else {
          await lockSelectedOrgAuthority(tx, input.accountId);
          const [row] = await tx
            .select({ accountStatus: accounts.status })
            .from(accounts)
            .where(eq(accounts.id, input.accountId));
          accountStatus = row?.accountStatus;
        }
        const active = accountStatus === 'active' && !revoked;
        if (active && membership?.kind === 'unavailable') orgAuthorityUnavailable();
        const membershipRole = membership?.kind === 'ok' ? membership.organization.role : null;
        const role = active ? (ciMember ? 'member' : membershipRole) : null;
        const denial = !active
          ? 'account_inactive'
          : !INTERNAL_BOT_ORGANIZATION_ROLES.some(allowed => allowed === role) ||
              !roleAllowsScopes([input.scope], role)
            ? 'membership_denied'
            : null;
        const result: BotTokenResult =
          denial === null
            ? { outcome: 'issued', tokenId: crypto.randomUUID() }
            : { outcome: denial };
        const issued = result.outcome === 'issued';
        await writeAuditEvent(tx, {
          environment: input.environment,
          type: issued ? 'ai.kilo.uts.bot_token.issued' : 'ai.kilo.uts.bot_token.denied',
          classUid: 6003,
          activityId: 1,
          outcome: issued ? 'success' : 'denied',
          outcomeDetail: denial,
          accountId: input.accountId,
          actor: { kind: 'workload', id: input.workload },
          attributes: {
            grantType: 'bot_token',
            org: orgId,
            orgRole: role,
            scopes: [input.scope],
            audiences: [input.scope.slice(0, input.scope.indexOf(':'))],
            ...(issued
              ? {
                  tokenRefs: [result.tokenId],
                  tokenLifetimeSeconds: [String(input.lifetimeSeconds)],
                }
              : {}),
          },
        });
        return result;
      });
    },
  };
}

export function identityStoreBotTokens(store: IdentityStore, orgs: OrgsDirectory): BotTokenStore {
  return botTokenStore(orgs, work => store.transaction(work));
}

/** Opens one identity-store connection per mint, after input validation and the org lookup. */
export function botTokenAccess(
  connectionString: string,
  context: WaitUntil,
  orgs: OrgsDirectory
): BotTokenAccess {
  return work =>
    work(
      botTokenStore(orgs, work =>
        withIdentityStore(connectionString, context, store => store.transaction(work))
      )
    );
}
