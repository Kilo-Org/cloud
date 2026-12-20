import { type inferRouterOutputs, type MobileRouter } from '@kilocode/trpc/mobile';

import { i18n } from '@/i18n';
import { readTrpcErrorField } from '@/lib/trpc-error';
import { parseTimestamp } from '@/lib/utils';

type RouterOutputs = inferRouterOutputs<MobileRouter>;

/** The personal GitHub identity record the server returns for the signed-in account. */
export type GitHubIdentityAuthorization = RouterOutputs['githubApps']['getUserAuthorization'];

/** The optimistic precondition a write sends so a stale screen cannot overwrite a newer connection. */
export type GitHubIdentityPrecondition = {
  readonly authorizationId: string | null;
  readonly credentialVersion: number | null;
};

/** Builds the precondition from the loaded identity; `null` when no identity read has landed. */
export function githubIdentityPrecondition(
  identity: GitHubIdentityAuthorization | undefined
): GitHubIdentityPrecondition | null {
  if (identity === undefined) {
    return null;
  }
  return {
    authorizationId: identity.authorizationId,
    credentialVersion: identity.credentialVersion,
  };
}

export type GitHubIdentityFailure = {
  readonly kind:
    | 'invalid-token'
    | 'invalid-request'
    | 'rate-limited'
    | 'connection-conflict'
    | 'already-connected'
    | 'disconnect-existing-first'
    | 'token-rejected';
  readonly message: string;
};

/**
 * Maps a rejected token submission to fixed localized copy. The server message
 * can carry transport detail, so only its known result codes choose the copy.
 */
export function githubIdentityFailure(error: unknown): GitHubIdentityFailure {
  switch (readTrpcErrorField(error, 'message') ?? '') {
    case 'invalid_token': {
      return {
        kind: 'invalid-token',
        message: i18n.t('integrations.githubIdentity.errors.invalidToken'),
      };
    }
    case 'invalid_github_token_request': {
      return {
        kind: 'invalid-request',
        message: i18n.t('integrations.githubIdentity.errors.invalidRequest'),
      };
    }
    case 'rate_limited': {
      return {
        kind: 'rate-limited',
        message: i18n.t('integrations.githubIdentity.errors.rateLimited'),
      };
    }
    case 'connection_conflict': {
      return {
        kind: 'connection-conflict',
        message: i18n.t('integrations.githubIdentity.errors.connectionConflict'),
      };
    }
    case 'already_connected_to_another_account': {
      return {
        kind: 'already-connected',
        message: i18n.t('integrations.githubIdentity.errors.alreadyConnected'),
      };
    }
    case 'disconnect_existing_identity_first': {
      return {
        kind: 'disconnect-existing-first',
        message: i18n.t('integrations.githubIdentity.errors.disconnectExistingFirst'),
      };
    }
    default: {
      return {
        kind: 'token-rejected',
        message: i18n.t('integrations.githubIdentity.errors.tokenRejected'),
      };
    }
  }
}

/**
 * Parses a provided token's expiry through `parseTimestamp`, which accepts the
 * PostgreSQL timestamp strings the server returns on Hermes. Invalid values
 * render as an unknown expiry rather than an invalid date.
 */
export function providedTokenExpiryDate(expiresAt: string | null): Date | null {
  if (expiresAt === null) {
    return null;
  }
  const parsed = parseTimestamp(expiresAt);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}
