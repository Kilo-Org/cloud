import type { UtsEnvironment } from '@kilocode/uts-contracts';
import { eq } from 'drizzle-orm';
import { writeAuditEvent } from '../audit/write';
import {
  IdentityStoreError,
  type IdentityStore,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts } from '../db/schema';

/** The GitHub run a verified OIDC token came from: bounded strings from its claims. */
export type CiRun = {
  repositoryId: string;
  githubEnvironment: string;
  ref: string;
  sha: string;
  eventName: string;
  jobWorkflowRef: string;
  runId: string;
  runAttempt: string;
  /** The OIDC token's `jti`, a reference only. */
  subjectTokenId: string;
};

export type CiExchangeInput = {
  environment: UtsEnvironment;
  policy: string;
  accountId: string;
  scope: string;
  lifetimeSeconds: number;
  run: CiRun;
  /**
   * Null to issue. A reason refuses without issuing and writes only the denied row: a token that
   * names the policy's workflow but breaks its bindings, or a scope the policy does not grant.
   */
  refusal: 'binding_mismatch' | 'scope_not_granted' | null;
};

export type CiExchangeResult =
  | { outcome: 'issued'; tokenId: string }
  | { outcome: 'refused' }
  | { outcome: 'account_inactive' };

export type CiTokenStore = { exchange(input: CiExchangeInput): Promise<CiExchangeResult> };

/** Runs `work` with the CI token store of one identity-store connection. */
export type CiTokenAccess = <Result>(
  work: (store: CiTokenStore) => Promise<Result>
) => Promise<Result>;

export function identityStoreCiTokens(store: IdentityStore): CiTokenStore {
  return {
    exchange(input) {
      return store.transaction<CiExchangeResult>(async tx => {
        if (
          !Number.isInteger(input.lifetimeSeconds) ||
          input.lifetimeSeconds < 60 ||
          input.lifetimeSeconds > 3600 ||
          !/^[a-z][a-z0-9-]{0,62}:[a-z][a-z0-9_.-]{0,62}$/.test(input.scope)
        ) {
          throw new IdentityStoreError('permanent', {
            sqlState: '22023',
            constraint: undefined,
            table: undefined,
            systemCode: undefined,
          });
        }
        const { subjectTokenId, ...run } = input.run;
        const attributes = {
          grantType: 'ci_token_exchange',
          policy: input.policy,
          ...run,
          subjectTokenRef: subjectTokenId,
          scopes: [input.scope],
          audiences: [input.scope.slice(0, input.scope.indexOf(':'))],
        };
        let outcomeDetail: string | null = input.refusal;
        if (outcomeDetail === null) {
          const [account] = await tx
            .select({ status: accounts.status })
            .from(accounts)
            .where(eq(accounts.id, input.accountId));
          if (account?.status !== 'active') outcomeDetail = 'account_inactive';
        }
        const tokenId = outcomeDetail === null ? crypto.randomUUID() : null;
        await writeAuditEvent(tx, {
          environment: input.environment,
          type: tokenId === null ? 'ai.kilo.uts.ci_token.denied' : 'ai.kilo.uts.ci_token.issued',
          classUid: 6003,
          activityId: 1,
          outcome: tokenId === null ? 'denied' : 'success',
          outcomeDetail,
          accountId: input.accountId,
          attributes:
            tokenId === null
              ? attributes
              : {
                  ...attributes,
                  tokenRefs: [tokenId],
                  tokenLifetimeSeconds: [String(input.lifetimeSeconds)],
                },
        });
        if (tokenId !== null) return { outcome: 'issued', tokenId };
        return { outcome: input.refusal === null ? 'account_inactive' : 'refused' };
      });
    },
  };
}

/** Each call opens one identity-store connection for its work and closes it in the background. */
export function ciTokenAccess(connectionString: string, context: WaitUntil): CiTokenAccess {
  return work =>
    withIdentityStore(connectionString, context, store => work(identityStoreCiTokens(store)));
}
