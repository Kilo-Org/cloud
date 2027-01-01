/**
 * Create-session response parser.
 *
 * `create_session` is a session-scoped viewer command sent on the user-web
 * socket. Its success body is the strict `protocolVersion: 1` envelope
 * (see `createSessionResponseV1Schema`). Anything outside that shape — extra
 * fields, missing fields, the wrong protocol version, or a non-string
 * `sessionID` — is rejected; the relay is the source of truth for this
 * envelope and any drift must fail closed.
 *
 * The parser returns a `KiloSessionId`-branded `sessionID` so downstream
 * consumers cannot accidentally pass a cloud-agent session ID into a
 * session-scoped transport.
 */
import { createSessionResponseV1Schema } from './schemas';
import type { CreateRemoteSessionInput } from './transport';
import type { KiloSessionId } from './types';
import { CommandDeliveredError, type UserWebConnection } from './user-web-connection';

export { createSessionResponseV1Schema } from './schemas';
export type { CreateSessionResponseV1 } from './schemas';
export type { CreateRemoteSessionInput } from './transport';

/** Delivered error string for old-CLI strict-parse rejection of extended create_session. */
const INVALID_CREATE_SESSION_COMMAND = 'invalid create_session command';

/**
 * True when `create_session` failed because an old CLI's strict parser rejected
 * the extended wire shape. Non-clone extended-field creates degrade with one
 * bare `{ protocolVersion: 1 }` retry on exactly this error; supplying
 * `cloneFromKiloSessionId` suppresses that retry, because a bare retry would
 * create a fresh session instead of cloning.
 */
export function isInvalidCreateSessionCommand(error: unknown): boolean {
  return error instanceof CommandDeliveredError && error.message === INVALID_CREATE_SESSION_COMMAND;
}

/** `create_session` wire data: protocol v1 plus any defined inheritance fields. */
export type CreateSessionWireData = {
  protocolVersion: 1;
  agent?: string;
  model?: { providerID: string; modelID: string; variant?: string };
  orgId?: string;
  directory?: string;
  cloneFromKiloSessionId?: string;
  cloneUpToMessageId?: string;
};

/**
 * Build `create_session` wire data for both create paths (session-scoped and
 * connection-scoped). Every defined inheritance field is forwarded; the clone
 * cut travels only beside its clone source.
 */
export function buildCreateSessionWireData(
  input?: CreateRemoteSessionInput
): CreateSessionWireData {
  return {
    protocolVersion: 1,
    ...(input?.agent !== undefined ? { agent: input.agent } : {}),
    ...(input?.model !== undefined ? { model: input.model } : {}),
    ...(input?.orgId !== undefined ? { orgId: input.orgId } : {}),
    ...(input?.directory !== undefined ? { directory: input.directory } : {}),
    ...(input?.cloneFromKiloSessionId !== undefined
      ? {
          cloneFromKiloSessionId: input.cloneFromKiloSessionId,
          ...(input.cloneUpToMessageId !== undefined
            ? { cloneUpToMessageId: input.cloneUpToMessageId }
            : {}),
        }
      : {}),
  };
}

/**
 * True when the non-clone inheritance fields (`agent`, `model`, `orgId`,
 * `directory`) make the wire data differ from the bare
 * `{ protocolVersion: 1 }` form that every supported CLI accepts.
 *
 * The callers gate the clone fields (`cloneFromKiloSessionId`,
 * `cloneUpToMessageId`) separately, because a clone id must never take the
 * bare retry.
 */
export function hasExtendedCreateSessionFields(data: CreateSessionWireData): boolean {
  return (
    data.agent !== undefined ||
    data.model !== undefined ||
    data.orgId !== undefined ||
    data.directory !== undefined
  );
}

/**
 * Relay-side bound for a durable command identity (`mutationId`); a longer
 * value is rejected on the wire.
 */
const MAX_WIRE_MUTATION_ID_LENGTH = 128;

const BARE_MUTATION_ID_SUFFIX = ':bare';
const EXTENDED_MUTATION_ID_SUFFIX = ':ext';

/**
 * Longest caller create intent key whose `:bare` wire identity stays inside
 * {@link MAX_WIRE_MUTATION_ID_LENGTH}.
 */
export const MAX_CREATE_SESSION_MUTATION_ID_LENGTH =
  MAX_WIRE_MUTATION_ID_LENGTH - BARE_MUTATION_ID_SUFFIX.length;

/**
 * Derive the durable wire identities of one create intent.
 *
 * The extended attempt and the old-CLI bare retry MUST NOT share an identity:
 * the relay dedupes by mutationId and would replay the extended attempt's
 * stored `invalid create_session command` error to the bare retry. A caller
 * retry of the same intent reuses these identities, so the relay replays its
 * stored terminal result instead of dispatching a second command.
 *
 * Without a caller key both fields are `undefined` and the wire carries no
 * mutationId; the relay then falls back to a per-wire random correlation id.
 *
 * Throws for a key whose derived identity cannot fit the relay bound, so the
 * caller sees a clear error instead of an opaque wire rejection.
 */
export function createSessionWireMutationIds(mutationId: string | undefined): {
  extended: string | undefined;
  bare: string | undefined;
} {
  if (mutationId === undefined) return { extended: undefined, bare: undefined };
  if (mutationId.length > MAX_CREATE_SESSION_MUTATION_ID_LENGTH) {
    throw new Error(
      `Create intent key must be at most ${MAX_CREATE_SESSION_MUTATION_ID_LENGTH} characters`
    );
  }
  return {
    extended: `${mutationId}${EXTENDED_MUTATION_ID_SUFFIX}`,
    bare: `${mutationId}${BARE_MUTATION_ID_SUFFIX}`,
  };
}

export type CreateSessionParseResult =
  | { ok: true; kiloSessionId: KiloSessionId }
  | { ok: false; reason: 'invalid' };

/**
 * Parse a raw `create_session` response into a branded `KiloSessionId`.
 *
 * Returns `{ ok: true, kiloSessionId }` for a well-formed v1 envelope, or
 * `{ ok: false, reason: 'invalid' }` for any other input. Callers can use
 * the structured result to distinguish a malformed/oversized payload from a
 * transport-level failure.
 */
export function parseCreateSessionResponse(raw: unknown): CreateSessionParseResult {
  const parsed = createSessionResponseV1Schema.safeParse(raw);
  if (!parsed.success) return { ok: false, reason: 'invalid' };
  return { ok: true, kiloSessionId: parsed.data.sessionID };
}

/**
 * Result of `createRemoteSessionOnConnection` — the raw, unparsed
 * `create_session` reply. Callers should run it through
 * `parseCreateSessionResponse` to obtain a `KiloSessionId`. Exposed for
 * consistency with other SDK helpers that return the raw reply; success
 * here only means "the relay accepted and answered", not "the body is valid".
 */
export type CreateRemoteSessionRawResult = unknown;

/**
 * Shared `create_session` command runner for both session-scoped and
 * connection-scoped creates: builds the wire data and durable mutation IDs,
 * sends the extended attempt, and bare-retries old CLIs exactly once when
 * non-clone extended fields are present and no `cloneFromKiloSessionId` is
 * supplied. Supplying `cloneFromKiloSessionId` suppresses the bare retry even
 * alongside non-clone extended fields such as `agent`, because a bare retry
 * would create a fresh session instead of cloning.
 */
export async function executeCreateSessionCommand(
  send: (data: CreateSessionWireData, mutationId: string | undefined) => Promise<unknown>,
  input?: CreateRemoteSessionInput
): Promise<CreateRemoteSessionRawResult> {
  const data = buildCreateSessionWireData(input);
  // `directory` is an extended field; the `:bare` retry omits it for old CLIs.
  // Remove `:bare` when every supported CLI accepts it.
  const hasExtendedFields = hasExtendedCreateSessionFields(data);
  const hasCloneField = input?.cloneFromKiloSessionId !== undefined;
  const { extended: extendedMutationId, bare: bareMutationId } = createSessionWireMutationIds(
    input?.mutationId
  );
  try {
    return await send(data, extendedMutationId);
  } catch (error) {
    // A clone id must never take the bare retry because that would create a
    // fresh session instead of cloning.
    if (!hasCloneField && hasExtendedFields && isInvalidCreateSessionCommand(error)) {
      return send({ protocolVersion: 1 }, bareMutationId);
    }
    throw error;
  }
}

/**
 * Connection-scoped `create_session` for the `kilo remote` process-per-session
 * spawn flow. Unlike the session-scoped `createSession` in
 * `cli-live-transport.ts` (which fences the command to a known Kilo sessionId),
 * this helper targets a specific CLI viewer connection and omits any
 * `sessionId` on the wire — the CLI is expected to provision a fresh
 * `KiloSessionId` for the new remote CLI session.
 *
 * When `input.mutationId` is supplied it is forwarded on the wire as a durable
 * dedupe identity: the extended attempt uses `${key}:ext` and the old-CLI bare
 * retry uses `${key}:bare`. The two MUST NOT share an identity, because the
 * relay dedupes by mutationId and would replay the extended attempt's stored
 * `invalid create_session command` error to the bare retry. The bare retry is
 * skipped for clone creates (when `cloneFromKiloSessionId` is supplied), even
 * alongside non-clone extended fields, because it would create a fresh session
 * instead of cloning. When omitted, the wire carries no mutationId and the
 * relay falls back to a per-wire random correlation id.
 *
 * The returned promise resolves with the raw reply; the caller is responsible
 * for parsing the response shape. A delivered error response (string or
 * structured `UserWebCommandError`) rejects the promise; transport failures
 * (timeout, destroyed connection) reject with a plain `Error`. See
 * `CommandDeliveredError` and `UserWebCommandError` for the rejection
 * subclass contract.
 */
export async function createRemoteSessionOnConnection(
  connection: Pick<UserWebConnection, 'sendCommandToConnection'>,
  connectionId: string,
  input?: CreateRemoteSessionInput
): Promise<CreateRemoteSessionRawResult> {
  return executeCreateSessionCommand((data, mutationId) => {
    return connection.sendCommandToConnection({
      command: 'create_session',
      data,
      expectedConnectionId: connectionId,
      ...(mutationId !== undefined ? { mutationId } : {}),
    });
  }, input);
}

/**
 * Relay-emitted structured code for a same-key duplicate whose command is
 * already in flight or whose durable entry is still pending. The intent is NOT
 * terminal: the retry must keep the caller's operation key so it rides the same
 * durable identity and the relay replays the stored terminal result instead of
 * dispatching a second command. Callers classify it as retryable.
 */
export const COMMAND_ALREADY_PENDING_CODE = 'COMMAND_ALREADY_PENDING';
