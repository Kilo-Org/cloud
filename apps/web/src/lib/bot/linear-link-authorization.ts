import 'server-only';
import { createHash } from 'node:crypto';
import type { StateAdapter } from 'chat';
import { TRPCError } from '@trpc/server';
import type { PlatformIntegration, User } from '@kilocode/db';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { assertOrganizationSso } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { findUserById } from '@kilocode/web-shared/lib/user/find-user-by-id';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import { getPlatformIntegrationById, isBotUserAccountAvailable } from '@/lib/bot/platform-helpers';
import {
  hashLinearBotLinkPepper,
  isStoredLinearBotLinkExpired,
  parseStoredLinearBotLink,
  unlinkKiloUser,
  type PlatformIdentity,
  type StoredLinearBotLink,
} from '@/lib/bot-identity';
import { PLATFORM } from '@/lib/integrations/core/constants';

const LINEAR_LINK_SCAN_PREFIX = 'chat-sdk:cache:identity:linear:';
const LINEAR_LINK_SCAN_BATCH_SIZE = 100;
const LINEAR_LINK_SCAN_BUDGET_MS = 2000;
const LINEAR_LINK_SCAN_MAX_KEYS = 1000;
const LINEAR_LINK_COMPARE_AND_DELETE_SCRIPT = `
local deleted = 0
for i = 1, #KEYS do
  if redis.call('GET', KEYS[i]) == ARGV[i] then
    deleted = deleted + redis.call('DEL', KEYS[i])
  end
end
return deleted
`;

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
  signal?: AbortSignal;
  deadlineMs?: number;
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
    candidates.add(browserSessionPepperBinding(normalized));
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

type LinearLinkClient = {
  get?: (key: string) => Promise<string | null>;
  scanIterator?: (options: { MATCH: string; COUNT: number }) => AsyncIterable<string | string[]>;
  mGet?: (keys: string[]) => Promise<(string | null)[]>;
  eval?: (script: string, options: { keys: string[]; arguments: string[] }) => Promise<unknown>;
};

type StateAdapterWithLinearClient = StateAdapter & {
  getClient?: () => Promise<LinearLinkClient | undefined> | LinearLinkClient | undefined;
};

async function getLinearLinkClient(state: StateAdapter): Promise<LinearLinkClient | undefined> {
  const stateWithClient = state as StateAdapterWithLinearClient;
  if (typeof stateWithClient.getClient !== 'function') return undefined;
  return await stateWithClient.getClient();
}

function decodeRawLinearLinkValue(snapshot: string | null): unknown {
  if (snapshot === null) return null;
  try {
    return JSON.parse(snapshot) as unknown;
  } catch {
    return snapshot;
  }
}

type LinearLinkSnapshot = {
  raw: unknown;
  rawSnapshot: string | null;
};

type LinearLinkRead = LinearLinkSnapshot & {
  link: StoredLinearBotLink | null;
};

async function readLinearLink(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<LinearLinkRead> {
  const key = botIdentityRedisKey(PLATFORM.LINEAR, identity.teamId, identity.userId);
  const client = await getLinearLinkClient(state);
  if (client && typeof client.get === 'function') {
    const rawSnapshot = await client.get(`chat-sdk:cache:${key}`);
    if (rawSnapshot === null || typeof rawSnapshot === 'string') {
      const raw = decodeRawLinearLinkValue(rawSnapshot);
      return { raw, rawSnapshot, link: parseStoredLinearBotLink(raw) };
    }
  }
  const raw = await state.get<unknown>(key);
  return { raw, rawSnapshot: null, link: parseStoredLinearBotLink(raw) };
}

function storedLinkValuesMatch(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (left === null || left === undefined || right === null || right === undefined) return false;
  try {
    return JSON.stringify(left) === JSON.stringify(right);
  } catch {
    return false;
  }
}

async function deleteLinearLinkIfUnchanged(
  state: StateAdapter,
  identity: PlatformIdentity,
  observed: LinearLinkSnapshot
): Promise<void> {
  if (observed.raw === null || observed.raw === undefined) return;
  const key = botIdentityRedisKey(PLATFORM.LINEAR, identity.teamId, identity.userId);
  if (observed.rawSnapshot !== null) {
    const client = await getLinearLinkClient(state);
    if (client && typeof client.eval === 'function') {
      await client.eval(LINEAR_LINK_COMPARE_AND_DELETE_SCRIPT, {
        keys: [`chat-sdk:cache:${key}`],
        arguments: [observed.rawSnapshot],
      });
      return;
    }
  }
  const current = await state.get<unknown>(key);
  if (!storedLinkValuesMatch(current, observed.raw)) return;
  await unlinkKiloUser(state, identity);
}

type FoundLinearLink = LinearLinkSnapshot & {
  identity: PlatformIdentity;
  link: StoredLinearBotLink;
};

async function findLinearLinkForUser(input: {
  state: StateAdapter;
  integration: PlatformIntegration;
  kiloUserId: string;
  signal?: AbortSignal;
  deadlineMs?: number;
}): Promise<FoundLinearLink | null> {
  const client = await getLinearLinkClient(input.state);
  if (!client || typeof client.scanIterator !== 'function') return null;

  const deadlineMs = input.deadlineMs ?? Date.now() + LINEAR_LINK_SCAN_BUDGET_MS;
  const assertWithinBudget = (): void => {
    if (input.signal?.aborted || Date.now() >= deadlineMs) {
      throw new LinearBotLinkReconnectRequired();
    }
  };
  assertWithinBudget();

  let scannedKeyCount = 0;
  for await (const scanned of client.scanIterator({
    MATCH: `${LINEAR_LINK_SCAN_PREFIX}*`,
    COUNT: LINEAR_LINK_SCAN_BATCH_SIZE,
  })) {
    assertWithinBudget();
    const rawKeys = Array.isArray(scanned) ? scanned : [scanned];
    if (rawKeys.length === 0) continue;
    if (scannedKeyCount + rawKeys.length > LINEAR_LINK_SCAN_MAX_KEYS) {
      throw new LinearBotLinkReconnectRequired();
    }
    scannedKeyCount += rawKeys.length;

    const logicalKeys = rawKeys.map(rawKey =>
      rawKey.startsWith('chat-sdk:cache:') ? rawKey.slice('chat-sdk:cache:'.length) : rawKey
    );
    let values: unknown[];
    let rawSnapshots: (string | null)[];
    if (typeof client.mGet === 'function') {
      const rawValues = await client.mGet(rawKeys);
      rawSnapshots = rawKeys.map((_, index) => rawValues[index] ?? null);
      values = rawSnapshots.map(decodeRawLinearLinkValue);
    } else {
      values = await Promise.all(
        logicalKeys.map(logicalKey => input.state.get<unknown>(logicalKey))
      );
      rawSnapshots = rawKeys.map(() => null);
    }
    assertWithinBudget();

    for (let index = 0; index < rawKeys.length; index += 1) {
      const link = parseStoredLinearBotLink(values[index]);
      if (!link || link.kiloUserId !== input.kiloUserId) continue;
      if (link.integrationId !== input.integration.id) continue;
      if (
        typeof input.integration.platform_installation_id === 'string' &&
        link.organizationId !== input.integration.platform_installation_id
      ) {
        continue;
      }
      const logicalKey = logicalKeys[index];
      if (logicalKey === undefined || !logicalKey.startsWith('identity:linear:')) continue;
      const suffix = logicalKey.slice('identity:linear:'.length);
      const separatorIndex = suffix.indexOf(':');
      if (separatorIndex <= 0) continue;
      const teamId = suffix.slice(0, separatorIndex);
      const userId = suffix.slice(separatorIndex + 1);
      if (!userId) continue;
      return {
        identity: { platform: PLATFORM.LINEAR, teamId, userId },
        link,
        raw: values[index],
        rawSnapshot: rawSnapshots[index] ?? null,
      };
    }
  }
  return null;
}

async function rejectLinearLink(
  state: StateAdapter,
  identity: PlatformIdentity,
  observed: LinearLinkSnapshot
): Promise<never> {
  await deleteLinearLinkIfUnchanged(state, identity, observed);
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
    (input.integrationId ? await getPlatformIntegrationById(input.integrationId) : undefined);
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
  let observedLink: LinearLinkSnapshot = { raw: null, rawSnapshot: null };

  if (identity) {
    const stored = await readLinearLink(state, identity);
    link = stored.link;
    observedLink = stored;
  } else if (input.kiloUserId) {
    const found = await findLinearLinkForUser({
      state,
      integration,
      kiloUserId: input.kiloUserId,
      signal: input.signal,
      deadlineMs: input.deadlineMs,
    });
    if (found) {
      identity = found.identity;
      link = found.link;
      observedLink = { raw: found.raw, rawSnapshot: found.rawSnapshot };
    }
  }

  if (!identity) {
    throw new LinearBotLinkReconnectRequired();
  }

  if (!link) {
    return await rejectLinearLink(state, identity, observedLink);
  }
  // The link must belong to the Kilo user being authorized. Another user may
  // have re-linked this Linear identity after a revocation, so a mismatch must
  // fail closed without deleting the current owner's live mapping.
  if (input.kiloUserId && link.kiloUserId !== input.kiloUserId) {
    throw new LinearBotLinkReconnectRequired();
  }
  const identityPlatform = (identity as { platform?: string }).platform;
  if (identityPlatform !== undefined && identityPlatform !== PLATFORM.LINEAR) {
    return await rejectLinearLink(state, identity, observedLink);
  }
  if (identity.teamId !== link.organizationId) {
    return await rejectLinearLink(state, identity, observedLink);
  }
  if (link.integrationId !== integration.id) {
    return await rejectLinearLink(state, identity, observedLink);
  }
  if (
    typeof integration.platform_installation_id === 'string' &&
    integration.platform_installation_id.length > 0 &&
    integration.platform_installation_id !== link.organizationId
  ) {
    return await rejectLinearLink(state, identity, observedLink);
  }
  if (isStoredLinearBotLinkExpired(link)) {
    return await rejectLinearLink(state, identity, observedLink);
  }

  const user = await findUserById(link.kiloUserId);
  if (!user || !isBotUserAccountAvailable(user)) {
    return await rejectLinearLink(state, identity, observedLink);
  }
  if (
    !pepperHashMatches(link.webSessionPepperHash, user.web_session_pepper, 'web') ||
    !pepperHashMatches(link.apiTokenPepperHash, user.api_token_pepper, 'api')
  ) {
    return await rejectLinearLink(state, identity, observedLink);
  }

  const organizationId = integration.owned_by_organization_id;
  if (organizationId) {
    try {
      await assertOrganizationSso({ browserSso: link.browserSso }, organizationId);
    } catch (error) {
      if (isTrpcErrorCode(error, 'FORBIDDEN')) {
        return await rejectLinearLink(state, identity, observedLink);
      }
      // A transient or unavailable policy read fails closed without unlinking
      // or authorizing the link.
      throw error;
    }
  }
}

export { hashLinearBotLinkPepper, isLinearBotLinkReconnectRequired };

export type AuthorizedLinearBotLinkUser = User;
