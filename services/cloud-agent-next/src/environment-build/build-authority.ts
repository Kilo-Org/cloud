import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { environmentBuildActorAllowed, type EnvironmentActorAccess } from './access.js';
import { BuilderRetryableError, type BuilderRefusal } from './builder-errors.js';
import { sameEnvironmentScope, type EnvironmentScope } from './reference.js';
import type { BuildTrigger } from './sqlite-schema.js';

const AUTHORITY_CHECK_TIMEOUT_MS = 15_000;

export type BuildAuthority = { ok: true } | { ok: false; reason: BuilderRefusal };

export type BuildAuthoritySubject = {
  buildId: string;
  allocationId: string;
  actorUserId: string;
  trigger: BuildTrigger;
  environmentId: string;
  owner: EnvironmentReference['owner'];
  revision: number;
  deadlineAt: number;
  /** The build's pinned environment scope, compared with the live PostgreSQL reference. */
  reference: EnvironmentScope;
};

export type BuildAuthorityDeps = {
  reference(environmentId: string): Promise<EnvironmentReference | null>;
  actorAccess(
    owner: EnvironmentReference['owner'],
    userId: string
  ): Promise<EnvironmentActorAccess>;
};

/**
 * Live PostgreSQL authority for one build: the environment still exists at the pinned
 * configuration scope and revision, and its actor may still drive a build with its trigger.
 * Concurrent checks of one build state coalesce; `fresh` bypasses an in-flight lookup.
 */
export function createBuildAuthorityChecker(deps: BuildAuthorityDeps) {
  const authorityChecks = new Map<string, Promise<BuildAuthority>>();
  function authorityKey(subject: BuildAuthoritySubject): string {
    return JSON.stringify([
      subject.buildId,
      subject.allocationId,
      subject.revision,
      subject.deadlineAt,
    ]);
  }
  function authorityWithTimeout(
    promise: Promise<BuildAuthority>,
    key: string,
    entry: Promise<BuildAuthority>
  ): Promise<BuildAuthority> {
    return new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        if (authorityChecks.get(key) === entry) authorityChecks.delete(key);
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
  function check(
    subject: BuildAuthoritySubject,
    options: { fresh?: boolean } = {}
  ): Promise<BuildAuthority> {
    const key = authorityKey(subject);
    if (!options.fresh) {
      const existing = authorityChecks.get(key);
      if (existing) return authorityWithTimeout(existing, key, existing);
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
      } finally {
        if (authorityChecks.get(key) === started) authorityChecks.delete(key);
      }
    });
    authorityChecks.set(key, started);
    return authorityWithTimeout(started, key, started);
  }
  return { check };
}
export type BuildAuthorityChecker = ReturnType<typeof createBuildAuthorityChecker>;
