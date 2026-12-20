import { AsyncLocalStorage } from 'node:async_hooks';
import type { EnvironmentBuildGit } from '../shared/environment-build-protocol.js';
import { grantScmEntries } from '../sandbox-control/session-credential-members.js';
import { BuildInactiveError, BuilderStateInvalidError } from './builder-errors.js';
import { issueBuildScmGrant, type BuildScmGrant } from './scm-credentials.js';
import type { BuildRow, BuildStore } from './store.js';
import type { Env } from '../types.js';

/**
 * The persisted repository authority of one build: `pending` from admission, then a grant, then
 * retired. Absent only for a Cloudflare build admitted before builders received aliases.
 */
export type BuildScmCell = BuildScmGrant | 'pending' | 'retired' | undefined;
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

/** The given build row is still the live `preparing` build of a present environment. */
export function assertBuildRowActive(
  deps: { store: Pick<BuildStore, 'environment'>; now(): number },
  build: BuildRow,
  environmentId: string
): BuildRow {
  const environment = deps.store.environment();
  if (
    build.state !== 'preparing' ||
    build.allocation_id === null ||
    build.deadline_at <= deps.now() ||
    !environment ||
    environment.environmentId !== environmentId ||
    environment.deletedAt != null
  )
    throw new BuildInactiveError();
  return build;
}

/** The pinned build row is still the live `preparing` build of a present environment. */
export function assertBuildActive(
  deps: { store: Pick<BuildStore, 'build' | 'environment'>; now(): number },
  initial: BuildRow,
  environmentId: string
): BuildRow {
  const current = deps.store.build(initial.id);
  if (
    !current ||
    current.allocation_id !== initial.allocation_id ||
    current.actor_user_id !== initial.actor_user_id ||
    current.input !== initial.input ||
    current.deadline_at !== initial.deadline_at
  )
    throw new BuildInactiveError();
  return assertBuildRowActive(deps, current, environmentId);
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

const ADMISSION_QUEUE_DEPTH = 16;
const ADMISSION_WAIT_MS = 15_000;
const ADMISSION_RUN_MS = 15_000;

/**
 * Serializes credential admissions of one Durable Object. A request that waits or runs too long
 * fails on its own and frees the queue; its late result must pass {@link assertTurn} to be stored.
 */
export function createAdmissionQueue() {
  const turns = new AsyncLocalStorage<{ expired: boolean }>();
  let tail: Promise<void> = Promise.resolve();
  let queued = 0;
  function serial<T>(operation: () => Promise<T>): Promise<T> {
    if (queued >= ADMISSION_QUEUE_DEPTH)
      return Promise.reject(new Error('Build admission queue is full'));
    queued++;
    const turn = { expired: false };
    const result = new Promise<T>((resolve, reject) => {
      const waiting = setTimeout(() => {
        turn.expired = true;
        reject(new Error('Build admission queue expired'));
      }, ADMISSION_WAIT_MS);
      tail = tail.then(async () => {
        clearTimeout(waiting);
        if (turn.expired) return;
        let running: ReturnType<typeof setTimeout> | undefined;
        const timedOut = new Promise<never>((_, fail) => {
          running = setTimeout(() => {
            turn.expired = true;
            fail(new Error('Build admission timed out'));
          }, ADMISSION_RUN_MS);
        });
        try {
          resolve(await Promise.race([turns.run(turn, operation), timedOut]));
        } catch (error) {
          reject(error);
        } finally {
          clearTimeout(running);
        }
      });
    });
    return result.finally(() => {
      queued--;
    });
  }
  /** Throws unless the caller runs in a queued admission whose turn has not expired. */
  function assertTurn(): void {
    if (turns.getStore()?.expired !== false) throw new Error('Build admission expired');
  }
  /**
   * True only inside a queued admission whose turn expired. Its caller already received an error,
   * so its late result must change nothing. Work outside the queue is never expired.
   */
  function expired(): boolean {
    return turns.getStore()?.expired === true;
  }
  return { serial, assertTurn, expired };
}

/** Issuance, delivery and retirement of build repository aliases, the same on every provider. */
export function createBuildScm(deps: {
  env: Partial<Pick<Env, 'GIT_TOKEN_SERVICE'>>;
  transaction<T>(write: () => T): T;
  now(): number;
}) {
  const queue = createAdmissionQueue();
  const issuing = new Map<string, Promise<BuildScmGrant | 'retired'>>();
  /**
   * Issues the build's grant, rechecks the build and stores the grant, once per build allocation.
   * An overlapping input request joins the running operation until the grant is stored.
   */
  function issueAndStore(
    target: BuildScmTarget,
    activate: () => Promise<BuildScmTarget>
  ): Promise<BuildScmGrant | 'retired'> {
    const key = `${target.issue.owner.buildId}:${target.issue.owner.allocationId}`;
    const running = issuing.get(key);
    if (running) return running;
    const started = (async () => {
      const issued = await issueBuildScmGrant({
        env: deps.env,
        ...target.issue,
        now: deps.now(),
        assertActive: () => target.assertActive(),
      });
      await activate();
      return deps.transaction(() => {
        target.assertActive();
        const current = target.read();
        if (current !== undefined && current !== 'pending') return current;
        target.write(issued);
        return issued;
      });
    })();
    issuing.set(key, started);
    const drop = () => {
      issuing.delete(key);
    };
    started.then(drop, drop);
    return started;
  }
  return {
    /** Serializes the admissions of this Durable Object's builds. */
    serial: queue.serial,
    /** True only inside an admission that outlived its turn; it must not change the build. */
    admissionExpired: queue.expired,
    /**
     * Repository sources with aliases, never provider tokens. The grant is issued once and persisted
     * before any alias leaves the Durable Object; a repeated call returns the same aliases.
     */
    async input(activate: () => Promise<BuildScmTarget>): Promise<EnvironmentBuildGit[]> {
      const target = await activate();
      let cell = target.read();
      if (cell === undefined || cell === 'pending') cell = await issueAndStore(target, activate);
      if (cell === 'retired') throw new BuildInactiveError();
      const sources = aliasSources(cell);
      target.assertActive();
      return sources;
    },
    /**
     * Stores a renewed grant from a current admission, unless the build retired it or left
     * `preparing` meanwhile.
     */
    persist(target: BuildScmTarget, grant: BuildScmGrant): void {
      queue.assertTurn();
      deps.transaction(() => {
        target.assertActive();
        const current = target.read();
        if (current === 'retired') throw new BuildInactiveError();
        if (
          current !== undefined &&
          current !== 'pending' &&
          JSON.stringify(current) === JSON.stringify(grant)
        )
          return;
        target.write(grant);
      });
    },
    /**
     * The runner removed repository credentials. Idempotent; no alias of the build resolves again.
     * A build retires only a grant it was issued: a runner that never asked for input cannot.
     */
    retire(target: BuildScmTarget): void {
      deps.transaction(() => {
        target.assertActive();
        const cell = target.read();
        if (cell === undefined || cell === 'pending') throw new BuildInactiveError();
        target.write('retired');
      });
    },
    /** Whether an alias of the active build was issued and can still resolve. */
    state(target: BuildScmTarget): 'absent' | 'pending' | 'live' | 'retired' {
      target.assertActive();
      const cell = target.read();
      if (cell === undefined) return 'absent';
      if (cell === 'pending' || cell === 'retired') return cell;
      return 'live';
    },
  };
}
export type BuildScm = ReturnType<typeof createBuildScm>;
