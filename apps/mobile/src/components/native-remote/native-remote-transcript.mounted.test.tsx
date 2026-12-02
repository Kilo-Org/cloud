import { diffStoreRead, mount, press, text } from './native-remote-test-utils';
import { expect, it, vi } from 'vitest';
import { z } from 'zod';
import { act } from '@/test/renderer';
import { waitFor } from '@/test/render-with-providers';
import { nativeRemoteFixture, readySession, summary } from './native-remote.test-helpers';

vi.mock('sonner-native', () => ({ toast: { error: vi.fn() } }));

it('offers Changes only after the selected session is linked to a readable diff', async () => {
  diffStoreRead
    .mockReset()
    .mockResolvedValueOnce({ kind: 'unavailable' })
    .mockResolvedValueOnce({ kind: 'files', files: [] });
  const open = vi.fn<(sessionId: string) => void>();
  const fixture = nativeRemoteFixture();
  fixture.api.listSessions.mockResolvedValue({
    items: [summary, { ...summary, sessionID: 'ses-second' }],
    cursor: null,
  });
  const renderer = await mount(fixture.client, undefined, open);
  await press(renderer, 'ses-first');
  expect(text(renderer.root)).not.toContain('agentChat.sessionChanges.viewChanges');
  expect(diffStoreRead).toHaveBeenCalledExactlyOnceWith('ses-first');
  await press(renderer, 'ses-second');
  await waitFor(() => text(renderer.root).includes('agentChat.sessionChanges.viewChanges'));
  await press(renderer, 'agentChat.sessionChanges.viewChanges');
  expect(open).toHaveBeenCalledExactlyOnceWith('ses-second');
});

const renderedMessageSchema = z.object({
  info: z.object({ id: z.string() }),
  parts: z.array(z.object({ id: z.string(), type: z.string() }).passthrough()),
});

/** The marks the transcript puts around a displayed value, written as code points. */
const ISOLATE_OPEN = '\u2066';
const ISOLATE_CLOSE = '\u2069';
const FIRST_STRONG_OPEN = '\u2068';

it('reuses MessageBubble for files/tools/errors and keeps empty, incomplete and reset states distinct', async () => {
  const fixture = nativeRemoteFixture();
  const renderer = await mount(fixture.client);
  await press(renderer, 'ses-first');
  await act(() => fixture.publishSession('ses-first', { ...readySession, messages: [] }));
  expect(text(renderer.root)).toContain('agentChat.session.emptyTitle');
  await act(() =>
    fixture.publishSession('ses-first', {
      ...readySession,
      messages: [
        {
          seq: 1,
          message: {
            id: 'msg_user',
            type: 'user',
            text: 'Read this',
            time: { created: 1 },
            files: [{ data: 'aW1hZ2U=', mime: 'image/png', source: { type: 'inline' } }],
          },
        },
        {
          seq: 2,
          message: {
            id: 'msg_answer',
            type: 'assistant',
            time: { created: 2 },
            cost: 2,
            error: { type: 'provider', message: 'Provider unavailable' },
            content: [
              {
                type: 'tool',
                id: 'call',
                name: 'shell',
                state: { status: 'running', input: { command: 'pwd' } },
              },
              { type: 'text', text: 'Answer' },
            ],
          },
        },
      ],
    })
  );
  const bubbles = renderer.root.findAllByType('MessageBubble');
  const messages = bubbles.map(node => renderedMessageSchema.parse(node.props.message));
  expect(messages.map(message => message.info.id)).toEqual(['msg_user', 'msg_answer']);
  expect(messages[0]?.parts[1]).toMatchObject({
    type: 'file',
    url: 'data:image/png;base64,aW1hZ2U=',
  });
  expect(bubbles[1]?.props).toMatchObject({
    retryAvailable: false,
    message: {
      info: { cost: 2, error: { data: { message: 'Provider unavailable' } } },
      parts: [
        { type: 'tool', tool: 'bash', state: { status: 'running' } },
        { type: 'text', text: 'Answer' },
      ],
    },
  });
  await act(() =>
    fixture.publishSession('ses-first', {
      ...readySession,
      connection: 'disconnected',
      runnerConnected: false,
      error: 'Native transcript replay reset required',
    })
  );
  expect(text(renderer.root)).toContain('Snapshot hello');
  expect(text(renderer.root)).toContain('Native transcript replay reset required');
  await act(() =>
    fixture.publishSession('ses-first', {
      ...readySession,
      messages: readySession.messages.map(item => ({ ...item, incomplete: true })),
    })
  );
  // A missing part reads as a localized gap banner, never as a raw id list.
  expect(text(renderer.root)).toContain('nativeRemote.recoveryGaps');
  expect(text(renderer.root)).toContain('common.retry');
  expect(text(renderer.root)).not.toContain('msg_snapshot');
  expect(text(renderer.root)).not.toContain('agentChat.session.emptyTitle');
  expect(renderer.root.findAllByType('MessageBubble')).toHaveLength(0);
});

it.each(['forbidden', 'session_deleted'])(
  'keeps %s distinct from an empty transcript',
  async failureCode => {
    const fixture = nativeRemoteFixture();
    const renderer = await mount(fixture.client);
    await press(renderer, 'ses-first');
    await act(() =>
      fixture.publishSession('ses-first', {
        ...readySession,
        session: undefined,
        messages: [],
        connection: 'disconnected',
        error: failureCode,
      })
    );
    expect(text(renderer.root)).toContain(failureCode);
    expect(text(renderer.root)).not.toContain('agentChat.session.emptyTitle');
  }
);

it('shows one unreadable notice instead of consent controls and keeps readable cards', async () => {
  const fixture = nativeRemoteFixture();
  const renderer = await mount(fixture.client);
  await press(renderer, 'ses-first');

  await act(() =>
    fixture.publishSession('ses-first', {
      ...readySession,
      pending: {
        permissions: [],
        questions: [],
        unreadableQuestions: [],
        unreadablePermissions: [{ requestId: 'perm-proof' }],
      },
    })
  );
  expect(text(renderer.root)).toContain('agentChat.permissionCard.unreadableTitle');
  expect(text(renderer.root)).not.toContain('agentChat.permissionCard.allowOnce');
  expect(
    renderer.root
      .findAllByType('Button')
      .map(node => text(node))
      .filter(label => label.startsWith('agentChat.permissionCard.'))
  ).toEqual([]);
  expect(renderer.root.findAll(node => node.props.accessibilityRole === 'alert')).toHaveLength(1);

  await act(() =>
    fixture.publishSession('ses-first', {
      ...readySession,
      pending: {
        permissions: [],
        questions: [],
        unreadableQuestions: [],
        unreadablePermissions: [],
      },
    })
  );
  expect(text(renderer.root)).not.toContain('agentChat.permissionCard.unreadableTitle');
  expect(renderer.root.findAll(node => node.props.accessibilityRole === 'alert')).toEqual([]);

  await act(() =>
    fixture.publishSession('ses-first', {
      ...readySession,
      pending: {
        permissions: [{ id: 'perm-readable', action: 'shell', resources: ['Run tests'] }],
        questions: [],
        unreadableQuestions: [],
        unreadablePermissions: [{ requestId: 'perm-proof' }],
      },
    })
  );
  const rendered = text(renderer.root);
  expect(rendered).toContain('agentChat.permissionCard.unreadableTitle');
  expect(rendered).toContain('shell');
  expect(rendered).toContain('Run tests');
  expect(rendered.indexOf('agentChat.permissionCard.unreadableTitle')).toBeLessThan(
    rendered.indexOf('agentChat.permissionCard.allowOnce')
  );
  expect(
    renderer.root
      .findAllByType('Button')
      .map(node => text(node))
      .filter(label => label.startsWith('agentChat.permissionCard.'))
  ).toEqual([
    'agentChat.permissionCard.allowOnce',
    'agentChat.permissionCard.alwaysAllow',
    'agentChat.permissionCard.deny',
  ]);
});

it('prints the permission action, resources and message as readable text', async () => {
  const fixture = nativeRemoteFixture();
  const renderer = await mount(fixture.client);
  await press(renderer, 'ses-first');
  await act(() =>
    fixture.publishSession('ses-first', {
      ...readySession,
      pending: {
        permissions: [
          {
            id: 'perm-bidi',
            action: 'shell\u202E',
            resources: ['/tmp/\u200Ex\nrm'],
            message: 'run\u0000it',
          },
        ],
        questions: [],
        unreadableQuestions: [],
        unreadablePermissions: [],
      },
    })
  );
  const rendered = text(renderer.root);

  // A format character prints as the text that names it, and the marks around
  // each value keep its reading order on a right-to-left screen. The action and
  // the resources are pinned left to right; the message takes the direction of
  // its own first strong character, so an English message still reads left to
  // right and an Arabic one keeps its own.
  expect(rendered).toContain(`${ISOLATE_OPEN}shell\\u202e${ISOLATE_CLOSE}`);
  expect(rendered).toContain(`${ISOLATE_OPEN}/tmp/\\u200ex\\nrm${ISOLATE_CLOSE}`);
  expect(rendered).toContain(`${FIRST_STRONG_OPEN}run\\x00it${ISOLATE_CLOSE}`);
  expect(rendered).not.toContain(`${ISOLATE_OPEN}run\\x00it${ISOLATE_CLOSE}`);
  expect(rendered).toContain('• ');
  expect(rendered).not.toContain('shell\u202E');
  expect(rendered).not.toContain('/tmp/\u200Ex');
  expect(rendered).not.toContain('run\u0000it');
});
