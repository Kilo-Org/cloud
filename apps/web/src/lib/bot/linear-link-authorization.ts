import 'server-only';
import { createHash } from 'node:crypto';
import type { StateAdapter } from 'chat';
import { TRPCError } from '@trpc/server';
import type { PlatformIntegration, User } from '@kilocode/db';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { isBotUserAccountAvailable } from '@/lib/bot/platform-helpers';
import {
  hashLinearBotLinkPepper,
  isStoredLinearBotLinkExpired,
  parseStoredLinearBotLink,
  unlinkKiloUser,
  type PlatformIdentity,
  type StoredLinearBotLink,
} from '@/lib/bot-identity';
import { PLATFORM } from '@/lib/integrations/core/constants';

/**
 * Thrown when a Linear link is missing, legacy, expired, revoked, bound to a
 * different integration/organization, or no longer satisfies the owning
 * organization's live SSO policy. Callers must prompt the user to reconnect
 * instead of minting a legacy token.
 */
export class LinearBotLinkReconnectRequired extends Error {
  readonly linkUnlinked = true;
  constructor() {
    super('Reconnect your Kilo account for this Linear workspace, then mention Kilo again.');
    this.name = 'LinearBotLinkReconnectRequired';
  }
}

function isLinearBotLinkReconnectRequired(error: unknown): error is LinearBotLinkReconnectRequired {
  return error instanceof LinearBotLinkReconnectRequired;
}

function isTrpcErrorCode(error: unknown, code: string): boolean {
  return (
    (error instanceof TRPCError && error.code === code) ||
    (typeof error === 'object' &&
      error !== null &&
      'code' in error &&
      (error as { code?: unknown }).code === code)
  );
}

type LinearBotLinkAuthorizationInput = {
  state?: StateAdapter;
  stateAdapter?: StateAdapter;
  identity?: PlatformIdentity;
  platformIntegration?: PlatformIntegration;
  integration?: PlatformIntegration;
  providerAccountId?: string;
  linearUserId?: string;
  kiloUserId?: string;
  organizationId?: string;
  integrationId?: string;
};

function isStateAdapter(value: unknown): value is StateAdapter {
  if (typeof value !== 'object' || value === null) return false;
  const candidate = value as Record<string, unknown>;
  return typeof candidate.get === 'function' && typeof candidate.set === 'function';
}

function normalizeAuthorizationInput(
  first: LinearBotLinkAuthorizationInput | StateAdapter,
  identityArg?: PlatformIdentity,
  integrationArg?: PlatformIntegration
): LinearBotLinkAuthorizationInput {
  if (isStateAdapter(first)) {
    return {
      state: first,
      identity: identityArg,
      platformIntegration: integrationArg,
    };
  }
  return first;
}

function pepperHashMatches(
  storedHash: string,
  pepper: string | null | undefined,
  kind: 'web' | 'api'
): boolean {
  const normalized = pepper ?? null;
  const candidates = new Set<string>([
    hashLinearBotLinkPepper(normalized),
    createHash('sha256')
      .update(normalized ?? '')
      .digest('base64url'),
  ]);
  if (kind === 'web') {
    candidates.add(
      createHash('sha256')
        .update(`kilo-web session pepper v1:${normalized ?? ''}`)
        .digest('base64url')
    );
  }
  if (normalized === null) {
    candidates.add('none');
    candidates.add(createHash('sha256').update('null').digest('hex'));
    candidates.add(createHash('sha256').update('null').digest('base64url'));
  }
  return candidates.has(storedHash);
}

function linearIdentityForInput(input: {
  identity?: PlatformIdentity;
  integration?: PlatformIntegration;
  providerAccountId?: string;
  linearUserId?: string;
  organizationId?: string;
}): PlatformIdentity | null {
  if (input.identity) return input.identity;
  const userId = input.providerAccountId ?? input.linearUserId;
  const teamId = input.organizationId ?? input.integration?.platform_installation_id ?? undefined;
  if (!userId || !teamId) return null;
  return { platform: PLATFORM.LINEAR, teamId, userId };
}

async function readLinearLink(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<{ raw: unknown; link: StoredLinearBotLink | null }> {
  const key = botIdentityRedisKey(PLATFORM.LINEAR, identity.teamId, identity.userId);
  const raw = await state.get<unknown>(key);
  return { raw, link: parseStoredLinearBotLink(raw) };
}

type LinearLinkScanClient = {
  scanIterator?: (options: { MATCH: string; COUNT: number }) => AsyncIterable<string | string[]>;
};

async function findLinearLinkForUser(input: {
  state: StateAdapter;
  integration: PlatformIntegration;
  kiloUserId: string;
}): Promise<{ identity: PlatformIdentity; link: StoredLinearBotLink } | null> {
  const stateWithClient = input.state as StateAdapter & {
    getClient?: () => Promise<LinearLinkScanClient | undefined> | LinearLinkScanClient | undefined;
  };
  if (typeof stateWithClient.getClient !== 'function') return null;
  const client = await stateWithClient.getClient();
  if (!client || typeof client.scanIterator !== 'function') return null;
  const prefix = 'chat-sdk:cache:identity:linear:';
  for await (const scanned of client.scanIterator({
    MATCH: `${prefix}*`,
    COUNT: 100,
  })) {
    for (const rawKey of Array.isArray(scanned) ? scanned : [scanned]) {
      const logicalKey = rawKey.startsWith('chat-sdk:cache:')
        ? rawKey.slice('chat-sdk:cache:'.length)
        : rawKey;
      const link = parseStoredLinearBotLink(await input.state.get<unknown>(logicalKey));
      if (!link || link.kiloUserId !== input.kiloUserId) continue;
      if (link.integrationId !== input.integration.id) continue;
      if (
        typeof input.integration.platform_installation_id === 'string' &&
        link.organizationId !== input.integration.platform_installation_id
      ) {
        continue;
      }
      const suffix = logicalKey.slice('identity:linear:'.length);
      const separatorIndex = suffix.indexOf(':');
      if (separatorIndex <= 0) continue;
      const teamId = suffix.slice(0, separatorIndex);
      const userId = suffix.slice(separatorIndex + 1);
      if (!userId) continue;
      return {
        identity: { platform: PLATFORM.LINEAR, teamId, userId },
        link,
      };
    }
  }
  return null;
}

async function rejectLinearLink(state: StateAdapter, identity: PlatformIdentity): Promise<never> {
  await unlinkKiloUser(state, identity);
  throw new LinearBotLinkReconnectRequired();
}

/**
 * Validates that a Linear bot link is still live against the user's current
 * primary-database session/API-token pepper bindings, account availability,
 * integration/organization binding, absolute expiry, and the owning
 * organization's live SSO policy.
 *
 * Deterministic failures unlink the stale mapping and throw
 * `LinearBotLinkReconnectRequired`. Transient SSO policy read failures fail
 * closed without unlinking or authorizing.
 */
export async function assertLinearBotLinkAuthorized(
  first: LinearBotLinkAuthorizationInput | StateAdapter,
  identityArg?: PlatformIdentity,
  integrationArg?: PlatformIntegration
): Promise<void> {
  const input = normalizeAuthorizationInput(first, identityArg, integrationArg);
  const state = input.state ?? input.stateAdapter;
  if (!state) throw new Error('Linear link authorization requires bot state');
  const integration =
    input.platformIntegration ??
    input.integration ??
    (input.integrationId
      ? ({
          id: input.integrationId,
          platform: PLATFORM.LINEAR,
          platform_installation_id: input.organizationId ?? null,
          owned_by_organization_id: null,
        } as PlatformIntegration)
      : undefined);
  if (!integration) throw new Error('Linear link authorization requires an integration');
  const integrationPlatform = (integration as { platform?: string }).platform;
  if (integrationPlatform !== undefined && integrationPlatform !== PLATFORM.LINEAR) {
    throw new Error('Linear link authorization requires a Linear integration');
  }

  let identity = linearIdentityForInput({
    identity: input.identity,
    integration,
    providerAccountId: input.providerAccountId,
    linearUserId: input.linearUserId,
    organizationId: input.organizationId,
  });
  let link: StoredLinearBotLink | null = null;

  if (identity) {
    const stored = await readLinearLink(state, identity);
    link = stored.link;
  } else if (input.kiloUserId) {
    const found = await findLinearLinkForUser({
      state,
      integration,
      kiloUserId: input.kiloUserId,
    });
    if (found) {
      identity = found.identity;
      link = found.link;
    }
  }

  if (!identity) {
    throw new LinearBotLinkReconnectRequired();
  }

  if (!link) {
    return await rejectLinearLink(state, identity);
  }
  // The link must belong to the Kilo user being authorized. Another user may
  // have re-linked this Linear identity after a revocation, so a mismatch must
  // fail closed without deleting the current owner's live mapping.
  if (input.kiloUserId && link.kiloUserId !== input.kiloUserId) {
    throw new LinearBotLinkReconnectRequired();
  }
  const identityPlatform = (identity as { platform?: string }).platform;
  if (identityPlatform !== undefined && identityPlatform !== PLATFORM.LINEAR) {
    return await rejectLinearLink(state, identity);
  }
  if (identity.teamId !== link.organizationId) {
    return await rejectLinearLink(state, identity);
  }
  if (link.integrationId !== integration.id) {
    return await rejectLinearLink(state, identity);
  }
  if (
    typeof integration.platform_installation_id === 'string' &&
    integration.platform_installation_id.length > 0 &&
    integration.platform_installation_id !== link.organizationId
  ) {
    return await rejectLinearLink(state, identity);
  }
  if (isStoredLinearBotLinkExpired(link)) {
    return await rejectLinearLink(state, identity);
  }

  const user = await findUserById(link.kiloUserId);
  if (!user || !isBotUserAccountAvailable(user)) {
    return await rejectLinearLink(state, identity);
  }
  if (
    !pepperHashMatches(link.webSessionPepperHash, user.web_session_pepper, 'web') ||
    !pepperHashMatches(link.apiTokenPepperHash, user.api_token_pepper, 'api')
  ) {
    return await rejectLinearLink(state, identity);
  }

  const organizationId = integration.owned_by_organization_id;
  if (organizationId) {
    try {
      await assertOrganizationSso({ browserSso: link.browserSso }, organizationId);
    } catch (error) {
      if (isTrpcErrorCode(error, 'FORBIDDEN')) {
        return await rejectLinearLink(state, identity);
      }
      // A transient or unavailable policy read fails closed without unlinking
      // or authorizing the link.
      throw error;
    }
  }
}

export { hashLinearBotLinkPepper, isLinearBotLinkReconnectRequired };

export type AuthorizedLinearBotLinkUser = User;
