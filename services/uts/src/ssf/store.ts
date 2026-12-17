import { and, eq, sql } from 'drizzle-orm';
import { type WaitUntil, withIdentityStore } from '../db/client';
import { accounts, signInMethods } from '../db/schema';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { fetchIssuerJwks } from '../oidc-exchange/ssrf-jwks';
import { subjectDeps } from '../subjects/deps';
import type { OperationRow } from '../subjects/store';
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
function accountLookup(connectionString: string, context: WaitUntil) {
  return (transmitter: SsfTransmitter, lookup: SubjectLookup): Promise<string[]> =>
    withIdentityStore(connectionString, context, store =>
      store.drizzle(async db => {
        const m = signInMethods;
        const address =
          transmitter.workosConnectionId === undefined
            ? sql`${m.verifiedEmail}::text`
            : sql`coalesce(${m.verifiedEmail}, ${accounts.primaryEmail})::text`;
        const rows = await db
          .selectDistinct({ id: m.accountId })
          .from(m)
          .innerJoin(accounts, eq(accounts.id, m.accountId))
          .where(
            and(
              eq(m.provider, transmitter.provider),
              transmitter.workosConnectionId === undefined
                ? undefined
                : eq(m.workosConnectionId, transmitter.workosConnectionId),
              lookup.kind === 'provider_subject'
                ? eq(m.providerSubject, lookup.value)
                : sql`lower(${address}) = ${lookup.value}`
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
    refusals,
  };
}
