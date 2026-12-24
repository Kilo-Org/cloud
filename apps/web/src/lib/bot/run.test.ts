const mockGetBotPlatform = jest.fn();
const mockRunBotAgentFn = jest.fn();
const mockCreateBotRequestFn = jest.fn();
const mockUpdateBotRequestFn = jest.fn();
const mockExtractAndUploadAttachmentsFn = jest.fn();
const mockDiscardUploadedAttachmentsFn = jest.fn();

function runBotAgent(...args: unknown[]) {
  return mockRunBotAgentFn(...args);
}

function createBotRequest(...args: unknown[]) {
  return mockCreateBotRequestFn(...args);
}

function updateBotRequest(...args: unknown[]) {
  return mockUpdateBotRequestFn(...args);
}

function extractAndUploadAttachments(...args: unknown[]) {
  return mockExtractAndUploadAttachmentsFn(...args);
}

function discardUploadedAttachments(...args: unknown[]) {
  return mockDiscardUploadedAttachmentsFn(...args);
}

jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: async (...args: unknown[]) => mockGetBotPlatform(...args),
}));

jest.mock('@/lib/bot/agent-runner', () => ({
  runBotAgent,
}));

jest.mock('@/lib/bot/request-logging', () => ({
  createBotRequest,
  updateBotRequest,
}));

jest.mock('@/lib/bot/attachments', () => ({
  extractAndUploadAttachments,
  discardUploadedAttachments,
}));

jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));

import type { Message, Thread } from 'chat';
import type { PlatformIntegration, User } from '@kilocode/db';
import { processLinkedMessage } from './run';

const thread = {
  id: 'github:Kilo-Org/on-call:issue:37',
  adapter: { name: 'github' },
  post: jest.fn(async () => ({ id: 'posted-1' })),
  startTyping: jest.fn(async () => undefined),
} as unknown as Thread;

const message = {
  id: '55',
  text: '@kilocode-dev please fix the build',
  author: { fullName: 'rso-dev', isBot: false, isMe: false, userId: '42', userName: 'rso-dev' },
  attachments: [],
} as unknown as Message;

const integration = {
  id: 'pi_1',
  platform: 'github',
  owned_by_organization_id: 'org_1',
  platform_installation_id: '98765',
} as PlatformIntegration;

const user = { id: 'user_1' } as User;

function createBotPlatform(overrides: Record<string, unknown> = {}) {
  return {
    authorizeBotActions: jest.fn(async () => ({ allowed: true })),
    startProcessingIndicator: jest.fn(async () => jest.fn(async () => undefined)),
    withAuthContext: jest.fn(async ({ fn }: { fn: () => Promise<unknown> }) => await fn()),
    ...overrides,
  };
}

beforeEach(() => {
  jest.clearAllMocks();
  mockExtractAndUploadAttachmentsFn.mockResolvedValue(undefined);
  mockDiscardUploadedAttachmentsFn.mockResolvedValue(undefined);
  mockCreateBotRequestFn.mockResolvedValue('bot-request-1');
  mockRunBotAgentFn.mockResolvedValue({
    finalText: 'Done.',
    startedCloudAgentSession: false,
    collectedSteps: [],
    responseTimeMs: 12,
  });
});

test('a denied repository authorization replies and never starts the agent', async () => {
  mockGetBotPlatform.mockReturnValue(
    createBotPlatform({
      authorizeBotActions: jest.fn(async () => ({
        allowed: false,
        markdown: 'I could not confirm write access to `Kilo-Org/on-call`.',
      })),
    })
  );

  await processLinkedMessage({ thread, message, platformIntegration: integration, user });

  expect(thread.post).toHaveBeenCalledWith({
    markdown: 'I could not confirm write access to `Kilo-Org/on-call`.',
  });
  expect(mockCreateBotRequestFn).not.toHaveBeenCalled();
  expect(mockRunBotAgentFn).not.toHaveBeenCalled();
});

test('an allowed repository authorization runs the agent with the triggering login', async () => {
  const botPlatform = createBotPlatform();
  mockGetBotPlatform.mockReturnValue(botPlatform);

  await processLinkedMessage({ thread, message, platformIntegration: integration, user });

  expect(botPlatform.authorizeBotActions).toHaveBeenCalledWith({
    thread,
    message,
    platformIntegration: integration,
  });
  expect(mockCreateBotRequestFn).toHaveBeenCalledWith(
    expect.objectContaining({ platformUserId: '42' })
  );
  expect(mockRunBotAgentFn).toHaveBeenCalledWith(
    expect.objectContaining({ actorLogin: 'rso-dev', botRequestId: 'bot-request-1' })
  );
});

const uploadedAttachments = {
  attachments: { path: 'message-attachments', files: ['notes.md'] },
  objectKeys: ['user_1/cloud-agent/message-attachments/notes.md'],
  declinedFilenames: ['shot.png'],
};

test('a run that never starts a session discards its uploaded attachments', async () => {
  mockGetBotPlatform.mockReturnValue(createBotPlatform());
  mockExtractAndUploadAttachmentsFn.mockResolvedValue(uploadedAttachments);

  await processLinkedMessage({ thread, message, platformIntegration: integration, user });

  expect(mockRunBotAgentFn).toHaveBeenCalledWith(
    expect.objectContaining({
      attachments: uploadedAttachments.attachments,
      declinedAttachmentFilenames: ['shot.png'],
    })
  );
  expect(mockDiscardUploadedAttachmentsFn).toHaveBeenCalledWith('user_1', uploadedAttachments);
});

test('a started session keeps its uploaded attachments', async () => {
  mockGetBotPlatform.mockReturnValue(createBotPlatform());
  mockExtractAndUploadAttachmentsFn.mockResolvedValue(uploadedAttachments);
  mockRunBotAgentFn.mockResolvedValue({
    finalText: '',
    startedCloudAgentSession: true,
    collectedSteps: [],
    responseTimeMs: 5,
  });

  await processLinkedMessage({ thread, message, platformIntegration: integration, user });

  expect(mockDiscardUploadedAttachmentsFn).not.toHaveBeenCalled();
});

test('a run that throws discards the uploads the session never took', async () => {
  mockGetBotPlatform.mockReturnValue(createBotPlatform());
  mockExtractAndUploadAttachmentsFn.mockResolvedValue(uploadedAttachments);
  mockRunBotAgentFn.mockRejectedValue(new Error('model failure'));

  await processLinkedMessage({ thread, message, platformIntegration: integration, user });

  expect(mockDiscardUploadedAttachmentsFn).toHaveBeenCalledWith('user_1', uploadedAttachments);
});

const messageWithAttachment = {
  ...message,
  attachments: [{ type: 'file', name: 'notes.md', mimeType: 'text/plain' }],
} as unknown as Message;

test('the platform attachment fetcher bounds the message uploads', async () => {
  const fetchAttachmentUrl = jest.fn(async () => new Response('body'));
  mockGetBotPlatform.mockReturnValue(
    createBotPlatform({ createAttachmentUrlFetcher: jest.fn(async () => fetchAttachmentUrl) })
  );

  await processLinkedMessage({
    thread,
    message: messageWithAttachment,
    platformIntegration: integration,
    user,
  });

  expect(mockExtractAndUploadAttachmentsFn).toHaveBeenCalledWith(messageWithAttachment, 'user_1', {
    fetchAttachmentUrl,
  });
});

test('a failing platform attachment fetcher still forwards the message files', async () => {
  mockGetBotPlatform.mockReturnValue(
    createBotPlatform({
      createAttachmentUrlFetcher: jest.fn(async () => {
        throw new Error('no installation');
      }),
    })
  );
  mockExtractAndUploadAttachmentsFn.mockResolvedValue(uploadedAttachments);

  await processLinkedMessage({
    thread,
    message: messageWithAttachment,
    platformIntegration: integration,
    user,
  });

  expect(mockExtractAndUploadAttachmentsFn).toHaveBeenCalledWith(messageWithAttachment, 'user_1', {
    fetchAttachmentUrl: undefined,
  });
  expect(mockRunBotAgentFn).toHaveBeenCalledWith(
    expect.objectContaining({ attachments: uploadedAttachments.attachments })
  );
});

test('skips posting a duplicate thread reply when replyAlreadyPosted is true and still discards uploads', async () => {
  mockGetBotPlatform.mockReturnValue(createBotPlatform());
  mockExtractAndUploadAttachmentsFn.mockResolvedValue(uploadedAttachments);
  mockRunBotAgentFn.mockResolvedValue({
    finalText: '',
    replyAlreadyPosted: true,
    startedCloudAgentSession: false,
    collectedSteps: [],
    responseTimeMs: 8,
  });

  await processLinkedMessage({ thread, message, platformIntegration: integration, user });

  expect(thread.post).not.toHaveBeenCalled();
  expect(mockDiscardUploadedAttachmentsFn).toHaveBeenCalledWith('user_1', uploadedAttachments);
});

test('still attempts thread.post when the model returns empty finalText without replyAlreadyPosted', async () => {
  mockGetBotPlatform.mockReturnValue(createBotPlatform());
  mockRunBotAgentFn.mockResolvedValue({
    finalText: '',
    startedCloudAgentSession: false,
    collectedSteps: [],
    responseTimeMs: 8,
  });

  await processLinkedMessage({ thread, message, platformIntegration: integration, user });

  expect(thread.post).toHaveBeenCalledWith({ markdown: '' });
});
