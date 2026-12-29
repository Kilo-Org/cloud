import {
  UTS_ADDITIONAL_IMPORT_PROVIDERS,
  UtsAdditionalImportProviderSchema,
  type WebAuthorityHeartbeatRequest,
} from '@kilocode/uts-contracts';
import { z } from 'zod';
import { errorFields } from '../audit/maintenance';
import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import type { SsoAuthority } from '../sso-authority/ports';
import { accountImportDeps } from './deps';
import type { ImportContinuity } from './import-continuity';
import type { SubjectDeps } from './operations';
import { freshReadiness, renewReadiness } from './readiness-store';

const ProviderList = z
  .array(UtsAdditionalImportProviderSchema)
  .max(UTS_ADDITIONAL_IMPORT_PROVIDERS.length);

function logReadinessFailure(operation: 'ready' | 'renew', error: unknown): void {
  console.error(
    JSON.stringify({
      event: 'uts.bulk_readiness.failed',
      operation,
      ...errorFields(error),
    })
  );
}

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
      } catch (error) {
        logReadinessFailure('ready', error);
        return false;
      }
    },
    async renew(heartbeat) {
      try {
        return await withIdentityStore(binding.connectionString, context, async store => {
          const renewed = await renewReadiness(store, config.environment, heartbeat);
          if (!renewed) return 'refused';
          // Judge the answer by the committed row on the primary, not by this
          // process's clock: the renewal may have committed after its cutoff.
          const committed = await store.drizzle(
            async db =>
              (await freshReadiness(db, config.environment, heartbeat.generation)).length !== 0
          );
          return committed ? 'accepted' : 'refused';
        });
      } catch (error) {
        logReadinessFailure('renew', error);
        return null;
      }
    },
  };
}
