import {
  gatewayCiBotAccountId,
  isGatewayCiBotAccountId,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  type UtsEnvironment,
  utsScopeEntry,
} from '@kilocode/uts-contracts';
import { and, eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts, orgMemberships } from '../db/schema';
import { lockSubject } from '../subjects/authority-locks';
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

export function identityStoreBotTokens(store: IdentityStore): BotTokenStore {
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
      return store.transaction<BotTokenResult>(async tx => {
        const ciBot = isGatewayCiBotAccountId(input.accountId);
        if (ciBot) await lockSubject(tx, input.accountId);
        const [state] = await tx
          .select({
            accountStatus: accounts.status,
            membershipStatus: orgMemberships.status,
            role: orgMemberships.role,
            ciRevoked: ciBot ? botAccountRevoked(tx, input.accountId) : sql<boolean>`false`,
          })
          .from(accounts)
          .leftJoin(
            orgMemberships,
            and(eq(orgMemberships.orgId, input.orgId), eq(orgMemberships.accountId, accounts.id))
          )
          .where(eq(accounts.id, input.accountId));
        const subjects = utsScopeEntry(input.scope)?.subjects;
        const role = state?.role ?? null;
        const denial =
          state?.accountStatus !== 'active' || state.ciRevoked
            ? 'account_inactive'
            : (ciBot &&
                  (gatewayCiBotAccountId(input.workload) !== input.accountId ||
                    input.orgId.toLowerCase() !== KILO_CI_BOT_PAYER_ORGANIZATION_ID ||
                    role !== 'member')) ||
                state.membershipStatus !== 'active' ||
                (role !== 'owner' && role !== 'member') ||
                (subjects?.kind === 'org_member' &&
                  subjects.roles !== 'any' &&
                  !subjects.roles.includes(role))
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
            org: input.orgId.toLowerCase(),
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

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function botTokenAccess(connectionString: string, context: WaitUntil): BotTokenAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreBotTokens(store)));
}
