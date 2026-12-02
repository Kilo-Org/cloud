import type { WebAuthorityHeartbeatRequest } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { subjectDeps } from './deps';
import { enrollmentCohort } from './enrollment-checkpoint';
import type { ImportContinuity } from './import-continuity';
import type { SubjectDeps } from './operations';
import { identityStoreSubjects } from './store';

export const BULK_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
export const BULK_READINESS_PATH = '/internal/authority/readiness/check';
export const BulkReadinessRequestSchema = z.strictObject({});

const ReadyRow = z.object({ ready: z.boolean() });
const RenewalRow = z.object({
  ready: z.boolean(),
  generation: z.bigint(),
});
const StateRow = z.object({
  fresh: z.boolean(),
  generation: z.bigint(),
});
const AdditionalProvider = z.enum([
  'apple',
  'openai',
  'anaconda',
  'anthropic',
  'linkedin',
  'workos',
]);
const ProviderList = z.array(AdditionalProvider).max(6);

export type BulkImportDeps = {
  subjects: SubjectDeps;
  ready: () => Promise<boolean | null>;
  renew: (heartbeat: WebAuthorityHeartbeatRequest) => Promise<'accepted' | 'refused' | null>;
  withBatch: <Result>(
    signal: AbortSignal,
    work: (connectedSubjects: SubjectDeps) => Promise<Result>
  ) => Promise<Result | null>;
};

export function bulkReadinessDeps(
  env: Env,
  config: UtsConfig,
  context: WaitUntil,
  importContinuity?: ImportContinuity
): BulkImportDeps | null {
  if (
    (env.UTS_ACCOUNT_IMPORT_BULK_RECEIVER !== 'on' &&
      env.UTS_ORGANIZATION_AUTHORITY_HOLD_MODE !== 'on') ||
    env.UTS_AUTHORITY_SYNC_MODE !== 'on' ||
    env.UTS_CREDENTIAL_REMOVAL_SYNC_MODE !== 'on' ||
    env.UTS_AUTHORITY_HOLD_MODE !== 'on' ||
    env.UTS_WEB_AUTHORITY_CALLERS !== 'on' ||
    !config.guidedMigration?.webOrigin
  ) {
    return null;
  }
  const raw = env.UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS?.trim();
  const providers = ProviderList.safeParse(raw ? raw.split(',').map(item => item.trim()) : []);
  if (!providers.success) return null;
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return null;
  const subjects = subjectDeps(env, context, config, importContinuity, providers.data);
  if (subjects === null) return null;
  const qualifiedSubjects = {
    ...subjects,
    importEnrollmentCohort: enrollmentCohort(env) ?? undefined,
  };
  return {
    subjects: qualifiedSubjects,
    async ready() {
      try {
        const row = await withIdentityStore(binding.connectionString, context, store =>
          store.maybeOne(
            {
              text: 'SELECT uts.bulk_import_ready($1, false) AS ready',
              values: [config.environment],
            },
            ReadyRow
          )
        );
        return row?.ready === true;
      } catch {
        return null;
      }
    },
    withBatch(signal, work) {
      if (env.UTS_ORGANIZATION_AUTHORITY_HOLD_MODE !== 'on') return Promise.resolve(null);
      return withIdentityStore(
        binding.connectionString,
        context,
        async store => {
          // A heartbeat cannot qualify a database missing an import safety fence.
          const row = await store.maybeOne(
            {
              text: `SELECT CASE WHEN to_regclass('uts.pending_mailbox_moves') IS NOT NULL
                                     AND to_regclass('uts.unconfirmed_mailbox_receipts') IS NOT NULL
                                     AND to_regclass('uts.web_organization_authority_holds') IS NOT NULL
                                     AND to_regclass('uts.web_organization_authority_domains') IS NOT NULL
                                     AND to_regclass('uts.web_authority_import_admissions') IS NOT NULL
                                THEN uts.bulk_import_ready($1, false) ELSE false END AS ready`,
              values: [config.environment],
            },
            ReadyRow
          );
          if (row?.ready !== true) return null;
          const connected = identityStoreSubjects(store, importContinuity, providers.data);
          return work({ ...qualifiedSubjects, subjects: fn => fn(connected) });
        },
        { connectionTimeoutMillis: 1_000, signal }
      );
    },
    async renew(heartbeat) {
      try {
        const renewal = await withIdentityStore(binding.connectionString, context, store =>
          store.maybeOne(
            {
              text: 'SELECT ready, generation FROM uts.renew_web_authority_readiness($1,$2,$3)',
              values: [config.environment, heartbeat.accept_by, heartbeat.generation],
            },
            RenewalRow
          )
        );
        if (renewal?.ready !== true) return 'refused';
        // Judge the answer by the committed row on the primary, not by this
        // process's clock: the renewal may have committed after its cutoff.
        const committed = await withIdentityStore(binding.connectionString, context, store =>
          store.maybeOne(
            {
              text: 'SELECT fresh, generation FROM uts.web_authority_readiness_state($1,$2)',
              values: [config.environment, heartbeat.generation],
            },
            StateRow
          )
        );
        return committed?.fresh === true &&
          String(committed.generation) === String(heartbeat.generation)
          ? 'accepted'
          : 'refused';
      } catch {
        return null;
      }
    },
  };
}
