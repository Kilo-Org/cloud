import {
  KILO_WEB_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE,
  firstPartyClient,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import {
  type IdentityStore,
  type IdentityStoreSession,
  type UtsDb,
  type WaitUntil,
  withIdentityStore,
} from '../../db/client';
import { signInSignupJa4 } from '../../db/schema';
import type { UtsConfig } from '../../env';
import { paramsOf } from '../../oauth/params';
import { randomCredential, sha256 } from '../../token/credentials';
import { bytes, col } from '../identity-settlement';

const signal = signInSignupJa4;
const now = sql<string>`now()`;
const webClient = firstPartyClient(KILO_WEB_CLIENT_ID);

type SignupJa4Config = Pick<UtsConfig, 'endpoints' | 'environment'>;

function registeredWebCallback(config: SignupJa4Config): string | undefined {
  if (webClient?.kind !== 'confidential_web') return undefined;
  const callbacks = webClient.redirectUris[config.environment];
  return callbacks.length === 1 ? callbacks[0] : undefined;
}

function transactionHash(issuer: string, callback: string, state: string, challenge: string) {
  return sha256(
    JSON.stringify(['uts:signup-ja4:v1', issuer, callback, KILO_WEB_CLIENT_ID, state, challenge])
  );
}

/** A registration names only the exact, registered Web callback for this issuer. */
export function signupJa4Hash(
  config: SignupJa4Config,
  state: string,
  challenge: string
): Promise<Uint8Array> | null {
  const callback = registeredWebCallback(config);
  return callback === undefined
    ? null
    : transactionHash(config.endpoints.issuer, callback, state, challenge);
}

/** Extract the tuple only from a relative Web authorization target for the exact callback. */
export function signupJa4HashOfReturn(
  config: SignupJa4Config,
  returnTo: string
): Promise<Uint8Array> | null {
  if (!returnTo.startsWith(`${UTS_AUTHORIZE_PATH}?`) || returnTo.includes('#')) return null;
  const callback = registeredWebCallback(config);
  if (callback === undefined) return null;
  const params = paramsOf(new URLSearchParams(returnTo.slice(UTS_AUTHORIZE_PATH.length + 1)));
  const client = params.one('client_id');
  const redirect = params.one('redirect_uri');
  const method = params.one('code_challenge_method');
  const state = params.one('state');
  const challenge = params.one('code_challenge');
  if (
    client.status !== 'present' ||
    client.value !== KILO_WEB_CLIENT_ID ||
    redirect.status !== 'present' ||
    redirect.value !== callback ||
    method.status !== 'present' ||
    method.value !== 'S256' ||
    state.status !== 'present' ||
    !UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test(state.value) ||
    challenge.status !== 'present' ||
    !UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE.test(challenge.value)
  ) {
    return null;
  }
  return transactionHash(config.endpoints.issuer, callback, state.value, challenge.value);
}

export function signupJa4CookieName(txHash: Uint8Array): string {
  return `__Host-uts_sja4_${bytes(txHash.subarray(0, 16)).toString('hex')}`;
}

export async function registerSignupJa4(db: UtsDb, txHash: Uint8Array, ja4: string): Promise<void> {
  // Only name the three columns the app role can insert. The database supplies created_at.
  await db.execute(sql`
    insert into ${signal} (${col(signal.txHash)}, ${col(signal.ja4)}, ${col(signal.expiresAt)})
    values (${bytes(txHash)}, ${ja4}, now() + interval '10 minutes')
    on conflict do nothing
  `);
}

export async function bindSignupJa4(
  db: UtsDb,
  txHash: Uint8Array,
  binderHash: Uint8Array
): Promise<boolean> {
  // Cross-domain 303 redirect from app.kilo.ai to uts.kiloapps.io binds immediately on arrival;
  // cap the unbound window to 60s while preserving the 10m expires_at TTL once bound.
  const result = await db
    .update(signal)
    .set({ binderHash: bytes(binderHash), boundAt: now })
    .where(
      and(
        eq(signal.txHash, bytes(txHash)),
        isNull(signal.binderHash),
        gt(signal.expiresAt, now),
        gt(signal.createdAt, sql`now() - interval '60 seconds'`)
      )
    );
  return result.rowCount === 1;
}

/**
 * Consume the bound live signal once: a second proof on the same binding finds nothing.
 * On the email-to-OAuth step-up path, email redemption already consumes this signal and the later
 * OAuth create card falls back to Cloudflare's live `ja4Of(request)` digest at POST time.
 */
export async function consumeSignupJa4(
  db: UtsDb,
  txHash: Uint8Array,
  binderHash: Uint8Array
): Promise<string | undefined> {
  const [row] = await db
    .update(signal)
    .set({ consumedAt: now })
    .where(
      and(
        eq(signal.txHash, bytes(txHash)),
        eq(signal.binderHash, bytes(binderHash)),
        gt(signal.expiresAt, now),
        isNull(signal.consumedAt)
      )
    )
    .returning({ ja4: signal.ja4 });
  return row?.ja4;
}

// Outer budget exceeds the inner connect (200ms) + operation (300ms) deadlines, leaving headroom
// for hashing and setup so the inner deadline always fires before optionalSignal gives up.
const SIGNAL_DEADLINE_MS = 700;
const SIGNAL_CONNECT_TIMEOUT_MS = 200;
const SIGNAL_CONNECT_DEADLINE_MS = 200;
const SIGNAL_OPERATION_DEADLINE_MS = 300;
const SIGNAL_STATEMENT_TIMEOUT_MS = 250;
const MAX_IN_FLIGHT_REGISTRATIONS = 16;
const MAX_IN_FLIGHT_BINDS = 8;
const MAX_IN_FLIGHT_READS = 16;

let inFlightRegistrations = 0;
let inFlightBinds = 0;
let inFlightReads = 0;

/** Raised when this isolate's bounded registration pool is full; route answers 503. */
export class SignupJa4SaturatedError extends Error {
  constructor() {
    super('signup JA4 registration concurrency cap reached');
    this.name = 'SignupJa4SaturatedError';
  }
}

export type SignupJa4BrowserAccess = {
  bind(txHash: Uint8Array, binderHash: Uint8Array): Promise<boolean>;
  /** The bound signal, consumed by this one read: a second proof finds nothing (B3-34). */
  read(txHash: Uint8Array, binderHash: Uint8Array): Promise<string | undefined>;
};

export function signupJa4Access(
  connectionString: string,
  context: WaitUntil,
  session?: IdentityStoreSession
) {
  // Keep connection acquisition (200ms) and Postgres statement execution (250ms) strictly inside
  // the 700ms UI deadline so slow queries abort in Postgres rather than committing after the
  // caller moves on, and never pin a primary Hyperdrive connection.
  const options = {
    connectionTimeoutMillis: SIGNAL_CONNECT_TIMEOUT_MS,
    connectDeadlineMillis: SIGNAL_CONNECT_DEADLINE_MS,
    operationDeadlineMillis: SIGNAL_OPERATION_DEADLINE_MS,
  };
  const run = <T>(work: (db: UtsDb) => Promise<T>) => {
    const bound = (store: IdentityStore) =>
      store.transaction(work, { statementTimeoutMillis: SIGNAL_STATEMENT_TIMEOUT_MS });
    return session === undefined
      ? withIdentityStore(connectionString, context, bound, options)
      : session.access(bound, options);
  };
  return {
    register: async (txHash: Uint8Array, ja4: string) => {
      if (inFlightRegistrations >= MAX_IN_FLIGHT_REGISTRATIONS) {
        throw new SignupJa4SaturatedError();
      }
      inFlightRegistrations += 1;
      try {
        await run(db => registerSignupJa4(db, txHash, ja4));
      } finally {
        inFlightRegistrations -= 1;
      }
    },
    bind: async (txHash: Uint8Array, binderHash: Uint8Array) => {
      if (inFlightBinds >= MAX_IN_FLIGHT_BINDS) return false;
      inFlightBinds += 1;
      try {
        return await run(db => bindSignupJa4(db, txHash, binderHash));
      } finally {
        inFlightBinds -= 1;
      }
    },
    read: async (txHash: Uint8Array, binderHash: Uint8Array) => {
      if (inFlightReads >= MAX_IN_FLIGHT_READS) return undefined;
      inFlightReads += 1;
      try {
        return await run(db => consumeSignupJa4(db, txHash, binderHash));
      } finally {
        inFlightReads -= 1;
      }
    },
  };
}

async function optionalSignal<T>(work: () => Promise<T>): Promise<T | undefined> {
  const deadline = Promise.withResolvers<undefined>();
  const timer = setTimeout(() => deadline.resolve(undefined), SIGNAL_DEADLINE_MS);
  try {
    return await Promise.race([work(), deadline.promise]);
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

export async function bindSignupJa4Cookie(
  store: SignupJa4BrowserAccess,
  config: SignupJa4Config,
  returnTo: string,
  binderOf?: (name: string) => string | null
): Promise<string | undefined> {
  const hash = signupJa4HashOfReturn(config, returnTo);
  if (hash === null) return undefined;
  const txHash = await hash;
  const cookieName = signupJa4CookieName(txHash);
  // If this browser already carries a binder cookie for this transaction (for example a reload
  // of `/authorize`), keep it without touching the store.
  if (binderOf !== undefined && binderOf(cookieName) !== null) return undefined;
  return optionalSignal(async () => {
    const binder = randomCredential();
    // Emit the cookie only after Postgres confirms the bind; an unconfirmed or timed-out attempt
    // must never emit Set-Cookie and risk overwriting a concurrent winner's binder.
    if (!(await store.bind(txHash, await sha256(binder)))) return undefined;
    return `${cookieName}=${binder}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=None`;
  });
}

/** Consume the signal only after identity proof, using its stored return target and this browser. */
export async function signupJa4ForProof(
  store: SignupJa4BrowserAccess | undefined,
  config: SignupJa4Config,
  returnTo: string,
  binderOf: (name: string) => string | null
): Promise<string | undefined> {
  if (store === undefined) return undefined;
  const hash = signupJa4HashOfReturn(config, returnTo);
  if (hash === null) return undefined;
  return optionalSignal(async () => {
    const txHash = await hash;
    const binder = binderOf(signupJa4CookieName(txHash));
    return binder === null ? undefined : await store.read(txHash, await sha256(binder));
  });
}
