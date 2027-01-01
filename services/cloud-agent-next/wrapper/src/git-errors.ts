import type { ControlPlaneGitFailureClass } from '../../src/shared/control-plane-protocol.js';
import type { WorkspaceFailureSubtype } from '../../src/shared/wrapper-bootstrap.js';
import { stripVTControlCharacters } from 'node:util';
import { redactSecrets } from './redact-output.js';
import {
  createSafeProcessDiagnostic,
  isTimeoutTermination,
  processTerminationClass,
  type ExecResult,
  type ProcessTerminationClass,
} from './utils.js';
import { WrapperBootstrapError } from './bootstrap-error.js';

const GIT_ERROR_OUTPUT_MAX_BYTES = 4_096;

// One owner for the "missing remote ref" refusal git prints when a fetch names
// a branch or ref the remote does not have. Callers previously matched divergent
// subsets of these phrasings, so the same refusal could classify differently.
export const MISSING_REMOTE_REF_PATTERN =
  /(?:couldn['’]t|could not|cannot|can['’]t|unable to) find remote ref|no such remote ref|remote ref .*?(?:not found|does not exist)/i;

// One owner for the "real HTTP 429 status token" shape: it drives both the
// git_rate_limited subtype and the provenance's http field, so a change to one
// cannot silently desynchronise the other.
const GIT_HTTP_429_PATTERN = /(?:error|http|status(?:\s+code)?)\s*:?\s*429\b/i;

// GitHub's smart-HTTP refusal for an organization IP allow list, as git prints it:
// `remote: The repository owner has an IP allow list enabled, and <address> is not permitted to
// access this repository.` The match is the whole phrase, never a bare 403.
const GIT_IP_ALLOW_LIST_PATTERN =
  /repository owner has an ip allow list enabled, and .*is not permitted to access this repository/i;

// The remote's HTTP refusal as git prints it: `The requested URL returned error: 403`.
// Only the numeric status is read, so no URL, host, repository or path leaves the classifier.
const GIT_REMOTE_HTTP_STATUS_PATTERN = /the requested url returned error:\s*(\d{3})\b/i;

type GitFailurePattern = RegExp | ((output: string) => boolean);

const TRUNCATED_PACK_TRANSFER_PATTERNS = [
  /early eof/i,
  /fetch-pack: invalid index-pack output/i,
] as const;

function isTruncatedPackTransfer(output: string): boolean {
  return TRUNCATED_PACK_TRANSFER_PATTERNS.every(pattern => pattern.test(output));
}

function matchesGitFailurePattern(pattern: GitFailurePattern, output: string): boolean {
  return typeof pattern === 'function' ? pattern(output) : pattern.test(output);
}

const GIT_FAILURE_PATTERNS = [
  { subtype: 'sandbox_storage_full', pattern: /no space left on device|disk quota exceeded/i },
  // Before the generic 403 pattern: the allow-list refusal also contains "403".
  { subtype: 'git_ip_allow_list_blocked', pattern: GIT_IP_ALLOW_LIST_PATTERN },
  {
    subtype: 'git_authentication_failed',
    pattern: /authentication failed|could not read username|http 401|http 403/i,
  },
  {
    subtype: 'git_rate_limited',
    pattern: new RegExp(`${GIT_HTTP_429_PATTERN.source}|too many requests|rate limit(?:ed)?`, 'i'),
  },
  {
    subtype: 'git_network_failed',
    pattern:
      /remote end hung up|connection (?:reset|timed out)|could not resolve host|failed to connect/i,
  },
  {
    subtype: 'git_pack_corrupt',
    pattern: /bad object|pack.*corrupt/i,
  },
  // A truncated pack transfer prints both lines together. Either line alone,
  // or any explicit corruption match above, stays git_pack_corrupt.
  {
    subtype: 'git_network_failed',
    pattern: isTruncatedPackTransfer,
  },
  {
    subtype: 'git_pack_corrupt',
    pattern: /invalid index-pack output|early eof/i,
  },
] as const satisfies ReadonlyArray<{
  subtype: WorkspaceFailureSubtype;
  pattern: GitFailurePattern;
}>;

type GitFailurePatternSubtype = (typeof GIT_FAILURE_PATTERNS)[number]['subtype'];

// Bounded remote, local, TLS and transport refusal reasons for the unmatched
// branch. Quoted paths and URLs are removed before matching, and diagnostic
// phrases are anchored so a word in a file name does not choose a class.
const GIT_FAILURE_ERROR_CLASS_PATTERNS = [
  {
    errorClass: 'repository_not_found',
    pattern:
      /(?:^|[\n:])\s*(?:repository[^\n]{0,200}not found|repository[^\n]{0,200}does not exist|permission denied \(publickey\))|the requested url returned error:\s*(?:401|403|404)\b/i,
  },
  {
    errorClass: 'local_worktree',
    pattern:
      /(?:^|[\n:])\s*(?:permission denied(?! \(publickey\))|operation not permitted|read-only file system|index\.lock)|cannot lock ref|unable to create [^\n]{0,120}: file exists|destination path [^\n]{0,200}already exists|already exists and is not an empty directory|could not create work tree|not a git repository/i,
  },
  {
    errorClass: 'tls_or_handshake',
    pattern:
      /(?:^|[\n:])\s*(?:\(\d+\)\s*)?(?:ssl certificate problem|ssl_error|ssl routines|ssl connect error|ssl_connect returned|server certificate verification failed|server verification failed|certificate (?:verify|verification) failed|unable to get local issuer certificate|unable to verify the first certificate|certificate has expired|gnutls_handshake|schannel:|(?:tls|ssl) handshake (?:failed|error))/i,
  },
  {
    errorClass: 'transport',
    pattern:
      /(?:^|[\n:])\s*(?:empty reply from server|transfer closed with outstanding read data|connection (?:was )?(?:reset|closed|aborted)|connection refused|could not resolve proxy|proxy connect aborted|operation timed out|network is unreachable|no route to host|temporary failure in name resolution|http\/2 stream [^\n]{0,80}was not closed cleanly)|(?:recv|send) failure:/i,
  },
] as const satisfies ReadonlyArray<{
  errorClass: Exclude<ControlPlaneGitFailureClass, 'other'>;
  pattern: RegExp;
}>;

function gitFailureErrorClass(output: string): ControlPlaneGitFailureClass {
  const diagnosticText = output.replace(/'[^'\n]*'|"[^"\n]*"/g, "''");
  return (
    GIT_FAILURE_ERROR_CLASS_PATTERNS.find(entry => entry.pattern.test(diagnosticText))
      ?.errorClass ?? 'other'
  );
}

/**
 * Which classifier branch fired: a timeout, a checkout conflict, a remote HTTP
 * 5xx refusal, a pattern's subtype, or none.
 */
export type GitFailureMatcher =
  | 'timeout'
  | 'checkout_conflict'
  | 'git_remote_server_error'
  | GitFailurePatternSubtype
  | 'unmatched';

/**
 * Route class only: a token/credential was injected into the git URL (`managed`)
 * or the plain URL was used (`direct`). `unknown` is reported by callers that do
 * not know the route. Never the URL, host, repository path or token.
 */
export type GitRouteClass = 'managed' | 'direct' | 'unknown';

export type GitFailureProvenance = {
  matcher: GitFailureMatcher;
  operation: 'clone' | 'checkout';
  route: GitRouteClass;
  /** Closed class of how the git process ended, so the timeout kind is readable on the log line. */
  termination: ProcessTerminationClass;
  /** Present only when a real HTTP status token was in the output. */
  httpStatus?: number;
  /** Closed text class of an unmatched refusal; absent on matched subtypes. */
  errorClass?: ControlPlaneGitFailureClass;
};

/** All values are enums or a fixed number, so the summary is bounded by construction. */
export const GIT_FAILURE_PROVENANCE_MAX_LENGTH = 160;

export function formatGitFailureProvenance(provenance: GitFailureProvenance): string {
  const summary =
    `matcher=${provenance.matcher}` +
    ` http=${provenance.httpStatus ?? 'none'}` +
    ` operation=${provenance.operation}` +
    ` route=${provenance.route}` +
    ` termination=${provenance.termination}` +
    (provenance.errorClass === undefined ? '' : ` errorClass=${provenance.errorClass}`);
  return summary.slice(0, GIT_FAILURE_PROVENANCE_MAX_LENGTH);
}

export function cleanTerminalOutput(text: string): string {
  return stripVTControlCharacters(text)
    .replace(/\r\n/g, '\n')
    .split('\n')
    .map(line => line.split('\r').at(-1) ?? '')
    .map(line =>
      Array.from(line)
        .filter(character => {
          const codePoint = character.codePointAt(0) ?? 0;
          return (
            codePoint === 9 ||
            (codePoint >= 32 && codePoint !== 127 && (codePoint < 128 || codePoint > 159))
          );
        })
        .join('')
    )
    .join('\n');
}

export function boundedUtf8Tail(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text);
  if (bytes.length <= maxBytes) return text;
  let start = bytes.length - maxBytes;
  while (start < bytes.length && (bytes[start] & 0xc0) === 0x80) start += 1;
  return bytes
    .subarray(start)
    .toString('utf8')
    .replace(/^\uFFFD/, '');
}

function safeGitOutput(result: ExecResult, redact: (text: string) => string): string | undefined {
  const output = [result.stderr, result.stdout].filter(Boolean).join('\n');
  if (!output) return undefined;
  const cleaned = cleanTerminalOutput(redact(output)).trim();
  return cleaned ? boundedUtf8Tail(cleaned, GIT_ERROR_OUTPUT_MAX_BYTES) : undefined;
}

export function gitFailureDetail(result: ExecResult, redact: (text: string) => string): string {
  const output = safeGitOutput(result, redact);
  return [createSafeProcessDiagnostic(result), output ? `output: ${output}` : undefined]
    .filter((value): value is string => value !== undefined)
    .join(', ');
}

type GitFailureClassification = {
  subtype: WorkspaceFailureSubtype;
  matcher: GitFailureMatcher;
  httpStatus?: number;
  errorClass?: ControlPlaneGitFailureClass;
};

/**
 * The one reader of git's remote HTTP refusal. Only a real three-digit status
 * counts; a token tucked into clone progress cannot become an HTTP status.
 */
function remoteHttpStatus(output: string): number | undefined {
  const match = GIT_REMOTE_HTTP_STATUS_PATTERN.exec(output);
  if (match === null) return undefined;
  const status = Number(match[1]);
  return status >= 100 && status <= 599 ? status : undefined;
}

function classifyGitFailure(
  result: ExecResult,
  operation: 'clone' | 'checkout'
): GitFailureClassification {
  if (isTimeoutTermination(result)) {
    return {
      subtype: operation === 'clone' ? 'git_clone_timeout' : 'git_checkout_timeout',
      matcher: 'timeout',
    };
  }
  const output = `${result.stderr}\n${result.stdout}`;
  if (
    operation === 'checkout' &&
    /would be overwritten|index\.lock.*exists|unable to create.*index\.lock/i.test(output)
  ) {
    return { subtype: 'git_checkout_conflict', matcher: 'checkout_conflict' };
  }
  const matched = GIT_FAILURE_PATTERNS.find(entry =>
    matchesGitFailurePattern(entry.pattern, output)
  );
  if (!matched) {
    // The unmatched branch is the one with no subtype to name its cause, so it
    // carries the remote status that separates access and missing refusals. A
    // real 5xx needs no evidence: the subtype names it, and it is the transient
    // remote class the retry budget covers.
    const httpStatus = remoteHttpStatus(output);
    if (httpStatus !== undefined && httpStatus >= 500) {
      return {
        subtype: 'git_remote_server_error',
        matcher: 'git_remote_server_error',
        httpStatus,
      };
    }
    return {
      subtype: 'workspace_setup_unknown',
      matcher: 'unmatched',
      ...(httpStatus === undefined ? {} : { httpStatus }),
      errorClass: gitFailureErrorClass(output),
    };
  }
  return {
    subtype: matched.subtype,
    matcher: matched.subtype,
    ...(GIT_HTTP_429_PATTERN.test(output) ? { httpStatus: 429 as const } : {}),
  };
}

export function gitOperationError(
  result: ExecResult,
  operation: 'clone' | 'checkout',
  redact: (text: string) => string = redactSecrets,
  route: GitRouteClass = 'unknown'
): WrapperBootstrapError {
  const label = operation === 'clone' ? 'Repository clone' : 'Repository checkout';
  const classification = classifyGitFailure(result, operation);
  const message = isTimeoutTermination(result) ? `${label} timed out` : `${label} failed`;
  const provenance: GitFailureProvenance = {
    matcher: classification.matcher,
    operation,
    route,
    termination: processTerminationClass(result),
    ...(classification.httpStatus === undefined ? {} : { httpStatus: classification.httpStatus }),
    ...(classification.errorClass === undefined ? {} : { errorClass: classification.errorClass }),
  };
  return new WrapperBootstrapError({
    code: 'WORKSPACE_SETUP_FAILED',
    subtype: classification.subtype,
    message,
    detail: gitFailureDetail(result, redact),
    gitFailure: formatGitFailureProvenance(provenance),
    // Only the unmatched branch needs its decision on the wire; a matched
    // subtype already names the cause and keeps its existing frame.
    ...(classification.matcher === 'unmatched' ? { gitFailureEvidence: provenance } : {}),
    retryable: true,
  });
}

/** Whether git's combined output reports the requested remote ref does not exist. */
export function isMissingRemoteRef(result: ExecResult): boolean {
  return MISSING_REMOTE_REF_PATTERN.test(`${result.stderr}\n${result.stdout}`);
}

export function formatGitFailure(error: WrapperBootstrapError): string {
  return error.detail ? `${error.message}: ${error.detail}` : error.message;
}

export function formatGitResultFailure(
  result: ExecResult,
  message: string,
  redact: (text: string) => string = redactSecrets
): string {
  const detail = gitFailureDetail(result, redact);
  return detail ? `${message}: ${detail}` : message;
}
