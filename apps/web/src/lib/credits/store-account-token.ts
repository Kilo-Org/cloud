import { TRPCError } from '@trpc/server';

import {
  APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE,
  APP_STORE_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE,
  GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE,
  GOOGLE_PLAY_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE,
} from '@kilocode/app-shared/commerce';

/**
 * Account-token assertions shared by the Kilo Pass store flow and the one-off
 * credit-pack store flow.
 *
 * A store purchase carries the account token the app attached at purchase time.
 * The backend only accepts it when it matches the signed-in user's
 * `app_store_account_token` (the same column both stores use). The messages are
 * shared verbatim so the mobile client maps either flow to the same copy.
 */

type StoreAccountTokenAssertionParams = {
  appAccountToken: string | null;
  userAppStoreAccountToken: string;
  /**
   * Error code for a missing or mismatched token. Defaults to `BAD_REQUEST`,
   * which is the Kilo Pass behaviour; the credit-pack flow asks for `FORBIDDEN`.
   */
  code?: TRPCError['code'];
};

export function assertAppStoreAccountTokenMatchesUser(
  params: StoreAccountTokenAssertionParams
): void {
  if (params.appAccountToken === null) {
    throw new TRPCError({
      code: params.code ?? 'BAD_REQUEST',
      message: APP_STORE_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE,
    });
  }
  if (params.appAccountToken !== params.userAppStoreAccountToken) {
    throw new TRPCError({
      code: params.code ?? 'BAD_REQUEST',
      message: APP_STORE_ACCOUNT_TOKEN_MISMATCH_MESSAGE,
    });
  }
}

export function assertGooglePlayAccountTokenMatchesUser(
  params: StoreAccountTokenAssertionParams
): void {
  if (params.appAccountToken === null) {
    throw new TRPCError({
      code: params.code ?? 'BAD_REQUEST',
      message: GOOGLE_PLAY_PURCHASE_NOT_LINKED_TO_ACCOUNT_MESSAGE,
    });
  }
  if (params.appAccountToken !== params.userAppStoreAccountToken) {
    throw new TRPCError({
      code: params.code ?? 'BAD_REQUEST',
      message: GOOGLE_PLAY_ACCOUNT_TOKEN_MISMATCH_MESSAGE,
    });
  }
}
