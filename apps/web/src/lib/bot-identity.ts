import 'server-only';
import crypto from 'node:crypto';
import type { SerializedMessage, SerializedThread, StateAdapter } from 'chat';
import * as z from 'zod';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';
import {
  browserSessionPepperBinding,
  isBrowserSessionBindingCurrent,
} from '@kilocode/web-shared/lib/uts-bff/browser-session-config';

const CHAT_SDK_CACHE_KEY_PREFIX = 'chat-sdk:cache:';
const LINK_ACCOUNT_CONTEXT_KEY_PREFIX = 'link-account-context:';
const REDIS_SCAN_BATCH_SIZE = 100;
const REDIS_DELETE_BATCH_SIZE = 100;

/** Linear links expire after 30 days; every other platform keeps its existing link lifetime. */
export const LINEAR_BOT_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;

type RedisScanClient = {
  scanIterator(options: { MATCH: string; COUNT: number }): AsyncIterable<string | string[]>;
  del(keys: string[]): Promise<unknown>;
};

type StateAdapterWithRedisClient = StateAdapter & {
  getClient(): RedisScanClient | Promise<RedisScanClient | undefined>;
};

function hasRedisClient(state: StateAdapter): state is StateAdapterWithRedisClient {
  return 'getClient' in state && typeof state.getClient === 'function';
}

/**
 * Platform identity coordinates — the minimum info needed to identify
 * a user on any chat platform (Slack, Discord, Teams, Google Chat, etc.).
 */
export type PlatformIdentity = {
  /** e.g. "slack", "discord", "teams", "gchat" */
  platform: (typeof PLATFORM)[keyof typeof PLATFORM];
  /** Workspace / team / guild / tenant ID, or a platform-specific user-level sentinel. */
  teamId: string;
  /** Platform-specific user ID (e.g. Slack's "U123ABC") */
  userId: string;
  githubAppType?: 'standard' | 'lite';
};

type LinkAccountContext = {
  thread: SerializedThread;
  message: SerializedMessage;
};

type VerifiedLinkToken = {
  contextKey: string;
  identity: PlatformIdentity;
  installation?: LinkInstallation;
  thread: SerializedThread;
  message: SerializedMessage;
};

type BoundLinearKiloUserLink = {
  kiloUserId: string;
  webSessionPepperBinding: string;
};

function parseStoredKiloUserLink(value: unknown): string | BoundLinearKiloUserLink | null {
  if (typeof value === 'string') return value.length > 0 ? value : null;
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (
    typeof candidate.kiloUserId === 'string' &&
    candidate.kiloUserId.length > 0 &&
    typeof candidate.webSessionPepperBinding === 'string' &&
    candidate.webSessionPepperBinding.length > 0
  ) {
    return {
      kiloUserId: candidate.kiloUserId,
      webSessionPepperBinding: candidate.webSessionPepperBinding,
    };
  }
  return null;
}

/**
 * Look up the Kilo user ID linked to a chat-platform user.
 * Returns `null` when no mapping exists yet.
 *
 * Linear links written before pepper binding was introduced are bare strings
 * and therefore treated as stale: they are removed and the user must relink.
 */
export async function resolveKiloUserId(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<string | null> {
  const { platform, teamId, userId } = identity;
  const parsed = parseStoredKiloUserLink(
    await state.get<unknown>(botIdentityRedisKey(platform, teamId, userId))
  );
  if (!parsed) return null;
  if (typeof parsed === 'string') {
    if (platform === PLATFORM.LINEAR) {
      await unlinkKiloUser(state, identity);
      return null;
    }
    return parsed;
  }
  return parsed.kiloUserId;
}

/**
 * Persist a platform-user → Kilo-user link.
 *
 * Linear links carry a bounded TTL and a labelled SHA-256 binding to the
 * user's current web-session pepper so sign-out-everywhere invalidates them.
 */
export async function linkKiloUser(
  state: StateAdapter,
  identity: PlatformIdentity,
  kiloUserId: string,
  options?: { webSessionPepper?: string | null }
): Promise<void> {
  const { platform, teamId, userId } = identity;
  const key = botIdentityRedisKey(platform, teamId, userId);
  if (platform === PLATFORM.LINEAR) {
    const link: BoundLinearKiloUserLink = {
      kiloUserId,
      webSessionPepperBinding: browserSessionPepperBinding(options?.webSessionPepper ?? null),
    };
    await state.set(key, link, LINEAR_BOT_LINK_TTL_MS);
    return;
  }
  await state.set(key, kiloUserId);
}

/**
 * Verify that a Linear link still belongs to the given user and matches the
 * user's current web-session pepper. Missing, stale, unbound, or pepper-mismatched
 * entries owned by this user are removed and return `false`. A valid link that
 * belongs to a different Kilo user is left untouched. Non-Linear platforms are
 * unaffected.
 */
export async function verifyKiloUserLink(
  state: StateAdapter,
  identity: PlatformIdentity,
  kiloUserId: string,
  webSessionPepper: string | null
): Promise<boolean> {
  if (identity.platform !== PLATFORM.LINEAR) return true;
  const { platform, teamId, userId } = identity;
  const parsed = parseStoredKiloUserLink(
    await state.get<unknown>(botIdentityRedisKey(platform, teamId, userId))
  );
  if (!parsed) return false;
  if (typeof parsed === 'string') {
    await unlinkKiloUser(state, identity);
    return false;
  }
  if (parsed.kiloUserId !== kiloUserId) return false;
  if (!isBrowserSessionBindingCurrent(parsed.webSessionPepperBinding, webSessionPepper)) {
    await unlinkKiloUser(state, identity);
    return false;
  }
  return true;
}

/**
 * Remove a previously stored link.
 */
export async function unlinkKiloUser(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<void> {
  const { platform, teamId, userId } = identity;
  await state.delete(botIdentityRedisKey(platform, teamId, userId));
}

export async function unlinkTeamKiloUsers(
  state: StateAdapter,
  platform: string,
  teamId: string
): Promise<number> {
  if (!hasRedisClient(state)) {
    return 0;
  }

  const client = await state.getClient();
  if (!client) return 0;
  const pattern = `${CHAT_SDK_CACHE_KEY_PREFIX}${botIdentityRedisKey(platform, teamId, '*')}`;
  let pendingKeys: string[] = [];
  let deletedKeys = 0;

  const deletePendingKeys = async (): Promise<void> => {
    if (pendingKeys.length === 0) return;

    const keysToDelete = pendingKeys;
    pendingKeys = [];
    deletedKeys += keysToDelete.length;
    await client.del(keysToDelete);
  };

  for await (const scannedKeys of client.scanIterator({
    MATCH: pattern,
    COUNT: REDIS_SCAN_BATCH_SIZE,
  })) {
    if (Array.isArray(scannedKeys)) {
      pendingKeys.push(...scannedKeys);
    } else {
      pendingKeys.push(scannedKeys);
    }

    if (pendingKeys.length >= REDIS_DELETE_BATCH_SIZE) {
      await deletePendingKeys();
    }
  }

  await deletePendingKeys();
  return deletedKeys;
}

// -- HMAC-signed link tokens --------------------------------------------------
//
// The link-account URL carries a single `token` query parameter rather than
// plain-text platform/teamId/userId.  The token is HMAC-signed and time-limited
// (via createSignedToken) so a third party cannot forge a link for a team they
// don't belong to.
//
// Format:  base64url({ identity, contextKey, iat, nonce }) . HMAC-SHA256

const TOKEN_TTL_SECONDS = 30 * 60;
const LINK_ACCOUNT_CONTEXT_TTL_MS = TOKEN_TTL_SECONDS * 1000;
const NONCE_BYTES = 16;

const platformIdentitySchema = z.object({
  platform: z.enum(PLATFORM),
  teamId: z.string(),
  userId: z.string(),
  githubAppType: z.enum(['standard', 'lite']).optional(),
});

const serializedThreadShape = z.looseObject({
  _type: z.literal('chat:Thread'),
  adapterName: z.string(),
  channelId: z.string(),
  id: z.string(),
  isDM: z.boolean(),
});

const serializedThreadSchema = z.custom<SerializedThread>(
  value => serializedThreadShape.safeParse(value).success
);

const serializedMessageShape = z.looseObject({
  _type: z.literal('chat:Message'),
  attachments: z.array(z.unknown()),
  author: z.object({
    userId: z.string(),
    userName: z.string(),
    fullName: z.string(),
    isBot: z.union([z.boolean(), z.literal('unknown')]),
    isMe: z.boolean(),
  }),
  formatted: z.unknown(),
  id: z.string(),
  metadata: z.object({
    dateSent: z.iso.datetime(),
    edited: z.boolean(),
    editedAt: z.iso.datetime().optional(),
  }),
  raw: z.unknown(),
  text: z.string(),
  threadId: z.string(),
});

const serializedMessageSchema = z.custom<SerializedMessage>(
  value => serializedMessageShape.safeParse(value).success
);

const linkInstallationSchema = z.object({ id: z.uuid(), organizationId: z.uuid().nullable() });
type LinkInstallation = z.infer<typeof linkInstallationSchema>;

const linkTokenPayloadSchema = z.object({
  identity: platformIdentitySchema,
  contextKey: z.string(),
  installation: linkInstallationSchema.optional(),
});

const linkAccountContextSchema = z.object({
  thread: serializedThreadSchema,
  message: serializedMessageSchema,
});

export async function createLinkAccountToken({
  identity,
  installation,
  thread,
  message,
  state,
}: LinkAccountContext & {
  identity: PlatformIdentity;
  installation?: LinkInstallation;
  state: StateAdapter;
}): Promise<string> {
  const contextKey = `${LINK_ACCOUNT_CONTEXT_KEY_PREFIX}${crypto.randomBytes(NONCE_BYTES).toString('base64url')}`;
  await state.set<LinkAccountContext>(contextKey, { thread, message }, LINK_ACCOUNT_CONTEXT_TTL_MS);
  return await createSignedToken({ identity, contextKey, installation });
}

export async function consumeLinkAccountContext(
  state: StateAdapter,
  contextKey: string
): Promise<boolean> {
  const consumedKey = `${contextKey}:consumed`;
  return await state.setIfNotExists(consumedKey, true, LINK_ACCOUNT_CONTEXT_TTL_MS);
}

/** Verify and decode a link token. Returns the payload or `null` on failure. */
export async function verifyLinkToken(
  state: StateAdapter,
  token: string
): Promise<VerifiedLinkToken | null> {
  const payload = await verifySignedToken(token, {
    ttlSeconds: TOKEN_TTL_SECONDS,
    parse: raw => {
      const parsed = linkTokenPayloadSchema.safeParse(raw);
      if (!parsed.success) return null;
      return parsed.data;
    },
  });
  if (!payload) return null;

  try {
    const context = await state.get<unknown>(payload.contextKey);
    const linkAccountContext = linkAccountContextSchema.parse(context);

    return {
      ...payload,
      thread: linkAccountContext.thread,
      message: linkAccountContext.message,
    };
  } catch {
    return null;
  }
}
