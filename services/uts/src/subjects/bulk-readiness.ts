import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { subjectDeps } from './deps';
import type { ImportContinuity } from './import-continuity';
import type { SubjectDeps } from './operations';
import { identityStoreSubjects } from './store';

export const BULK_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
export const BULK_READINESS_PATH = '/internal/authority/readiness/check';
export const BulkReadinessRequestSchema = z.strictObject({});

const ReadyRow = z.object({ ready: z.boolean() });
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
  ready: (heartbeat: boolean) => Promise<boolean>;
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
  return {
    subjects,
    async ready(heartbeat) {
      try {
        const row = await withIdentityStore(binding.connectionString, context, store =>
          store.maybeOne(
            {
              text: 'SELECT uts.bulk_import_ready($1, $2) AS ready',
              values: [config.environment, heartbeat],
            },
            ReadyRow
          )
        );
        return row?.ready === true;
      } catch {
        return false;
      }
    },
    withBatch(signal, work) {
      if (env.UTS_ORGANIZATION_AUTHORITY_HOLD_MODE !== 'on') return Promise.resolve(null);
      return withIdentityStore(
        binding.connectionString,
        context,
        async store => {
          // A fresh heartbeat alone cannot qualify a database missing the mailbox migrations.
          const row = await store.maybeOne(
            {
              text: `SELECT CASE WHEN to_regclass('uts.pending_mailbox_moves') IS NOT NULL
                                     AND to_regclass('uts.unconfirmed_mailbox_receipts') IS NOT NULL
                                     AND to_regclass('uts.web_organization_authority_holds') IS NOT NULL
                                     AND to_regclass('uts.web_organization_authority_domains') IS NOT NULL
                                THEN uts.bulk_import_ready($1, false) ELSE false END AS ready`,
              values: [config.environment],
            },
            ReadyRow
          );
          if (row?.ready !== true) return null;
          const connected = identityStoreSubjects(store, importContinuity, providers.data);
          return work({ ...subjects, subjects: fn => fn(connected) });
        },
        { connectionTimeoutMillis: 1_000, signal }
      );
    },
  };
}
