import {
  type IdentityStoreRun,
  type IdentityStoreSession,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import type { AuthorityPorts } from '../sso-authority/ports';
import { type GrantStoreOptions, type GrantsAccess, identityStoreGrants } from './store';

/**
 * The identity store as the mint Worker sees it. An environment binds `IDENTITY_STORE` (the primary
 * Hyperdrive config) once its identity store is provisioned; until then the OAuth endpoints are not
 * served and the issuer metadata answers 503.
 */
export type IdentityStoreBinding =
  | { kind: 'unprovisioned' }
  | { kind: 'ready'; connectionString: string };

export function identityStoreBinding(env: {
  IDENTITY_STORE?: Pick<Hyperdrive, 'connectionString'>;
}): IdentityStoreBinding {
  return env.IDENTITY_STORE === undefined
    ? { kind: 'unprovisioned' }
    : { kind: 'ready', connectionString: env.IDENTITY_STORE.connectionString };
}

/**
 * The operator store as the mint Worker sees it: a dedicated Hyperdrive config for the
 * `uts_kid_revoker` capability role (0048), whose logins may execute only
 * `uts.revoke_signing_key` and `uts.clear_credential_recovery`. The app login never holds
 * this privilege, and no other binding stands in for it: until an environment provisions
 * the config, the emergency signing-key revocation (`UTS_KEYS_REVOKE_KID_PATH`) and
 * credential-recovery clearing (`UTS_RECOVERY_CLEAR_PATH`) routes fail closed.
 */
export function operatorStoreBinding(env: {
  IDENTITY_STORE_OPERATOR?: Pick<Hyperdrive, 'connectionString'>;
}): IdentityStoreBinding {
  return env.IDENTITY_STORE_OPERATOR === undefined
    ? { kind: 'unprovisioned' }
    : { kind: 'ready', connectionString: env.IDENTITY_STORE_OPERATOR.connectionString };
}

/**
 * Each call opens one identity-store connection for its work and closes it in the background,
 * unless the request session is in a reuse scope, where sequential operations share its client.
 */
export function grantsAccess(
  connectionString: string,
  context: WaitUntil,
  ports: AuthorityPorts,
  options: GrantStoreOptions = {},
  session?: IdentityStoreSession
): GrantsAccess {
  const run: IdentityStoreRun =
    session === undefined
      ? work => withIdentityStore(connectionString, context, work)
      : session.access;
  return work => run(store => work(identityStoreGrants(store, ports, options)));
}
