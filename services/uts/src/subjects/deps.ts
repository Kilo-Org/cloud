import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { feedPublisher } from '../revocation/publish';
import type { ImportContinuity } from './import-continuity';
import type { SubjectDeps } from './operations';
import { identityStoreSubjects } from './store';

/**
 * The subject statements over the identity store's primary config, and the feed publisher. Null
 * until the environment binds its identity store, so every caller answers `unavailable`.
 */
export function subjectDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  importContinuity?: ImportContinuity,
  additionalBulkProviders?: readonly string[]
): SubjectDeps | null {
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return null;
  return {
    environment: config.environment,
    rpId: config.relyingParty.rpId,
    subjects: work =>
      withIdentityStore(binding.connectionString, context, store =>
        work(
          identityStoreSubjects(
            store,
            importContinuity,
            additionalBulkProviders,
            env.UTS_ORGANIZATION_AUTHORITY_HOLD_MODE === 'on'
          )
        )
      ),
    publish: feedPublisher(env, config, context),
  };
}
