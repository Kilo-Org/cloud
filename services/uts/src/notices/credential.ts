import { type NoticeDeps, deliverClaimed } from './dispatch';
import { credentialCreatedKey } from './store';

/** What a created credential's owner hears about it by push and email (design 5.13). */
export type CredentialNotice = {
  kind: 'pat_created' | 'bot_key_created' | 'oidc_policy_created';
  accountId: string;
  credentialId: string;
};

/**
 * Sends the push and email notice of a created credential. The create statement already wrote the
 * in-app notice row, which the security page always shows; null where no notice provider is wired.
 */
export type CredentialNotices = (notice: CredentialNotice) => Promise<void>;

const CREDENTIAL_FOR_NOTICE = {
  pat_created: 'pat',
  bot_key_created: 'bot_key',
  oidc_policy_created: 'oidc_policy',
} as const satisfies Record<CredentialNotice['kind'], 'pat' | 'bot_key' | 'oidc_policy'>;

/**
 * The account API's notice port: claims the `credential_created` notice that the create statement
 * wrote for this credential and delivers it. A notice that another round already claimed or
 * delivered is left alone. A provider failure leaves the notice pending for the background pass;
 * an identity-store failure rejects, and the account route logs it without failing the create.
 * Covers personal access tokens, bot keys, and OIDC trust policies.
 */
export function credentialNotices(deps: NoticeDeps): CredentialNotices {
  return async notice => {
    if (!Object.hasOwn(CREDENTIAL_FOR_NOTICE, notice.kind)) {
      throw new Error(`unknown credential notice kind: ${String(notice.kind)}`);
    }
    const key = credentialCreatedKey(CREDENTIAL_FOR_NOTICE[notice.kind], notice.credentialId);
    const claimed = await deps.notices(store => store.claimCredentialNotice(notice.accountId, key));
    if (claimed !== null) await deliverClaimed(deps, claimed);
  };
}
