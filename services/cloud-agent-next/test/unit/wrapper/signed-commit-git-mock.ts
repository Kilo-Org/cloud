import type { ExecResult, GitOptions } from '../../../wrapper/src/utils.js';

export type GitCommandMock = (args: string[], options?: GitOptions) => Promise<ExecResult>;

export type SignedCommitGitMockOptions = {
  branch: string;
  localHead: string;
  parent: string;
  remoteCommitId: string;
  remoteRef: string;
  changedBlob: Buffer;
  calls?: string[][];
  getRemoteHead: () => string | null | undefined;
  resolveTree: (commit: string) => string | undefined;
  getRemoteCommitText: () => string;
  getLocalCommitText: () => string;
  getDiffTree: () => string;
  getOriginUrl: () => string;
  getConfigUrl?: () => string;
  getStatus?: () => string;
  getReflog?: () => string;
  resolveRemoteRef?: () => string | undefined;
  resolveUpstream?: () => string | undefined;
  onCommit?: (command: string[]) => void;
  isLsRemoteFailure?: (callCount: number) => boolean;
  isFetchFailure?: () => boolean;
  isLocalUpdateFailure?: () => boolean;
  getTrackingUpdateFailure?: () => 'nonzero' | 'terminated' | null;
};

const ok = (stdout = '', stderr = ''): ExecResult => ({ stdout, stderr, exitCode: 0 });
const raw = (stdout: string): ExecResult => ({ ...ok(), stdoutBytes: Buffer.from(stdout) });

function logicalGitArgs(args: string[]): string[] {
  let index = 0;
  while (index < args.length) {
    if (args[index] === '--no-pager' || args[index] === '--no-optional-locks') {
      index += 1;
    } else if (args[index] === '-c') {
      index += 2;
    } else {
      break;
    }
  }
  return args.slice(index);
}

export function createSignedCommitGitMock(options: SignedCommitGitMockOptions): GitCommandMock {
  let lsRemoteCalls = 0;

  return async (args, gitOptions) => {
    const command = logicalGitArgs(args);
    options.calls?.push(command);
    if (command[0] === 'config' && command.includes('--get-all') && options.getConfigUrl)
      return ok(`${options.getConfigUrl()}\n`);
    if (command[0] === 'status' && options.getStatus) return ok(options.getStatus());
    if (command[0] === 'commit') {
      options.onCommit?.(command);
      return ok();
    }
    if (options.getReflog && command.includes('reflog')) return raw(options.getReflog());
    if (command.includes('remote') && command.includes('get-url'))
      return ok(`${options.getOriginUrl()}\n`);
    if (command.includes('ls-remote')) {
      lsRemoteCalls += 1;
      if (options.isLsRemoteFailure?.(lsRemoteCalls)) return { ...ok(), exitCode: 1 };
      const head = options.getRemoteHead();
      return ok(
        head === null || head === undefined ? '' : `${head}\trefs/heads/${options.remoteRef}\n`
      );
    }
    if (command[0] === 'fetch') return options.isFetchFailure?.() ? { ...ok(), exitCode: 1 } : ok();
    if (command[0] === 'update-ref') {
      if (options.isLocalUpdateFailure?.() && command.includes(`refs/heads/${options.branch}`))
        return { ...ok(), exitCode: 1 };
      const trackingUpdateFailure = options.getTrackingUpdateFailure?.() ?? null;
      if (
        trackingUpdateFailure !== null &&
        command.includes(`refs/remotes/origin/${options.branch}`)
      ) {
        return trackingUpdateFailure === 'nonzero'
          ? { ...ok(), exitCode: 1 }
          : { ...ok(), terminationReason: 'timeout' };
      }
      return ok();
    }
    if (command.includes('rev-list')) return ok(`${options.localHead}\n`);
    if (command.includes('rev-parse')) {
      const ref = command.at(-1) ?? '';
      if (ref === '@{u}') {
        const upstream = options.resolveUpstream?.();
        return upstream === undefined ? { ...ok(), exitCode: 1 } : ok(`${upstream}\n`);
      }
      if (ref === 'HEAD^{commit}') return ok(`${options.localHead}\n`);
      if (ref.endsWith('^^{commit}')) return ok(`${options.parent}\n`);
      if (ref.endsWith('^{tree}')) {
        const tree = options.resolveTree(ref.slice(0, -'^{tree}'.length));
        return tree === undefined ? { ...ok(), exitCode: 1 } : ok(`${tree}\n`);
      }
      if (ref.startsWith('refs/remotes/')) {
        const remote = options.resolveRemoteRef?.();
        return remote === undefined ? { ...ok(), exitCode: 1 } : ok(`${remote}\n`);
      }
      return { ...ok(), exitCode: 1 };
    }
    if (command.includes('merge-base')) return ok();
    if (command.includes('diff-tree')) return raw(options.getDiffTree());
    if (command.includes('cat-file') && command.includes('commit')) {
      const target = command.at(-1);
      return raw(
        target === options.remoteCommitId
          ? options.getRemoteCommitText()
          : options.getLocalCommitText()
      );
    }
    if (command.includes('cat-file') && command.some(arg => arg.startsWith('--batch-check'))) {
      const shas = String(gitOptions?.stdin ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
      return raw(shas.map(sha => `${sha} blob ${options.changedBlob.length}\n`).join(''));
    }
    if (command.includes('cat-file') && command.includes('--batch')) {
      const shas = String(gitOptions?.stdin ?? '')
        .trim()
        .split('\n')
        .filter(Boolean);
      return {
        ...ok(),
        stdoutBytes: Buffer.concat(
          shas.flatMap(sha => [
            Buffer.from(`${sha} blob ${options.changedBlob.length}\n`),
            options.changedBlob,
            Buffer.from('\n'),
          ])
        ),
      };
    }
    return ok();
  };
}
