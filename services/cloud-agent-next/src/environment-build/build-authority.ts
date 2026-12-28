import type { EnvironmentReference } from '@kilocode/cloud-agent-profile';
import { environmentBuildActorAllowed, type EnvironmentActorAccess } from './access.js';
import { BuilderRetryableError, type BuilderRefusal } from './builder-errors.js';
import {
  ContainerAccountBlockedError,
  ContainerCapacityUnavailableError,
} from '../container-concurrency.js';
import { sameEnvironmentScope, type EnvironmentScope } from './reference.js';
import type { BuildTrigger } from './sqlite-schema.js';

const AUTHORITY_CHECK_TIMEOUT_MS = 15_000;

export type BuildAuthority = { ok: true } | { ok: false; reason: BuilderRefusal };

export type BuildAuthoritySubject = {
  buildId: string;
  allocationId: string;
  revision: number;
  deadlineAt: number;
  trigger: BuildTrigger;
  actorUserId: string;
  environmentId: string;
  owner: EnvironmentReference['owner'];
  reference: EnvironmentScope;
};

export type BuildAuthorityDeps = {
  reference(environmentId: string): Promise<EnvironmentReference | null>;
  actorAccess(
    owner: EnvironmentReference['owner'],
    userId: string
  ): Promise<EnvironmentActorAccess>;
};

export type CheckBuildAuthority = (
  subject: BuildAuthoritySubject,
  options?: { fresh?: boolean }
) => Promise<BuildAuthority>;

/**
 * Live PostgreSQL build authority: the environment reference still exists with the build's
 * configuration revision and scope, and its actor may still trigger the build. Concurrent
 * callers of one build state coalesce their lookup; `fresh` bypasses an in-flight lookup so a
 * serialized revalidation cannot reuse one that started before the caller entered its section.
 */
export function createBuildAuthority(deps: BuildAuthorityDeps) {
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
  function authority(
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
        let access: EnvironmentActorAccess;
        try {
          access = await accessPromise;
        } catch (error) {
          if (error instanceof ContainerAccountBlockedError)
            return { ok: false, reason: 'account_blocked' };
          if (error instanceof ContainerCapacityUnavailableError)
            throw new BuilderRetryableError('Container account admission is unavailable', {
              cause: error,
            });
          throw error;
        }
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
  return { authority };
}
export type BuildAuthorityChecker = ReturnType<typeof createBuildAuthority>;
