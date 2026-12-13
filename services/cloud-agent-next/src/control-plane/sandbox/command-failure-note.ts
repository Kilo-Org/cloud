import type {
  ControlPlaneCommandFailure,
  ControlPlanePromptPayload,
} from '../../shared/control-plane-protocol.js';

const COMMAND_FAILURE_NOTE_KEY_PREFIX = 'command_failure_note:';
const COMMAND_FAILURE_NOTE_MAX_LENGTH = 2_000;
const COMMAND_FAILURE_NOTE_HEADER =
  'Some startup commands failed during session preparation. The session started anyway.';

function commandFailureKindLabel(kind: ControlPlaneCommandFailure['kind']): string {
  switch (kind) {
    case 'build':
      return 'Environment build command';
    case 'session_setup':
      return 'Session setup command';
    case 'start':
      return 'Start command';
  }
}

export function commandFailureNote(failures: readonly ControlPlaneCommandFailure[]): string {
  const lines = [COMMAND_FAILURE_NOTE_HEADER];
  for (const failure of failures) {
    const status =
      failure.terminationReason === undefined
        ? `exited ${failure.exitCode}`
        : failure.terminationReason;
    const output = failure.outputTail?.trim();
    lines.push(
      `${commandFailureKindLabel(failure.kind)} ${failure.index} (\`${failure.commandText}\`) ${status}.${
        output === undefined || output.length === 0 ? '' : ` Last output: ${output}`
      }`
    );
  }
  return lines.join('\n').slice(0, COMMAND_FAILURE_NOTE_MAX_LENGTH);
}

/**
 * The prompt with the note in its context, or null when the existing server
 * context leaves no room for it. The existing context is kept whole.
 */
export function promptWithCommandFailureNote(
  message: ControlPlanePromptPayload,
  note: string
): ControlPlanePromptPayload | null {
  const existing = message.context?.trim();
  if (existing === undefined || existing.length === 0) {
    return { ...message, context: note.slice(0, COMMAND_FAILURE_NOTE_MAX_LENGTH) };
  }
  const room = COMMAND_FAILURE_NOTE_MAX_LENGTH - existing.length - 2;
  if (room < COMMAND_FAILURE_NOTE_HEADER.length) return null;
  return { ...message, context: `${note.slice(0, room)}\n\n${existing}` };
}

/**
 * A session's note waits in storage, tagged with the route attempt that reported the failures, until
 * a prompt of that attempt carries it.
 */
type PendingCommandFailureNote = { attemptId: string; note: string };

type NoteStorage = Pick<DurableObjectStorage, 'get' | 'put' | 'delete'>;

function noteKey(sessionId: string): string {
  return `${COMMAND_FAILURE_NOTE_KEY_PREFIX}${sessionId}`;
}

/**
 * Stores the note for the attempt's failures. False when the attempt already has one: the wrapper
 * repeats `session.ready` for the same attempt, and that must not duplicate the note.
 */
export async function storeCommandFailureNote(
  storage: NoteStorage,
  sessionId: string,
  attemptId: string,
  failures: readonly ControlPlaneCommandFailure[]
): Promise<boolean> {
  const key = noteKey(sessionId);
  const existing = await storage.get<PendingCommandFailureNote>(key);
  if (existing?.attemptId === attemptId) return false;
  const note = commandFailureNote(failures);
  if (note.length === 0) return false;
  await storage.put(key, { attemptId, note } satisfies PendingCommandFailureNote);
  return true;
}

/** The note waiting for the attempt's first prompt; a note of an earlier attempt is not its own. */
export async function pendingCommandFailureNote(
  storage: NoteStorage,
  sessionId: string,
  attemptId: string
): Promise<string | null> {
  const pending = await storage.get<PendingCommandFailureNote>(noteKey(sessionId));
  return pending?.attemptId === attemptId ? pending.note : null;
}

/** Drops the attempt's note once a prompt carrying it was handed off. */
export async function consumeCommandFailureNote(
  storage: NoteStorage,
  sessionId: string,
  attemptId: string
): Promise<void> {
  const key = noteKey(sessionId);
  const pending = await storage.get<PendingCommandFailureNote>(key);
  if (pending?.attemptId !== attemptId) return;
  await storage.delete(key);
}

/** Drops the session's note, whatever its attempt: the route is gone. */
export async function forgetCommandFailureNote(
  storage: NoteStorage,
  sessionId: string
): Promise<void> {
  await storage.delete(noteKey(sessionId));
}
