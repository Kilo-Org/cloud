import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import { once } from 'node:events';
import type { AddressInfo } from 'node:net';
import type { PlatformIntegration, User } from '@kilocode/db';
import type { Message, Thread } from 'chat';
import { z } from 'zod';
import { stsServiceToken, stsServiceTokenFrom } from '@kilocode/web-shared/lib/sts-service-tokens';
import { generateApiToken } from '@/lib/auth/kilo-token-signing';
import { lookupBotGrant } from '@/lib/bot-grants';
import type * as AgentRunner from './agent-runner';

/**
 * The app origin the sender reads. It is filled with the fixture's ephemeral loopback port before
 * the runner is imported, so the suite never competes for a fixed port.
 */
let mockAppUrl = '';
/** Imported once the origin is known: `APP_URL` is read at module load. */
let runBotAgent: typeof AgentRunner.runBotAgent;

jest.mock('@kilocode/web-shared/lib/constants', () => ({
  ...jest.requireActual<Record<string, unknown>>('@kilocode/web-shared/lib/constants'),
  get APP_URL() {
    return mockAppUrl;
  },
}));

jest.mock('@kilocode/web-shared/lib/sts-service-tokens', () => ({
  stsServiceToken: jest.fn(),
  stsServiceTokenFrom: jest.fn(),
}));
jest.mock('@/lib/bot-grants', () => ({ lookupBotGrant: jest.fn() }));
jest.mock('@/lib/auth/kilo-token-signing', () => ({
  generateApiToken: jest.fn(async () => 'legacy-inference-token'),
  generateCloudAgentWorkflowToken: jest.fn(),
  TOKEN_EXPIRY: { oneHour: 3600 },
}));
jest.mock('@/lib/auth/cloud-agent-workflow-user', () => ({
  prepareCloudAgentWorkflowUser: jest.fn(),
}));
jest.mock('@/lib/bot/tools/spawn-cloud-agent-session', () => {
  const { z: zod } = jest.requireActual<{ z: typeof z }>('zod');
  return {
    __esModule: true,
    default: jest.fn(),
    spawnCloudAgentInputSchema: zod.object({
      githubRepo: zod.string().optional(),
      gitlabProject: zod.string().optional(),
      prompt: zod.string(),
      mode: zod.string(),
    }),
  };
});
jest.mock('@/lib/bot/platforms', () => ({
  getBotPlatform: async () => ({
    platform: 'slack',
    documentationUrl: 'https://kilo.ai/docs',
    getConversationContext: async () => '',
    getRequesterInfo: async () => ({ displayName: 'Requester' }),
  }),
}));
jest.mock('@/lib/bot/platforms/github', () => ({
  getGitHubRepositoryReference: () => ({ fullName: 'Kilo-Org/cloud' }),
}));
jest.mock('@/lib/bot/model', () => ({ resolveBotRunModel: async () => 'fixture/model' }));
jest.mock('@/lib/bot/request-logging', () => ({
  linkBotRequestToSession: jest.fn(),
  recordBotRequestCloudAgentSession: jest.fn(),
  updateBotRequest: jest.fn(),
}));
jest.mock('@/lib/bot/state', () => ({ getBotState: jest.fn() }));
jest.mock('@/lib/cloud-agent-next/session-url', () => ({ buildSessionUrl: jest.fn() }));
jest.mock('@/lib/slack-bot/github-repository-context', () => ({
  getGitHubRepositoryContext: async () => null,
  formatGitHubRepositoriesForPrompt: () => '',
}));
jest.mock('@/lib/slack-bot/gitlab-repository-context', () => ({
  getGitLabRepositoryContext: async () => null,
  formatGitLabRepositoriesForPrompt: () => '',
}));
jest.mock('@kilocode/web-shared/lib/ai-gateway/is-free-model', () => ({
  isFreeModel: () => false,
}));
jest.mock('@sentry/nextjs', () => ({ captureException: jest.fn() }));
jest.mock(
  'chat',
  () => ({
    Actions: jest.fn(),
    Card: jest.fn(),
    CardText: jest.fn(),
    LinkButton: jest.fn(),
    Section: jest.fn(),
  }),
  { virtual: true }
);

type Received = { method?: string; url?: string; headers: IncomingHttpHeaders; model: unknown };
let server: Server;
let received: Received[];

beforeAll(async () => {
  server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = z
      .object({ model: z.string() })
      .safeParse(JSON.parse(Buffer.concat(chunks).toString()));
    received.push({
      method: request.method,
      url: request.url,
      headers: request.headers,
      model: body.success ? body.data.model : null,
    });
    response.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        id: 'fixture',
        object: 'chat.completion',
        created: 1,
        model: 'fixture/model',
        choices: [
          {
            index: 0,
            message: { role: 'assistant', content: 'legacy answer' },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      })
    );
  });
  // The fixture takes an ephemeral loopback port, and only then does the sender learn its origin.
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  mockAppUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  ({ runBotAgent } = await import('./agent-runner'));
});

afterAll(() => server.close());

beforeEach(() => {
  received = [];
  jest.clearAllMocks();
});

afterEach(() => jest.restoreAllMocks());

it.each([
  { platform: 'slack', other: 'GITHUB_BOT_INFERENCE_TOKEN_ISSUER' },
  { platform: 'github', other: 'SLACK_BOT_INFERENCE_TOKEN_ISSUER' },
] as const)(
  'sends $platform inference with the existing credential while its selector is unset',
  async ({ platform, other }) => {
    const {
      SLACK_BOT_INFERENCE_TOKEN_ISSUER: _slack,
      GITHUB_BOT_INFERENCE_TOKEN_ISSUER: _github,
      ...rest
    } = process.env;
    // The other provider is armed, so only this provider's own selector decides the path.
    jest.replaceProperty(process, 'env', { ...rest, [other]: 'uts' });
    const sent = jest.spyOn(globalThis, 'fetch');
    const message = {
      id: 'message-1',
      text: 'What does this repository do?',
      author: {
        fullName: 'Requester',
        userName: 'requester',
        userId: 'actor-1',
        isBot: false,
        isMe: false,
      },
      raw: {},
    } as Message;
    const user = { id: 'user-1' } as User;

    const result = await runBotAgent({
      thread: { id: `${platform}:thread`, adapter: { name: platform } } as unknown as Thread,
      message,
      rawMessage: message,
      platformIntegration: {
        id: '00000000-0000-4000-8000-000000000001',
        platform,
        owned_by_organization_id: '00000000-0000-4000-8000-000000000002',
        owned_by_user_id: null,
        metadata: null,
      } as PlatformIntegration,
      user,
      botRequestId: 'request-1',
      prompt: message.text,
    });

    expect(result.finalText).toBe('legacy answer');
    expect(received).toHaveLength(1);
    expect(received[0]).toMatchObject({
      method: 'POST',
      url: '/api/openrouter/chat/completions',
      model: 'fixture/model',
      headers: {
        authorization: ['Bearer', 'legacy-inference-token'].join(' '),
        'x-kilocode-feature': 'bot',
        'x-kilocode-organizationid': '00000000-0000-4000-8000-000000000002',
      },
    });
    expect(generateApiToken).toHaveBeenCalledWith(
      user,
      { internalApiUse: true },
      { expiresIn: 3600 }
    );
    expect(lookupBotGrant).not.toHaveBeenCalled();
    expect(stsServiceToken).not.toHaveBeenCalled();
    expect(stsServiceTokenFrom).not.toHaveBeenCalled();
    expect(sent.mock.calls.map(([input]) => new Request(input).url)).toEqual([
      `${mockAppUrl}/api/openrouter/chat/completions`,
    ]);
  }
);
