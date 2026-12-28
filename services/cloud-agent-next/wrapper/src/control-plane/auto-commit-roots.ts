import type { IngestEvent } from '../../../src/shared/protocol.js';
import { runAutoCommit, type AutoCommitOptions, type AutoCommitResult } from '../auto-commit.js';
import { isEnvironmentRoot, type RouteRoot } from './workspace-roots.js';

type RootAutoCommitOptions = Omit<
  AutoCommitOptions,
  'workspacePath' | 'upstreamBranch' | 'remoteUrl'
>;

export type RootAutoCommitOutcome = {
  root: RouteRoot;
  result?: AutoCommitResult;
  /** An unexpected failure: the commit run threw instead of reporting a result. */
  error?: Error;
};

/**
 * One completion event for each repository carries the repository name, so a
 * client can tell the events of a turn apart. A legacy root names no repository
 * and its events are what they always were.
 */
function eventForRoot(root: RouteRoot, event: IngestEvent): IngestEvent {
  if (!isEnvironmentRoot(root)) return event;
  const { repoFullName } = root;
  const data = event.data as Record<string, unknown>;
  return {
    ...event,
    data: {
      ...data,
      repository: repoFullName,
      ...(typeof data.message === 'string' ? { message: `${repoFullName}: ${data.message}` } : {}),
    },
  };
}

/**
 * The failure to warn about for one root. A thrown error always counts. A
 * reported failure (`success: false`, such as a commit a hook rejected) counts
 * for a V2 root only: the clients keep one status for each message, so a later
 * root's success would hide it. A V1 route shows it as its completion event.
 */
export function autoCommitFailure(outcome: RootAutoCommitOutcome): string | undefined {
  if (outcome.error !== undefined) return outcome.error.message;
  const { result, root } = outcome;
  if (result === undefined || result.success || result.skipped || !isEnvironmentRoot(root)) {
    return undefined;
  }
  return result.error ?? 'commit failed';
}

/**
 * Auto-commits up to four independent roots concurrently and waits for every outcome.
 * A root fails on its own; every run shares the turn's abort signal.
 * A root whose branch was requested passes it, so that a protected
 * branch the user chose can be committed to; a legacy root does not, as before.
 */
export async function autoCommitRoots(input: {
  roots: readonly RouteRoot[];
  options: RootAutoCommitOptions;
  autoCommit?: typeof runAutoCommit;
}): Promise<RootAutoCommitOutcome[]> {
  const autoCommit = input.autoCommit ?? runAutoCommit;
  const outcomes = new Array<RootAutoCommitOutcome>(input.roots.length);
  let nextIndex = 0;
  const worker = async (): Promise<void> => {
    while (nextIndex < input.roots.length) {
      const root = input.roots.at(nextIndex);
      const index = nextIndex++;
      if (root === undefined) break;
      try {
        const result = await autoCommit({
          ...input.options,
          workspacePath: root.directory,
          ...(root.gitUrl === undefined ? {} : { remoteUrl: root.gitUrl }),
          ...(root.requestedBranch === undefined ? {} : { upstreamBranch: root.requestedBranch }),
          onEvent: event => input.options.onEvent(eventForRoot(root, event)),
        });
        outcomes[index] = { root, result };
      } catch (error) {
        outcomes[index] = {
          root,
          error: error instanceof Error ? error : new Error(String(error)),
        };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, input.roots.length) }, worker));
  return outcomes;
}
