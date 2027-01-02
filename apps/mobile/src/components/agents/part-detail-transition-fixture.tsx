/* eslint-disable max-lines -- the signed-out fixture renders both transition and diagnostics detail states with one harness. */
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Directory, File, Paths } from 'expo-file-system';
import { type StoredMessage, type ToolPart } from '@kilocode/cloud-agent-sdk';
import { useEffect, useState } from 'react';
import { View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTranslation } from 'react-i18next';

import { KeyboardFollowPane } from '@/components/keyboard-follow-pane';
import { ScreenHeader } from '@/components/screen-header';

import { ChatComposer } from './chat-composer';
import { MessageBubble } from './message-bubble';
import { useOpenPartDetail } from './open-part-detail-context';
import { PartDetailSheetHost } from './part-detail-sheet-host';
import { SessionMessageList } from './session-message-list';
import { cacheToolAttachment, clearToolCardImageCache } from './tool-card-image-cache';
import { ToolAttachmentSessionContext } from './tool-attachment-session-context';
import { ToolDetailScopeContext } from './tool-detail-scope-context';
import { toolDetailQueryKey, type ToolDetailScope } from './tool-part-detail-state';

const SESSION = 'part-detail-transition-fixture';
const PART = 'part-detail-transition-file';
const MEDIA_PART = 'part-detail-transition-image';
const EDIT_DIAGNOSTICS_PART = 'part-detail-transition-edit-diagnostics';
const WRITE_DIAGNOSTICS_PART = 'part-detail-transition-write-diagnostics';
const BASH_TERMINAL_PART = 'part-detail-transition-bash-terminal';
const GENERIC_TERMINAL_PART = 'part-detail-transition-generic-terminal';
const TOOL_DETAIL_PART = 'prt_part_detail_tool_detail';
const TOOL_DETAIL_MESSAGE = 'msg_part_detail_tool_detail';
const TOOL_DETAIL_MARKER = {
  version: 1 as const,
  revision: 4,
  omitted: ['output'],
  omittedCount: 1,
  omittedBytes: 4096,
};
const TOOL_DETAIL_SCOPE: ToolDetailScope = {
  userId: 'part-detail-transition-fixture-user',
  organizationId: null,
  cloudAgentSessionId: 'workspace_00000000-0000-4000-8000-000000000001',
};

function makeToolDetailPart(output: string, withMarker = false): ToolPart {
  const part: ToolPart = {
    id: TOOL_DETAIL_PART,
    sessionID: SESSION,
    messageID: TOOL_DETAIL_MESSAGE,
    type: 'tool',
    callID: 'tool-detail-call',
    tool: 'bash',
    state: {
      status: 'completed',
      input: { command: 'cat ./build.log', description: 'Read build log' },
      output,
      title: 'bash',
      metadata: {},
      time: { start: 0, end: 1 },
    },
  };
  if (withMarker) {
    Object.defineProperty(part, 'cloudDetail', {
      value: TOOL_DETAIL_MARKER,
      enumerable: true,
    });
  }
  return part;
}

const toolDetailPreviewPart = makeToolDetailPart('Preview of the stored build log.', true);
const toolDetailCompletePart = makeToolDetailPart('Complete build log output loaded from storage.');

function userMessage(id: string, text: string): StoredMessage {
  return {
    info: {
      id,
      sessionID: SESSION,
      role: 'user',
      time: { created: 0 },
      agent: 'fixture',
      model: { providerID: '', modelID: '' },
    },
    parts: [{ id: `${id}-text`, sessionID: SESSION, messageID: id, type: 'text', text }],
  };
}

const filePart: ToolPart = {
  id: PART,
  sessionID: SESSION,
  messageID: 'file-answer',
  type: 'tool',
  callID: 'file-call',
  tool: 'send_file',
  state: {
    status: 'completed',
    input: { path: '/tmp/random.txt' },
    output:
      'File random.txt delivered to the app.\nKeep this output visible until the sheet finishes closing.',
    title: 'Sent file: random.txt',
    metadata: {},
    time: { start: 0, end: 1 },
    attachments: [
      {
        id: 'fixture-file',
        sessionID: SESSION,
        messageID: 'file-answer',
        type: 'file',
        filename: 'random.txt',
        mime: 'text/plain',
        url: '',
      },
    ],
  },
};

/**
 * The same call while the file is still being written: no attachment and no
 * output yet, so the card and the sheet have only the input path to name the
 * file with.
 */
const pendingFilePart: ToolPart = {
  ...filePart,
  state: { status: 'running', input: { path: '/tmp/random.txt' }, time: { start: 0 } },
};

/**
 * A 96 by 72 blue gradient with a white disc, 8-bit RGB: visible at card size,
 * under a kilobyte, and decodable by every platform image loader. The tool card
 * paints the file these bytes are written to, so the fixture needs real image
 * bytes rather than a placeholder URI.
 */
const IMAGE_PNG_BASE64 =
  'iVBORw0KGgoAAAANSUhEUgAAAGAAAABICAIAAACGBWc0AAADOElEQVR42u2bPUxTURTH' +
  'z73vtZUPNamipICpRpIKhDjIR4IDiCS6mLigiU7sJLro7ujkpouGwTiKYUHDYOJXQZem' +
  'VYJBSmO1KWAgNgoU3n3XoYkL2GPL67mEnF86vnffyb//8399592KnjurwPwbW5iuYJdj' +
  'C1aoKCwQAguEYEsWqCjsIAQWCIEFQuAMQmAHIdiCFSoKOwiBMwiBHYTAAiGwQAicQQg8' +
  'MEPgFkNggRBsyQoVxbyDLAlNQdHeJNsbZfiwqA3Arzykfuh42o1/c9PLWrkmyxNX7q+b' +
  'unaVH863WNe67eKHPZl0JqbV2oaZIsXVB2YE6jwhbw74/v/4exObU0kDXjLQYpaEobN2' +
  'X8Qq6awbA76XM+rRG4e446h/KEoJty742hpkGef2Ray6/eLu802XUCMpBFB+hnrs8tQp' +
  '0NYgh3psyoJJW6wjLHtL7Kyt9EasxHf3Q4rIRXQOqvaL4f4SUrkIw/2+ar8gchBZBp07' +
  'VX5nbbNaRI5/VARlE82kLQGDZ+ydr/OXwQ57YtpVuuKVE2VQY9D7yzQGxdfliitEJFBr' +
  'yPvLtIVEeqXyAtFkUGvIywAq0BKSL6Yrfi8jctCxCrRYU5AiP4kmitV+79esDVB8uUQO' +
  'Wt2AmoDHa/7OawoH0WRQekVH6j2+UnpFExRP5KCZrI7Ue78mSQaRCPR5wQXY6VPY1jVp' +
  'BKJQKJuryJoExRNlkNYwFleX2j0z0VhcaQ17J4MAIJp0PRQomqToL6Acd+QdGIk6nhQ9' +
  'EnXyzl4cmCUyenLe7T6+o8eOyXk3kaG4fxWgnkmPxtShGmg+UqZGs4vuaExR1kz9VkMD' +
  'PHynLp+GrnDJGk2l3NGY0gCUNRt47aMBnsbU7KK+3llCZj9+rxIZF2jVAQBx+5mhV5YA' +
  '+2zRFRYXWxGZxj+pqZRedyo/PdwOk+/m80q/mtNvk+7RA6K5TpysE6GDosoHa5uQ+am/' +
  'LOnZJb2Q04W5qqk6ze/u0ADZHGRz+vXcth4RZvfAmd/dscthgRB4jyIC73JF4BZDYIEQ' +
  'WCAEziAEdhAC/+MQgR2EwBmEwA5CYIEQWCAEziAEdhACC4TAAiGYn0nvcv4AwOzZeiEt' +
  'ufMAAAAASUVORK5CYII=';

/**
 * The image-send variant of `filePart`: a completed call whose one attachment
 * is an image, the only shape that renders the tool card image surface.
 */
const imagePart: ToolPart = {
  id: MEDIA_PART,
  sessionID: SESSION,
  messageID: 'file-answer',
  type: 'tool',
  callID: 'image-call',
  tool: 'send_file',
  state: {
    status: 'completed',
    input: { path: '/tmp/screenshot.png' },
    output: 'Screenshot delivered to the app.',
    title: 'Sent image: screenshot.png',
    metadata: {},
    time: { start: 0, end: 1 },
    attachments: [
      {
        id: 'fixture-image',
        sessionID: SESSION,
        messageID: 'file-answer',
        type: 'file',
        filename: 'screenshot.png',
        mime: 'image/png',
        url: '',
      },
    ],
  },
};

/**
 * Completed Edit call carrying one ranged and one un-ranged severity-1 error,
 * plus a severity-2 warning that the detail sheet filters out.
 */
const editDiagnosticsPart: ToolPart = {
  id: EDIT_DIAGNOSTICS_PART,
  sessionID: SESSION,
  messageID: 'file-answer',
  type: 'tool',
  callID: 'edit-diagnostics-call',
  tool: 'edit',
  state: {
    status: 'completed',
    input: {
      filePath: 'src/diagnostics.ts',
      oldString: 'export const answer = 41;',
      newString: 'export const answer = 42;',
    },
    output: 'Edit applied.',
    title: 'Edit src/diagnostics.ts',
    metadata: {
      filediff: { file: 'src/diagnostics.ts' },
      diagnostics: {
        'src/diagnostics.ts': [
          {
            severity: 1,
            message: "Type 'number' is not assignable to type 'string'.",
            range: { start: { line: 3, character: 6 } },
          },
          {
            severity: 1,
            message: "Cannot find name 'missingValue'.",
          },
          {
            severity: 2,
            message: 'Unused variable warning.',
          },
        ],
      },
    },
    time: { start: 0, end: 1 },
  },
};

/**
 * Completed Write call carrying one ranged and one un-ranged severity-1 error,
 * plus a severity-2 warning that the detail sheet filters out.
 */
const writeDiagnosticsPart: ToolPart = {
  id: WRITE_DIAGNOSTICS_PART,
  sessionID: SESSION,
  messageID: 'file-answer',
  type: 'tool',
  callID: 'write-diagnostics-call',
  tool: 'write',
  state: {
    status: 'completed',
    input: {
      filePath: 'src/new-diagnostics.ts',
      content: "export const answer = '42';\n",
    },
    output: 'Write applied.',
    title: 'Write src/new-diagnostics.ts',
    metadata: {
      filediff: { file: 'src/new-diagnostics.ts' },
      diagnostics: {
        'src/new-diagnostics.ts': [
          {
            severity: 1,
            message: "Module has no exported member 'answer'.",
            range: { start: { line: 4, character: 13 } },
          },
          {
            severity: 1,
            message: 'This file is not included in the TypeScript project.',
          },
          {
            severity: 2,
            message: 'Prefer a const assertion here.',
          },
        ],
      },
    },
    time: { start: 0, end: 1 },
  },
};

const bashTerminalPart: ToolPart = {
  id: BASH_TERMINAL_PART,
  sessionID: SESSION,
  messageID: 'file-answer',
  type: 'tool',
  callID: 'bash-terminal-call',
  tool: 'bash',
  state: {
    status: 'completed',
    input: { command: 'npm run build' },
    output:
      '\u001B[32mcompiled successfully\u001B[0m\r\nDownloading 10%\rDownloading 50%\rDownloading 100%\n',
    title: 'bash',
    metadata: {},
    time: { start: 0, end: 1 },
  },
};

const genericTerminalPart: ToolPart = {
  id: GENERIC_TERMINAL_PART,
  sessionID: SESSION,
  messageID: 'file-answer',
  type: 'tool',
  callID: 'generic-terminal-call',
  tool: 'deploy_script',
  state: {
    status: 'completed',
    input: { script: 'deploy.sh' },
    output: '\u001B[31mdeploy: attempt 1 failed\u001B[0m\r\u001B[32mdeploy: complete\u001B[0m\n',
    title: 'deploy_script',
    metadata: {},
    time: { start: 0, end: 1 },
  },
};

function buildMessages(part: ToolPart, reply: string, messageId = 'file-answer'): StoredMessage[] {
  return [
    ...Array.from({ length: 6 }, (_, index) =>
      userMessage(`history-${index}`, 'Earlier message in the conversation.')
    ),
    userMessage('file-question', 'Generate a random file and send it to me'),
    {
      info: {
        id: messageId,
        sessionID: SESSION,
        role: 'assistant',
        time: { created: 0, completed: 1 },
        parentID: 'file-question',
        modelID: '',
        providerID: '',
        mode: 'code',
        agent: 'fixture',
        path: { cwd: '', root: '' },
        cost: 0,
        tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
      },
      parts: [
        part,
        {
          id: `${messageId}-text`,
          sessionID: SESSION,
          messageID: messageId,
          type: 'text',
          text: reply,
        },
      ],
    },
  ];
}
const messages = buildMessages(filePart, 'Sent random.txt to your app.');
// The unfinished variant carries no delivery claim, so the transcript agrees
// with its running tool row.
const runningMessages = buildMessages(pendingFilePart, 'Writing the file to send you.');
const mediaMessages = buildMessages(imagePart, 'Sent screenshot.png to your app.');
const editDiagnosticsMessages = buildMessages(editDiagnosticsPart, 'Edited src/diagnostics.ts.');
const writeDiagnosticsMessages = buildMessages(
  writeDiagnosticsPart,
  'Created src/new-diagnostics.ts.'
);
const bashTerminalMessages = buildMessages(bashTerminalPart, 'Ran the build.');
const genericTerminalMessages = buildMessages(genericTerminalPart, 'Ran deploy.sh.');
const toolDetailMessages = buildMessages(
  toolDetailPreviewPart,
  'Read the build log.',
  TOOL_DETAIL_MESSAGE
);
const unavailableCommand = () => Promise.resolve(false);
const ignoreAction = () => undefined;
const ignoreExit = () => Promise.resolve();

let mediaBlockerCleanupTimer: ReturnType<typeof setTimeout> | undefined = undefined;

function cancelMediaBlockerCleanup(): void {
  if (mediaBlockerCleanupTimer !== undefined) {
    clearTimeout(mediaBlockerCleanupTimer);
    mediaBlockerCleanupTimer = undefined;
  }
}

function deleteMediaBlockerBestEffort(blocker: File): void {
  try {
    blocker.delete();
  } catch {
    // Best-effort cleanup: the blocker may already be gone.
  }
}

/**
 * Put the tool card image cache behind `MEDIA_PART` into one settled state.
 *
 * `loaded` writes a real PNG and records its URI. `failed` leaves a regular
 * file where the cache directory belongs, so the directory create throws and
 * the part id stays latched. `superseded` resets the cache while the base64
 * write is still in flight, so that attempt publishes nothing (no URI, no
 * pending mark, no latch) into the next generation.
 *
 * The busy surface a card paints while its write is in flight is deliberately
 * not reachable here. That write resolves inside a single frame on an emulator
 * — a body large enough to notice either finishes before the next frame or
 * faults outright — so a fixture link cannot hold the state still, and marking
 * the part pending without a write would add a code path that only a fixture
 * takes. The mounted suite covers it instead, by deferring the real write.
 */
function seedMediaState(media: 'loaded' | 'failed' | 'superseded'): void {
  // A fresh generation: one target can run twice in one app process.
  clearToolCardImageCache();
  cancelMediaBlockerCleanup();
  const cacheDirectory = new Directory(Paths.cache, 'tool-card-images');
  const staleBlocker = new File(Paths.cache, 'tool-card-images');
  // An earlier pass in this process may have left the cache directory here (a
  // finished write) or a leftover blocker file; both must go before the file
  // that breaks the directory create can exist.
  if (media === 'failed' && cacheDirectory.exists) {
    cacheDirectory.delete();
  }
  if (staleBlocker.exists) {
    deleteMediaBlockerBestEffort(staleBlocker);
  }
  let blocker: File | undefined = undefined;
  if (media === 'failed') {
    blocker = new File(Paths.cache, 'tool-card-images');
    blocker.create({ intermediates: true });
  }
  cacheToolAttachment(SESSION, MEDIA_PART, {
    mime: 'image/png',
    filename: 'screenshot.png',
    dataUrl: `data:image/png;base64,${IMAGE_PNG_BASE64}`,
  });
  if (media === 'superseded') {
    // Reset while the base64 write is still in flight: the attempt must publish
    // nothing into the next generation.
    clearToolCardImageCache();
  }
  if (blocker) {
    // The cache probe runs on a later event-loop turn; keep the blocker in
    // place until it has attempted directory creation, then remove it
    // best-effort so later fixture generations are not left blocked.
    const doomed = blocker;
    mediaBlockerCleanupTimer = setTimeout(() => {
      mediaBlockerCleanupTimer = undefined;
      deleteMediaBlockerBestEffort(doomed);
    }, 0);
  }
}

function seedToolDetailQuery(
  client: QueryClient,
  toolDetail: 'loading' | 'too-large' | 'unavailable' | 'error' | 'complete'
): void {
  const queryKey = toolDetailQueryKey(
    TOOL_DETAIL_SCOPE,
    toolDetailPreviewPart,
    TOOL_DETAIL_MARKER.revision
  );
  if (toolDetail === 'loading') {
    // Leave the real query in flight in the cache so the loader shows its
    // loading state without issuing a signed-out request.
    void client.fetchQuery({
      queryKey,
      queryFn: () => new Promise<never>(() => undefined),
      staleTime: Infinity,
    });
    return;
  }
  const wire = (() => {
    if (toolDetail === 'too-large') {
      return { kind: 'too_large' as const, bytes: TOOL_DETAIL_MARKER.omittedBytes };
    }
    if (toolDetail === 'unavailable') {
      return { kind: 'not_found' as const };
    }
    if (toolDetail === 'error') {
      // The loader derives its retryable error state from a malformed answer;
      // Retry then runs the real request path.
      return { kind: 'unexpected' as const };
    }
    return {
      kind: 'found' as const,
      source: { version: 'v1' as const },
      revision: TOOL_DETAIL_MARKER.revision,
      part: toolDetailCompletePart,
    };
  })();
  client.setQueryData(queryKey, wire);
}

function ToolDetailFixture({
  toolDetail,
}: Readonly<{
  toolDetail: 'loading' | 'too-large' | 'unavailable' | 'error' | 'complete';
}>) {
  const [queryClient] = useState(() => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    seedToolDetailQuery(client, toolDetail);
    return client;
  });
  return (
    <QueryClientProvider client={queryClient}>
      <ToolAttachmentSessionContext.Provider value={SESSION}>
        <ToolDetailScopeContext.Provider value={TOOL_DETAIL_SCOPE}>
          <PartDetailSheetHost messages={toolDetailMessages}>
            <OpenInitialPart partId={TOOL_DETAIL_PART} />
          </PartDetailSheetHost>
        </ToolDetailScopeContext.Provider>
      </ToolAttachmentSessionContext.Provider>
    </QueryClientProvider>
  );
}

function OpenInitialPart({ partId }: Readonly<{ partId: string | undefined }>) {
  const open = useOpenPartDetail();
  useEffect(() => {
    if (partId !== undefined) {
      open?.(partId);
    }
  }, [open, partId]);
  return null;
}

/**
 * Development fixture for the part-detail transition, opened through the app's
 * dev deep link. Uses the real transcript, composer and sheet; sends nothing.
 * `state: 'running'` renders the same call before its file exists, so the sheet
 * and the row have only the input path to name the file with.
 *
 * `media` swaps the transcript for a completed image send and opens the sheet on
 * it, so the tool card's settled image surfaces are reachable without a live
 * session: `loaded` paints the cached PNG, `failed` shows the unavailable row.
 * Both `failed` and `superseded` render that same row; they differ only in cache
 * state, and only a device can produce either one, because a failed write
 * latches the part id while a write superseded by a cache reset publishes
 * nothing at all — no URI, no pending mark, no latch.
 *
 * These are capture and inspection states, not gate cells: `failed` and
 * `superseded` differ only in a cache directory the screen never shows, so a
 * design gate comparison would read them as one identical cell.
 */
export function PartDetailTransitionFixture({
  initialPartId,
  state = 'completed',
  media,
  toolDetail,
}: Readonly<{
  initialPartId?: string;
  state?: 'completed' | 'running';
  media?: 'loaded' | 'failed' | 'superseded';
  toolDetail?: 'loading' | 'too-large' | 'unavailable' | 'error' | 'complete';
}> = {}) {
  const { t } = useTranslation();
  const { bottom } = useSafeAreaInsets();
  const running = state === 'running';
  useEffect(() => {
    if (running || toolDetail !== undefined) {
      return;
    }
    cacheToolAttachment(SESSION, PART, {
      mime: 'text/plain',
      filename: 'random.txt',
      dataUrl: 'data:text/plain;base64,SGVsbG8K',
    });
  }, [running, toolDetail]);
  useEffect(() => {
    if (media !== undefined) {
      seedMediaState(media);
    }
  }, [media]);
  if (toolDetail !== undefined) {
    return <ToolDetailFixture toolDetail={toolDetail} />;
  }
  let shownMessages = messages;
  if (state === 'running') {
    shownMessages = runningMessages;
  }
  if (media !== undefined) {
    shownMessages = mediaMessages;
  }
  const isDiagnosticsRequest =
    initialPartId === EDIT_DIAGNOSTICS_PART || initialPartId === WRITE_DIAGNOSTICS_PART;
  const isTerminalRequest =
    initialPartId === BASH_TERMINAL_PART || initialPartId === GENERIC_TERMINAL_PART;
  const overriddenPartId =
    media === undefined && !running && (isDiagnosticsRequest || isTerminalRequest)
      ? initialPartId
      : undefined;
  const diagnosticsPartId =
    isDiagnosticsRequest && media === undefined && !running ? initialPartId : undefined;
  if (overriddenPartId === BASH_TERMINAL_PART) {
    shownMessages = bashTerminalMessages;
  } else if (overriddenPartId === GENERIC_TERMINAL_PART) {
    shownMessages = genericTerminalMessages;
  } else if (diagnosticsPartId === EDIT_DIAGNOSTICS_PART) {
    shownMessages = editDiagnosticsMessages;
  } else if (diagnosticsPartId === WRITE_DIAGNOSTICS_PART) {
    shownMessages = writeDiagnosticsMessages;
  }
  let openedPartId = initialPartId;
  if (media !== undefined) {
    openedPartId = MEDIA_PART;
  } else if (isDiagnosticsRequest || isTerminalRequest) {
    openedPartId = overriddenPartId;
  }
  // The media variants exist to show the sheet's attachment surface. The
  // transcript and composer behind it belong to the chat fixture and are not
  // part of what those states measure, so they stay out of this variant.
  const behindSheet =
    media === undefined ? (
      <View className="flex-1 bg-background">
        <ScreenHeader title={t('common.chat')} />
        <KeyboardFollowPane>
          <SessionMessageList
            sessionId={SESSION}
            items={shownMessages.map(message => ({ type: 'message' as const, message }))}
            keyExtractor={item => item.message.info.id}
            getMessageId={item => item.message.info.id}
            hasOlderMessages={false}
            isLoadingOlderMessages={false}
            olderMessagesError={null}
            olderMessagesOmittedItemCount={0}
            onLoadOlderMessages={ignoreAction}
            renderItem={({ item }) => <MessageBubble message={item.message} />}
          />
          <ChatComposer
            onSend={ignoreAction}
            onSendCommand={unavailableCommand}
            onCreateSession={unavailableCommand}
            onRestartSession={unavailableCommand}
            onExitSession={ignoreExit}
            sendDisabled
            model="fixture"
            variant=""
            modelOptions={[]}
            onModelSelect={ignoreAction}
            modelLocked
            attachmentsEnabled={false}
          />
        </KeyboardFollowPane>
        <View style={{ height: bottom }} />
      </View>
    ) : null;

  return (
    <ToolAttachmentSessionContext.Provider value={SESSION}>
      <PartDetailSheetHost messages={shownMessages}>
        <OpenInitialPart partId={openedPartId} />
        {behindSheet}
      </PartDetailSheetHost>
    </ToolAttachmentSessionContext.Provider>
  );
}
