// Headless runtime for the `StartAgent` action.
//
// `start-agent.ts` is shared with the in-app creators, so its own module graph
// must stay free of native code. Everything the action path resolves for
// itself — the stored model preference, the model catalogue, the last
// worked-in repository, the signed-in user, and the persisted safe-retry
// outbox — lives here and is loaded lazily from `startAgent`, so the in-app
// hooks never pull expo-secure-store, expo-constants or the encrypted
// SQLCipher outbox into their React tree (the same lazy-import rule as
// `session-attention.ts`).

import { formatGitUrlProject } from '@kilocode/app-shared/git-url-project';

import { detectRepositoryPlatform } from '@/components/agents/new-session-repository-state';
import { i18n } from '@/i18n';
import { type ParsedActionRepository } from '@/lib/app-actions/app-action-contract';
import { getKey, rotateKey } from '@/lib/app-actions/start-agent-operation-key';
import { currentAuthEpoch, isCurrentAuthEpoch } from '@/lib/auth/auth-epoch';
import {
  confirmAuthenticatedOwner,
  getAuthenticatedOwner,
  isCurrentOwner,
} from '@/lib/context-scope';
import {
  type LastSelectedModel,
  type ModelPreferenceEntry,
} from '@/lib/hooks/agent-model-preference';
import {
  getStoredModelPreference,
  readStoredAgentModelPreference,
  setDefaultModelForContext,
  type StoredModelPreference,
} from '@/lib/hooks/use-persisted-agent-model';
import {
  type ModelOption,
  OpenRouterModelsResponseSchema,
  toModelOptions,
} from '@/lib/hooks/use-available-models';
import {
  listOutboxRows,
  type OutboxRow,
  removeOutboxRow as removeStoredOutboxRow,
  writeOutboxRow,
} from '@/lib/persist/mutation-outbox';
import { trpcClient } from '@/lib/trpc';

/** How far back the "most recent repository" lookup searches, in days. */
const RECENT_REPOSITORY_DAYS = 30;

/** How long a parsed personal model catalogue stays reusable, in milliseconds. */
const MODEL_CATALOG_CACHE_TTL_MS = 5 * 60 * 1000;

/** Maximum number of language-keyed catalogue entries retained at once. */
const MODEL_CATALOG_CACHE_MAX_ENTRIES = 8;

type ModelCatalogCacheEntry = {
  authEpoch: number;
  expiresAt: number;
  options: ModelOption[];
};

const modelCatalogCache = new Map<string, ModelCatalogCacheEntry>();

/** Test-only reset so suites sharing the module start from a cold cache. */
export function _resetModelCatalogCacheForTests(): void {
  modelCatalogCache.clear();
}

function modelCatalogCacheKey(authEpoch: number, language: string): string {
  return `${authEpoch}:${language}`;
}

/**
 * Drop expired entries and entries left behind by a previous auth epoch so an
 * account switch or sign-out can never serve a catalogue fetched for another
 * account, and the cache stays bounded by its fixed TTL.
 */
function pruneModelCatalogCache(authEpoch: number, now: number): void {
  for (const [key, entry] of modelCatalogCache) {
    if (entry.authEpoch !== authEpoch || entry.expiresAt <= now) {
      modelCatalogCache.delete(key);
    }
  }
}

/** The server's canonical last-selected model read, or a failed read. */
export type ServerModelPreferenceRead =
  | { ok: true; lastSelected: LastSelectedModel | null }
  | { ok: false };

/**
 * The headless runtime `start-agent.ts` loads lazily: the pieces of a
 * `StartAgent` run that need a device — secure storage, the encrypted outbox,
 * the authenticated HTTP catalogue. Declared here so the action module can
 * type its own `deps` without a static import of this file's native graph.
 */
export type StartAgentRuntime = {
  mostRecentRepository: () => Promise<ParsedActionRepository | null>;
  storedModelPreference: () => Promise<StoredModelPreference>;
  serverModelPreference: () => Promise<ServerModelPreferenceRead>;
  mirrorModelPreference: (entry: ModelPreferenceEntry) => void;
  modelCatalog: () => Promise<ModelOption[] | null>;
  currentUserId: () => Promise<string | null>;
  getKey: (fingerprint: string) => string;
  rotateKey: () => void;
  createOutbox: (userId: string) => StartAgentOutbox;
};

/**
 * The persisted safe-retry outbox as `prepareAgentSession` needs it. Same
 * shape as `useMutationOutbox`'s key/reuse/remove surface; the reads are
 * scoped to the signed-in user this runtime was created for.
 */
export type StartAgentOutbox = {
  /**
   * Reads the user's stored rows. `false` means the read failed: the caller
   * must refuse instead of minting a key over a row whose POST the server may
   * already have accepted.
   */
  whenLoaded: () => Promise<boolean>;
  getStoredOperationKey: (fingerprint: string) => string | null;
  writeSafeRetry: (row: {
    operationKey: string;
    fingerprint: string;
    input: unknown;
  }) => Promise<string>;
  removeOutboxRow: (fingerprint: string) => Promise<boolean>;
};

// The operation key lives in `start-agent-operation-key.ts`, which the account
// boundary also imports without loading this runtime's native graph.
export { getKey, rotateKey };

// ── Identity ──────────────────────────────────────────────────────────

/** The signed-in user's id, or null when the response carries none. */
export async function currentUserId(): Promise<string | null> {
  const capturedOwner = getAuthenticatedOwner();
  if (capturedOwner.userId !== null && isCurrentOwner(capturedOwner)) {
    return capturedOwner.userId;
  }
  const me = await trpcClient.user.getMe.query();
  if (!me.id) {
    return null;
  }
  confirmAuthenticatedOwner(capturedOwner, me.id);
  return me.id;
}

// ── Model ─────────────────────────────────────────────────────────────

/**
 * The persisted model preference map from the canonical preference store,
 * after its initial disk read settles. The store owns merge-on-load, pending
 * writes and clears, and clear/marker reconciliation, so this headless path
 * sees the same reconciled state as the in-app picker. Unreadable or absent
 * reads yield the empty default: a missing preference only costs the model
 * fallback, never the start.
 */
export async function storedModelPreference(): Promise<StoredModelPreference> {
  try {
    return await readStoredAgentModelPreference();
  } catch {
    return {};
  }
}

/**
 * The server's canonical last-selected model for the signed-in user. A failed
 * read reports `ok: false` so the caller falls back to the local cache instead
 * of mistaking a transport failure for an absent server choice.
 */
export async function serverModelPreference(): Promise<ServerModelPreferenceRead> {
  try {
    const preference = await trpcClient.modelPreferences.get.query(undefined);
    return { ok: true, lastSelected: preference.lastSelected };
  } catch {
    return { ok: false };
  }
}

/** Mirror the server's canonical choice into the personal local cache. */
export function mirrorModelPreference(entry: ModelPreferenceEntry): void {
  try {
    const current = getStoredModelPreference(undefined);
    if (current?.model === entry.model && current.variant === entry.variant) {
      return;
    }
    setDefaultModelForContext(undefined, entry);
  } catch {
    // A cache mirror must never block starting a session.
  }
}

/**
 * The model catalogue in the same shape the in-app picker reads, or null when
 * it could not be loaded. Personal scope: an OS-surface run carries no
 * organization, so the personal catalogue is the one the form would show.
 */
export async function modelCatalog(): Promise<ModelOption[] | null> {
  const authEpoch = currentAuthEpoch();
  const language = i18n.language;
  const now = Date.now();
  pruneModelCatalogCache(authEpoch, now);
  const cached = modelCatalogCache.get(modelCatalogCacheKey(authEpoch, language));
  if (cached !== undefined) {
    return cached.options;
  }
  try {
    // Loading the gateway adapter also loads the native UTS credential store; this headless
    // module must not pull it in at import time.
    const { fetchPersonalGatewayModels } = await import('@/lib/auth/uts-gateway');
    const response = await fetchPersonalGatewayModels();
    if (!response.ok) {
      return null;
    }
    const catalog = OpenRouterModelsResponseSchema.parse(await response.json());
    const options = toModelOptions(catalog, language);
    // A fetch that finishes after an auth epoch change belongs to the prior
    // account: it may be returned for this intent, but it must not seed the
    // next account's cache.
    if (isCurrentAuthEpoch(authEpoch)) {
      const storedAt = Date.now();
      pruneModelCatalogCache(authEpoch, storedAt);
      modelCatalogCache.set(modelCatalogCacheKey(authEpoch, language), {
        authEpoch,
        expiresAt: storedAt + MODEL_CATALOG_CACHE_TTL_MS,
        options,
      });
      while (modelCatalogCache.size > MODEL_CATALOG_CACHE_MAX_ENTRIES) {
        const oldestKey = modelCatalogCache.keys().next().value;
        if (oldestKey === undefined) {
          break;
        }
        modelCatalogCache.delete(oldestKey);
      }
    }
    return options;
  } catch {
    return null;
  }
}

// ── Repository ────────────────────────────────────────────────────────

/**
 * The repository of the most recent session, resolved the way the picker
 * resolves its "Recently used" section: a host that is not a known provider
 * is skipped, and a Bitbucket row reports `unsupported` because the create
 * call needs workspace/repository uuids the recent-session row does not
 * carry. Null means there is no usable recent repository.
 */
export async function mostRecentRepository(): Promise<ParsedActionRepository | null> {
  const { repositories } = await trpcClient.cliSessionsV2.recentRepositories.query({
    updatedSince: updatedSinceIso(RECENT_REPOSITORY_DAYS),
  });
  for (const recent of repositories) {
    const parsed = repositoryFromGitUrl(recent.gitUrl);
    if (parsed !== null) {
      return parsed;
    }
  }
  return null;
}

/**
 * The action repository one recent session's git URL names, or null when the
 * row is unusable: a host that is not a known provider is skipped, and a
 * Bitbucket row reports `unsupported` (with the project path, so the refusal
 * can name it) because the create call needs the workspace and repository
 * uuids the recent-session row does not carry.
 */
function repositoryFromGitUrl(gitUrl: string): ParsedActionRepository | null {
  const platform = detectRepositoryPlatform(gitUrl);
  if (platform === undefined) {
    return null;
  }
  if (platform === 'bitbucket') {
    return { kind: 'unsupported', fullName: formatGitUrlProject(gitUrl) };
  }
  const fullName = formatGitUrlProject(gitUrl);
  if (fullName.split('/').filter(Boolean).length < 2) {
    return null;
  }
  return { kind: platform, fullName };
}

/** The start of `days` ago as an ISO timestamp, the recents query's bound. */
function updatedSinceIso(days: number): string {
  const since = new Date();
  since.setDate(since.getDate() - days);
  since.setHours(0, 0, 0, 0);
  return since.toISOString();
}

// ── Safe-retry outbox ─────────────────────────────────────────────────

/**
 * The persisted safe-retry outbox for one user, read once per intent. Mirrors
 * `useMutationOutbox`: a stored row's key is never replaced by a fresh one.
 */
export function createOutbox(userId: string): StartAgentOutbox {
  let rows: OutboxRow[] | null = null;

  return {
    async whenLoaded(): Promise<boolean> {
      rows = await listOutboxRows(userId);
      return rows !== null;
    },
    getStoredOperationKey(fingerprint: string): string | null {
      return storedKeyFor(rows, fingerprint);
    },
    async writeSafeRetry(row): Promise<string> {
      const operationKey = storedKeyFor(rows, row.fingerprint) ?? row.operationKey;
      await writeOutboxRow(userId, { ...row, operationKey, taxonomy: 'safe-retry' });
      return operationKey;
    },
    removeOutboxRow(fingerprint: string): Promise<boolean> {
      return removeStoredOutboxRow(userId, fingerprint);
    },
  };
}

/** The stored safe-retry key for one fingerprint, or null. */
function storedKeyFor(rows: OutboxRow[] | null, fingerprint: string): string | null {
  const row = rows?.find(
    candidate => candidate.fingerprint === fingerprint && candidate.taxonomy === 'safe-retry'
  );
  return row?.operationKey ?? null;
}
