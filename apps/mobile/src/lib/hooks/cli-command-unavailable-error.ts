import { UserWebCommandError } from '@kilocode/cloud-agent-sdk/user-web-connection';
import {
  CLI_DISCONNECTED_ERROR,
  RELAY_ERROR_CODES,
  RELAY_ERROR_MESSAGES,
  SESSION_OWNER_NOT_FOUND_ERROR,
} from '@kilocode/session-ingest-contracts';

import {
  addTelemetryBreadcrumb,
  TELEMETRY_DESCRIPTION_KEY,
  type TelemetryDescription,
} from '@/lib/telemetry/error-sink';

type CliCommand = 'list_models' | 'list_directories' | 'list_agents';

/**
 * The relay codes for expected lifecycle outcomes: a request fenced against
 * a session's previous owner, an expired command, and a model-catalog
 * request already pending on the CLI.
 */
const EXPECTED_CLI_RELAY_CODES = new Set<string>([
  RELAY_ERROR_CODES.SESSION_OWNER_CHANGED,
  RELAY_ERROR_CODES.COMMAND_EXPIRED,
  RELAY_ERROR_CODES.CATALOG_REQUEST_PENDING,
]);

/**
 * The expected offline/transient literals, verbatim from the SDK and the
 * relay's delivered answers: a lost connection while reconnecting, a command
 * timeout, a socket that is not (yet) connected, a disconnected CLI socket,
 * an expired command, and a model-catalog request already pending on the
 * CLI. The SDK raises the first four as plain `Error`s (`rejectPending` /
 * `waitForOpen` / the command path in `user-web-connection.ts`) and delivers
 * the rest — `CLI disconnected`, `Command expired`, the pending catalog —
 * plus `Session owner not found` as delivered `CommandDeliveredError`s.
 */
const EXPECTED_CLI_LIFECYCLE_LITERALS = new Set<string>([
  SESSION_OWNER_NOT_FOUND_ERROR,
  'Connection lost during reconnect',
  'Command timed out',
  'WebSocket is not connected',
  'Connection disconnected',
  CLI_DISCONNECTED_ERROR,
  RELAY_ERROR_MESSAGES.COMMAND_EXPIRED,
  RELAY_ERROR_MESSAGES.CATALOG_REQUEST_PENDING,
]);

/**
 * True for the expected CLI lifecycle outcomes the calling hooks already
 * render or retry: the session's owner changed or vanished, the CLI is
 * offline or reconnecting, or the command timed out, expired, or duplicated
 * a pending catalog read — so the command is re-asked (the SDK classifies
 * these as its retryable `transport` outcome, and each hook turns that into
 * a React Query retry plus its retryable UI state). Anything else — another
 * relay code, another delivered string, an unrecognized failure — keeps its
 * report at warning level.
 */
function isExpectedCliLifecycleCause(cause: unknown): boolean {
  if (cause instanceof UserWebCommandError) {
    return EXPECTED_CLI_RELAY_CODES.has(cause.code);
  }
  if (cause instanceof Error) {
    return EXPECTED_CLI_LIFECYCLE_LITERALS.has(cause.message);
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
 * The expected lifecycle causes above are the one exception: they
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
      message: `${command} unavailable (expected CLI lifecycle)`,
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
