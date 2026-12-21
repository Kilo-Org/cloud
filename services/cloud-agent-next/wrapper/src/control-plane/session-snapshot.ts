import type { WrapperKiloClient } from '../kilo-api.js';
import type { ActivityReads } from './harness-activity.js';
import { KILO_ACTIVITY_MESSAGE_LIMIT } from '../kilo-api.js';
import {
  executionRetry,
  type SessionInteraction,
  type SessionObservation,
} from './session-supervisor.js';
import { mapWithConcurrency } from '../utils.js';

const MAX_ACTIVITY_DIRECTORIES = 64;
const SNAPSHOT_CONCURRENCY = 4;
const SNAPSHOT_REQUEST_CONCURRENCY = 8;

type KnownSession = { id: string; directory: string; messageIds: string[] };
type PendingRequest = {
  id: string;
  sessionID: string;
  blocking?: boolean;
  tool?: { messageID: string; callID: string };
};

/** Reads a bounded, complete observation; callers reject all partial failures. */
export async function readSessionSnapshot(input: {
  client: Pick<
    WrapperKiloClient,
    | 'listSessionMetadata'
    | 'getSessionStatuses'
    | 'getQuestions'
    | 'getPermissions'
    | 'getSuggestions'
    | 'getSessionDetails'
  > &
    ActivityReads;
  directory: string;
  observedDirectories: Iterable<string>;
  knownSessions: KnownSession[];
  signal: AbortSignal;
}): Promise<SessionObservation[]> {
  const { client, signal } = input;
  const metadata = await client.listSessionMetadata(signal);
  const sessions = new Map(metadata.map(item => [item.id, item]));
  const known = new Map(input.knownSessions.map(item => [item.id, item]));
  const directories = new Set([
    input.directory,
    ...input.observedDirectories,
    ...metadata.map(item => item.directory),
    ...input.knownSessions.map(item => item.directory),
  ]);
  if (directories.size > MAX_ACTIVITY_DIRECTORIES)
    throw new Error('Activity directory discovery exceeded its bounded window');
  const observations = new Map<string, SessionObservation>();
  const knownByDirectory = new Map<string, KnownSession[]>();
  for (const item of input.knownSessions) {
    const list = knownByDirectory.get(item.directory);
    if (list) list.push(item);
    else knownByDirectory.set(item.directory, [item]);
  }

  const directoryReads = await mapWithConcurrency(
    [...directories],
    SNAPSHOT_CONCURRENCY,
    async (directory, _index, directorySignal) => {
      const [statuses, questions, permissions, suggestions] = await Promise.all([
        client.getSessionStatuses(directory, directorySignal),
        client.getQuestions(directory, directorySignal),
        client.getPermissions(directory, directorySignal),
        client.getSuggestions(directory, directorySignal),
      ]);
      return {
        directory,
        statuses,
        pending: [...questions, ...permissions, ...suggestions] as PendingRequest[],
      };
    },
    signal
  );

  const sessionEntries: Array<{
    id: string;
    directory: string;
    status: 'busy' | 'retry' | 'idle';
    statusEntry: (typeof directoryReads)[number]['statuses'][string] | undefined;
    requests: PendingRequest[];
    knownMessageIds: string[];
  }> = [];
  for (const read of directoryReads) {
    const requestsBySession = new Map<string, PendingRequest[]>();
    for (const request of read.pending) {
      const list = requestsBySession.get(request.sessionID);
      if (list) list.push(request);
      else requestsBySession.set(request.sessionID, [request]);
    }
    const ids = new Set([
      ...Object.keys(read.statuses),
      ...read.pending.map(item => item.sessionID),
      ...(knownByDirectory.get(read.directory) ?? []).map(item => item.id),
    ]);
    for (const id of ids) {
      signal.throwIfAborted();
      const statusEntry = read.statuses[id];
      const status = statusEntry?.type ?? 'idle';
      if (status !== 'busy' && status !== 'retry' && status !== 'idle')
        throw new Error('Activity snapshot received unknown session status');
      sessionEntries.push({
        id,
        directory: read.directory,
        status,
        statusEntry,
        requests: requestsBySession.get(id) ?? [],
        knownMessageIds: known.get(id)?.messageIds ?? [],
      });
    }
  }

  const sessionReads = await mapWithConcurrency(
    sessionEntries,
    SNAPSHOT_REQUEST_CONCURRENCY,
    async (entry, _index, requestSignal) => {
      let details = sessions.get(entry.id);
      if (!details)
        details = await client.getSessionDetails(entry.id, entry.directory, requestSignal);
      if (details.directory !== entry.directory)
        throw new Error('Activity snapshot received mismatched execution directory');
      const messages = await client.getRecentActivity(entry.id, entry.directory, requestSignal);
      const byId = new Map(messages.map(message => [message.id, message]));
      const messageIds = new Set([
        ...entry.knownMessageIds,
        ...entry.requests.flatMap(request => (request.tool ? [request.tool.messageID] : [])),
        ...messages
          .filter(message => message.role === 'assistant' && message.time?.completed === undefined)
          .map(message => message.id),
      ]);
      return { entry, details, messages, byId, messageIds: [...messageIds] };
    },
    signal
  );

  const hydrationTasks: Array<{ sessionIndex: number; messageId: string }> = [];
  sessionReads.forEach((sessionRead, sessionIndex) => {
    for (const messageId of sessionRead.messageIds)
      hydrationTasks.push({ sessionIndex, messageId });
  });
  const hydratedMessages = await mapWithConcurrency(
    hydrationTasks,
    SNAPSHOT_REQUEST_CONCURRENCY,
    async (task, _index, requestSignal) => {
      const { entry } = sessionReads[task.sessionIndex];
      const message = await client.getMessageActivity(
        entry.id,
        entry.directory,
        task.messageId,
        requestSignal
      );
      if (message.sessionId !== entry.id || message.id !== task.messageId)
        throw new Error('Activity snapshot received mismatched message identity');
      return message;
    },
    signal
  );
  for (let index = 0; index < hydrationTasks.length; index++) {
    const task = hydrationTasks[index];
    sessionReads[task.sessionIndex].byId.set(task.messageId, hydratedMessages[index]);
  }

  for (const { entry, details, messages, byId } of sessionReads) {
    // A full window containing only queued user messages cannot establish where
    // older native work is. Never guess idle or no-progress from that window.
    if (
      messages.length === KILO_ACTIVITY_MESSAGE_LIMIT &&
      ![...byId.values()].some(message => message.role === 'assistant')
    ) {
      throw new Error('Activity message window cannot establish in-flight execution');
    }
    const interactions: SessionInteraction[] = entry.requests.map(request => ({
      id: request.id,
      blocking: request.blocking !== false,
      callID: request.tool?.callID,
    }));
    if (observations.has(entry.id))
      throw new Error('Activity session is executing in multiple directories');
    observations.set(entry.id, {
      id: entry.id,
      directory: entry.directory,
      parentID: details.parentID,
      status: entry.status,
      ...(entry.status === 'retry' && entry.statusEntry
        ? { retry: executionRetry(entry.statusEntry) }
        : {}),
      messages: [...byId.values()],
      interactions,
    });
  }
  // Retain ancestry only during reconciliation; the supervisor prunes idle metadata.
  return [
    ...metadata
      .filter(item => !observations.has(item.id))
      .map(item => ({ ...item, status: 'idle' as const, messages: [], interactions: [] })),
    ...observations.values(),
  ];
}
