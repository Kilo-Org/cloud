import {
  type IdentityStore,
  type IdentityStoreSession,
  type WaitUntil,
  withIdentityStore,
} from '../db/client';
import type { Env, UtsConfig } from '../env';
import { identityStoreBinding } from '../grants/binding';
import { feedPublisher } from '../revocation/publish';
import type { SsoAuthority } from '../sso-authority/ports';
import { brokerProofFromEnv } from '@kilocode/sts-contracts';
import { stsSsoAuthority } from '../sso-authority/sts';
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
  ssoAuthority?: SsoAuthority,
  session?: IdentityStoreSession
): SubjectDeps | null {
  const binding = identityStoreBinding(env);
  if (binding.kind === 'unprovisioned') return null;
  return connectSubjectDeps(
    env,
    context,
    config,
    binding.connectionString,
    undefined,
    undefined,
    ssoAuthority,
    session
  );
}

export function accountImportDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  continuity: ImportContinuity | undefined,
  additionalBulkProviders?: readonly string[],
  ssoAuthority?: SsoAuthority
): SubjectDeps | null {
  const binding = env.IDENTITY_STORE_IMPORT;
  if (!binding) return null;
  return connectSubjectDeps(
    env,
    context,
    config,
    binding.connectionString,
    continuity,
    additionalBulkProviders,
    ssoAuthority
  );
}

/**
 * The SSO authority the subject statements ask: the caller's port when it passes one, otherwise
 * this environment's STS scope. Only the development entry passes one (`src/dev.ts`).
 */
export function subjectSsoAuthority(
  env: Env,
  config: UtsConfig,
  context: WaitUntil,
  ssoAuthority?: SsoAuthority
): SsoAuthority {
  return (
    ssoAuthority ??
    stsSsoAuthority(env.STS, config, context, () =>
      brokerProofFromEnv(env, 'uts', config.environment)
    )
  );
}

function connectSubjectDeps(
  env: Env,
  context: WaitUntil,
  config: UtsConfig,
  connectionString: string,
  importContinuity?: ImportContinuity,
  additionalBulkProviders?: readonly string[],
  ssoAuthority?: SsoAuthority,
  session?: IdentityStoreSession
): SubjectDeps {
  const run = session === undefined ? undefined : session.access;
  return {
    environment: config.environment,
    rpId: config.relyingParty.rpId,
    subjects: work => {
      const subjectsOf = (store: IdentityStore) =>
        identityStoreSubjects(store, importContinuity, additionalBulkProviders, true, {
          sso: subjectSsoAuthority(env, config, context, ssoAuthority),
        });
      return run === undefined
        ? withIdentityStore(connectionString, context, store => work(subjectsOf(store)))
        : run(store => work(subjectsOf(store)));
    },
    publish: feedPublisher(env, config, context),
  };
}
