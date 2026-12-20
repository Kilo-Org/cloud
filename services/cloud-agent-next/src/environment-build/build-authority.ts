import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { environmentBuildActorAllowed, type EnvironmentActorAccess } from './access.js';
import { BuilderRetryableError, type BuilderRefusal } from './builder-errors.js';
import { sameEnvironmentScope, type EnvironmentScopeLike } from './reference.js';
import type { BuildTrigger } from './sqlite-schema.js';

const AUTHORITY_CHECK_TIMEOUT_MS = 15_000;

export type BuildAuthority = { ok: true } | { ok: false; reason: BuilderRefusal };

export type BuildAuthoritySubject = {
  buildId: string;
  allocationId: string;
  environmentId: string;
  owner: EnvironmentReference['owner'];
  actorUserId: string;
  trigger: BuildTrigger;
  revision: number;
  deadlineAt: number;
  reference: EnvironmentScopeLike;
};

export type BuildAuthorityDeps = {
  reference(environmentId: string): Promise<EnvironmentReference | null>;
  actorAccess(
    owner: EnvironmentReference['owner'],
    userId: string
  ): Promise<EnvironmentActorAccess>;
};

export type BuildAuthorityCheck = (
  subject: BuildAuthoritySubject,
  options?: { fresh?: boolean }
) => Promise<BuildAuthority>;

export type BuildAuthorityChecker = BuildAuthorityCheck & {
  check: BuildAuthorityCheck;
  authority: BuildAuthorityCheck;
  checkAuthority: BuildAuthorityCheck;
};

/**
 * Current PostgreSQL build authority: live environment reference (deletion, revision and scope)
 * and actor access for the build trigger. Concurrent checks of the same build state coalesce;
 * `fresh` bypasses an in-flight check for serialized or post-I/O revalidation.
 */
export function createBuildAuthorityChecker(deps: BuildAuthorityDeps): BuildAuthorityChecker {
  const checks = new Map<string, Promise<BuildAuthority>>();
  function authorityKey(subject: BuildAuthoritySubject): string {
    return JSON.stringify([
      subject.buildId,
      subject.allocationId,
      subject.revision,
      subject.deadlineAt,
    ]);
  }
  function withTimeout(
    promise: Promise<BuildAuthority>,
    key: string,
    entry: Promise<BuildAuthority>
  ): Promise<BuildAuthority> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (checks.get(key) === entry) checks.delete(key);
        reject(new BuilderRetryableError('Build authority verification timed out'));
      }, AUTHORITY_CHECK_TIMEOUT_MS);
      promise.then(
        value => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          resolve(value);
        },
        error => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(error);
        }
      );
    });
  }
  const check = ((subject, options = {}) => {
    const key = authorityKey(subject);
    if (!options.fresh) {
      const existing = checks.get(key);
      if (existing) return withTimeout(existing, key, existing);
    }
    const started = Promise.resolve().then(async (): Promise<BuildAuthority> => {
      try {
        // Start both queries together, but let a decisive reference refusal answer without
        // waiting for actor access. Observe its rejection so an early return cannot leak it.
        const referencePromise = deps.reference(subject.environmentId);
        const accessPromise = deps.actorAccess(subject.owner, subject.actorUserId);
        void accessPromise.catch(() => undefined);
        const reference = await referencePromise;
        if (!reference) return { ok: false, reason: 'environment_deleted' };
        if (
          reference.configurationRevision !== subject.revision ||
          !sameEnvironmentScope(reference, subject.reference)
        )
          return { ok: false, reason: 'configuration_changed' };
        const access = await accessPromise;
        if (!environmentBuildActorAllowed(access, subject.trigger))
          return { ok: false, reason: 'actor_unauthorized' };
        return { ok: true };
      } catch (error) {
        if (error instanceof BuilderRetryableError) throw error;
        throw new BuilderRetryableError('Build authority verification failed', { cause: error });
      } finally {
        if (checks.get(key) === started) checks.delete(key);
      }
    });
    checks.set(key, started);
    return withTimeout(started, key, started);
  }) as BuildAuthorityChecker;
  check.check = check;
  check.authority = check;
  check.checkAuthority = check;
  return check;
}

export type BuildAuthoritySource = {
  authority?: BuildAuthorityChecker | BuildAuthorityCheck;
  checkAuthority?: BuildAuthorityCheck;
  reference?(environmentId: string): Promise<EnvironmentReference | null>;
  actorAccess?(
    owner: EnvironmentReference['owner'],
    userId: string
  ): Promise<EnvironmentActorAccess>;
};

/** Accept a shared checker, a bare check function, or the PostgreSQL query deps. */
export function resolveBuildAuthorityChecker(source: BuildAuthoritySource): BuildAuthorityCheck {
  if (source.checkAuthority) return source.checkAuthority;
  const authority = source.authority as unknown;
  if (typeof authority === 'function') return authority as BuildAuthorityCheck;
  if (authority && typeof (authority as { check?: unknown }).check === 'function')
    return (authority as BuildAuthorityChecker).check;
  if (authority && typeof (authority as { authority?: unknown }).authority === 'function')
    return (authority as BuildAuthorityChecker).authority;
  if (authority && typeof (authority as { checkAuthority?: unknown }).checkAuthority === 'function')
    return (authority as BuildAuthorityChecker).checkAuthority;
  if (source.reference && source.actorAccess)
    return createBuildAuthorityChecker({
      reference: source.reference,
      actorAccess: source.actorAccess,
    });
  throw new Error('Live build authority checking is required');
}
