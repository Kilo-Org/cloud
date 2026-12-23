import 'server-only';
import crypto from 'node:crypto';
import type { StateAdapter } from 'chat';
import type { PlatformIntegration, User } from '@kilocode/db';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { admitsSsoPolicy, browserSsoProof } from '@kilocode/app-shared/organizations/sso-policy';
import {
  resolveEffectiveOrganizationSsoPolicy,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { normalizeSsoDomain } from '@kilocode/app-shared/organizations/sso-domain';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { isGmailDomain } from '@kilocode/web-shared/lib/auth/constants';
import { isBotUserAccountAvailable } from '@/lib/bot/platform-helpers';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  inspectLinearBotLink,
  linearLinkPepperDigest,
  unlinkLinearBotLinkIfSubjectMatches,
  type LinearBotLinkInspection,
  type LinearBotLinkRecord,
  type PlatformIdentity,
} from '@/lib/bot-identity';

export const LINEAR_BOT_RECONNECT_MESSAGE =
  'Reconnect your Kilo account for this installation, then mention Kilo again.';

export type LinearBotLinkRefusalReason =
  | 'missing'
  | 'malformed'
  | 'expired'
  | 'subject_mismatch'
  | 'integration_mismatch'
  | 'account_unavailable'
  | 'pepper_mismatch'
  | 'sso_required'
  | 'unavailable';

export type LinearBotLinkAuthorization =
  | { authorized: true; user: User; link: LinearBotLinkRecord }
  | {
      authorized: false;
      reason: LinearBotLinkRefusalReason;
      unlinked: boolean;
      message: string;
    };

function digestsEqual(expectedHex: string, actualHex: string): boolean {
  if (!/^[0-9a-f]{64}$/.test(actualHex)) return false;
  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(actualHex, 'hex');
  return expected.length === actual.length && crypto.timingSafeEqual(expected, actual);
}

async function refuse(params: {
  state: StateAdapter;
  identity: PlatformIdentity;
  reason: LinearBotLinkRefusalReason;
  link?: LinearBotLinkRecord;
  unlink: boolean;
}): Promise<LinearBotLinkAuthorization> {
  let unlinked = false;
  if (params.unlink && params.link) {
    try {
      unlinked = await unlinkLinearBotLinkIfSubjectMatches(
        params.state,
        params.identity,
        params.link.kiloUserId
      );
    } catch {
      unlinked = false;
    }
  }
  return {
    authorized: false,
    reason: params.reason,
    unlinked,
    message: LINEAR_BOT_RECONNECT_MESSAGE,
  };
}

async function proofAdmitsLiveSsoPolicy(params: {
  link: LinearBotLinkRecord;
  user: User;
  integration: PlatformIntegration;
}): Promise<{ allowed: true } | { allowed: false; unavailable: boolean }> {
  const proof = browserSsoProof({
    ...(params.link.ssoProof.kiloSourceOrganizationId !== undefined && {
      kiloSourceOrganizationId: params.link.ssoProof.kiloSourceOrganizationId,
    }),
    ...(params.link.ssoProof.workosOrganizationId !== undefined && {
      workosOrganizationId: params.link.ssoProof.workosOrganizationId,
    }),
  });

  if (params.integration.owned_by_organization_id) {
    try {
      const policy = await resolveEffectiveOrganizationSsoPolicy(
        params.integration.owned_by_organization_id
      );
      return admitsSsoPolicy(policy, proof)
        ? { allowed: true }
        : { allowed: false, unavailable: false };
    } catch {
      return { allowed: false, unavailable: true };
    }
  }

  const lowerDomain = getLowerDomainFromEmail(params.user.google_user_email);
  const normalizedDomain = lowerDomain ? normalizeSsoDomain(lowerDomain) : null;
  if (normalizedDomain === null) return { allowed: false, unavailable: false };
  if (isGmailDomain(normalizedDomain)) return { allowed: true };

  try {
    const authority = await resolveSsoAuthorityForDomain(normalizedDomain);
    return admitsSsoPolicy(authority, proof)
      ? { allowed: true }
      : { allowed: false, unavailable: false };
  } catch {
    return { allowed: false, unavailable: true };
  }
}

/**
 * Authorize a linked Linear actor against the stored bound link, the live
 * primary-DB account, its current credential peppers, and the live SSO policy.
 * Refused valid records are unlinked only when the fresh stored value still
 * belongs to the same Kilo subject. Read/DB/policy failures fail closed without
 * deleting an otherwise valid link.
 */
export async function authorizeLinearBotLink(params: {
  state: StateAdapter;
  identity: PlatformIdentity;
  platformIntegration: PlatformIntegration;
  expectedSubject: string;
  now?: number;
}): Promise<LinearBotLinkAuthorization> {
  const { state, identity, platformIntegration, expectedSubject } = params;
  if (identity.platform !== PLATFORM.LINEAR || platformIntegration.platform !== PLATFORM.LINEAR) {
    return await refuse({ state, identity, reason: 'integration_mismatch', unlink: false });
  }

  let inspection: LinearBotLinkInspection;
  try {
    inspection = await inspectLinearBotLink(state, identity, params.now);
  } catch {
    return await refuse({ state, identity, reason: 'unavailable', unlink: false });
  }

  if (inspection.status === 'missing') {
    return await refuse({ state, identity, reason: 'missing', unlink: false });
  }
  if (inspection.status === 'invalid') {
    return await refuse({ state, identity, reason: 'malformed', unlink: false });
  }
  const link = inspection.record;
  if (link.kiloUserId !== expectedSubject) {
    return await refuse({ state, identity, reason: 'subject_mismatch', link, unlink: false });
  }
  if (inspection.status === 'expired') {
    return await refuse({ state, identity, reason: 'expired', link, unlink: true });
  }

  if (
    link.platformIntegrationId !== platformIntegration.id ||
    link.organizationId !== platformIntegration.platform_installation_id ||
    identity.teamId !== link.organizationId
  ) {
    return await refuse({ state, identity, reason: 'integration_mismatch', link, unlink: true });
  }

  let liveUser: User | undefined;
  try {
    liveUser = await findUserById(link.kiloUserId);
  } catch {
    return await refuse({ state, identity, reason: 'unavailable', link, unlink: false });
  }
  if (!liveUser || !isBotUserAccountAvailable(liveUser)) {
    return await refuse({ state, identity, reason: 'account_unavailable', link, unlink: true });
  }

  const expectedDigest = linearLinkPepperDigest(
    liveUser.web_session_pepper,
    liveUser.api_token_pepper
  );
  if (!digestsEqual(link.pepperDigest, expectedDigest)) {
    return await refuse({ state, identity, reason: 'pepper_mismatch', link, unlink: true });
  }

  const sso = await proofAdmitsLiveSsoPolicy({
    link,
    user: liveUser,
    integration: platformIntegration,
  });
  if (!sso.allowed) {
    return await refuse({
      state,
      identity,
      reason: sso.unavailable ? 'unavailable' : 'sso_required',
      link,
      unlink: !sso.unavailable,
    });
  }

  return { authorized: true, user: liveUser, link };
}
