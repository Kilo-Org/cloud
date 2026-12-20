import { and, eq, isNotNull, isNull } from 'drizzle-orm';
import {
  createIdentityStoreSession,
  type IdentityStoreRun,
  type IdentityStoreSession,
  SHARED_OPERATION_DEADLINE_MS,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import { accounts, signInMethods } from '../db/schema';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { fetchIssuerJwks } from '../oidc-exchange/ssrf-jwks';
import { subjectDeps } from '../subjects/deps';
import type { Window } from '../windows';
import type { SsfTransmitter } from './config';
import type { SsfDeps, SubjectLookup } from './receiver';

/** The isolate's refusal windows of `POST /ssf/events`: plain data, never a Promise. */
const refusals = new Map<string, Window>();

/** At most this many accounts answer one subject; a verified address names one live account. */
const MAX_ACCOUNTS_PER_SUBJECT = 8;

/**
 * The accounts a transmitter's subject names, only ever through a sign-in method the transmitter
 * itself vouched for: one of its provider and, for a `workos` transmitter, of its own WorkOS
 * connection, so one organization's IdP never reaches another organization's members. A provider
 * subject matches the method's subject (`sign_in_methods_provider_subject_key`); an address
 * matches the email that provider verified on the method. A WorkOS method the Web mirror copied
 * can carry no verified email; such a method matches the account's primary email instead, which
 * stays inside the transmitter's own connection because the method must still belong to it.
 */
export function lookupSsfAccounts(
  connectionString: string,
  context: WaitUntil,
  session?: IdentityStoreSession
) {
  const run: IdentityStoreRun =
    session === undefined
      ? work => withIdentityStore(connectionString, context, work)
      : session.access;
  return (transmitter: SsfTransmitter, lookup: SubjectLookup): Promise<string[]> =>
    run(store =>
      store.drizzle(async db => {
        const m = signInMethods;
        const provider = eq(m.provider, transmitter.provider);
        const connection =
          transmitter.workosConnectionId === undefined
            ? undefined
            : eq(m.workosConnectionId, transmitter.workosConnectionId);
        if (lookup.kind === 'provider_subject') {
          const rows = await db
            .selectDistinct({ id: m.accountId })
            .from(m)
            .where(and(provider, connection, eq(m.providerSubject, lookup.value)))
            .limit(MAX_ACCOUNTS_PER_SUBJECT);
          return rows.map(row => row.id);
        }
        // uts.email enforces VALUE = lower(VALUE), so an equality predicate on the stored column
        // uses the btree indexes instead of wrapping it in lower().
        const address = lookup.value.toLowerCase();
        if (transmitter.workosConnectionId === undefined) {
          const rows = await db
            .selectDistinct({ id: m.accountId })
            .from(m)
            .where(and(provider, isNotNull(m.verifiedEmail), eq(m.verifiedEmail, address)))
            .limit(MAX_ACCOUNTS_PER_SUBJECT);
          return rows.map(row => row.id);
        }
        // coalesce(verified_email, primary_email) spans two tables and cannot use either index, so
        // probe the verified email directly and fall back to primary_email only on methods with no
        // verified email, inside the transmitter's own WorkOS connection.
        const rows = await db
          .selectDistinct({ id: m.accountId })
          .from(m)
          .where(
            and(provider, connection, isNotNull(m.verifiedEmail), eq(m.verifiedEmail, address))
          )
          .union(
            db
              .selectDistinct({ id: m.accountId })
              .from(accounts)
              .innerJoin(m, eq(m.accountId, accounts.id))
              .where(
                and(
                  eq(accounts.primaryEmail, address),
                  provider,
                  connection,
                  isNull(m.verifiedEmail)
                )
              )
          )
          .limit(MAX_ACCOUNTS_PER_SUBJECT);
        return rows.map(row => row.id);
      })
    );
}

/** The receiver over this environment's issuer, key fetch, and identity store. */
export function ssfDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  transmitters: readonly SsfTransmitter[]
): SsfDeps {
  const binding = identityStoreBinding(env);
  let store: SsfDeps['store'] = null;
  if (binding.kind === 'ready') {
    const session = createIdentityStoreSession(binding.connectionString, context, {
      operationDeadlineMillis: SHARED_OPERATION_DEADLINE_MS,
    });
    const subjects = subjectDeps(env, context, config, undefined, session);
    if (subjects !== null) {
      store = {
        accounts: lookupSsfAccounts(binding.connectionString, context, session),
        applyOperations: inputs => subjects.subjects(store => store.applyOperations(inputs)),
        publish: subjects.publish,
        scope: work => session.scope(work),
      };
    }
  }
  return {
    environment: config.environment,
    audience: config.endpoints.issuer,
    transmitters,
    jwks: (issuer, forceRefresh) =>
      fetchIssuerJwks(issuer, { forceRefresh, metadata: 'ssf-configuration' }),
    store,
    refusals,
  };
}
