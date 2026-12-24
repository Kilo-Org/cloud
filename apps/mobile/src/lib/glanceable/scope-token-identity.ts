import { z } from 'zod';

import {
  type GatedSecureStore,
  readGatedValueForUpdate,
  widgetSecureStore,
  writeGatedValue,
} from '@/lib/auth/secure-store-gated';
import { readStoredValueSafe } from '@/lib/auth/secure-store-value';
import { ACTIVE_USER_ID_KEY } from '@/lib/storage-keys';

import { type Registration } from './delivery-registration-types';
import { SCOPE_TOKEN_IDENTITY_KEY } from './widget-store';

/**
 * The scope activity tokens (`ios_push_to_start` and `android_ongoing`) each
 * account's device row was written with.
 *
 * The tokens are otherwise held only by this process: a scope teardown after a
 * process restart would see an empty token list, report a clean delete and
 * leave the server row active for a signed-out or revoked scope. So every token
 * an upsert is attempted with is recorded here, scoped by account, before the
 * mutation is sent. The record is bounded and merges the stored tokens with
 * this process's own on hydration, so a rotation keeps the previous token too.
 */

/** The account a scope token identity belongs to. */
export type ScopeTokenAccount = { readonly userId: string };

type ScopeTokenIdentity = {
  readonly version: number;
  readonly tokens: readonly string[];
};

const storedRecordSchema = z.object({
  version: z.literal(1),
  accounts: z.record(
    z.string().min(1),
    z.object({
      /** Absent in a record written before versions, which reads as 0. */
      version: z.number().int().nonnegative().optional(),
      tokens: z.array(z.string().min(1)),
    })
  ),
});

/** The newest tokens one account's scope rows may have been written with. */
const MAX_TOKENS_PER_ACCOUNT = 3;

/** The newest accounts kept; an older entry is dropped whole. */
const MAX_ACCOUNTS = 32;

/** What this process knows, authoritative over the store while it runs. */
const identities = new Map<string, ScopeTokenIdentity>();

/** The highest version issued here or read from the store, so a restart cannot repeat one. */
let lastIssuedVersion = 0;

function nextVersion(): number {
  lastIssuedVersion += 1;
  return lastIssuedVersion;
}

// Test-only override so pure suites do not load expo-secure-store
// (→ expo-modules-core → RN), as `lib/glanceable/persist.ts` does.
let secureStoreForTests: GatedSecureStore | null = null;

function getSecureStore(): GatedSecureStore {
  return secureStoreForTests ?? widgetSecureStore();
}

/** The stored record, or null when it cannot be read now (a locked keychain). */
async function readStoredIdentities(): Promise<Map<string, ScopeTokenIdentity> | null> {
  const stored = await readGatedValueForUpdate(getSecureStore, SCOPE_TOKEN_IDENTITY_KEY);
  if (stored.status === 'unreadable') {
    return null;
  }
  if (stored.value === null) {
    return new Map();
  }
  try {
    const parsed = storedRecordSchema.safeParse(JSON.parse(stored.value));
    if (!parsed.success) {
      return new Map();
    }
    const records = new Map<string, ScopeTokenIdentity>();
    for (const [userId, identity] of Object.entries(parsed.data.accounts)) {
      records.set(userId, {
        version: identity.version ?? 0,
        tokens: identity.tokens,
      });
    }
    return records;
  } catch {
    return new Map();
  }
}

/**
 * One account's record after a restart: what the previous process wrote first,
 * then what this one recorded, with the bound applied to the merged list. A
 * re-registration after a rotation must not replace the token an earlier upsert
 * landed with, or the old row can never be named again.
 */
function mergedIdentity(
  persisted: ScopeTokenIdentity,
  current: ScopeTokenIdentity
): ScopeTokenIdentity {
  const tokens = [
    ...persisted.tokens.filter(token => !current.tokens.includes(token)),
    ...current.tokens,
  ];
  return {
    version: Math.max(persisted.version, current.version),
    tokens: tokens.slice(-MAX_TOKENS_PER_ACCOUNT),
  };
}

async function loadFromStore(): Promise<boolean> {
  const stored = await readStoredIdentities();
  if (stored === null) {
    return false;
  }
  const merged = new Map<string, ScopeTokenIdentity>();
  for (const [userId, persisted] of stored) {
    lastIssuedVersion = Math.max(lastIssuedVersion, persisted.version);
    if (!identities.has(userId)) {
      merged.set(userId, persisted);
    }
  }
  // Accounts remembered before hydration finished are newer than the stored ones.
  for (const [userId, current] of identities) {
    const persisted = stored.get(userId);
    merged.set(userId, persisted === undefined ? current : mergedIdentity(persisted, current));
  }
  while (merged.size > MAX_ACCOUNTS) {
    const oldest = merged.keys().next();
    if (oldest.done === true) {
      break;
    }
    merged.delete(oldest.value);
  }
  identities.clear();
  for (const [userId, identity] of merged) {
    identities.set(userId, identity);
  }
  return true;
}

let hydration: Promise<boolean> | null = null;

/**
 * Load the store once before any write: a write persists the whole map, so it
 * may not run over accounts this process has not read. `false` when the store
 * cannot be read now, which leaves the write for a later call.
 */
function ensureHydrated(): Promise<boolean> {
  hydration ??= (async () => {
    const ready = await loadFromStore();
    if (!ready) {
      hydration = null;
    }
    return ready;
  })();
  return hydration;
}

let persistQueue: Promise<void> = Promise.resolve();

/** Writes serialize so an older snapshot can never land after a newer one. */
async function persist(): Promise<void> {
  const previous = persistQueue;
  let release: () => void = () => undefined;
  const gate = new Promise<void>(resolve => {
    release = resolve;
  });
  persistQueue = gate;
  await previous;
  try {
    const accounts: Record<string, ScopeTokenIdentity> = {};
    for (const [userId, identity] of identities) {
      accounts[userId] = identity;
    }
    await writeGatedValue(
      getSecureStore,
      SCOPE_TOKEN_IDENTITY_KEY,
      JSON.stringify({ version: 1, accounts })
    );
  } finally {
    release();
  }
}

/**
 * The account whose delivery records a teardown retires, resolved at teardown
 * entry before sign-out deletes its stored id. A keychain that cannot answer
 * leaves the identities alone rather than attributing them to the wrong account.
 */
export async function readRetiringAccount(
  scopeUserId: string | null
): Promise<ScopeTokenAccount | null> {
  const userId = await readStoredValueSafe(ACTIVE_USER_ID_KEY);
  if (userId !== null && userId.length > 0) {
    return { userId };
  }
  // The active scope still names the leaving account after its stored id goes.
  return scopeUserId !== null && scopeUserId.length > 0 ? { userId: scopeUserId } : null;
}

/** Record the token a scope upsert is about to write only for a scope activity kind. */
export async function rememberScopeTokenRegistration(
  target: { readonly userId: string | null; readonly kind: Registration['kind'] },
  token: string
): Promise<void> {
  if (target.userId === null || target.kind === 'ios_activity') {
    return;
  }
  await rememberScopeTokenIdentity({ userId: target.userId }, token);
}

/**
 * Record the token a scope upsert is about to write. Memory answers first; the
 * returned promise resolves once the token is persisted, so an upsert waits for
 * that before it reaches the server. A store this process cannot read leaves
 * memory authoritative and resolves without overwriting it.
 */
export async function rememberScopeTokenIdentity(
  account: ScopeTokenAccount,
  token: string
): Promise<void> {
  if (account.userId.length === 0 || token.length === 0) {
    return;
  }
  const previous = identities.get(account.userId);
  const kept = (previous?.tokens ?? []).filter(one => one !== token);
  // The newest account goes last, so the bound drops the one written longest ago.
  identities.delete(account.userId);
  identities.set(account.userId, {
    version: nextVersion(),
    tokens: [...kept, token].slice(-MAX_TOKENS_PER_ACCOUNT),
  });
  while (identities.size > MAX_ACCOUNTS) {
    const oldest = identities.keys().next();
    if (oldest.done === true) {
      break;
    }
    identities.delete(oldest.value);
  }
  if (await ensureHydrated()) {
    await persist();
  }
}

/** Every scope token recorded for one account, so a scope teardown can delete the rows they name. */
export async function readScopeTokenIdentitiesForScope(
  account: ScopeTokenAccount | null
): Promise<readonly string[]> {
  if (account === null) {
    return [];
  }
  await ensureHydrated();
  return identities.get(account.userId)?.tokens ?? [];
}

/**
 * Retire the exact scope tokens of one account whose rows the teardown deleted.
 * A token whose delete failed, or was never attempted, stays recorded because it
 * still names a row the next cleanup has to remove. Awaiting this inside the
 * token mutation queue keeps a later queued registration's token out of the
 * retirement and its write ordered after it.
 */
export async function retireScopeTokenIdentities(
  account: ScopeTokenAccount,
  retired: ReadonlySet<string>
): Promise<void> {
  if (retired.size === 0) {
    return;
  }
  // Memory answers even while the store is unreadable; a stale stored copy is
  // only a redundant delete on a later teardown, never a skipped one.
  const hydrated = await ensureHydrated();
  const identity = identities.get(account.userId);
  if (identity === undefined) {
    return;
  }
  const kept = identity.tokens.filter(token => !retired.has(token));
  if (kept.length === identity.tokens.length) {
    return;
  }
  if (kept.length === 0) {
    identities.delete(account.userId);
  } else {
    identities.set(account.userId, { version: nextVersion(), tokens: kept });
  }
  if (hydrated) {
    await persist();
  }
}

// ── Test-only helpers ──────────────────────────────────────────────────────

export function _setScopeTokenIdentityStoreForTests(store: GatedSecureStore | null): void {
  secureStoreForTests = store;
}

export function _resetScopeTokenIdentityForTests(): void {
  secureStoreForTests = null;
  identities.clear();
  hydration = null;
  persistQueue = Promise.resolve();
  lastIssuedVersion = 0;
}
