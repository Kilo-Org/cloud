/**
 * Directory listing — connection-scoped `list_directories` request and strict
 * parse.
 *
 * `list_directories` is a connection-scoped viewer command sent on the user-web
 * socket. It lists one directory level beneath a CLI connection's launch
 * directory, resolving an optional `path` relative to that root. The returned
 * listing `path` and each `directories[].path` are relative to that same launch
 * directory (the fixed base, not the requested directory), and must stay below
 * it: rooted, drive-letter, UNC, or `..`-climbing paths are rejected.
 *
 * The success body is parsed with the strict `listDirectoriesV1Schema`; anything
 * outside that envelope (unknown keys, an over-limit entry array, an empty or
 * over-length entry string, an absolute or parent-climbing listing or entry
 * path, or protocol drift) fails closed as `invalid`.
 *
 * The helper never throws and never logs. It classifies every outcome so the
 * caller can distinguish a permanent "this CLI cannot answer" result
 * (`unsupported`) from a transient transport failure worth retrying
 * (`transport`).
 */
import {
  parseListCommandPayload,
  runListCommand,
  unsupportedCommandErrors,
} from './command-result';
import { listDirectoriesV1Schema } from './schemas';
import type { ListDirectoriesV1 } from './schemas';
import type { UserWebConnection } from './user-web-connection';

export type { ListDirectoriesV1 } from './schemas';

export type ListDirectoriesResult =
  | { ok: true; path: string; directories: ListDirectoriesV1['directories'] }
  | { ok: false; reason: 'unsupported' | 'invalid' }
  | { ok: false; reason: 'transport'; cause?: unknown };

/**
 * Request one directory level of a specific CLI connection.
 *
 * Sends one connection-scoped `list_directories` command with protocol version
 * 1 and an optional `path` (the CLI resolves it relative to its launch
 * directory), then classifies the outcome. The resolved `path` and every
 * `directories[].path` are relative to the connection's launch directory, not
 * the requested directory, and must remain below it; rooted, drive-letter,
 * UNC, or `..`-climbing paths fail closed as `invalid`.
 *
 * - Resolved and schema-valid → `{ ok: true, path, directories }`.
 * - Resolved but outside the strict schema → `{ ok: false, reason: 'invalid' }`.
 * - Resolved but the strict parse throws unexpectedly → `{ ok: false,
 *   reason: 'transport' }`; the parse never escapes the helper.
 * - Rejected with an old-CLI unknown-command or invalid-request string, or a
 *   non-retryable relay code, or `CLI_UPGRADE_REQUIRED` → `{ ok: false,
 *   reason: 'unsupported' }`.
 * - Rejected with any other delivered string (including `failed to list
 *   directories` and `invalid list_directories path`), a retryable relay
 *   code, or a transport-level failure → `{ ok: false, reason: 'transport' }`.
 *
 * A `transport` outcome carries the caught failure as `cause`, so a caller
 * that reports it can attach what actually went wrong.
 *
 * Never throws and never logs.
 */
export async function listDirectoriesOnConnection(
  connection: Pick<UserWebConnection, 'sendCommandToConnection'>,
  connectionId: string,
  path?: string
): Promise<ListDirectoriesResult> {
  const outcome = await runListCommand<{
    path: string;
    directories: ListDirectoriesV1['directories'];
  }>({
    send: () =>
      connection.sendCommandToConnection({
        command: 'list_directories',
        data: { protocolVersion: 1, ...(path ? { path } : {}) },
        expectedConnectionId: connectionId,
      }),
    unsupportedDeliveredErrors: unsupportedCommandErrors(
      'list_directories',
      'invalid list_directories request'
    ),
    parse: parseListCommandPayload(listDirectoriesV1Schema, data => ({
      path: data.path,
      directories: data.directories,
    })),
  });
  if (!outcome.ok) return outcome;
  return { ok: true, ...outcome.value };
}
