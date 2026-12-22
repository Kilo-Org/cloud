import 'server-only';
import type { StateAdapter } from 'chat';
import { TRPCError } from '@trpc/server';
import type { PlatformIntegration, User } from '@kilocode/db';
import {
  assertOrganizationSso,
  resolveSsoAuthorityForDomain,
} from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { getLowerDomainFromEmail } from '@kilocode/web-shared/lib/email-address';
import { isBrowserSessionBindingCurrent } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  isApiTokenPepperBindingCurrent,
  resolveLinearBotLink,
  unlinkLinearBotLinkIfCurrent,
  type LinearBotLinkRecord,
  type PlatformIdentity,
} from '@/lib/bot-identity';

export class LinearBotLinkReconnectRequired extends Error {
  constructor(
    message = 'Reconnect your Kilo account for this Linear installation, then mention Kilo again.'
  ) {
    super(message);
    this.name = 'LinearBotLinkReconnectRequired';
  }
}

export class LinearBotLinkAuthorizationUnavailable extends Error {
  constructor() {
    super('Linear account authorization is temporarily unavailable. Please try again.');
    this.name = 'LinearBotLinkAuthorizationUnavailable';
  }
}

export type AuthorizeLinearBotLinkInput = {
  state: StateAdapter;
  identity: PlatformIdentity;
  platformIntegration: Pick<
    PlatformIntegration,
    'id' | 'platform' | 'platform_installation_id' | 'owned_by_organization_id'
  >;
  user: Pick<User, 'id' | 'google_user_email' | 'web_session_pepper' | 'api_token_pepper'>;
};

async function refuseAndUnlink(
  state: StateAdapter,
  identity: PlatformIdentity,
  record: LinearBotLinkRecord
): Promise<never> {
  try {
    await unlinkLinearBotLinkIfCurrent(state, identity, record);
  } catch {
    throw new LinearBotLinkAuthorizationUnavailable();
  }
  throw new LinearBotLinkReconnectRequired();
}

async function assertSsoContext(
  ssoContext: LinearBotLinkRecord['ssoContext'],
  organizationId: string
): Promise<void> {
  try {
    await assertOrganizationSso(ssoContext, organizationId.toLowerCase());
  } catch (error) {
    if (error instanceof TRPCError && error.code === 'FORBIDDEN') {
      throw new LinearBotLinkReconnectRequired();
    }
    throw new LinearBotLinkAuthorizationUnavailable();
  }
}

/**
 * Runtime authorization for a Linear bot link. Verifies the link's expiry,
 * integration/organization binding, live pepper bindings, and live organization
 * and email-domain SSO policy. A caller whose identity was replaced by another
 * binding is rejected without deleting that binding; expired pepper bindings
 * and SSO-refused links are unlinked only while still current. Transient
 * store/policy failures fail closed without unlinking.
 */
export async function authorizeLinearBotLink(
  input: AuthorizeLinearBotLinkInput
): Promise<LinearBotLinkRecord> {
  const { state, identity, platformIntegration, user } = input;
  if (identity.platform !== PLATFORM.LINEAR || platformIntegration.platform !== PLATFORM.LINEAR) {
    throw new Error('Linear bot link authorization requires a Linear integration');
  }

  let record: LinearBotLinkRecord | null;
  try {
    record = await resolveLinearBotLink(state, identity);
  } catch {
    throw new LinearBotLinkAuthorizationUnavailable();
  }
  if (!record) {
    throw new LinearBotLinkReconnectRequired();
  }

  const expectedOrganizationId = platformIntegration.owned_by_organization_id ?? null;
  if (
    record.userId !== user.id ||
    record.integrationId !== platformIntegration.id ||
    record.organizationId !== expectedOrganizationId ||
    (platformIntegration.platform_installation_id !== undefined &&
      platformIntegration.platform_installation_id !== identity.teamId)
  ) {
    // The stored link now belongs to a different user or integration (or this
    // caller's integration binding is stale). Reject without deleting the
    // replacement binding.
    throw new LinearBotLinkReconnectRequired();
  }
  if (
    !isBrowserSessionBindingCurrent(
      record.webSessionPepperBinding,
      user.web_session_pepper ?? null
    ) ||
    !isApiTokenPepperBindingCurrent(record.apiTokenPepperBinding, user.api_token_pepper ?? null)
  ) {
    return await refuseAndUnlink(state, identity, record);
  }

  try {
    if (record.organizationId) {
      await assertSsoContext(record.ssoContext, record.organizationId);
    }

    const domain = user.google_user_email ? getLowerDomainFromEmail(user.google_user_email) : null;
    if (domain) {
      let authority;
      try {
        authority = await resolveSsoAuthorityForDomain(domain);
      } catch {
        throw new LinearBotLinkAuthorizationUnavailable();
      }
      if (authority.status === 'misconfigured') {
        throw new LinearBotLinkAuthorizationUnavailable();
      }
      if (
        authority.status === 'required' &&
        authority.sourceOrganizationId !== record.organizationId
      ) {
        await assertSsoContext(record.ssoContext, authority.sourceOrganizationId);
      }
    }
  } catch (error) {
    if (error instanceof LinearBotLinkReconnectRequired) {
      return await refuseAndUnlink(state, identity, record);
    }
    if (error instanceof LinearBotLinkAuthorizationUnavailable) {
      throw error;
    }
    throw new LinearBotLinkAuthorizationUnavailable();
  }

  return record;
}
