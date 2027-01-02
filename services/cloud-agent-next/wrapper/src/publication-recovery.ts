import {
  assistantErrorDetail,
  assistantReportsNoActionableOutput,
  assistantTextReportsNoActionableOutput,
  assistantTextReportsOutputLimit,
} from '../../src/shared/assistant-failure.js';
import { isBitbucketCodeReviewSummaryBody } from '../../src/shared/bitbucket-review-summary.js';
import {
  isBitbucketReviewInputPath,
  type BitbucketReviewTarget,
} from '../../src/shared/bitbucket-review-target.js';
import { GITHUB_REVIEW_TOOL_PERMISSION_KEY } from '../../src/shared/github-review-target.js';
import {
  CODE_REVIEW_PUBLICATION_ERROR_CODES,
  type CodeReviewPublicationErrorCode,
  type ControlPlaneReviewPublicationTarget,
  type ReviewPublicationSummaryWrite,
  type ReviewPublicationSummaryWriteErrorClass,
} from '../../src/shared/control-plane-protocol.js';
import type { ActivityTool } from './control-plane/harness-activity.js';

export const PUBLICATION_RECOVERY_PROMPT =
  'Reminder: the review summary has not been published yet. When your review is complete, publish it with the code_review_publish_review_summary tool, passing only the summary wording rather than using gh.';

/**
 * GitLab posts its summary directly with `glab`, so the reminder names no tool
 * and carries no GitHub wording. The review keeps its completed analysis and
 * only finishes the publication step.
 */
export const GITLAB_PUBLICATION_RECOVERY_PROMPT =
  'The turn ended before the review finished and the summary was not published. Continue from the current repository state; do not repeat completed analysis or answer with a plan. Post the verified inline findings, then run the instructed summary command exactly once.';

/**
 * Bitbucket posts its summary directly with `bb`. The reminder keeps the
 * skill's stop rules: it asks the agent to finish the publication step, not to
 * bypass a changed head or an incomplete read.
 */
export const BITBUCKET_PUBLICATION_RECOVERY_PROMPT =
  'The turn ended before the review summary was published. Continue from the current repository state; do not repeat completed analysis or answer with a plan. Follow the skill again, post the verified inline findings, then run the instructed summary command exactly once.';

export type PublicationRecoverySignal =
  | { kind: 'verified'; commentId: number }
  | { kind: 'verified-gitlab' }
  | { kind: 'verified-bitbucket' }
  | { kind: 'error'; code: string };

export type PublicationRecoveryDecision = 'seal' | 'prompt';

/**
 * Exhaustive recovery policy for every canonical publication error code. A
 * `seal` result never prompts; a `prompt` result uses the remaining recovery
 * budget. Typing the map by the canonical union makes an added or removed code
 * a compile error instead of a silent misclassification.
 */
const PUBLICATION_ERROR_RECOVERY: Record<
  CodeReviewPublicationErrorCode,
  PublicationRecoveryDecision
> = {
  locked: 'seal',
  rate_limited: 'seal',
  scan_limit: 'seal',
  forbidden: 'seal',
  misconfigured: 'seal',
  rejected_body: 'prompt',
  unverified: 'prompt',
};

/** Whether raw publish tool error text is one of the canonical terminal codes. */
export function isCodeReviewPublicationErrorCode(
  code: string
): code is CodeReviewPublicationErrorCode {
  return (CODE_REVIEW_PUBLICATION_ERROR_CODES as readonly string[]).includes(code);
}

/** Whether a signal proves the summary reached the provider. */
export function isVerifiedPublicationSignal(signal: PublicationRecoverySignal | null): boolean {
  return (
    signal?.kind === 'verified' ||
    signal?.kind === 'verified-gitlab' ||
    signal?.kind === 'verified-bitbucket'
  );
}

/**
 * Whether the tool part is the GitHub summary publish call, in any status. The
 * recovery classifier ignores a call with no usable result, but telemetry must
 * still distinguish an observed call from a review that never called the tool.
 */
export function observesPublicationToolCall(tool: ActivityTool): boolean {
  return tool.name === GITHUB_REVIEW_TOOL_PERMISSION_KEY;
}

/**
 * The telemetry form of a publication signal. A tool error keeps its terminal
 * code only when the publish tool defines it; any other error text collapses to
 * `unverified`, so a reported result never carries raw provider text. A call the
 * classifier ignored, or a review whose event feed was interrupted before any
 * result was seen, is `unverified`; only a completely observed review with no
 * call is `absent`.
 */
export function publicationSignalClass(
  signal: PublicationRecoverySignal | null,
  observedCall: boolean,
  incompleteObservation: boolean
):
  | { signal: 'verified' }
  | { signal: 'error'; code: CodeReviewPublicationErrorCode }
  | { signal: 'absent' } {
  if (signal === null)
    return observedCall || incompleteObservation
      ? { signal: 'error', code: 'unverified' }
      : { signal: 'absent' };
  if (signal.kind !== 'error') return { signal: 'verified' };
  const code = isCodeReviewPublicationErrorCode(signal.code) ? signal.code : 'unverified';
  return { signal: 'error', code };
}

/**
 * One-shot recovery decision for a terminal batch that did not verify a
 * publication. Verified results and terminal tool errors seal without a
 * prompt; a missing, rejected, or unverified result prompts once while the
 * batch budget is unused. A turn that failed (an assistant error, including
 * the output limit, or a no-actionable-output notice) never prompts: the
 * review is already settled as failed, so recovery could only publish a
 * partial review next to a failed status. The decision is provider-neutral:
 * GitHub and GitLab signals are both verified results.
 */
export function decidePublicationRecovery(input: {
  configured: boolean;
  turnFailed: boolean;
  signal: PublicationRecoverySignal | null;
  budgetUsed: boolean;
}): PublicationRecoveryDecision {
  if (!input.configured) return 'seal';
  if (input.turnFailed) return 'seal';
  if (isVerifiedPublicationSignal(input.signal)) return 'seal';
  if (
    input.signal?.kind === 'error' &&
    isCodeReviewPublicationErrorCode(input.signal.code) &&
    PUBLICATION_ERROR_RECOVERY[input.signal.code] === 'seal'
  )
    return 'seal';
  if (input.budgetUsed) return 'seal';
  return 'prompt';
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Reads a verified publication or a terminal tool error from a root tool part.
 * The CLI names an MCP tool `<server>_<tool>`, so the part's `tool` is the
 * permission key `code_review_publish_review_summary`, not the bare server tool
 * name. A completed part must carry a string output that parses to
 * `{ verified: true, commentId }`; an error part carries the tool's error code.
 * Anything else is ignored.
 */
export function classifyPublicationToolPart(tool: ActivityTool): PublicationRecoverySignal | null {
  if (tool.name !== GITHUB_REVIEW_TOOL_PERMISSION_KEY) return null;
  if (tool.status === 'completed') {
    if (tool.output === undefined) return null;
    let parsed: unknown;
    try {
      parsed = JSON.parse(tool.output);
    } catch {
      return null;
    }
    if (!isRecord(parsed) || parsed.verified !== true || typeof parsed.commentId !== 'number') {
      return null;
    }
    return { kind: 'verified', commentId: parsed.commentId };
  }
  if (tool.status === 'error') {
    const code = (tool.error ?? '').split(':')[0]?.trim();
    return { kind: 'error', code: code && code.length > 0 ? code : 'unverified' };
  }
  return null;
}

/** The shell tools Kilo uses for a direct command, by native harness version. */
const GITLAB_PUBLICATION_SHELL_TOOLS = new Set(['bash', 'shell']);

/**
 * Reads a positive GitLab publication signal: a completed shell tool whose own
 * command is one direct canonical `glab api` call that creates a note on the
 * trusted merge request, or updates one of that request's notes, exiting 0. The
 * web layer owns the real verification (the note marker and the true author);
 * this only decides whether the wrapper should spend its one recovery prompt.
 * The signal is deliberately distinct from the GitHub one: GitLab posts
 * directly, so no GitHub comment id exists to report.
 */
export function classifyGitLabPublicationToolPart(
  tool: ActivityTool,
  target: ControlPlaneReviewPublicationTarget
): PublicationRecoverySignal | null {
  if (tool.status !== 'completed') return null;
  if (!GITLAB_PUBLICATION_SHELL_TOOLS.has(tool.name)) return null;
  if (tool.exit !== 0 || tool.command === undefined) return null;
  return matchesGitLabNotesCommand(tool.command, target) ? { kind: 'verified-gitlab' } : null;
}

type GitLabNotesEndpoint = {
  method: 'POST' | 'PUT';
  project: string;
  mergeRequestIid: number;
};

/**
 * A direct canonical summary post: one `glab api --method POST
 * projects/<project>/merge_requests/<iid>/notes`, or `--method PUT` on
 * `.../notes/<positive note id>`. The command may continue the line with a
 * backslash and feed the JSON body from `--input <path>` or a `--input -`
 * here-doc, as the GitLab prompt posts it. This is a deliberately restricted
 * recognition, not a shell parser: the command must be the first word, no
 * unquoted compound operator may survive the option tail, and any here-doc body
 * is never read, so text in a payload that merely names the command cannot
 * match. The endpoint must name exactly the trusted project and merge request.
 */
function matchesGitLabNotesCommand(
  command: string,
  target: ControlPlaneReviewPublicationTarget
): boolean {
  // A shell joins a backslash-newline continuation before it runs the command.
  const lines = command
    .replace(/\\\r?\n/g, '')
    .replace(/\r\n?/g, '\n')
    .split('\n');
  const header = lines[0] ?? '';
  const prefix = /^\s*glab\s+api\s+--method\s+(POST|PUT)\s+/.exec(header);
  if (prefix === null) return false;
  const endpoint = firstShellWord(header.slice(prefix[0].length));
  if (endpoint === undefined) return false;
  const request = parseGitLabNotesEndpoint(endpoint);
  if (
    request === null ||
    request.method !== prefix[1] ||
    request.project !== target.projectPath ||
    request.mergeRequestIid !== target.mergeRequestIid
  )
    return false;
  return isDirectGlabOptionTail(header, lines.slice(1));
}

/**
 * True when the command header carries only options and, at most, one here-doc
 * start, and the remaining lines are either blank or the closed here-doc body.
 * Delimiter line, never body text, decides completeness, so a trailing or
 * compound command after the close is rejected.
 */
function isDirectGlabOptionTail(header: string, bodyLines: string[]): boolean {
  const heredoc = /\s<<-?\s*(?:'([^']*)'|"([^"]*)"|([^\s;&|<>`$()]+))/.exec(header);
  const withoutHeredoc =
    heredoc === null
      ? header
      : `${header.slice(0, heredoc.index)} ${header.slice(heredoc.index + heredoc[0].length)}`;
  const bare = stripQuotedSegments(withoutHeredoc);
  if (/[\n;|&<>`$()\\?#]/.test(bare)) return false;
  const delimiter = heredoc?.[1] ?? heredoc?.[2] ?? heredoc?.[3];
  return heredocBodyIsComplete(bodyLines, delimiter);
}

function heredocBodyIsComplete(bodyLines: string[], delimiter: string | undefined): boolean {
  if (delimiter === undefined) return bodyLines.every(line => line.trim() === '');
  const closeIndex = bodyLines.findIndex(line => line.trim() === delimiter);
  if (closeIndex < 0) return false;
  return bodyLines.slice(closeIndex + 1).every(line => line.trim() === '');
}

/** Removes quoted segments, so only an unquoted shell operator can be tested. */
function stripQuotedSegments(text: string): string {
  let bare = '';
  let index = 0;
  while (index < text.length) {
    const character = text.charAt(index);
    if (character === '"' || character === "'") {
      index += 1;
      while (index < text.length) {
        const inner = text.charAt(index);
        if (inner === '\\' && character === '"' && index + 1 < text.length) {
          index += 2;
          continue;
        }
        index += 1;
        if (inner === character) break;
      }
      bare += ' ';
      continue;
    }
    bare += character;
    index += 1;
  }
  return bare;
}

/** The first shell word, with one layer of single or double quotes removed. */
function firstShellWord(text: string): string | undefined {
  const body = text.replace(/^\s+/, '');
  const quote = body[0] === '"' || body[0] === "'" ? body[0] : undefined;
  if (quote === undefined) return /^\S+/.exec(body)?.[0];
  const inner = body.slice(1);
  let value = '';
  for (let index = 0; index < inner.length; index += 1) {
    const character = inner.charAt(index);
    // A double-quoted shell word drops a backslash before one character.
    if (character === '\\' && quote === '"' && inner[index + 1] !== undefined) {
      value += inner[index + 1];
      index += 1;
      continue;
    }
    if (character === quote) return value;
    value += character;
  }
  return undefined;
}

function parseGitLabNotesEndpoint(endpoint: string): GitLabNotesEndpoint | null {
  const projectPrefix = 'projects/';
  const marker = '/merge_requests/';
  if (!endpoint.startsWith(projectPrefix)) return null;
  const markerIndex = endpoint.indexOf(marker);
  if (markerIndex <= projectPrefix.length) return null;
  const project = endpoint.slice(projectPrefix.length, markerIndex);
  const segments = endpoint.slice(markerIndex + marker.length).split('/');
  const mergeRequestIid = positiveInteger(segments[0]);
  if (mergeRequestIid === undefined) return null;
  if (segments.length === 2 && segments[1] === 'notes')
    return { method: 'POST', project: projectPathOf(project), mergeRequestIid };
  if (
    segments.length === 3 &&
    segments[1] === 'notes' &&
    positiveInteger(segments[2]) !== undefined
  )
    return { method: 'PUT', project: projectPathOf(project), mergeRequestIid };
  return null;
}

/** A path segment as a positive integer, or undefined. */
function positiveInteger(text: string | undefined): number | undefined {
  if (text === undefined || !/^[0-9]+$/.test(text)) return undefined;
  const value = Number(text);
  return Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

/** The project path with the percent-encoding a clone URL uses for separators. */
function projectPathOf(project: string): string {
  return project.replace(/%2f/gi, '/');
}

/** The shell tools Kilo uses for a direct command, by native harness version. */
const BITBUCKET_PUBLICATION_SHELL_TOOLS = new Set(['bash', 'shell']);

/**
 * How a Bitbucket summary write command ended, as far as the turn observed it.
 * `absent` is a completed shell tool that reported no exit status.
 */
export type BitbucketSummaryWriteExit = 'zero' | 'non-zero' | 'absent';

/** A Bitbucket summary write command the turn ran, with its exit class. */
export type BitbucketSummaryWriteAttempt =
  | {
      kind: 'create' | 'update';
      exit: 'zero' | 'absent';
    }
  | {
      kind: 'create' | 'update';
      exit: 'non-zero';
      /** Bounded CLI error class; raw output never reaches this value. */
      errorClass: ReviewPublicationSummaryWriteErrorClass;
    };

/**
 * The summary write command the turn ran, whatever its outcome, or null. The
 * command must name the trusted pull request, so a write or a read aimed at
 * another request is never reported as an attempt. A nonzero exit keeps only
 * one bounded error class; the body, the scratch path and the raw output are
 * never kept.
 */
export function observeBitbucketSummaryWrite(
  tool: ActivityTool,
  target: BitbucketReviewTarget
): BitbucketSummaryWriteAttempt | null {
  if (tool.status !== 'completed') return null;
  if (!BITBUCKET_PUBLICATION_SHELL_TOOLS.has(tool.name)) return null;
  if (tool.command === undefined) return null;
  const matched = matchesBitbucketSummaryCommand(tool.command, target.pullRequestId);
  if (matched === null) return null;
  const { kind, inputPath } = matched;
  if (tool.exit === undefined) return { kind, exit: 'absent' };
  if (tool.exit === 0) return { kind, exit: 'zero' };
  return {
    kind,
    exit: 'non-zero',
    errorClass: classifyBitbucketSummaryWriteError(tool.output, tool.exit, inputPath),
  };
}

/**
 * The CLI's fixed error codes that a summary write can print as `bb: <code>`,
 * grouped into bounded classes. A code not listed here is `unknown`, so a new
 * CLI code is never copied into telemetry.
 */
const BITBUCKET_SUMMARY_WRITE_ERROR_CLASSES: ReadonlyMap<
  string,
  ReviewPublicationSummaryWriteErrorClass
> = new Map<string, ReviewPublicationSummaryWriteErrorClass>([
  ['diffstat_file_limit_exceeded', 'diffstat_limit'],
  ['diffstat_page_entry_limit_exceeded', 'diffstat_limit'],
  ['diffstat_page_limit_exceeded', 'diffstat_limit'],
  ['diffstat_total_byte_limit_exceeded', 'diffstat_limit'],
  ['diffstat_pagination_cycle', 'diffstat_limit'],
  ['pagination_limit_exceeded', 'comment_list_limit'],
  ['invalid_input', 'invalid_input'],
  ['input_too_large', 'invalid_input'],
  ['summary_body_required', 'invalid_input'],
  ['invalid_command', 'invalid_input'],
  ['summary_already_exists', 'summary_exists'],
  ['comment_not_owned', 'comment_not_owned'],
  ['pull_request_not_writable', 'head_or_state_refusal'],
  ['review_head_changed', 'head_or_state_refusal'],
  ['repository_identity_mismatch', 'head_or_state_refusal'],
  ['invalid_environment', 'environment_error'],
  ['review_target_required', 'environment_error'],
  ['invalid_review_target', 'environment_error'],
  ['review_target_mismatch', 'environment_error'],
  ['token_expired', 'provider_status'],
  ['access_denied', 'provider_status'],
  ['resource_not_found', 'provider_status'],
  ['rate_limited', 'provider_status'],
  ['redirect_rejected', 'provider_status'],
  ['provider_request_failed', 'provider_status'],
  ['provider_response_too_large', 'provider_status'],
  ['invalid_provider_response', 'provider_status'],
  ['incomplete_diff_response', 'provider_status'],
  ['invalid_pagination', 'provider_status'],
  ['provider_unavailable', 'provider_unavailable'],
]);

/** The CLI's error line: `bb: <snake_case_code>`, never a hint line. */
const BITBUCKET_CLI_ERROR_LINE = /^bb:\s+([a-z][a-z0-9_]*)$/;

/** A shell diagnostic line; the body is what follows the shell name and position. */
const BITBUCKET_SHELL_DIAGNOSTIC =
  /^(?:\/[^\s:]*\/)?(?:a|ba|da|k|z)?sh(?::\s*(?:line\s+\d+:|\d+:)?|\s+line\s+\d+:)\s*(.*)$/i;
const BITBUCKET_SHELL_MISSING_FILE = /no such file(?: or directory)?/i;
const BITBUCKET_SHELL_ENVIRONMENT =
  /permission denied|command not found|:\s*not found\b|bad interpreter/i;

function shellDiagnosticBodies(output: string): string[] {
  const bodies: string[] = [];
  for (const line of output.split(/\r?\n/)) {
    const match = BITBUCKET_SHELL_DIAGNOSTIC.exec(line.trim());
    if (match !== null) bodies.push(match[1] ?? '');
  }
  return bodies;
}

/**
 * Reads one bounded error class from a nonzero summary write. The trusted CLI
 * prints its own fixed `bb: <code>` line; a shell that fails before the CLI
 * runs leaves a shell diagnostic naming the cue's scratch input path or the
 * shell failure. Any other output, including a provider response or command
 * text, yields `unknown`.
 */
export function classifyBitbucketSummaryWriteError(
  output: string | undefined,
  exit: number,
  inputPath: string
): ReviewPublicationSummaryWriteErrorClass {
  if (output !== undefined) {
    for (const line of output.split(/\r?\n/)) {
      const match = BITBUCKET_CLI_ERROR_LINE.exec(line.trim());
      if (match !== null) {
        return BITBUCKET_SUMMARY_WRITE_ERROR_CLASSES.get(match[1] ?? '') ?? 'unknown';
      }
    }
    const diagnostics = shellDiagnosticBodies(output);
    // The cue's scratch input file is absent: the redirect fails before `bb` runs.
    for (const diagnostic of diagnostics) {
      if (diagnostic.includes(inputPath) && BITBUCKET_SHELL_MISSING_FILE.test(diagnostic))
        return 'invalid_input';
    }
    for (const diagnostic of diagnostics) {
      if (BITBUCKET_SHELL_ENVIRONMENT.test(diagnostic)) return 'environment_error';
    }
  }
  if (exit === 126 || exit === 127) return 'environment_error';
  return 'unknown';
}

/**
 * The bounded telemetry value for a turn-close warning: whether a summary write
 * was attempted at all and, when it was, its exit class. Null is no attempt.
 */
export function summaryWriteStopSignal(
  attempt: BitbucketSummaryWriteAttempt | null
): ReviewPublicationSummaryWrite {
  if (attempt === null) return 'not_attempted';
  if (attempt.exit === 'absent') return 'attempted_no_exit';
  return attempt.exit === 'zero' ? 'attempted_exit_zero' : 'attempted_exit_nonzero';
}

/** The error class of a nonzero summary write, or undefined for any other outcome. */
export function summaryWriteErrorClass(
  attempt: BitbucketSummaryWriteAttempt | null
): ReviewPublicationSummaryWriteErrorClass | undefined {
  return attempt?.exit === 'non-zero' ? attempt.errorClass : undefined;
}

/**
 * Reads a positive Bitbucket publication signal: a completed shell tool whose
 * own command is one direct `bb comments create <pr> --input - < <file>` or
 * `bb comments update <pr> <comment-id> --input - < <file>`, exiting 0. For a
 * create command the provider response must also parse as JSON proving a
 * top-level Code Review Summary comment; an update command is accepted on its
 * zero exit without inspecting its response. The wrapper never reads the scratch
 * input JSON. The provider CLI rejects a write to another pull request before
 * it reaches the provider, so a zero exit already proves the trusted target; the
 * command is still compared with it. The web layer owns the real verification
 * (the summary comment and the true author); this only decides whether the
 * wrapper should spend its one recovery prompt.
 */
export function classifyBitbucketPublicationToolPart(
  tool: ActivityTool,
  target: BitbucketReviewTarget
): PublicationRecoverySignal | null {
  const write = observeBitbucketSummaryWrite(tool, target);
  if (write?.exit !== 'zero') return null;
  // The same create command publishes an inline finding when its JSON carries
  // an `inline` target. Only the CLI's own response proves which comment the
  // provider stored, and the body rule is the one the provider CLI and this
  // wrapper share in src/shared/bitbucket-review-summary.ts. The web verifier
  // applies an equivalent rule separately, so keep the two in sync.
  if (write.kind === 'create' && !isBitbucketSummaryResponse(tool.output)) return null;
  return { kind: 'verified-bitbucket' };
}

/**
 * A created Bitbucket comment is the review summary only when the provider
 * response carries it as a top-level comment whose body is a Code Review
 * Summary (heading or legacy marker, from the shared rule). An inline finding, a
 * reply, a missing response or one the wrapper cannot parse keeps no signal.
 */
function isBitbucketSummaryResponse(output: string | undefined): boolean {
  if (output === undefined) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return false;
  }
  if (!isRecord(parsed)) return false;
  if (parsed.inline !== undefined && parsed.inline !== null) return false;
  if (parsed.parent !== undefined && parsed.parent !== null) return false;
  const content = parsed.content;
  if (!isRecord(content) || typeof content.raw !== 'string') return false;
  return isBitbucketCodeReviewSummaryBody(content.raw);
}

/**
 * A deliberately restricted recognition of the cue's one write form, not a
 * shell parser: `bb` must be the first word, the command must be one line, and
 * every remaining token must be the trusted pull request, an optional positive
 * comment id, `--input -`, the `<` redirection and the cue's scratch path. A
 * second command, a pipe, a here-doc or another redirect never matches.
 */
function matchesBitbucketSummaryCommand(
  command: string,
  pullRequestId: number
): { kind: 'create' | 'update'; inputPath: string } | null {
  const lines = command.replace(/\r\n?/g, '\n').split('\n');
  if (lines.slice(1).some(line => line.trim() !== '')) return null;
  const tokens = (lines[0] ?? '').trim().split(/\s+/);
  if (tokens[0] !== 'bb' || tokens[1] !== 'comments') return null;
  const trustedPullRequest = tokens[3] === String(pullRequestId);
  const redirection = (index: number) =>
    tokens[index] === '--input' &&
    tokens[index + 1] === '-' &&
    tokens[index + 2] === '<' &&
    isBitbucketReviewInputPath(tokens[index + 3] ?? '');
  if (tokens[2] === 'create' && trustedPullRequest && tokens.length === 8 && redirection(4))
    return { kind: 'create', inputPath: tokens[7] ?? '' };
  if (
    tokens[2] === 'update' &&
    trustedPullRequest &&
    tokens.length === 9 &&
    positiveInteger(tokens[4]) !== undefined &&
    redirection(5)
  )
    return { kind: 'update', inputPath: tokens[8] ?? '' };
  return null;
}

export {
  assistantReportsNoActionableOutput,
  assistantTextReportsNoActionableOutput,
  assistantTextReportsOutputLimit,
};

/**
 * True when a root assistant message carries any error. The session settles
 * the admitted turn as failed (or interrupted) from this same field, so the
 * wrapper marks the turn failed before idle and never sends a publication
 * recovery prompt whose result the review outcome can no longer reflect.
 */
export function messageInfoReportsAssistantError(info: unknown): boolean {
  return isRecord(info) && assistantErrorDetail(info.error) !== undefined;
}
