import 'server-only';
import crypto from 'node:crypto';
import type { SerializedMessage, SerializedThread, StateAdapter } from 'chat';
import * as z from 'zod';
import { botIdentityRedisKey } from '@kilocode/web-shared/lib/redis-keys';
import { PLATFORM } from '@/lib/integrations/core/constants';
import {
  GitHubAppTypeSchema,
  type GitHubAppType,
} from '@kilocode/worker-utils/github-authorization';
import { createSignedToken, verifySignedToken } from '@/lib/signed-token';

const CHAT_SDK_CACHE_KEY_PREFIX = 'chat-sdk:cache:';
const BOT_IDENTITY_KEY_PREFIX = 'identity:';
const LINK_ACCOUNT_CONTEXT_KEY_PREFIX = 'link-account-context:';
const BOT_IDENTITY_TTL_MS = 90 * 24 * 60 * 60 * 1000;
const BOT_IDENTITY_TTL_SECONDS = Math.floor(BOT_IDENTITY_TTL_MS / 1000);
const LINEAR_BOT_LINK_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const BOT_IDENTITY_KEY_PATTERN = `${CHAT_SDK_CACHE_KEY_PREFIX}${BOT_IDENTITY_KEY_PREFIX}*`;
const REDIS_SCAN_BATCH_SIZE = 100;
const REDIS_DELETE_BATCH_SIZE = 100;
const BOT_IDENTITY_RENEWAL_THROTTLE_MS = 24 * 60 * 60 * 1000;
const MAX_RENEWAL_THROTTLE_ENTRIES = 10_000;
const BOT_IDENTITY_TTL_BACKFILL_MARKER_KEY = 'backfill:bot-identity-ttl:v1';
const BOT_IDENTITY_TTL_BACKFILL_MARKER_TTL_MS = 10 * 365 * 24 * 60 * 60 * 1000;
const BOT_IDENTITY_TTL_BACKFILL_CURSOR_KEY = 'backfill:bot-identity-ttl:cursor:v1';
const BOT_IDENTITY_TTL_BACKFILL_CURSOR_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const lastBotIdentityRenewalAt = new Map<string, number>();

function claimBotIdentityRenewal(rawKey: string): boolean {
  const now = Date.now();
  const lastRenewal = lastBotIdentityRenewalAt.get(rawKey);
  if (lastRenewal !== undefined && now - lastRenewal < BOT_IDENTITY_RENEWAL_THROTTLE_MS) {
    return false;
  }
  if (lastBotIdentityRenewalAt.size >= MAX_RENEWAL_THROTTLE_ENTRIES) {
    for (const [key, renewedAt] of lastBotIdentityRenewalAt) {
      if (now - renewedAt >= BOT_IDENTITY_RENEWAL_THROTTLE_MS) {
        lastBotIdentityRenewalAt.delete(key);
      }
    }
    if (lastBotIdentityRenewalAt.size >= MAX_RENEWAL_THROTTLE_ENTRIES) {
      lastBotIdentityRenewalAt.clear();
    }
  }
  lastBotIdentityRenewalAt.set(rawKey, now);
  return true;
}

const COMPARE_AND_DELETE_SCRIPT = `
local deleted = 0
for i = 1, #KEYS do
  if redis.call('GET', KEYS[i]) == ARGV[i] then
    deleted = deleted + redis.call('DEL', KEYS[i])
  end
end
return deleted
`;

type RedisScanClient = {
  scan?(
    cursor: string,
    options: { MATCH: string; COUNT: number }
  ): Promise<{ cursor: string | number; keys: string[] }>;
  scanIterator(options: { MATCH: string; COUNT: number }): AsyncIterable<string | string[]>;
  del(keys: string[]): Promise<unknown>;
  get?(key: string): Promise<string | null>;
  mGet?(keys: string[]): Promise<(string | null)[]>;
  eval?(script: string, options: { keys: string[]; arguments: string[] }): Promise<unknown>;
  expire?(key: string, seconds: number): Promise<unknown>;
  ttl?(key: string): Promise<number>;
};

export type BotIdentityPurgeOptions = {
  /** Stops the scan when the caller's handler deadline is reached or cancelled. */
  signal?: AbortSignal;
  deadlineMs?: number;
};

export type BotIdentityTtlBackfillResult = {
  processed: number;
  remaining: boolean;
};

function rawBotIdentityCacheKey(logicalKey: string): string {
  return `${CHAT_SDK_CACHE_KEY_PREFIX}${logicalKey}`;
}

function isBotIdentityRawKey(rawKey: string): boolean {
  return rawKey.startsWith(`${CHAT_SDK_CACHE_KEY_PREFIX}${BOT_IDENTITY_KEY_PREFIX}`);
}

type StateAdapterWithRedisClient = StateAdapter & {
  getClient(): RedisScanClient | Promise<RedisScanClient | undefined>;
};

function hasRedisClient(state: StateAdapter): state is StateAdapterWithRedisClient {
  return 'getClient' in state && typeof state.getClient === 'function';
}

export type BotIdentityPurgeFailureReason = 'deadline' | 'redis';

/** Fixed failure for Redis identity cleanup; carries no keys, platform IDs, or user IDs. */
export class BotIdentityPurgeError extends Error {
  readonly code = 'bot_identity_purge_failed';
  readonly reason: BotIdentityPurgeFailureReason;
  constructor(reason: BotIdentityPurgeFailureReason = 'redis') {
    super('Bot identity purge failed');
    this.name = 'BotIdentityPurgeError';
    this.reason = reason;
  }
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
  githubAppType?: GitHubAppType;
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

export type LinearBotBrowserSso = {
  ssoOrganizationId?: string;
  workosOrganizationId?: string;
};

/**
 * The structured authorization record persisted for Linear bot links. It never
 * contains a raw session or API-token pepper, only their SHA-256 bindings.
 */
export type StoredLinearBotLink = {
  kiloUserId: string;
  integrationId: string;
  organizationId: string;
  webSessionPepperHash: string;
  apiTokenPepperHash: string;
  browserSso: LinearBotBrowserSso;
  linkedAt: string;
  expiresAt: string;
};

export type LinearBotLinkAuthorization = StoredLinearBotLink;

/**
 * Inputs passed by the Linear link callback when persisting a new link. Raw
 * peppers are hashed before storage; pre-hashed bindings are accepted so
 * callers that already bound a credential do not need to pass the raw value.
 */
export type LinearBotLinkMetadata = {
  integrationId: string;
  organizationId: string;
  webSessionPepper?: string | null;
  apiTokenPepper?: string | null;
  webSessionPepperHash?: string;
  apiTokenPepperHash?: string;
  browserSso?: LinearBotBrowserSso;
  linkedAt?: string | number;
  expiresAt?: string | number;
};

export function hashLinearBotLinkPepper(pepper: string | null | undefined): string {
  return crypto
    .createHash('sha256')
    .update(pepper ?? '')
    .digest('hex');
}

export function normalizeLinearBotBrowserSso(
  browserSso: LinearBotBrowserSso | null | undefined
): LinearBotBrowserSso {
  const normalized: LinearBotBrowserSso = {};
  if (
    typeof browserSso?.ssoOrganizationId === 'string' &&
    browserSso.ssoOrganizationId.length > 0
  ) {
    normalized.ssoOrganizationId = browserSso.ssoOrganizationId;
  }
  if (
    typeof browserSso?.workosOrganizationId === 'string' &&
    browserSso.workosOrganizationId.length > 0
  ) {
    normalized.workosOrganizationId = browserSso.workosOrganizationId;
  }
  return normalized;
}

function parseDateValue(value: unknown): Date | null {
  if (typeof value === 'number' && Number.isFinite(value)) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  if (typeof value === 'string' && value.length > 0) {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  return null;
}

function asNonEmptyString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

/**
 * Decode a structured Linear link. Legacy bare-string Linear entries and
 * malformed records are rejected so they can never be honored as authorized.
 */
export function parseStoredLinearBotLink(value: unknown): StoredLinearBotLink | null {
  let record: unknown = value;
  if (typeof record === 'string') {
    try {
      record = JSON.parse(record) as unknown;
    } catch {
      return null;
    }
  }
  if (!record || typeof record !== 'object' || Array.isArray(record)) return null;
  const candidate = record as Record<string, unknown>;
  const kiloUserId = asNonEmptyString(candidate.kiloUserId);
  const integrationId = asNonEmptyString(candidate.integrationId);
  const organizationId = asNonEmptyString(candidate.organizationId);
  const webSessionPepperHash = asNonEmptyString(
    candidate.webSessionPepperHash ??
      candidate.webSessionPepperBinding ??
      candidate.sessionPepperHash
  );
  const apiTokenPepperHash = asNonEmptyString(
    candidate.apiTokenPepperHash ?? candidate.apiTokenPepperBinding
  );
  const linkedAt = parseDateValue(candidate.linkedAt);
  const expiresAt = parseDateValue(candidate.expiresAt);
  if (
    !kiloUserId ||
    !integrationId ||
    !organizationId ||
    !webSessionPepperHash ||
    !apiTokenPepperHash ||
    !linkedAt ||
    !expiresAt
  ) {
    return null;
  }
  const browserSsoRecord =
    candidate.browserSso && typeof candidate.browserSso === 'object'
      ? (candidate.browserSso as Record<string, unknown>)
      : {};
  const browserSso = normalizeLinearBotBrowserSso({
    ...(typeof browserSsoRecord.ssoOrganizationId === 'string' && {
      ssoOrganizationId: browserSsoRecord.ssoOrganizationId,
    }),
    ...(typeof browserSsoRecord.workosOrganizationId === 'string' && {
      workosOrganizationId: browserSsoRecord.workosOrganizationId,
    }),
  });
  return {
    kiloUserId,
    integrationId,
    organizationId,
    webSessionPepperHash,
    apiTokenPepperHash,
    browserSso,
    linkedAt: linkedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
}

export function isStoredLinearBotLinkExpired(
  link: StoredLinearBotLink,
  nowMs: number = Date.now()
): boolean {
  const expiresAtMs = Date.parse(link.expiresAt);
  return !Number.isFinite(expiresAtMs) || nowMs >= expiresAtMs;
}

function linkedKiloUserIdFromValue(value: unknown): string | null {
  if (typeof value === 'string') {
    // A bare string is either a legacy non-Linear link or a JSON-serialized
    // structured link; parse first so structured Linear records still purge.
    if (value.startsWith('{')) {
      return parseStoredLinearBotLink(value)?.kiloUserId ?? null;
    }
    return value;
  }
  const parsed = parseStoredLinearBotLink(value);
  return parsed?.kiloUserId ?? null;
}

/**
 * Look up the Kilo user ID linked to a chat-platform user.
 * Returns `null` when no mapping exists yet.
 */
export async function resolveKiloUserId(
  state: StateAdapter,
  identity: PlatformIdentity
): Promise<string | null> {
  const { platform, teamId, userId } = identity;
  const key = botIdentityRedisKey(platform, teamId, userId);
  const stored = await state.get<unknown>(key);
  if (stored === null || stored === undefined) return null;

  if (platform === PLATFORM.LINEAR) {
    const link = parseStoredLinearBotLink(stored);
    if (!link) return null;
    if (isStoredLinearBotLinkExpired(link)) return null;
    // Linear links have a fixed, non-sliding lifetime. Never renew or rewrite
    // their Redis TTL on lookup.
    return link.kiloUserId;
  }

  if (typeof stored !== 'string' || stored.length === 0) return null;
  const kiloUserId = stored;

  // Renew an active link's idle expiry without rewriting the value: a plain
  // EXPIRE cannot resurrect a link deleted between the read and this call.
  // Throttle renewals per key so the message hot path does not write or open a
  // client connection on every lookup.
  const rawKey = rawBotIdentityCacheKey(key);
  if (!claimBotIdentityRenewal(rawKey)) return kiloUserId;
  try {
    if (hasRedisClient(state)) {
      const client = await state.getClient();
      if (client && typeof client.expire === 'function') {
        await client.expire(rawKey, BOT_IDENTITY_TTL_SECONDS);
        return kiloUserId;
      }
    }
    await state.set(key, kiloUserId, BOT_IDENTITY_TTL_MS);
  } catch {
    // Expiry renewal is best effort; allow a later lookup to try again.
    lastBotIdentityRenewalAt.delete(rawKey);
  }
  return kiloUserId;
}

/**
 * Persist a platform-user → Kilo-user link.
 */
export async function linkKiloUser(
  state: StateAdapter,
  identity: PlatformIdentity,
  kiloUserId: string,
  linearMetadata?: LinearBotLinkMetadata
): Promise<void> {
  const { platform, teamId, userId } = identity;
  const key = botIdentityRedisKey(platform, teamId, userId);
  if (platform !== PLATFORM.LINEAR) {
    await state.set(key, kiloUserId, BOT_IDENTITY_TTL_MS);
    return;
  }
  const inlineMetadata = identity as PlatformIdentity &
    Partial<LinearBotLinkMetadata> & {
      authorization?: LinearBotLinkMetadata;
      linearAuthorization?: LinearBotLinkMetadata;
    };
  const resolvedMetadata =
    linearMetadata ??
    inlineMetadata.authorization ??
    inlineMetadata.linearAuthorization ??
    (inlineMetadata.integrationId && inlineMetadata.organizationId
      ? (inlineMetadata as LinearBotLinkMetadata)
      : undefined);
  if (!resolvedMetadata) {
    throw new Error('Linear bot links require authorization metadata');
  }
  const integrationId = asNonEmptyString(resolvedMetadata.integrationId);
  const organizationId = asNonEmptyString(resolvedMetadata.organizationId);
  if (!integrationId || !organizationId) {
    throw new Error('Linear bot links require integration and organization bindings');
  }
  const linkedAt =
    resolvedMetadata.linkedAt !== undefined
      ? parseDateValue(resolvedMetadata.linkedAt)
      : new Date(Date.now());
  if (!linkedAt) throw new Error('Invalid Linear bot link timestamp');
  const expiresAt =
    resolvedMetadata.expiresAt !== undefined
      ? parseDateValue(resolvedMetadata.expiresAt)
      : new Date(linkedAt.getTime() + LINEAR_BOT_LINK_TTL_MS);
  if (!expiresAt) throw new Error('Invalid Linear bot link expiry');
  const metadata = resolvedMetadata as LinearBotLinkMetadata & {
    webSessionPepperBinding?: string;
    apiTokenPepperBinding?: string;
    sessionPepper?: string | null;
  };
  const record: StoredLinearBotLink = {
    kiloUserId,
    integrationId,
    organizationId,
    webSessionPepperHash:
      asNonEmptyString(metadata.webSessionPepperHash ?? metadata.webSessionPepperBinding) ??
      hashLinearBotLinkPepper(metadata.webSessionPepper ?? metadata.sessionPepper ?? null),
    apiTokenPepperHash:
      asNonEmptyString(metadata.apiTokenPepperHash ?? metadata.apiTokenPepperBinding) ??
      hashLinearBotLinkPepper(metadata.apiTokenPepper ?? null),
    browserSso: normalizeLinearBotBrowserSso(metadata.browserSso),
    linkedAt: linkedAt.toISOString(),
    expiresAt: expiresAt.toISOString(),
  };
  await state.set(key, record, LINEAR_BOT_LINK_TTL_MS);
}

/**
 * Remove every chat-platform identity link that points at one of the given
 * Kilo users. Scans only the chat SDK identity prefix, decodes a batch of keys
 * concurrently through the state adapter, then atomically deletes keys only
 * when their raw value still matches the value observed before decoding. A
 * concurrent re-link to another user therefore cannot be deleted.
 *
 * Callers with a handler deadline pass `signal` and/or `deadlineMs`; the scan
 * stops at the budget and throws the fixed purge error so the caller can retry.
 */
export async function purgeKiloUserLinksForUsers(
  state: StateAdapter,
  kiloUserIds: readonly string[],
  options: BotIdentityPurgeOptions = {}
): Promise<number> {
  const targets = new Set(kiloUserIds.filter(userId => userId.length > 0));
  if (targets.size === 0 || !hasRedisClient(state)) {
    return 0;
  }

  try {
    const client = await state.getClient();
    if (!client) return 0;

    const assertWithinBudget = (): void => {
      if (options.signal?.aborted) throw new BotIdentityPurgeError('deadline');
      if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
        throw new BotIdentityPurgeError('deadline');
      }
    };

    const readRawSnapshot = async (rawKeys: string[]): Promise<(string | null)[] | null> => {
      if (typeof client.mGet === 'function') return client.mGet(rawKeys);
      const get = client.get;
      if (typeof get === 'function') {
        return Promise.all(rawKeys.map(rawKey => get.call(client, rawKey)));
      }
      return null;
    };

    const compareAndDelete = async (keys: string[], expected: string[]): Promise<number> => {
      if (typeof client.eval === 'function') {
        const deleted = await client.eval(COMPARE_AND_DELETE_SCRIPT, {
          keys,
          arguments: expected,
        });
        return typeof deleted === 'number' ? deleted : Number(deleted) || 0;
      }
      const currentRaw = await readRawSnapshot(keys);
      if (!currentRaw) {
        await client.del(keys);
        return keys.length;
      }
      const stillMatching = keys.filter((key, index) => currentRaw[index] === expected[index]);
      if (stillMatching.length > 0) await client.del(stillMatching);
      return stillMatching.length;
    };

    let deletedKeys = 0;
    const processBatch = async (rawKeys: string[]): Promise<void> => {
      const identityKeys = [...new Set(rawKeys.filter(isBotIdentityRawKey))];
      if (identityKeys.length === 0) return;
      assertWithinBudget();

      const rawSnapshot = await readRawSnapshot(identityKeys);
      if (!rawSnapshot) {
        // Adapter without raw access: preserve the previous decode-then-delete behavior.
        for (const rawKey of identityKeys) {
          assertWithinBudget();
          const logicalKey = rawKey.slice(CHAT_SDK_CACHE_KEY_PREFIX.length);
          const linkedUserId = linkedKiloUserIdFromValue(await state.get<unknown>(logicalKey));
          if (linkedUserId !== null && targets.has(linkedUserId)) {
            await client.del([rawKey]);
            deletedKeys += 1;
          }
        }
        return;
      }

      const logicalKeys = identityKeys.map(rawKey =>
        rawKey.slice(CHAT_SDK_CACHE_KEY_PREFIX.length)
      );
      const decodedValues = await Promise.all(
        logicalKeys.map(logicalKey => state.get<unknown>(logicalKey))
      );
      assertWithinBudget();

      const keysToCompare: string[] = [];
      const expectedValues: string[] = [];
      for (let index = 0; index < identityKeys.length; index += 1) {
        const linkedUserId = linkedKiloUserIdFromValue(decodedValues[index]);
        if (linkedUserId === null || !targets.has(linkedUserId)) {
          continue;
        }
        const identityKey = identityKeys[index];
        const expected = rawSnapshot[index];
        if (!identityKey || expected === null || expected === undefined) continue;
        keysToCompare.push(identityKey);
        expectedValues.push(expected);
      }
      if (keysToCompare.length === 0) return;
      deletedKeys += await compareAndDelete(keysToCompare, expectedValues);
    };

    assertWithinBudget();
    let pendingKeys: string[] = [];
    for await (const scannedKeys of client.scanIterator({
      MATCH: BOT_IDENTITY_KEY_PATTERN,
      COUNT: REDIS_SCAN_BATCH_SIZE,
    })) {
      assertWithinBudget();
      for (const rawKey of Array.isArray(scannedKeys) ? scannedKeys : [scannedKeys]) {
        pendingKeys.push(rawKey);
        if (pendingKeys.length >= REDIS_DELETE_BATCH_SIZE) {
          const batch = pendingKeys;
          pendingKeys = [];
          await processBatch(batch);
        }
      }
    }
    if (pendingKeys.length > 0) {
      await processBatch(pendingKeys);
    }
    return deletedKeys;
  } catch (error) {
    if (error instanceof BotIdentityPurgeError) throw error;
    throw new BotIdentityPurgeError('redis');
  }
}

/**
 * Remove every chat-platform identity link that points at `kiloUserId`.
 */
export async function purgeKiloUserLinks(
  state: StateAdapter,
  kiloUserId: string,
  options: BotIdentityPurgeOptions = {}
): Promise<number> {
  return purgeKiloUserLinksForUsers(state, [kiloUserId], options);
}

/**
 * Backfills the idle TTL on bot identity links written before TTLs shipped.
 * Existing keys with an expiry are left untouched. Completion is recorded in
 * Redis so later cron runs skip the full keyspace scan.
 */
export async function backfillKiloUserLinkTtls(
  state: StateAdapter,
  options: BotIdentityPurgeOptions = {}
): Promise<BotIdentityTtlBackfillResult> {
  if (!hasRedisClient(state)) {
    return { processed: 0, remaining: false };
  }

  const client = await state.getClient();
  if (!client) return { processed: 0, remaining: false };

  const completed = await state.get<string>(BOT_IDENTITY_TTL_BACKFILL_MARKER_KEY);
  if (completed) return { processed: 0, remaining: false };

  const storedCursor = await state.get<string>(BOT_IDENTITY_TTL_BACKFILL_CURSOR_KEY);
  const initialCursor =
    typeof storedCursor === 'string' && /^\d+$/.test(storedCursor) && storedCursor !== '0'
      ? storedCursor
      : '0';

  const withinBudget = (): boolean => {
    if (options.signal?.aborted) return false;
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) return false;
    return true;
  };
  if (!withinBudget()) return { processed: 0, remaining: true };

  let processed = 0;
  let remaining = false;

  const persistCursor = async (cursor: string): Promise<void> => {
    try {
      await state.set(
        BOT_IDENTITY_TTL_BACKFILL_CURSOR_KEY,
        cursor,
        BOT_IDENTITY_TTL_BACKFILL_CURSOR_TTL_MS
      );
    } catch {
      // Best effort: losing the cursor only causes a later run to rescan earlier pages.
    }
  };

  const processBatch = async (rawKeys: string[]): Promise<void> => {
    const identityKeys = rawKeys.filter(
      rawKey =>
        isBotIdentityRawKey(rawKey) &&
        !rawKey.includes(`:${BOT_IDENTITY_KEY_PREFIX}${PLATFORM.LINEAR}:`)
    );
    if (identityKeys.length === 0) return;
    const expire = client.expire;
    if (typeof expire === 'function') {
      const ttl = client.ttl;
      const keysToExpire =
        typeof ttl === 'function'
          ? await Promise.all(
              identityKeys.map(async rawKey => {
                const remainingTtl = await ttl.call(client, rawKey);
                return remainingTtl === -1 ? rawKey : null;
              })
            ).then(results => results.filter((rawKey): rawKey is string => rawKey !== null))
          : identityKeys;
      await Promise.all(
        keysToExpire.map(rawKey => expire.call(client, rawKey, BOT_IDENTITY_TTL_SECONDS))
      );
      processed += keysToExpire.length;
      return;
    }
    for (const rawKey of identityKeys) {
      const logicalKey = rawKey.slice(CHAT_SDK_CACHE_KEY_PREFIX.length);
      const kiloUserId = await state.get<string>(logicalKey);
      if (!kiloUserId) continue;
      await state.set(logicalKey, kiloUserId, BOT_IDENTITY_TTL_MS);
      processed += 1;
    }
  };

  if (typeof client.scan === 'function') {
    const scan = client.scan.bind(client);
    let cursor = initialCursor;
    let lastCompletedCursor = cursor === '0' ? null : cursor;
    let scanCompleted = false;
    try {
      while (true) {
        if (!withinBudget()) {
          remaining = true;
          break;
        }
        const page = await scan(cursor, {
          MATCH: BOT_IDENTITY_KEY_PATTERN,
          COUNT: REDIS_SCAN_BATCH_SIZE,
        });
        const pageKeys = Array.isArray(page.keys) ? page.keys : [];
        let pageCompleted = true;
        for (let index = 0; index < pageKeys.length; index += REDIS_SCAN_BATCH_SIZE) {
          if (!withinBudget()) {
            remaining = true;
            pageCompleted = false;
            break;
          }
          await processBatch(pageKeys.slice(index, index + REDIS_SCAN_BATCH_SIZE));
        }
        if (!pageCompleted) break;
        cursor = String(page.cursor);
        if (cursor === '0') {
          scanCompleted = true;
          break;
        }
        lastCompletedCursor = cursor;
      }
    } finally {
      if (!scanCompleted && lastCompletedCursor !== null && lastCompletedCursor !== '0') {
        await persistCursor(lastCompletedCursor);
      }
    }
    if (!remaining && scanCompleted) {
      try {
        await state.set(
          BOT_IDENTITY_TTL_BACKFILL_MARKER_KEY,
          '1',
          BOT_IDENTITY_TTL_BACKFILL_MARKER_TTL_MS
        );
        try {
          await state.delete(BOT_IDENTITY_TTL_BACKFILL_CURSOR_KEY);
        } catch {
          // Best effort: an orphaned cursor is ignored once the marker is present.
        }
      } catch {
        if (lastCompletedCursor !== null && lastCompletedCursor !== '0') {
          await persistCursor(lastCompletedCursor);
        }
      }
    }
    return { processed, remaining };
  }

  let pendingKeys: string[] = [];
  for await (const scannedKeys of client.scanIterator({
    MATCH: BOT_IDENTITY_KEY_PATTERN,
    COUNT: REDIS_SCAN_BATCH_SIZE,
  })) {
    if (!withinBudget()) {
      remaining = true;
      break;
    }
    for (const rawKey of Array.isArray(scannedKeys) ? scannedKeys : [scannedKeys]) {
      pendingKeys.push(rawKey);
      if (pendingKeys.length >= REDIS_SCAN_BATCH_SIZE) {
        const batch = pendingKeys;
        pendingKeys = [];
        await processBatch(batch);
      }
    }
  }

  if (!remaining && pendingKeys.length > 0) {
    if (!withinBudget()) {
      remaining = true;
    } else {
      await processBatch(pendingKeys);
    }
  }

  if (!remaining) {
    try {
      await state.set(
        BOT_IDENTITY_TTL_BACKFILL_MARKER_KEY,
        '1',
        BOT_IDENTITY_TTL_BACKFILL_MARKER_TTL_MS
      );
      try {
        await state.delete(BOT_IDENTITY_TTL_BACKFILL_CURSOR_KEY);
      } catch {
        // Best effort: an orphaned cursor is ignored once the marker is present.
      }
    } catch {
      // Best effort: a later run rescans and records completion again.
    }
  }

  return { processed, remaining };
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
  teamId: string,
  options: BotIdentityPurgeOptions = {}
): Promise<number> {
  if (!hasRedisClient(state)) {
    return 0;
  }

  const client = await state.getClient();
  if (!client) return 0;
  const pattern = `${CHAT_SDK_CACHE_KEY_PREFIX}${botIdentityRedisKey(platform, teamId, '*')}`;
  let pendingKeys: string[] = [];
  let deletedKeys = 0;

  const assertWithinBudget = (): void => {
    if (options.signal?.aborted) throw new BotIdentityPurgeError('deadline');
    if (options.deadlineMs !== undefined && Date.now() >= options.deadlineMs) {
      throw new BotIdentityPurgeError('deadline');
    }
  };

  const readRawSnapshot = async (keys: string[]): Promise<(string | null)[] | null> => {
    if (typeof client.mGet === 'function') return client.mGet(keys);
    const get = client.get;
    if (typeof get === 'function') {
      return Promise.all(keys.map(key => get.call(client, key)));
    }
    return null;
  };

  const deletePendingKeys = async (): Promise<void> => {
    if (pendingKeys.length === 0) return;

    const keysToDelete = pendingKeys;
    pendingKeys = [];
    assertWithinBudget();
    const rawSnapshot = await readRawSnapshot(keysToDelete);
    assertWithinBudget();
    if (rawSnapshot) {
      const liveKeys: string[] = [];
      const expectedValues: string[] = [];
      for (let index = 0; index < keysToDelete.length; index += 1) {
        const key = keysToDelete[index];
        const expected = rawSnapshot[index];
        if (key === undefined || expected === null || expected === undefined) continue;
        liveKeys.push(key);
        expectedValues.push(expected);
      }
      if (liveKeys.length === 0) return;
      if (typeof client.eval === 'function') {
        const deleted = await client.eval(COMPARE_AND_DELETE_SCRIPT, {
          keys: liveKeys,
          arguments: expectedValues,
        });
        deletedKeys += typeof deleted === 'number' ? deleted : Number(deleted) || 0;
        return;
      }
      await client.del(liveKeys);
      deletedKeys += liveKeys.length;
      return;
    }
    await client.del(keysToDelete);
    deletedKeys += keysToDelete.length;
  };

  assertWithinBudget();
  for await (const scannedKeys of client.scanIterator({
    MATCH: pattern,
    COUNT: REDIS_SCAN_BATCH_SIZE,
  })) {
    assertWithinBudget();
    if (Array.isArray(scannedKeys)) {
      pendingKeys.push(...scannedKeys);
    } else {
      pendingKeys.push(scannedKeys);
    }

    if (pendingKeys.length >= REDIS_DELETE_BATCH_SIZE) {
      await deletePendingKeys();
    }
  }

  assertWithinBudget();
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
  githubAppType: GitHubAppTypeSchema.optional(),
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
