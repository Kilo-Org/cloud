import {
  KILO_WEB_CLIENT_ID,
  UTS_AUTHORIZE_PATH,
  UTS_SIGNUP_JA4_TRANSACTION_VALUE_RE,
  firstPartyClient,
} from '@kilocode/uts-contracts';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { type UtsDb, type WaitUntil, withIdentityStore } from '../../db/client';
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
  const result = await db
    .update(signal)
    .set({ binderHash: bytes(binderHash), boundAt: now })
    .where(
      and(eq(signal.txHash, bytes(txHash)), isNull(signal.binderHash), gt(signal.expiresAt, now))
    );
  return result.rowCount === 1;
}

export async function readSignupJa4(
  db: UtsDb,
  txHash: Uint8Array,
  binderHash: Uint8Array
): Promise<string | undefined> {
  const [row] = await db
    .select({ ja4: signal.ja4 })
    .from(signal)
    .where(
      and(
        eq(signal.txHash, bytes(txHash)),
        eq(signal.binderHash, bytes(binderHash)),
        gt(signal.expiresAt, now)
      )
    );
  return row?.ja4;
}

const SIGNAL_DEADLINE_MS = 500;

export type SignupJa4BrowserAccess = {
  bind(txHash: Uint8Array, binderHash: Uint8Array): Promise<boolean>;
  read(txHash: Uint8Array, binderHash: Uint8Array): Promise<string | undefined>;
};

export function signupJa4Access(connectionString: string, context: WaitUntil) {
  // A held optional query cannot pin the connection that must write the create card.
  const run = <T>(work: (db: UtsDb) => Promise<T>) =>
    withIdentityStore(connectionString, context, store => store.transaction(work), {
      connectionTimeoutMillis: SIGNAL_DEADLINE_MS,
    });
  return {
    register: (txHash: Uint8Array, ja4: string) => run(db => registerSignupJa4(db, txHash, ja4)),
    bind: (txHash: Uint8Array, binderHash: Uint8Array) =>
      run(db => bindSignupJa4(db, txHash, binderHash)),
    read: (txHash: Uint8Array, binderHash: Uint8Array) =>
      run(db => readSignupJa4(db, txHash, binderHash)),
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
  returnTo: string
): Promise<string | undefined> {
  const hash = signupJa4HashOfReturn(config, returnTo);
  if (hash === null) return undefined;
  return optionalSignal(async () => {
    const txHash = await hash;
    const binder = randomCredential();
    if (!(await store.bind(txHash, await sha256(binder)))) return undefined;
    return `${signupJa4CookieName(txHash)}=${binder}; Path=/; Max-Age=600; Secure; HttpOnly; SameSite=None`;
  });
}

/** Look up the signal only after identity proof, using its stored return target and this browser. */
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
