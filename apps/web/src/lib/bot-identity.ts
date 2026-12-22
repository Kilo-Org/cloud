import 'server-only';
import crypto from 'node:crypto';
import type { Lock, SerializedMessage, SerializedThread, StateAdapter } from 'chat';
import * as z from 'zod';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { browserSessionPepperBinding } from '@kilocode/web-shared/lib/uts-bff/browser-session-config';
import type { InteractiveOrganizationSsoContext } from '@kilocode/web-shared/lib/organizations/organization-sso-policy';
import { PLATFORM } from '@/lib/integrations/core/constants';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';

const CHAT_SDK_CACHE_KEY_PREFIX = 'chat-sdk:cache:';
const LINK_ACCOUNT_CONTEXT_KEY_PREFIX = 'link-account-context:';
const REDIS_SCAN_BATCH_SIZE = 100;
const REDIS_DELETE_BATCH_SIZE = 100;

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

/** Linear links expire after 30 days and must reconnect to renew. */
export const LINEAR_BOT_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const LINEAR_BOT_LINK_VERSION = 1 as const;
const LINEAR_BOT_LINK_LOCK_TTL_MS = 10_000;
const LINEAR_BOT_LINK_LOCK_TIMEOUT_MS = 1_000;
const LINEAR_BOT_LINK_LOCK_INITIAL_RETRY_MS = 5;
const LINEAR_BOT_LINK_LOCK_MAX_RETRY_MS = 50;
const API_TOKEN_PEPPER_BINDING_LABEL = 'kilo-api-token pepper v1:';
const NO_PEPPER = 'none';

export function apiTokenPepperBinding(pepper: string | null): string {
  if (pepper === null) return NO_PEPPER;
  return crypto
    .createHash('sha256')
    .update(`${API_TOKEN_PEPPER_BINDING_LABEL}${pepper}`)
    .digest('base64url');
}

export function isApiTokenPepperBindingCurrent(binding: string, pepper: string | null): boolean {
  const left = Buffer.from(binding);
  const right = Buffer.from(apiTokenPepperBinding(pepper));
  return left.length === right.length && crypto.timingSafeEqual(left, right);
}

const rawLinearBotLinkSsoContextSchema = z.looseObject({
  userBearerFamily: z.string().optional(),
  utsInteractiveSso: z
    .looseObject({
      amr: z.array(z.string()).optional(),
      ssoOrganizationId: z.string().optional(),
    })
    .optional(),
  signedOrganizationId: z.string().nullable().optional(),
  browserSso: z
    .looseObject({
      ssoOrganizationId: z.string().optional(),
      workosOrganizationId: z.string().optional(),
    })
    .optional(),
});

function hasInteractiveSsoProvenance(
  ssoContext: z.infer<typeof rawLinearBotLinkSsoContextSchema>
): boolean {
  return ssoContext.userBearerFamily === 'uts'
    ? ssoContext.utsInteractiveSso !== undefined
    : ssoContext.browserSso !== undefined;
}

const linearBotLinkSsoContextSchema = rawLinearBotLinkSsoContextSchema.refine(
  hasInteractiveSsoProvenance,
  { message: 'Linear bot links require interactive sign-in provenance' }
);

const linearBotLinkRecordSchema = z.strictObject({
  version: z.literal(LINEAR_BOT_LINK_VERSION),
  userId: z.string().min(1),
  integrationId: z.string().min(1),
  organizationId: z.string().nullable(),
  webSessionPepperBinding: z.string().min(1),
  apiTokenPepperBinding: z.string().min(1),
  ssoContext: linearBotLinkSsoContextSchema,
  createdAt: z.number().int().positive(),
  expiresAt: z.number().int().positive(),
});

export type LinearBotLinkRecord = {
  version: typeof LINEAR_BOT_LINK_VERSION;
  userId: string;
  integrationId: string;
  organizationId: string | null;
  webSessionPepperBinding: string;
  apiTokenPepperBinding: string;
  ssoContext: InteractiveOrganizationSsoContext;
  createdAt: number;
  expiresAt: number;
};

export type LinearBotLinkUser = {
  web_session_pepper: string | null;
  api_token_pepper: string | null;
};

export type LinkKiloUserOptions = {
  integrationId: string;
  organizationId: string | null;
  ssoContext: InteractiveOrganizationSsoContext;
  /** The fresh primary user row (or at least its pepper columns). */
  user?: LinearBotLinkUser;
  /** Explicit pepper values for callers that did not load the full user row. */
  webSessionPepper?: string | null;
  apiTokenPepper?: string | null;
};

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

async function acquireLinearBotLinkLock(state: StateAdapter, key: string): Promise<Lock> {
  const deadline = Date.now() + LINEAR_BOT_LINK_LOCK_TIMEOUT_MS;
  let retryMs = LINEAR_BOT_LINK_LOCK_INITIAL_RETRY_MS;
  for (;;) {
    const lock = await state.acquireLock(key, LINEAR_BOT_LINK_LOCK_TTL_MS);
    if (lock) return lock;
    const remainingMs = deadline - Date.now();
    if (remainingMs <= 0) {
      throw new Error('Linear bot link is busy. Please try again.');
    }
    await sleep(Math.min(retryMs, remainingMs));
    retryMs = Math.min(retryMs * 2, LINEAR_BOT_LINK_LOCK_MAX_RETRY_MS);
  }
}

async function runWithLinearBotLinkLock<T>(
  state: StateAdapter,
  key: string,
  operation: () => Promise<T>
): Promise<T> {
  const lock = await acquireLinearBotLinkLock(state, key);
  try {
    return await operation();
  } finally {
    await state.releaseLock(lock);
  }
}

function sameLinearBotLinkRecord(left: LinearBotLinkRecord, right: LinearBotLinkRecord): boolean {
  return (
    left.version === right.version &&
    left.userId === right.userId &&
    left.integrationId === right.integrationId &&
    left.organizationId === right.organizationId &&
    left.webSessionPepperBinding === right.webSessionPepperBinding &&
    left.apiTokenPepperBinding === right.apiTokenPepperBinding &&
    left.createdAt === right.createdAt &&
    left.expiresAt === right.expiresAt &&
    JSON.stringify(left.ssoContext) === JSON.stringify(right.ssoContext)
  );
}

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

/**
 * Look up the Kilo user ID linked to a chat-platform user.
 * Returns `null` when no mapping exists yet.
 */
export async function resolveKiloUserId(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<string | null> {
  if (identity.platform === PLATFORM.LINEAR) {
    const link = await resolveLinearBotLink(state, identity);
    return link?.userId ?? null;
  }
  const { platform, teamId, userId } = identity;
  return state.get<string>(botIdentityRedisKey(platform, teamId, userId));
}

/**
 * Resolve a Linear bot link record. Legacy bare-string records, malformed
 * records, and expired records are removed and treated as unlinked. Removal
 * re-reads the current record under the shared link lock so a replacement link
 * written concurrently is preserved.
 */
export async function resolveLinearBotLink(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<LinearBotLinkRecord | null> {
  const key = botIdentityRedisKey(identity.platform, identity.teamId, identity.userId);
  const raw = await state.get<unknown>(key);
  if (raw === null || raw === undefined) return null;

  const parsed = linearBotLinkRecordSchema.safeParse(raw);
  if (parsed.success && parsed.data.expiresAt > Date.now()) {
    return parsed.data as LinearBotLinkRecord;
  }

  return await runWithLinearBotLinkLock(state, key, async () => {
    const currentRaw = await state.get<unknown>(key);
    if (currentRaw === null || currentRaw === undefined) return null;
    const currentParsed = linearBotLinkRecordSchema.safeParse(currentRaw);
    if (currentParsed.success && currentParsed.data.expiresAt > Date.now()) {
      return currentParsed.data as LinearBotLinkRecord;
    }
    await state.delete(key);
    return null;
  });
}

/**
 * Persist a platform-user → Kilo-user link.
 */
export async function linkKiloUser(
  state: StateAdapter,
  identity: PlatformIdentity,
  kiloUserId: string,
  options?: LinkKiloUserOptions
): Promise<void> {
  const { platform, teamId, userId } = identity;
  const key = botIdentityRedisKey(platform, teamId, userId);

  if (platform === PLATFORM.LINEAR) {
    if (
      !options ||
      typeof options.integrationId !== 'string' ||
      !options.integrationId ||
      !options.ssoContext
    ) {
      throw new Error('Linear bot links require integration, organization, and SSO context');
    }
    if (!linearBotLinkSsoContextSchema.safeParse(options.ssoContext).success) {
      throw new Error('Linear bot links require interactive sign-in context');
    }
    const webSessionPepper =
      options.user !== undefined
        ? options.user.web_session_pepper
        : 'webSessionPepper' in options
          ? (options.webSessionPepper ?? null)
          : undefined;
    const apiTokenPepper =
      options.user !== undefined
        ? options.user.api_token_pepper
        : 'apiTokenPepper' in options
          ? (options.apiTokenPepper ?? null)
          : undefined;
    if (webSessionPepper === undefined || apiTokenPepper === undefined) {
      throw new Error('Linear bot links require the user session and API token pepper bindings');
    }

    const now = Date.now();
    const record: LinearBotLinkRecord = {
      version: LINEAR_BOT_LINK_VERSION,
      userId: kiloUserId,
      integrationId: options.integrationId,
      organizationId: options.organizationId,
      webSessionPepperBinding: browserSessionPepperBinding(webSessionPepper),
      apiTokenPepperBinding: apiTokenPepperBinding(apiTokenPepper),
      ssoContext: options.ssoContext,
      createdAt: now,
      expiresAt: now + LINEAR_BOT_LINK_TTL_MS,
    };
    const validatedRecord = linearBotLinkRecordSchema.parse(record);
    await runWithLinearBotLinkLock(state, key, async () => {
      await state.set(key, validatedRecord, LINEAR_BOT_LINK_TTL_MS);
    });
    return;
  }

  await state.set(key, kiloUserId);
}

/**
 * Remove a previously stored link.
 */
export async function unlinkKiloUser(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<void> {
  const { platform, teamId, userId } = identity;
  const key = botIdentityRedisKey(platform, teamId, userId);
  if (platform === PLATFORM.LINEAR) {
    await runWithLinearBotLinkLock(state, key, async () => {
      await state.delete(key);
    });
    return;
  }
  await state.delete(key);
}

/**
 * Remove a Linear link only if the stored record still matches the record the
 * caller examined. This keeps a stale caller from deleting a replacement link
 * stored concurrently for the same platform identity.
 */
export async function unlinkLinearBotLinkIfCurrent(
  state: StateAdapter,
  identity: PlatformIdentity,
  expected: LinearBotLinkRecord
): Promise<boolean> {
  const key = botIdentityRedisKey(identity.platform, identity.teamId, identity.userId);
  return await runWithLinearBotLinkLock(state, key, async () => {
    const raw = await state.get<unknown>(key);
    if (raw === null || raw === undefined) return false;

    const parsed = linearBotLinkRecordSchema.safeParse(raw);
    if (!parsed.success) return false;
    const current = parsed.data as LinearBotLinkRecord;
    if (!sameLinearBotLinkRecord(current, expected)) {
      return false;
    }

    await state.delete(key);
    return true;
  });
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
