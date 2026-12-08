import { type WaitUntil, withIdentityStore } from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { feedPublisher } from '../revocation/publish';
import { stsSsoAuthority } from '../sso-authority/sts';
import type { ImportContinuity } from './import-continuity';
import type { SubjectDeps } from './operations';
import { identityStoreSubjects } from './store';

/**
 * The subject statements over the identity store's primary config, and the feed publisher. Null
 * until the environment binds its identity store, so every caller answers `unavailable`.
 */
export function subjectDeps(env: Env, context: WaitUntil, config: UtsConfig): SubjectDeps | null {
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return null;
  return connectSubjectDeps(env, context, config, binding.connectionString);
}

export function accountImportDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  continuity: ImportContinuity | undefined,
  additionalBulkProviders?: readonly string[]
): SubjectDeps | null {
  const binding = env.IDENTITY_STORE_IMPORT;
  if (!binding) return null;
  return connectSubjectDeps(
    env,
    context,
    config,
    binding.connectionString,
    continuity,
    additionalBulkProviders
  );
}

function connectSubjectDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  connectionString: string,
  importContinuity?: ImportContinuity,
  additionalBulkProviders?: readonly string[]
): SubjectDeps {
  return {
    environment: config.environment,
    rpId: config.relyingParty.rpId,
    subjects: work =>
      withIdentityStore(connectionString, context, store =>
        work(
          identityStoreSubjects(store, importContinuity, additionalBulkProviders, true, {
            sso: stsSsoAuthority(env.STS, config, context),
          })
        )
      ),
    publish: feedPublisher(env, config, context),
  };
}
