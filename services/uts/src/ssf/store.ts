import { and, eq } from 'drizzle-orm';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, signInMethods } from '../db/schema';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { fetchIssuerJwks } from '../oidc-exchange/ssrf-jwks';
import { subjectDeps } from '../subjects/deps';
import type { OperationRow } from '../subjects/store';
import type { SsfProvider, SsfTransmitter } from './config';
import type { SsfDeps, SubjectLookup } from './receiver';

/** At most this many accounts answer one subject; a mailbox names one live account. */
const MAX_ACCOUNTS_PER_SUBJECT = 8;

/**
 * The accounts a transmitter's subject names, always through a sign-in method of the
 * transmitter's own provider: a provider subject through `sign_in_methods_provider_subject_key`,
 * an address through the account's primary email (`accounts_primary_email_idx`).
 */
function accountLookup(connectionString: string, context: WaitUntil) {
  return (provider: SsfProvider, lookup: SubjectLookup): Promise<string[]> =>
    withIdentityStore(connectionString, context, store =>
      store.drizzle(async db => {
        const m = signInMethods;
        const rows =
          lookup.kind === 'provider_subject'
            ? await db
                .select({ id: m.accountId })
                .from(m)
                .where(and(eq(m.provider, provider), eq(m.providerSubject, lookup.value)))
                .limit(1)
            : await db
                .selectDistinct({ id: accounts.id })
                .from(accounts)
                .innerJoin(m, eq(m.accountId, accounts.id))
                .where(and(eq(accounts.primaryEmail, lookup.value), eq(m.provider, provider)))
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
  const subjects = subjectDeps(env, context, config);
  return {
    environment: config.environment,
    audience: config.endpoints.issuer,
    transmitters,
    jwks: (issuer, forceRefresh) =>
      fetchIssuerJwks(issuer, { forceRefresh, metadata: 'ssf-configuration' }),
    store:
      binding.kind === 'unprovisioned' || subjects === null
        ? null
        : {
            accounts: accountLookup(binding.connectionString, context),
            applyOperations: inputs =>
              subjects.subjects(async store => {
                const rows: OperationRow[] = [];
                for (const input of inputs) rows.push(await store.applyOperation(input));
                return rows;
              }),
            publish: subjects.publish,
          },
  };
}
