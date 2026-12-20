import type { WorkspaceFailureSubtype } from '../../src/shared/wrapper-bootstrap.js';
import type { ControlPlaneGitFailure } from '../../src/shared/control-plane-protocol.js';
import type { WrapperBootstrapErrorCode } from '../../src/shared/execution-error-codes.js';

export type { WrapperBootstrapErrorCode } from '../../src/shared/execution-error-codes.js';

export class WrapperBootstrapError extends Error {
  readonly code: WrapperBootstrapErrorCode;
  readonly subtype?: WorkspaceFailureSubtype;
  readonly detail?: string;
  /**
   * Bounded, allowlisted key=value provenance for a classified git failure
   * (`matcher`/`http`/`operation`/`route`/`termination`/`errorClass`). Never carries raw
   * output, URLs, paths or credentials. Wrapper-local; not part of any wire frame.
   */
  readonly gitFailure?: string;
  /**
   * The same classifier decision as `gitFailure`, structured for the failure
   * frame. Present only for an unmatched clone or checkout refusal, so a matched
   * subtype never repeats its own evidence on the wire.
   */
  readonly gitFailureEvidence?: ControlPlaneGitFailure;
  /**
   * How many `refs/remotes/origin/*` branches a fresh clone had when a requested
   * branch was absent from it. Only the count crosses the wire, on the failure
   * frame; the clone is never inspected for names.
   */
  readonly remoteBranchRefCount?: number;
  readonly retryable: boolean;

  constructor(options: {
    code: WrapperBootstrapErrorCode;
    subtype?: WorkspaceFailureSubtype;
    message: string;
    detail?: string;
    gitFailure?: string;
    gitFailureEvidence?: ControlPlaneGitFailure;
    remoteBranchRefCount?: number;
    retryable: boolean;
  }) {
    super(options.message);
    this.name = 'WrapperBootstrapError';
    this.code = options.code;
    this.subtype = options.subtype;
    this.detail = options.detail;
    this.gitFailure = options.gitFailure;
    this.gitFailureEvidence = options.gitFailureEvidence;
    this.remoteBranchRefCount = options.remoteBranchRefCount;
    this.retryable = options.retryable;
  }
}

export function workspaceBootstrapError(
  subtype: WorkspaceFailureSubtype,
  message: string,
  detail?: string,
  retryable = true,
  gitFailure?: string
): WrapperBootstrapError {
  return new WrapperBootstrapError({
    code: 'WORKSPACE_SETUP_FAILED',
    subtype,
    message,
    detail,
    ...(gitFailure === undefined ? {} : { gitFailure }),
    retryable,
  });
}

export function kiloServerBootstrapError(message: string, detail?: string): WrapperBootstrapError {
  return new WrapperBootstrapError({
    code: 'KILO_SERVER_FAILED',
    message,
    detail,
    retryable: true,
  });
}

export function kiloServerStartupError(): WrapperBootstrapError {
  return kiloServerBootstrapError('Failed to start Kilo server');
}
