import type { WebAuthorityHeartbeatRequest } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { subjectDeps } from './deps';
import type { ImportContinuity } from './import-continuity';
import type { SubjectDeps } from './operations';
import { freshReadiness } from './readiness-store';

export const BULK_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
export const BULK_READINESS_PATH = '/internal/authority/readiness/check';
export const BulkReadinessRequestSchema = z.strictObject({});

const GenerationRow = z.union([z.string(), z.number(), z.bigint()]);
const RenewalRow = z.object({ ready: z.boolean(), generation: GenerationRow });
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
  ready: () => Promise<boolean>;
  renew: (heartbeat: WebAuthorityHeartbeatRequest) => Promise<'accepted' | 'refused' | null>;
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
    async ready() {
      try {
        return await withIdentityStore(binding.connectionString, context, store =>
          store.drizzle(async db => (await freshReadiness(db, config.environment)).length !== 0)
        );
      } catch {
        return false;
      }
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
          store.drizzle(async db =>
            (await freshReadiness(db, config.environment, heartbeat.generation)).length !== 0
          )
        );
        return committed ? 'accepted' : 'refused';
      } catch {
        return null;
      }
    },
  };
}
