import type { SessionLogEntry } from '@/lib/code-reviews/session-log';
import type { CloudMessage } from '@/components/cloud-agent-next/legacy-session-types';
import type { StoredMessage, TextPart } from '@/components/cloud-agent-next/types';
import {
  applyWebhookRequestLogsCursor,
  decodeWebhookRequestLogsCursor,
  mergeWebhookRequestLogs,
  type WebhookRequestLogsSnapshot,
} from './webhook-request-logs-cursor';

function message(id: string, text: string): StoredMessage {
  const part: TextPart = {
    id: `part-${id}`,
    type: 'text',
    sessionID: 'ses-fixture',
    messageID: id,
    text,
  };
  return {
    info: {
      id,
      role: 'assistant',
      sessionID: 'ses-fixture',
      parentID: 'user-1',
      time: { created: 1, completed: 2 },
      modelID: 'fixture',
      providerID: 'fixture',
      mode: 'code',
      agent: 'code',
      path: { cwd: '/', root: '/' },
      cost: 0,
      tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
    },
    parts: [part],
  };
}

function log(messageText: string): SessionLogEntry {
  return { timestamp: '2026-01-01T00:00:00.000Z', eventType: 'info', message: messageText };
}

function legacyMessage(ts: number, text: string): CloudMessage {
  return { ts, type: 'assistant', say: 'text', text };
}

function snapshot(
  messages: StoredMessage[],
  logs: SessionLogEntry[],
  overrides: Partial<WebhookRequestLogsSnapshot> = {}
): WebhookRequestLogsSnapshot {
  return {
    logs,
    transcript: { version: 'v2', messages },
    processStatus: 'inprogress',
    logsReady: true,
    ...overrides,
  };
}

function firstCursor(messages: StoredMessage[], logs: SessionLogEntry[]): string {
  const next = applyWebhookRequestLogsCursor(snapshot(messages, logs));
  if (!next.nextCursor) throw new Error('Expected a cursor');
  return next.nextCursor;
}

function requireSnapshot(value: WebhookRequestLogsSnapshot | null): WebhookRequestLogsSnapshot {
  if (!value) throw new Error('Expected a merged snapshot');
  return value;
}
function loadedCursor(cached: WebhookRequestLogsSnapshot): string {
  if (!cached.nextCursor) throw new Error('Expected a cursor');
  return cached.nextCursor;
}

describe('webhook request logs cursor', () => {
  it('keeps the empty not-ready response shape and omits cursor fields', () => {
    const empty: WebhookRequestLogsSnapshot = {
      logs: [],
      transcript: null,
      processStatus: 'captured',
      logsReady: false,
    };
    expect(applyWebhookRequestLogsCursor(empty, 'k1:bad')).toEqual({
      logs: [],
      transcript: null,
      processStatus: 'captured',
      logsReady: false,
    });
  });

  it('returns the full snapshot when no cursor is supplied', () => {
    const messages = [message('m1', 'one'), message('m2', 'two')];
    const logs = [log('one'), log('two')];
    const result = applyWebhookRequestLogsCursor(snapshot(messages, logs));
    expect(result).toMatchObject({
      incremental: false,
      fromIndex: 0,
      logFromIndex: 0,
    });
    expect(result.transcript?.messages).toEqual(messages);
    expect(result.logs).toEqual(logs);
    expect(result.nextCursor).toBeTruthy();
  });

  it('transfers only appended tail messages and log entries', () => {
    const messages = [message('m1', 'one'), message('m2', 'two')];
    const logs = [log('one'), log('two')];
    const cursor = firstCursor(messages, logs);
    const appended = message('m3', 'three');
    const result = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('three')]),
      cursor
    );
    expect(result).toMatchObject({ incremental: true, fromIndex: 2, logFromIndex: 2 });
    expect(result.transcript?.messages).toEqual([appended]);
    expect(result.logs).toEqual([log('three')]);
  });

  it('returns empty deltas on unchanged polls', () => {
    const messages = [message('m1', 'one'), message('m2', 'two')];
    const logs = [log('one'), log('two')];
    const cursor = firstCursor(messages, logs);
    const result = applyWebhookRequestLogsCursor(
      snapshot([...messages], [...logs], { logs: [...logs] }),
      cursor
    );
    expect(result).toMatchObject({ incremental: true, fromIndex: 2, logFromIndex: 2 });
    expect(result.transcript?.messages).toEqual([]);
    expect(result.logs).toEqual([]);
  });

  it('resends from the mutable tail when the last message changes in place', () => {
    const first = message('m1', 'one');
    const tail = message('m2', 'two');
    const logs = [log('one'), log('two')];
    const cursor = firstCursor([first, tail], logs);
    const updatedTail = message('m2', 'two updated');
    const result = applyWebhookRequestLogsCursor(
      snapshot([first, updatedTail], [...logs, log('updated')]),
      cursor
    );
    expect(result).toMatchObject({ incremental: true, fromIndex: 1, logFromIndex: 2 });
    expect(result.transcript?.messages).toEqual([updatedTail]);
    expect(result.logs).toEqual([log('updated')]);
  });

  it('falls back to a full snapshot when only earlier logs are rewritten or shortened', () => {
    const messages = [message('m1', 'one'), message('m2', 'two')];
    const logs = [log('one'), log('two')];
    const cursor = firstCursor(messages, logs);

    const rewritten = applyWebhookRequestLogsCursor(
      snapshot([...messages], [log('changed'), log('two')]),
      cursor
    );
    expect(rewritten).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });
    expect(rewritten.transcript?.messages).toEqual(messages);
    expect(rewritten.logs).toEqual([log('changed'), log('two')]);

    const cached = requireSnapshot(
      mergeWebhookRequestLogs(undefined, applyWebhookRequestLogsCursor(snapshot(messages, logs)))
    );
    const replaced = requireSnapshot(mergeWebhookRequestLogs(cached, rewritten));
    expect(replaced).toBe(rewritten);
    expect(replaced.logs).toEqual([log('changed'), log('two')]);

    const shortened = applyWebhookRequestLogsCursor(
      snapshot([...messages], [log('one')]),
      loadedCursor(cached)
    );
    expect(shortened).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });
    expect(shortened.transcript?.messages).toEqual(messages);
    expect(shortened.logs).toEqual([log('one')]);

    const shortenedMerged = requireSnapshot(mergeWebhookRequestLogs(cached, shortened));
    expect(shortenedMerged).toBe(shortened);
    expect(shortenedMerged.logs).toEqual([log('one')]);
  });

  it('falls back to a full snapshot for malformed, earlier-rewritten, shortened, or version-switched cursors', () => {
    const first = message('m1', 'one');
    const second = message('m2', 'two');
    const logs = [log('one'), log('two')];
    const cursor = firstCursor([first, second], logs);

    const malformed = applyWebhookRequestLogsCursor(
      snapshot([first, second], logs),
      'not-a-cursor'
    );
    expect(malformed).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });
    expect(malformed.transcript?.messages).toEqual([first, second]);

    const rewritten = applyWebhookRequestLogsCursor(
      snapshot([message('m1', 'changed'), second], logs),
      cursor
    );
    expect(rewritten).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });
    expect(rewritten.transcript?.messages).toHaveLength(2);

    const shortened = applyWebhookRequestLogsCursor(snapshot([first], [log('one')]), cursor);
    expect(shortened).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });

    const versionSwitched = applyWebhookRequestLogsCursor(
      {
        logs,
        transcript: {
          version: 'v1',
          messages: [
            {
              ts: 1,
              type: 'assistant',
              say: 'text',
              text: 'legacy',
            },
          ],
        },
        processStatus: 'inprogress',
        logsReady: true,
      },
      cursor
    );
    expect(versionSwitched).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });
    expect(versionSwitched.transcript?.version).toBe('v1');
  });

  it('merges deltas without mutating cached arrays and preserves unchanged references', () => {
    const messages = [message('m1', 'one'), message('m2', 'two')];
    const logs = [log('one'), log('two')];
    const initial = requireSnapshot(
      mergeWebhookRequestLogs(undefined, applyWebhookRequestLogsCursor(snapshot(messages, logs)))
    );
    const cursor = initial.nextCursor;
    const appended = message('m3', 'three');
    const raw = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('three')]),
      cursor
    );
    const previousMessages = initial.transcript!.messages;
    const previousLogs = initial.logs;
    const merged = requireSnapshot(mergeWebhookRequestLogs(initial, raw));

    expect(merged.transcript?.messages).toEqual([...messages, appended]);
    expect(merged.logs).toEqual([...logs, log('three')]);
    expect(merged.transcript?.messages[0]).toBe(previousMessages[0]);
    expect(merged.transcript?.messages[1]).toBe(previousMessages[1]);
    expect(merged.logs[0]).toBe(previousLogs[0]);
    expect(merged.logs[1]).toBe(previousLogs[1]);
    expect(previousMessages).toHaveLength(2);
    expect(previousLogs).toHaveLength(2);

    const unchangedRaw = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('three')]),
      merged.nextCursor
    );
    expect(mergeWebhookRequestLogs(merged, unchangedRaw)).toBe(merged);

    const tailUpdated = message('m3', 'three updated');
    const tailRaw = applyWebhookRequestLogsCursor(
      snapshot([...messages, tailUpdated], [...logs, log('three updated')]),
      merged.nextCursor
    );
    const tailMerged = requireSnapshot(mergeWebhookRequestLogs(merged, tailRaw));
    expect(tailMerged).not.toBe(merged);
    expect(tailMerged.transcript?.messages[0]).toBe(merged.transcript?.messages[0]);
    expect(tailMerged.transcript?.messages[1]).toBe(merged.transcript?.messages[1]);
    expect(tailMerged.transcript?.messages[2]).toBe(tailUpdated);
    expect(tailMerged.logs[0]).toBe(merged.logs[0]);

    const statusUpdated = requireSnapshot(
      mergeWebhookRequestLogs(
        merged,
        applyWebhookRequestLogsCursor(
          snapshot([...messages, appended], [...logs, log('three')], { processStatus: 'success' }),
          merged.nextCursor
        )
      )
    );
    expect(statusUpdated).not.toBe(merged);
    expect(statusUpdated.processStatus).toBe('success');
    expect(statusUpdated.transcript).toBe(merged.transcript);
    expect(statusUpdated.logs).toBe(merged.logs);
  });

  it('replaces a populated cache when merging a non-incremental full snapshot', () => {
    const staleMessages = [message('m1', 'one'), message('m2', 'two')];
    const staleLogs = [log('one'), log('two')];
    const cached = requireSnapshot(
      mergeWebhookRequestLogs(
        undefined,
        applyWebhookRequestLogsCursor(snapshot(staleMessages, staleLogs))
      )
    );

    const freshMessages = [message('m9', 'fresh')];
    const freshLogs = [log('fresh')];
    const full = applyWebhookRequestLogsCursor(snapshot(freshMessages, freshLogs));
    expect(full.incremental).toBe(false);
    const replaced = requireSnapshot(mergeWebhookRequestLogs(cached, full));
    expect(replaced).toBe(full);
    expect(replaced.transcript?.messages).toEqual(freshMessages);
    expect(replaced.logs).toEqual(freshLogs);

    const nextWithoutIncremental: WebhookRequestLogsSnapshot = {
      logs: freshLogs,
      transcript: { version: 'v2', messages: freshMessages },
      processStatus: 'inprogress',
      logsReady: true,
    };
    expect(mergeWebhookRequestLogs(cached, nextWithoutIncremental)).toBe(nextWithoutIncremental);

    const cursor = loadedCursor(cached);
    const rewritten = applyWebhookRequestLogsCursor(
      snapshot([message('m1', 'changed'), message('m2', 'two')], [...staleLogs, log('three')]),
      cursor
    );
    expect(rewritten.incremental).toBe(false);
    const rewrittenMerged = requireSnapshot(mergeWebhookRequestLogs(cached, rewritten));
    expect(rewrittenMerged).toBe(rewritten);
    expect(rewrittenMerged.transcript?.messages).toEqual([
      message('m1', 'changed'),
      message('m2', 'two'),
    ]);
    expect(rewrittenMerged.logs).toHaveLength(3);

    const shortened = applyWebhookRequestLogsCursor(
      snapshot([staleMessages[0]], [staleLogs[0]]),
      cursor
    );
    expect(shortened.incremental).toBe(false);
    const shortenedMerged = requireSnapshot(mergeWebhookRequestLogs(cached, shortened));
    expect(shortenedMerged).toBe(shortened);
    expect(shortenedMerged.transcript?.messages).toEqual([staleMessages[0]]);
    expect(shortenedMerged.logs).toEqual([staleLogs[0]]);

    const versionSwitched = applyWebhookRequestLogsCursor(
      {
        logs: freshLogs,
        transcript: {
          version: 'v1',
          messages: [{ ts: 1, type: 'assistant', say: 'text', text: 'legacy' }],
        },
        processStatus: 'inprogress',
        logsReady: true,
      },
      cursor
    );
    expect(versionSwitched.incremental).toBe(false);
    const switchedMerged = requireSnapshot(mergeWebhookRequestLogs(cached, versionSwitched));
    expect(switchedMerged).toBe(versionSwitched);
    expect(switchedMerged.transcript).toEqual({
      version: 'v1',
      messages: [{ ts: 1, type: 'assistant', say: 'text', text: 'legacy' }],
    });
    expect(switchedMerged.logs).toEqual(freshLogs);
  });

  it('preserves incompleteMessageCount on incremental v2 transcript deltas', () => {
    const messages = [message('m1', 'one')];
    const logs = [log('one')];
    const cursor = firstCursor(messages, logs);
    const appended = message('m2', 'two');

    const positive = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('two')], {
        transcript: { version: 'v2', messages: [...messages, appended], incompleteMessageCount: 2 },
      }),
      cursor
    );
    expect(positive).toMatchObject({ incremental: true, fromIndex: 1, logFromIndex: 1 });
    expect(positive.transcript).toEqual({
      version: 'v2',
      messages: [appended],
      incompleteMessageCount: 2,
    });

    const zero = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('two')], {
        transcript: { version: 'v2', messages: [...messages, appended], incompleteMessageCount: 0 },
      }),
      cursor
    );
    expect(zero.transcript).toEqual({
      version: 'v2',
      messages: [appended],
      incompleteMessageCount: 0,
    });

    const omitted = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('two')]),
      cursor
    );
    expect(omitted.transcript).toEqual({ version: 'v2', messages: [appended] });
    expect(omitted.transcript).not.toHaveProperty('incompleteMessageCount');
  });

  it('rebuilds v2 transcript metadata when incompleteMessageCount is introduced on an unchanged poll', () => {
    const messages = [message('m1', 'one')];
    const logs = [log('one')];
    const initial = requireSnapshot(
      mergeWebhookRequestLogs(undefined, applyWebhookRequestLogsCursor(snapshot(messages, logs)))
    );
    expect(initial.transcript).toEqual({ version: 'v2', messages });
    expect(initial.transcript).not.toHaveProperty('incompleteMessageCount');

    const raw = applyWebhookRequestLogsCursor(
      snapshot([...messages], [...logs], {
        transcript: { version: 'v2', messages: [...messages], incompleteMessageCount: 2 },
      }),
      loadedCursor(initial)
    );
    expect(raw).toMatchObject({ incremental: true, fromIndex: 1, logFromIndex: 1 });
    expect(raw.transcript).toEqual({
      version: 'v2',
      messages: [],
      incompleteMessageCount: 2,
    });
    expect(raw.logs).toEqual([]);

    const merged = requireSnapshot(mergeWebhookRequestLogs(initial, raw));
    expect(merged).not.toBe(initial);
    expect(merged.transcript).toEqual({
      version: 'v2',
      messages,
      incompleteMessageCount: 2,
    });
    expect(merged.transcript?.messages[0]).toBe(initial.transcript?.messages[0]);
    expect(merged.logs).toBe(initial.logs);
  });

  it('preserves incompleteMessageCount across merged incremental deltas and clears when absent', () => {
    const messages = [message('m1', 'one')];
    const logs = [log('one')];
    const initial = requireSnapshot(
      mergeWebhookRequestLogs(
        undefined,
        applyWebhookRequestLogsCursor(
          snapshot(messages, logs, {
            transcript: { version: 'v2', messages, incompleteMessageCount: 2 },
          })
        )
      )
    );
    expect(initial.transcript).toEqual({
      version: 'v2',
      messages,
      incompleteMessageCount: 2,
    });

    const appended = message('m2', 'two');
    const appendedRaw = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('two')], {
        transcript: { version: 'v2', messages: [...messages, appended], incompleteMessageCount: 2 },
      }),
      initial.nextCursor
    );
    const appendedMerged = requireSnapshot(mergeWebhookRequestLogs(initial, appendedRaw));
    expect(appendedMerged).not.toBe(initial);
    expect(appendedMerged.transcript).toEqual({
      version: 'v2',
      messages: [...messages, appended],
      incompleteMessageCount: 2,
    });
    expect(appendedMerged.transcript?.messages[0]).toBe(initial.transcript?.messages[0]);

    const updatedTail = message('m2', 'two updated');
    const tailRaw = applyWebhookRequestLogsCursor(
      snapshot([...messages, updatedTail], [...logs, log('two updated')], {
        transcript: {
          version: 'v2',
          messages: [...messages, updatedTail],
          incompleteMessageCount: 1,
        },
      }),
      appendedMerged.nextCursor
    );
    const tailMerged = requireSnapshot(mergeWebhookRequestLogs(appendedMerged, tailRaw));
    expect(tailMerged).not.toBe(appendedMerged);
    expect(tailMerged.transcript).toEqual({
      version: 'v2',
      messages: [...messages, updatedTail],
      incompleteMessageCount: 1,
    });
    expect(tailMerged.transcript?.messages[0]).toBe(appendedMerged.transcript?.messages[0]);
    expect(tailMerged.transcript?.messages[1]).toBe(updatedTail);

    const unchangedRaw = applyWebhookRequestLogsCursor(
      snapshot([...messages, updatedTail], [...logs, log('two updated')], {
        transcript: {
          version: 'v2',
          messages: [...messages, updatedTail],
          incompleteMessageCount: 1,
        },
      }),
      tailMerged.nextCursor
    );
    expect(unchangedRaw.incremental).toBe(true);
    expect(mergeWebhookRequestLogs(tailMerged, unchangedRaw)).toBe(tailMerged);

    const zeroRaw = applyWebhookRequestLogsCursor(
      snapshot([...messages, updatedTail], [...logs, log('two updated')], {
        transcript: {
          version: 'v2',
          messages: [...messages, updatedTail],
          incompleteMessageCount: 0,
        },
      }),
      tailMerged.nextCursor
    );
    const zeroMerged = requireSnapshot(mergeWebhookRequestLogs(tailMerged, zeroRaw));
    expect(zeroMerged).not.toBe(tailMerged);
    expect(zeroMerged.transcript).toEqual({
      version: 'v2',
      messages: [...messages, updatedTail],
      incompleteMessageCount: 0,
    });
    expect(zeroMerged.logs).toBe(tailMerged.logs);

    const clearedRaw = applyWebhookRequestLogsCursor(
      snapshot([...messages, updatedTail], [...logs, log('two updated')]),
      zeroMerged.nextCursor
    );
    const clearedMerged = requireSnapshot(mergeWebhookRequestLogs(zeroMerged, clearedRaw));
    expect(clearedMerged).not.toBe(zeroMerged);
    expect(clearedMerged.transcript).toEqual({
      version: 'v2',
      messages: [...messages, updatedTail],
    });
    expect(clearedMerged.transcript).not.toHaveProperty('incompleteMessageCount');
    expect(clearedMerged.logs).toBe(zeroMerged.logs);
  });

  it('slices and reconstructs legacy v1 transcripts across appended, updated, and unchanged polls', () => {
    const first = legacyMessage(1, 'one');
    const second = legacyMessage(2, 'two');
    const legacySnapshot = (messages: CloudMessage[], logs: SessionLogEntry[]) => ({
      logs,
      transcript: { version: 'v1' as const, messages },
      processStatus: 'inprogress' as const,
      logsReady: true,
    });

    const initial = requireSnapshot(
      mergeWebhookRequestLogs(
        undefined,
        applyWebhookRequestLogsCursor(legacySnapshot([first, second], [log('one'), log('two')]))
      )
    );
    const previousMessages = initial.transcript!.messages;
    const previousLogs = initial.logs;

    const appended = legacyMessage(3, 'three');
    const appendedRaw = applyWebhookRequestLogsCursor(
      legacySnapshot([first, second, appended], [...previousLogs, log('three')]),
      loadedCursor(initial)
    );
    expect(appendedRaw).toMatchObject({ incremental: true, fromIndex: 2, logFromIndex: 2 });
    expect(appendedRaw.transcript).toEqual({ version: 'v1', messages: [appended] });
    expect(appendedRaw.logs).toEqual([log('three')]);

    const merged = requireSnapshot(mergeWebhookRequestLogs(initial, appendedRaw));
    expect(merged.transcript).toEqual({
      version: 'v1',
      messages: [first, second, appended],
    });
    expect(merged.logs).toEqual([log('one'), log('two'), log('three')]);
    expect(merged.transcript?.messages[0]).toBe(previousMessages[0]);
    expect(merged.transcript?.messages[1]).toBe(previousMessages[1]);
    expect(merged.logs[0]).toBe(previousLogs[0]);
    expect(merged.logs[1]).toBe(previousLogs[1]);
    expect(previousMessages).toHaveLength(2);
    expect(previousLogs).toHaveLength(2);

    const unchangedRaw = applyWebhookRequestLogsCursor(
      legacySnapshot([first, second, appended], [...previousLogs, log('three')]),
      loadedCursor(merged)
    );
    expect(unchangedRaw).toMatchObject({ incremental: true, fromIndex: 3, logFromIndex: 3 });
    expect(unchangedRaw.transcript).toEqual({ version: 'v1', messages: [] });
    expect(unchangedRaw.logs).toEqual([]);
    expect(mergeWebhookRequestLogs(merged, unchangedRaw)).toBe(merged);

    const updatedTail = legacyMessage(3, 'three updated');
    const tailRaw = applyWebhookRequestLogsCursor(
      legacySnapshot(
        [first, second, updatedTail],
        [...previousLogs, log('three'), log('tail updated')]
      ),
      loadedCursor(merged)
    );
    expect(tailRaw).toMatchObject({ incremental: true, fromIndex: 2, logFromIndex: 3 });
    expect(tailRaw.transcript).toEqual({ version: 'v1', messages: [updatedTail] });
    expect(tailRaw.logs).toEqual([log('tail updated')]);

    const tailMerged = requireSnapshot(mergeWebhookRequestLogs(merged, tailRaw));
    expect(tailMerged).not.toBe(merged);
    expect(tailMerged.transcript?.messages[0]).toBe(merged.transcript?.messages[0]);
    expect(tailMerged.transcript?.messages[1]).toBe(merged.transcript?.messages[1]);
    expect(tailMerged.transcript?.messages[2]).toBe(updatedTail);
    expect(tailMerged.logs[0]).toBe(merged.logs[0]);
    expect(tailMerged.logs[1]).toBe(merged.logs[1]);
  });

  it('rejects incremental deltas that cannot be applied to the cached snapshot', () => {
    const messages = [message('m1', 'one'), message('m2', 'two')];
    const logs = [log('one'), log('two')];
    const initial = requireSnapshot(
      mergeWebhookRequestLogs(undefined, applyWebhookRequestLogsCursor(snapshot(messages, logs)))
    );
    const appended = message('m3', 'three');
    const raw = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('three')]),
      initial.nextCursor
    );
    expect(raw.incremental).toBe(true);

    expect(mergeWebhookRequestLogs(undefined, raw)).toBeNull();
    expect(mergeWebhookRequestLogs({ ...initial, logsReady: false }, raw)).toBeNull();
    expect(
      mergeWebhookRequestLogs({ ...initial, transcript: { version: 'v1', messages: [] } }, raw)
    ).toBeNull();
    expect(mergeWebhookRequestLogs(initial, { ...raw, fromIndex: -1 })).toBeNull();
    expect(mergeWebhookRequestLogs(initial, { ...raw, logFromIndex: -1 })).toBeNull();
    expect(mergeWebhookRequestLogs(initial, { ...raw, fromIndex: 99 })).toBeNull();
    expect(mergeWebhookRequestLogs(initial, { ...raw, logFromIndex: 99 })).toBeNull();
    expect(mergeWebhookRequestLogs(initial, { ...raw, fromIndex: undefined })).toBeNull();
    expect(mergeWebhookRequestLogs(initial, { ...raw, logFromIndex: undefined })).toBeNull();

    const full = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('three')])
    );
    expect(mergeWebhookRequestLogs(undefined, full)).toBe(full);
  });

  it('bounds transferred work to the delta on a large transcript', () => {
    const messages = Array.from({ length: 200 }, (_, index) =>
      message(`m${index}`, `value ${index}`)
    );
    const logs = messages.map((_, index) => log(`value ${index}`));
    const cursor = firstCursor(messages, logs);
    const unchanged = applyWebhookRequestLogsCursor(snapshot(messages, logs), cursor);
    expect(unchanged.transcript?.messages).toHaveLength(0);
    expect(unchanged.logs).toHaveLength(0);

    const appended = message('m200', 'value 200');
    const delta = applyWebhookRequestLogsCursor(
      snapshot([...messages, appended], [...logs, log('value 200')]),
      cursor
    );
    expect(delta.incremental).toBe(true);
    expect(delta.transcript?.messages).toEqual([appended]);
    expect(delta.logs).toEqual([log('value 200')]);
  });

  it('rejects malformed cursor strings', () => {
    expect(decodeWebhookRequestLogsCursor('')).toBeNull();
    expect(decodeWebhookRequestLogsCursor('k1:v2:1:short:short:1:short:short')).toBeNull();
    expect(
      decodeWebhookRequestLogsCursor(
        'k3:v2:0:0000000000000000:0000000000000000:0:0000000000000000:0000000000000000'
      )
    ).toBeNull();
    for (const prefix of ['constructor', 'toString', '__proto__', 'hasOwnProperty']) {
      expect(
        decodeWebhookRequestLogsCursor(
          `${prefix}:v2:0:0000000000000000:0000000000000000:0:0000000000000000:0000000000000000`
        )
      ).toBeNull();
    }
  });

  it('encodes error-only cursors with a distinct k2 prefix', () => {
    const messages = [message('m1', 'one')];
    const logs: SessionLogEntry[] = [
      { timestamp: '2026-01-01T00:00:00.000Z', eventType: 'error', message: 'boom' },
    ];
    const all = applyWebhookRequestLogsCursor(snapshot(messages, logs));
    const errors = applyWebhookRequestLogsCursor(snapshot(messages, logs), undefined, {
      errorsOnly: true,
    });
    expect(all.nextCursor?.startsWith('k1:')).toBe(true);
    expect(errors.nextCursor?.startsWith('k2:')).toBe(true);
    expect(decodeWebhookRequestLogsCursor(errors.nextCursor ?? '')).toMatchObject({
      logScope: 'errors',
    });
  });

  it('falls back to a full snapshot when the cursor log scope does not match', () => {
    const messages = [message('m1', 'one')];
    const logs = [log('one')];
    const allCursor = firstCursor(messages, logs);
    const errorsCursor = applyWebhookRequestLogsCursor(snapshot(messages, logs), undefined, {
      errorsOnly: true,
    }).nextCursor;
    if (!errorsCursor) throw new Error('Expected a cursor');

    const k1WithErrors = applyWebhookRequestLogsCursor(snapshot(messages, logs), allCursor, {
      errorsOnly: true,
    });
    expect(k1WithErrors).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });
    expect(k1WithErrors.logs).toEqual(logs);
    expect(k1WithErrors.nextCursor?.startsWith('k2:')).toBe(true);

    const k2WithAll = applyWebhookRequestLogsCursor(snapshot(messages, logs), errorsCursor);
    expect(k2WithAll).toMatchObject({ incremental: false, fromIndex: 0, logFromIndex: 0 });
    expect(k2WithAll.logs).toEqual(logs);
    expect(k2WithAll.nextCursor?.startsWith('k1:')).toBe(true);
  });

  it('uses the empty log hashes for empty log arrays without a log cursor match', () => {
    const messages = [message('m1', 'one')];
    const first = applyWebhookRequestLogsCursor(snapshot(messages, []), undefined, {
      errorsOnly: true,
    });
    const decoded = decodeWebhookRequestLogsCursor(first.nextCursor ?? '');
    expect(decoded).toMatchObject({
      logScope: 'errors',
      logCount: 0,
      logHash: '811c9dc59e3779b9',
      logStableHash: '811c9dc59e3779b9',
    });

    const next = applyWebhookRequestLogsCursor(snapshot(messages, []), first.nextCursor, {
      errorsOnly: true,
    });
    expect(next).toMatchObject({ incremental: true, fromIndex: 1, logFromIndex: 0 });
    expect(next.logs).toEqual([]);
  });
});
