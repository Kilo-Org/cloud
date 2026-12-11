import {
  gatewayCiBotAccountId,
  isGatewayCiBotAccountId,
  isEnsurableInternalBotAccount,
  KILO_CI_BOT_PAYER_ORGANIZATION_ID,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';
import { eq, sql } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts } from '../db/schema';
import { roleAllowsScopes } from '../grants/refresh-queries';
import { orgMembershipOf, type OrgsDirectory } from '../sso-authority/ports';
import { lockSubject } from '../subjects/authority-locks';
import { lockSelectedOrgAuthority, orgAuthorityUnavailable } from '../subjects/selected-sso';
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

export function identityStoreBotTokens(store: IdentityStore, orgs: OrgsDirectory): BotTokenStore {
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
      // A CI bot and an ensurable internal bot keep their `active` status after a revocation, so
      // the revocation itself is read, under the subject lock that orders it against this mint.
      const revocable = ciBot || isEnsurableInternalBotAccount(input.accountId);
      return store.transaction<BotTokenResult>(async tx => {
        if (revocable) await lockSubject(tx, input.accountId);
        await lockSelectedOrgAuthority(tx, input.accountId, orgId);
        const [state] = await tx
          .select({
            accountStatus: accounts.status,
            revoked: revocable ? botAccountRevoked(tx, input.accountId) : sql<boolean>`false`,
          })
          .from(accounts)
          .where(eq(accounts.id, input.accountId));
        const active = state?.accountStatus === 'active' && !state.revoked;
        if (active && membership?.kind === 'unavailable') orgAuthorityUnavailable();
        const membershipRole = membership?.kind === 'ok' ? membership.organization.role : null;
        const role = active ? (ciMember ? 'member' : membershipRole) : null;
        const denial = !active
          ? 'account_inactive'
          : (role !== 'owner' && role !== 'member') || !roleAllowsScopes([input.scope], role)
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

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function botTokenAccess(
  connectionString: string,
  context: WaitUntil,
  orgs: OrgsDirectory
): BotTokenAccess {
  return work =>
    withIdentityStore(connectionString, context, store =>
      work(identityStoreBotTokens(store, orgs))
    );
}
