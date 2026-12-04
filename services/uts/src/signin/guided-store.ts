import {
  GuidedClaimAnswerSchema,
  UtsGuidedProviderSchema,
  type GuidedClaimAnswer,
  type GuidedResumePrepareRequest,
  type GuidedImportBinding,
  type GuidedSsoAuthority,
  type UtsEnvironment,
  type UtsGuidedProvider,
} from '@kilocode/uts-contracts';
import { and, eq, exists, gt, isNotNull, isNull, sql, type SQL } from 'drizzle-orm';
import { IdentityStoreError, type IdentityStore, type UtsDb } from '../db/client';
import {
  accounts,
  guidedProviderAttempts as attempts,
  guidedResumeGrants as grants,
  guidedSigninContinuations as continuations,
  orgSsoPolicies,
  signInMethods,
  ssoConnections,
  ssoDomains,
} from '../db/schema';

function bytea(bytes: Uint8Array) {
  return Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
}

export function ssoConnection(db: UtsDb, org: SQL, workosOrg: SQL, domain: SQL = sql`NULL::text`) {
  return db
    .select({
      connection: sql<
        string | null
      >`CASE WHEN count(*) = 1 THEN min(${ssoConnections.workosConnectionId}) FILTER (WHERE ${ssoConnections.workosOrganizationId} = ${workosOrg}) END`.as(
        'connection'
      ),
    })
    .from(ssoConnections)
    .innerJoin(orgSsoPolicies, eq(orgSsoPolicies.orgId, ssoConnections.orgId))
    .where(
      and(
        sql`${ssoConnections.orgId} = ${org}`,
        eq(ssoConnections.status, 'active'),
        sql`${orgSsoPolicies.enforcement} IN ('required', 'optional')`,
        exists(
          db
            .select({ domain: ssoDomains.domain })
            .from(ssoDomains)
            .where(
              and(
                eq(ssoDomains.orgId, ssoConnections.orgId),
                eq(ssoDomains.status, 'verified'),
                sql`(${domain} IS NULL OR ${ssoDomains.domain} = ${domain})`
              )
            )
        )
      )
    );
}

export type GuidedCallbackObservation = {
  subject: string;
  issuer: string;
  email: string | null;
  workosOrganizationId: string | null;
  workosConnectionId: string | null;
};

type GuidedLaunch = {
  provider: UtsGuidedProvider;
  registration: string;
  workos_connection_id: string | null;
};

type GuidedSignInStore = {
  begin(
    intentId: string,
    provider: UtsGuidedProvider,
    registration: string,
    launchHash: Uint8Array,
    expiresAt: string,
    authority?: GuidedSsoAuthority,
    flowId?: string,
    importBinding?: GuidedImportBinding
  ): Promise<{ workos_connection_id: string | null } | null>;
  launch(
    launchHash: Uint8Array,
    stateHash: Uint8Array,
    binderHash: Uint8Array,
    flowId?: string,
    flowBinderHash?: Uint8Array
  ): Promise<GuidedLaunch | null>;
  takeCallback(
    provider: UtsGuidedProvider,
    registration: string,
    stateHash: Uint8Array,
    binderHash: Uint8Array
  ): Promise<{ intent_id: string; flow_id: string | null } | null>;
  settle(
    intentId: string,
    observation: GuidedCallbackObservation | null,
    completionHash: Uint8Array
  ): Promise<boolean>;
  claim(intentId: string, completionHash: Uint8Array): Promise<GuidedClaimAnswer>;
  saveContinuation(flowId: string, binderHash: Uint8Array, returnTo: string): Promise<void>;
  prepareResume(
    input: Omit<GuidedResumePrepareRequest, 'resume_token'>,
    resumeHash: Uint8Array
  ): Promise<boolean>;
  takeContinuation(
    flowId: string,
    intentId: string,
    binderHash: Uint8Array,
    resumeHash: Uint8Array
  ): Promise<string | null>;
  /** The live continuation's return path, read only after the Web app prepared its resume. */
  readContinuationReturn(flowId: string): Promise<string | null>;
};

export function identityStoreGuidedSignIn(
  store: IdentityStore,
  environment: UtsEnvironment
): GuidedSignInStore {
  return {
    async begin(
      intentId,
      provider,
      registration,
      launchHash,
      expiresAt,
      authority,
      flowId,
      binding
    ) {
      if (
        binding &&
        (binding.app_user_id.startsWith('uts_') ||
          !/^[\s\S]{1,512}$/u.test(binding.legacy_provider_subject))
      ) {
        throw new IdentityStoreError('permanent', {
          sqlState: '22004',
          constraint: undefined,
          table: undefined,
          systemCode: undefined,
        });
      }
      return await store.transaction(async tx => {
        const appOrg = authority?.app_organization_id ?? null;
        const workosOrg = authority?.workos_organization_id ?? null;
        const flow = flowId ?? null;
        const connection = ssoConnection(tx, sql`${appOrg}::uuid`, sql`${workosOrg}::text`);
        const liveFlow = tx
          .select({ id: continuations.flowId })
          .from(continuations)
          .where(
            and(
              eq(continuations.environment, environment),
              sql`${continuations.flowId} = ${flow}::uuid`,
              gt(continuations.expiresAt, sql`now()`)
            )
          );
        const { rows } = await tx.execute<{ workos_connection_id: string | null }>(sql`
          WITH authority AS MATERIALIZED (${connection})
          INSERT INTO ${attempts} (
            environment, intent_id, provider, registration, launch_hash, expires_at,
            app_organization_id, workos_organization_id, workos_connection_id, flow_id,
            import_account_id, import_web_flow_id, import_legacy_provider_subject
          )
          SELECT ${environment}, ${intentId}, ${provider}, ${registration}, ${bytea(launchHash)},
            ${expiresAt}, ${appOrg}, ${workosOrg}, authority.connection, ${flow},
            ${binding?.app_user_id ?? null}, ${binding?.web_flow_id ?? null},
            ${binding?.legacy_provider_subject ?? null}
          FROM authority
          WHERE ${expiresAt}::timestamptz > now()
            AND ${expiresAt}::timestamptz <= now() + interval '10 minutes'
            AND (${provider} <> 'workos' OR authority.connection IS NOT NULL)
            AND (${flow}::uuid IS NULL OR ${exists(liveFlow)})
          ON CONFLICT (environment, intent_id) DO NOTHING
          RETURNING workos_connection_id
        `);
        return rows[0] ?? null;
      });
    },
    async launch(launchHash, stateHash, binderHash, flowId, flowBinderHash) {
      return await store.transaction(async tx => {
        const flow = flowId ?? null;
        const currentConnection = ssoConnection(
          tx,
          sql`${attempts.appOrganizationId}`,
          sql`${attempts.workosOrganizationId}`
        );
        const continuation = tx
          .select({ id: continuations.flowId })
          .from(continuations)
          .where(
            and(
              eq(continuations.environment, environment),
              sql`${continuations.flowId} = ${flow}::uuid`,
              sql`${continuations.binderHash} = ${flowBinderHash === undefined ? null : bytea(flowBinderHash)}`,
              gt(continuations.expiresAt, sql`now()`)
            )
          );
        const [row] = await tx
          .update(attempts)
          .set({ stateHash: bytea(stateHash), binderHash: bytea(binderHash) })
          .where(
            and(
              eq(attempts.environment, environment),
              eq(attempts.launchHash, bytea(launchHash)),
              isNull(attempts.stateHash),
              gt(attempts.expiresAt, sql`now()`),
              sql`${attempts.flowId} IS NOT DISTINCT FROM ${flow}::uuid`,
              flow === null ? undefined : exists(continuation),
              sql`(${attempts.provider} <> 'workos' OR ${attempts.workosConnectionId} = (${currentConnection}))`
            )
          )
          .returning({
            provider: attempts.provider,
            registration: attempts.registration,
            workos_connection_id: attempts.workosConnectionId,
          });
        return row === undefined
          ? null
          : {
              ...row,
              provider: UtsGuidedProviderSchema.parse(row.provider),
            };
      });
    },
    async takeCallback(provider, registration, stateHash, binderHash) {
      return await store.transaction(async tx => {
        const [row] = await tx
          .update(attempts)
          .set({ callbackStartedAt: sql`now()` })
          .where(
            and(
              eq(attempts.environment, environment),
              eq(attempts.provider, provider),
              eq(attempts.registration, registration),
              eq(attempts.stateHash, bytea(stateHash)),
              eq(attempts.binderHash, bytea(binderHash)),
              isNull(attempts.callbackStartedAt),
              gt(attempts.expiresAt, sql`now()`)
            )
          )
          .returning({ intent_id: attempts.intentId, flow_id: attempts.flowId });
        return row ?? null;
      });
    },
    async settle(intentId, observation, completionHash) {
      if (completionHash.byteLength !== 32) return false;
      return await store.transaction(async tx => {
        const workosOrg = observation?.workosOrganizationId ?? null;
        const connection = observation?.workosConnectionId ?? null;
        const email = observation?.email ?? null;
        const issuer = observation?.issuer ?? null;
        const domain = sql`split_part(${email}::text, '@', 2)`;
        const currentConnection = ssoConnection(
          tx,
          sql`${attempts.appOrganizationId}`,
          sql`${workosOrg}::text`,
          domain
        );
        const accepted = sql`CASE WHEN ${issuer}::text IS NULL THEN NULL
          WHEN ${attempts.provider} <> 'workos' THEN ${observation?.subject ?? null}::text
          WHEN ${attempts.workosOrganizationId} = ${workosOrg}
            AND ${attempts.workosConnectionId} = ${connection}
            AND ${email}::text IS NOT NULL AND ${connection}::text = (${currentConnection})
          THEN ${observation?.subject ?? null}::text END`;
        const { rowCount } = await tx.execute(sql`
          WITH accepted AS MATERIALIZED (
            SELECT ${attempts.intentId} AS intent_id, ${attempts.provider} AS provider, ${accepted} AS subject
            FROM ${attempts}
            WHERE ${attempts.environment} = ${environment} AND ${attempts.intentId} = ${intentId}
          )
          UPDATE ${attempts} SET settled_at = now(), subject = accepted.subject,
            completion_hash = ${bytea(completionHash)},
            issuer = CASE WHEN accepted.subject IS NOT NULL THEN ${issuer}::text END,
            verified_email = CASE WHEN accepted.subject IS NOT NULL AND accepted.provider <> 'workos' THEN ${email}::text END,
            sso_verified_domain = CASE WHEN accepted.subject IS NOT NULL AND accepted.provider = 'workos' THEN ${domain} END
          FROM accepted
          WHERE ${attempts.environment} = ${environment} AND ${attempts.intentId} = accepted.intent_id
            AND ${isNotNull(attempts.callbackStartedAt)} AND ${isNull(attempts.settledAt)}
            AND ${gt(attempts.expiresAt, sql`now()`)}
        `);
        return rowCount === 1;
      });
    },
    async claim(intentId, completionHash) {
      return await store.transaction(async tx => {
        const key = and(eq(attempts.environment, environment), eq(attempts.intentId, intentId));
        const [attempt] = await tx
          .select({
            expired: sql<boolean>`${attempts.expiresAt} <= now()`,
            completionMatches: sql<boolean>`${attempts.completionHash} IS NOT DISTINCT FROM ${bytea(completionHash)}::bytea`,
            settledAt: attempts.settledAt,
            claimedAt: attempts.claimedAt,
            provider: attempts.provider,
            registration: attempts.registration,
            subject: attempts.subject,
            issuer: attempts.issuer,
            email: attempts.verifiedEmail,
            appOrg: attempts.appOrganizationId,
            workosOrg: attempts.workosOrganizationId,
            connection: attempts.workosConnectionId,
            domain: attempts.ssoVerifiedDomain,
          })
          .from(attempts)
          .where(key)
          .for('update');
        if (attempt === undefined || attempt.expired) return { status: 'invalid_receipt' };
        if (attempt.settledAt === null) return { status: 'pending' };
        if (!attempt.completionMatches) return { status: 'invalid_receipt' };
        if (attempt.subject === null) return { status: 'denied' };
        if (attempt.provider === 'workos') {
          const [current] = await ssoConnection(
            tx,
            sql`${attempt.appOrg}::uuid`,
            sql`${attempt.workosOrg}::text`,
            sql`${attempt.domain}::text`
          );
          if (current.connection !== attempt.connection) return { status: 'denied' };
        }
        if (attempt.claimedAt === null) {
          await tx
            .update(attempts)
            .set({ claimedAt: sql`now()` })
            .where(key);
        }
        return GuidedClaimAnswerSchema.parse({
          status: 'verified',
          provider: attempt.provider,
          registration: attempt.registration,
          subject: attempt.subject,
          issuer: attempt.issuer,
          verified_email: attempt.email,
          observed_at: new Date(attempt.settledAt).toISOString(),
          ...(attempt.connection === null ? {} : { workos_connection_id: attempt.connection }),
          ...(attempt.workosOrg === null ? {} : { workos_organization_id: attempt.workosOrg }),
        });
      });
    },
    async saveContinuation(flowId, binderHash, returnTo) {
      await store.transaction(tx =>
        tx.insert(continuations).values({
          environment,
          flowId,
          binderHash: bytea(binderHash),
          returnTo,
          expiresAt: sql`now() + interval '10 minutes'`,
        })
      );
    },
    async prepareResume(input, resumeHash) {
      if (resumeHash.byteLength !== 32) return false;
      return await store.transaction(async tx => {
        const attempt = tx.select({ id: attempts.intentId }).from(attempts);
        const key = and(
          eq(attempts.environment, environment),
          eq(attempts.intentId, input.intent_id)
        );
        const proof =
          input.kind === 'mailbox'
            ? sql`NOT ${exists(attempt.where(key))}`
            : exists(
                attempt
                  .innerJoin(
                    signInMethods,
                    and(
                      eq(signInMethods.provider, attempts.provider),
                      eq(signInMethods.providerSubject, attempts.subject),
                      eq(signInMethods.accountId, accounts.id)
                    )
                  )
                  .where(
                    and(
                      key,
                      eq(attempts.flowId, input.flow_id),
                      isNotNull(attempts.claimedAt),
                      gt(attempts.expiresAt, sql`now()`)
                    )
                  )
              );
        const { rowCount } = await tx.execute(sql`
          INSERT INTO ${grants} (environment, intent_id, flow_id, account_id, resume_hash)
          SELECT ${environment}, ${input.intent_id}, ${continuations.flowId}, ${accounts.id}, ${bytea(resumeHash)}
          FROM ${continuations}
          JOIN ${accounts} ON ${accounts.id} = ${input.app_user_id}
          WHERE ${continuations.environment} = ${environment} AND ${continuations.flowId} = ${input.flow_id}
            AND ${gt(continuations.expiresAt, sql`now()`)}
            AND ${accounts.status} = 'active' AND ${isNotNull(accounts.importedAt)} AND ${proof}
          ON CONFLICT (environment, intent_id) DO UPDATE SET resume_hash = excluded.resume_hash
          WHERE ${grants.flowId} = excluded.flow_id AND ${grants.accountId} = excluded.account_id
            AND ${grants.resumeHash} = excluded.resume_hash
        `);
        return rowCount === 1;
      });
    },
    async takeContinuation(flowId, intentId, binderHash, resumeHash) {
      return await store.transaction(async tx => {
        const {
          rows: [continuation],
        } = await tx.execute<{ return_to: string }>(sql`
          UPDATE ${continuations} SET expires_at = now()
          FROM ${grants}, ${accounts}
          WHERE ${continuations.environment} = ${environment} AND ${continuations.flowId} = ${flowId}
            AND ${continuations.binderHash} = ${bytea(binderHash)} AND ${continuations.expiresAt} > now()
            AND ${grants.environment} = ${environment} AND ${grants.intentId} = ${intentId}
            AND ${grants.flowId} = ${flowId} AND ${grants.resumeHash} = ${bytea(resumeHash)}
            AND ${accounts.id} = ${grants.accountId} AND ${accounts.status} = 'active'
            AND ${accounts.importedAt} IS NOT NULL
          RETURNING ${continuations.returnTo}
        `);
        if (!continuation) return null;
        await tx
          .delete(continuations)
          .where(and(eq(continuations.flowId, flowId), eq(continuations.environment, environment)));
        return continuation.return_to;
      });
    },
    async readContinuationReturn(flowId) {
      return await store.drizzle(async db => {
        const [row] = await db
          .select({ returnTo: continuations.returnTo })
          .from(continuations)
          .where(
            and(
              eq(continuations.environment, environment),
              eq(continuations.flowId, flowId),
              gt(continuations.expiresAt, sql`now()`),
              exists(
                db
                  .select({ id: grants.intentId })
                  .from(grants)
                  .where(
                    and(
                      eq(grants.environment, environment),
                      eq(grants.flowId, continuations.flowId)
                    )
                  )
              )
            )
          );
        return row?.returnTo ?? null;
      });
    },
  };
}

export type GuidedSignInAccess = <T>(work: (store: GuidedSignInStore) => Promise<T>) => Promise<T>;
