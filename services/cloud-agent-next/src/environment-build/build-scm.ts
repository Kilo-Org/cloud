import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { grantScmEntries } from '../sandbox-control/session-credential-members.js';
import { BuildInactiveError, BuilderStateInvalidError } from './builder-errors.js';
import { issueBuildScmGrant, type BuildScmGrant } from './scm-credentials.js';
import type { BuildRow, BuildStore } from './store.js';
import type { Env } from '../types.js';

/** The persisted repository authority of one build: absent until issued, then a grant, then retired. */
export type BuildScmCell = BuildScmGrant | 'retired' | undefined;
type BuildScmIssue = Omit<Parameters<typeof issueBuildScmGrant>[0], 'env' | 'now'>;

/**
 * One build's repository authority on its provider. The provider supplies the alias scope, the
 * outbound identity and its own liveness checks; issuance, delivery and retirement are shared.
 */
export type BuildScmTarget = {
  issue: BuildScmIssue;
  /** Throws {@link BuildInactiveError} once the build cannot hold authority. Runs in transactions. */
  assertActive(): void;
  /** Throws {@link BuilderStateInvalidError} for a malformed cell or another build's grant. */
  read(): BuildScmCell;
  /** Replaces the cell and keeps the provider's other state. */
  write(value: BuildScmGrant | 'retired'): void;
};

/** The pinned build row is still the live `preparing` build of a present environment. */
export function assertBuildActive(
  deps: { store: Pick<BuildStore, 'build' | 'environment'>; now(): number },
  initial: BuildRow,
  environmentId: string
): void {
  const current = deps.store.build(initial.id);
  const environment = deps.store.environment();
  if (
    !current ||
    current.state !== 'preparing' ||
    current.allocation_id === null ||
    current.allocation_id !== initial.allocation_id ||
    current.actor_user_id !== initial.actor_user_id ||
    current.input !== initial.input ||
    current.deadline_at !== initial.deadline_at ||
    current.deadline_at <= deps.now() ||
    !environment ||
    environment.environmentId !== environmentId ||
    environment.deletedAt != null
  )
    throw new BuildInactiveError();
}

/** The stored grant names this build's provider, allocation, actor, owner and outbound identity. */
export function grantMatchesIssue(grant: BuildScmGrant, issue: BuildScmIssue): boolean {
  const { owner } = issue;
  return (
    grant.provider === issue.provider &&
    grant.environmentId === owner.environmentId &&
    grant.buildId === owner.buildId &&
    grant.allocationId === owner.allocationId &&
    grant.sandboxId === owner.sandboxId &&
    grant.userId === owner.userId &&
    grant.orgId === owner.orgId &&
    grant.outboundContainerId === issue.outboundContainerId
  );
}

function aliasSources(grant: BuildScmGrant): EnvironmentBuildGit[] {
  return grantScmEntries(grant).map(entry => {
    if (entry.repository.type === 'git' || !entry.scm.alias) throw new BuilderStateInvalidError();
    return { url: entry.scm.gitUrl, token: entry.scm.alias, platform: entry.repository.type };
  });
}

/** Serializes credential admissions of one Durable Object, within a bound on waiting work. */
export function createAdmissionQueue() {
  let tail = Promise.resolve();
  let queued = 0;
  return async function serial<T>(operation: () => Promise<T>): Promise<T> {
    if (queued >= 16) throw new Error('Build admission queue is full');
    queued++;
    const queuedAt = Date.now();
    const result = tail.then(() => {
      if (Date.now() - queuedAt > 15_000) throw new Error('Build admission queue expired');
      return operation();
    });
    tail = result.then(
      () => undefined,
      () => undefined
    );
    try {
      return await result;
    } finally {
      queued--;
    }
  };
}

/** Issuance, delivery and retirement of build repository aliases, the same on every provider. */
export function createBuildScm(deps: {
  env: Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>;
  transaction<T>(write: () => T): T;
  now(): number;
}) {
  return {
    /**
     * Repository sources with aliases, never provider tokens. The grant is issued once and persisted
     * before any alias leaves the Durable Object; a repeated call returns the same aliases.
     */
    async input(activate: () => Promise<BuildScmTarget>): Promise<EnvironmentBuildGit[]> {
      const target = await activate();
      let cell = target.read();
      if (cell === undefined) {
        const issued = await issueBuildScmGrant({
          env: deps.env,
          ...target.issue,
          now: deps.now(),
        });
        await activate();
        cell = deps.transaction(() => {
          target.assertActive();
          const current = target.read();
          if (current !== undefined) return current;
          target.write(issued);
          return issued;
        });
      }
      if (cell === 'retired') throw new BuildInactiveError();
      const sources = aliasSources(cell);
      target.assertActive();
      return sources;
    },
    /** Stores a renewed grant unless the build retired it or left `preparing` meanwhile. */
    persist(target: BuildScmTarget, grant: BuildScmGrant): void {
      deps.transaction(() => {
        target.assertActive();
        if (target.read() === 'retired') throw new BuildInactiveError();
        target.write(grant);
      });
    },
    /** The runner removed repository credentials. Idempotent; no alias of the build resolves again. */
    retire(target: BuildScmTarget): void {
      deps.transaction(() => {
        target.assertActive();
        target.read();
        target.write('retired');
      });
    },
    /** Whether an alias of the active build can still resolve. */
    state(target: BuildScmTarget): 'absent' | 'live' | 'retired' {
      target.assertActive();
      const cell = target.read();
      return cell === undefined ? 'absent' : cell === 'retired' ? 'retired' : 'live';
    },
  };
}
export type BuildScm = ReturnType<typeof createBuildScm>;
