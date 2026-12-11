import {
  CommandDeliveredError,
  UserWebCommandError,
} from '@kilocode/cloud-agent-sdk/user-web-connection';

import {
  addTelemetryBreadcrumb,
  TELEMETRY_DESCRIPTION_KEY,
  type TelemetryDescription,
} from '@/lib/telemetry/error-sink';

type CliCommand = 'list_models' | 'list_directories' | 'list_agents';

/** The relay code for a request fenced against a session's previous owner. */
const SESSION_OWNER_CHANGED_CODE = 'SESSION_OWNER_CHANGED';

/** The relay's delivered literal for a session whose owner connection is gone. */
const SESSION_OWNER_NOT_FOUND_LITERAL = 'Session owner not found';

/**
 * True for the typed CLI lifecycle outcomes the calling hooks already render
 * or retry: the session's owner changed or vanished, so the command is
 * re-asked against the current owner (the SDK classifies both as its
 * retryable `transport` outcome, and each hook turns that into a React Query
 * retry plus its retryable UI state). Anything else — a plain transport
 * failure, another relay code, another delivered string — keeps its report.
 */
function isExpectedCliLifecycleCause(cause: unknown): boolean {
  if (cause instanceof UserWebCommandError) {
    return cause.code === SESSION_OWNER_CHANGED_CODE;
  }
  if (cause instanceof CommandDeliveredError) {
    return cause.message === SESSION_OWNER_NOT_FOUND_LITERAL;
  }
  return false;
}

/**
 * The rejection a CLI-command query throws for the SDK's retryable `transport`
 * outcome, so React Query owns the retry. The app-wide `QueryCache.onError`
 * reports it once, after the query's last retry failed: at warning level,
 * because a CLI that is offline or reconnecting is expected, under one stable
 * fingerprint per command, with the SDK's caught failure as `cause`.
 *
 * The expected owner-lifecycle causes above are the one exception: they
 * record a breadcrumb here and declare `report: 'none'`, so the query
 * reporter sends no event for an outcome the hook is already retrying and
 * rendering. The rejection itself is unchanged either way.
 */
export function cliCommandUnavailableError(
  command: CliCommand,
  message: string,
  cause: unknown
): Error {
  const expectedLifecycle = isExpectedCliLifecycleCause(cause);
  if (expectedLifecycle) {
    addTelemetryBreadcrumb({
      category: 'cli-command',
      message: `${command} unavailable (session owner lifecycle)`,
      level: 'warning',
      data: { 'error.operation': command },
    });
  }
  const telemetry: TelemetryDescription = {
    level: 'warning',
    fingerprint: ['cli-command-unavailable', command],
    tags: { 'error.subsystem': 'cli-command', 'error.operation': command },
    ...(expectedLifecycle ? { report: 'none' as const } : {}),
  };
  return Object.assign(new Error(message, { cause }), { [TELEMETRY_DESCRIPTION_KEY]: telemetry });
}
