import type { WebAuthorityHeartbeatRequest } from '@kilocode/uts-contracts';
import { z } from 'zod';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import type { SsoAuthority } from '../sso-authority/ports';
import { accountImportDeps } from './deps';
import type { ImportContinuity } from './import-continuity';
import type { SubjectDeps } from './operations';
import { freshReadiness, renewReadiness } from './readiness-store';

export const BULK_HEARTBEAT_PATH = '/internal/authority/readiness/heartbeat';
export const BULK_READINESS_PATH = '/internal/authority/readiness/check';
export const BulkReadinessRequestSchema = z.strictObject({});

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
  subjects: SubjectDeps | null;
  ready: () => Promise<boolean>;
  renew: (heartbeat: WebAuthorityHeartbeatRequest) => Promise<'accepted' | 'refused' | null>;
};

export function bulkReadinessDeps(
  env: Env,
  config: UtsConfig,
  context: WaitUntil,
  importContinuity?: ImportContinuity,
  ssoAuthority?: SsoAuthority
): BulkImportDeps | null {
  const raw = env.UTS_ACCOUNT_IMPORT_ADDITIONAL_PROVIDERS?.trim();
  const providers = ProviderList.safeParse(raw ? raw.split(',').map(item => item.trim()) : []);
  if (!providers.success) return null;
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return null;
  const subjects = accountImportDeps(
    env,
    context,
    config,
    importContinuity,
    providers.data,
    ssoAuthority
  );
  if (config.accountImportBulkReceiver === true && subjects === null) return null;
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
        const renewed = await withIdentityStore(binding.connectionString, context, store =>
          renewReadiness(store, config.environment, heartbeat)
        );
        if (!renewed) return 'refused';
        // Judge the answer by the committed row on the primary, not by this
        // process's clock: the renewal may have committed after its cutoff.
        const committed = await withIdentityStore(binding.connectionString, context, store =>
          store.drizzle(
            async db =>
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
