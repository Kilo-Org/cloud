import {
  UTS_ANACONDA_ISSUER,
  UTS_APPLE_ISSUER,
  UTS_GITLAB_ISSUER,
  UTS_LINKEDIN_ISSUER,
  type AccountImportContinuityRead,
} from '@kilocode/uts-contracts';
import {
  parseApprovedContinuityProviders,
  UTS_ACCOUNT_IMPORT_PROVIDERS_ENV,
  type ContinuityContext,
  type ContinuityRegistration,
} from './account-import-provider-continuity';
import { utsAccountOperator } from './account-operator';
import { utsBrowserSessionServingEnvironment } from './browser-session-config';

export type ContinuityIssuers = { openai: string; claude: string };

export function continuityContextFromEnv(
  env: Readonly<Record<string, string | undefined>>,
  issuers: ContinuityIssuers
): ContinuityContext {
  const sourceEnvironment = utsBrowserSessionServingEnvironment(env);
  const production =
    env.NODE_ENV === 'production' && env.VERCEL === '1' && sourceEnvironment === 'production';
  const approvedProviders = parseApprovedContinuityProviders(
    production ? env[UTS_ACCOUNT_IMPORT_PROVIDERS_ENV] : undefined
  );
  const registrations: ContinuityContext['registrations'] = {};
  const add = (
    provider: keyof typeof registrations,
    issuer: string,
    clientId: string | undefined,
    teamId: string | null = null
  ) => {
    if (clientId)
      registrations[provider] = { issuer, clientId, teamId } satisfies ContinuityRegistration;
  };
  if (approvedProviders.has('openai')) add('openai', issuers.openai, env.OPENAI_CLIENT_ID);
  if (approvedProviders.has('claude')) add('claude', issuers.claude, env.CLAUDE_SIGN_IN_CLIENT_ID);
  if (approvedProviders.has('anaconda'))
    add('anaconda', UTS_ANACONDA_ISSUER, env.ANACONDA_CLIENT_ID);
  if (approvedProviders.has('linkedin'))
    add('linkedin', UTS_LINKEDIN_ISSUER, env.LINKEDIN_CLIENT_ID);
  if (approvedProviders.has('gitlab')) add('gitlab', UTS_GITLAB_ISSUER, env.GITLAB_CLIENT_ID);
  if (approvedProviders.has('apple') && env.APPLE_TEAM_ID) {
    add('apple', UTS_APPLE_ISSUER, env.APPLE_CLIENT_ID, env.APPLE_TEAM_ID);
  }
  return { approvedProviders, registrations, sourceEnvironment };
}

export type UtsImportContinuityReader = () => Promise<AccountImportContinuityRead>;

type ContinuityRead = (deadline?: AbortSignal) => Promise<AccountImportContinuityRead>;
type ContinuityRegistrations = Extract<
  AccountImportContinuityRead,
  { status: 'read' }
>['registrations'];

const CACHE_MAX_ENTRIES = 16;
const CACHE_TTL_MS = 60_000;
const budgetExhausted: AccountImportContinuityRead = { status: 'budget_exhausted' };

type CacheEntry = {
  registrations: ContinuityRegistrations;
  promise: Promise<AccountImportContinuityRead>;
  expiresAt: number;
  sequence: number;
};
type InFlightEntry = { promise: Promise<AccountImportContinuityRead>; generation: number };
type ReaderMetadata = {
  read: ContinuityRead;
  registrations: ContinuityRegistrations | undefined;
  registrationsGeneration: number;
  memoGeneration: number;
};

const cache = new Map<ContinuityRead, CacheEntry>();
const inFlight = new Map<ContinuityRead, InFlightEntry>();
const readerMetadata = new WeakMap<UtsImportContinuityReader, ReaderMetadata>();
let cacheGeneration = 0;
let readSequence = 0;

function defaultContinuityRead(deadline?: AbortSignal): Promise<AccountImportContinuityRead> {
  return utsAccountOperator.readImportContinuity(deadline);
}

function cachedEntry(read: ContinuityRead): CacheEntry | undefined {
  const entry = cache.get(read);
  if (entry === undefined) return undefined;
  if (entry.expiresAt <= Date.now()) {
    cache.delete(read);
    return undefined;
  }
  return entry;
}

function cachedRegistrations(read: ContinuityRead): ContinuityRegistrations | undefined {
  return cachedEntry(read)?.registrations;
}

function isCacheable(registrations: ContinuityRegistrations): boolean {
  for (const result of Object.values(registrations)) {
    if (result?.status === 'unavailable') return false;
  }
  return true;
}

function storeRegistrations(
  read: ContinuityRead,
  registrations: ContinuityRegistrations,
  sequence: number
): void {
  if (!isCacheable(registrations)) return;
  const existing = cachedEntry(read);
  if (existing !== undefined && existing.sequence > sequence) return;
  const now = Date.now();
  for (const [key, entry] of cache) {
    if (entry.expiresAt <= now) cache.delete(key);
  }
  cache.delete(read);
  if (cache.size >= CACHE_MAX_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest !== undefined) cache.delete(oldest);
  }
  cache.set(read, {
    registrations,
    promise: Promise.resolve({ status: 'read', registrations }),
    expiresAt: now + CACHE_TTL_MS,
    sequence,
  });
}

/** Clear successful readbacks and in-flight reads; stale reads cannot repopulate the cache. */
export function invalidateUtsImportContinuityCache(): void {
  cacheGeneration += 1;
  cache.clear();
  inFlight.clear();
}

/**
 * The registrations already known for this reader, without starting a readback.
 * Returns undefined on a cold cache.
 */
export function peekUtsImportContinuityRegistrations(
  reader?: UtsImportContinuityReader
): ContinuityRegistrations | undefined {
  if (reader === undefined) return cachedRegistrations(defaultContinuityRead);
  const metadata = readerMetadata.get(reader);
  if (metadata === undefined) return undefined;
  if (
    metadata.registrationsGeneration === cacheGeneration &&
    metadata.registrations !== undefined
  ) {
    return metadata.registrations;
  }
  return cachedRegistrations(metadata.read);
}

function raceDeadline(
  promise: Promise<AccountImportContinuityRead>,
  deadline: AbortSignal
): Promise<AccountImportContinuityRead> {
  if (deadline.aborted) return Promise.resolve(budgetExhausted);
  return new Promise((resolve, reject) => {
    const onAbort = () => resolve(budgetExhausted);
    deadline.addEventListener('abort', onAbort, { once: true });
    promise.then(
      value => {
        deadline.removeEventListener('abort', onAbort);
        resolve(value);
      },
      error => {
        deadline.removeEventListener('abort', onAbort);
        reject(error);
      }
    );
  });
}

function acquireRead(
  read: ContinuityRead,
  deadline: AbortSignal | undefined
): Promise<AccountImportContinuityRead> {
  const existing = inFlight.get(read);
  if (existing !== undefined && existing.generation === cacheGeneration) {
    return deadline === undefined ? existing.promise : raceDeadline(existing.promise, deadline);
  }
  if (existing !== undefined) inFlight.delete(read);
  const generation = cacheGeneration;
  const sequence = ++readSequence;
  let promise: Promise<AccountImportContinuityRead>;
  try {
    promise = Promise.resolve(read(deadline));
  } catch (error) {
    promise = Promise.reject(error);
  }
  const entry: InFlightEntry = { promise, generation };
  // A deadlined read can be aborted by its own caller, so it must not be shared
  // with un-deadlined peers that would then inherit that abort.
  if (deadline === undefined) inFlight.set(read, entry);
  promise.then(
    result => {
      if (inFlight.get(read) === entry) inFlight.delete(read);
      if (generation === cacheGeneration && result.status === 'read')
        storeRegistrations(read, result.registrations, sequence);
    },
    () => {
      if (inFlight.get(read) === entry) inFlight.delete(read);
    }
  );
  return promise;
}

export function createUtsImportContinuityReader(
  deadline?: AbortSignal,
  read: ContinuityRead = defaultContinuityRead
): UtsImportContinuityReader {
  let result: Promise<AccountImportContinuityRead> | undefined;
  const metadata: ReaderMetadata = {
    read,
    registrations: undefined,
    registrationsGeneration: -1,
    memoGeneration: -1,
  };
  const reader: UtsImportContinuityReader = () => {
    if (result !== undefined && metadata.memoGeneration === cacheGeneration) return result;
    const generation = cacheGeneration;
    metadata.memoGeneration = generation;
    metadata.registrations = undefined;
    const cached = cachedEntry(read);
    if (cached !== undefined) {
      metadata.registrations = cached.registrations;
      metadata.registrationsGeneration = generation;
      result = cached.promise;
      return result;
    }
    result = acquireRead(read, deadline);
    result.then(
      value => {
        if (
          generation === cacheGeneration &&
          metadata.memoGeneration === generation &&
          value.status === 'read'
        ) {
          metadata.registrations = value.registrations;
          metadata.registrationsGeneration = generation;
        }
      },
      () => undefined
    );
    return result;
  };
  readerMetadata.set(reader, metadata);
  return reader;
}
