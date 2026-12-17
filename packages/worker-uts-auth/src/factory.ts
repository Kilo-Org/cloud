import type { ServiceTokens, ServiceTokensExecutionContext } from '@kilocode/service-token-client';
import { STS_UTS_WORKFLOW_TOKEN_MINT } from '@kilocode/sts-contracts';
import {
  FactoryWorkflowGrantSchema,
  SANDBOX_V1_SCOPES,
  UTS_ENDPOINTS,
  UTS_WORKFLOW_TOKENS_PATH,
  WorkflowTokenResponseSchema,
  readCapped,
  type FactoryWorkflowGrant,
  type UtsEnvironment,
} from '@kilocode/uts-contracts';

const scope = SANDBOX_V1_SCOPES.use;
type Receipt =
  | { sandboxId: string; chatId?: never; messageId?: never }
  | { sandboxId: string; chatId: string; messageId: string };

/** The controller must atomically check the active grant, pinned intent and current attempt fence
 * on both operations. A retired attempt returns null, never a replacement owner's grant. */
export type FactoryAttempt = {
  attemptId: string;
  startedAtMs: number;
  fence: string;
  read(): Promise<{ grant: FactoryWorkflowGrant; fence: string; receipt: Receipt | null } | null>;
  record(fence: string, grantId: string, receipt: Receipt): Promise<boolean>;
};

type Write = { idempotencyKey: string };
type Turn = { model: string; unattendedMode: 'fail' };
type Chat = {
  id: string;
  info: { sandboxId: string };
  send(text: string, options: Turn & Write): Promise<{ messageId: string | null }>;
};
type Sandbox = {
  id: string;
  chats: {
    create(
      body: Turn & { prompt: string },
      options: Write
    ): Promise<{ chat: Chat; initialTurn: { messageId: string | null } }>;
  };
};

type FactoryClient = (options: {
  url: string;
  fetch: typeof fetch;
  scope: typeof scope;
  organizationId: string;
  token(scope: string): Promise<string>;
}) => {
  sandboxes: {
    create(
      body: { repositories: { platform: 'github'; fullName: string }[] },
      options: Write
    ): Promise<Sandbox>;
    get(id: string): Promise<Sandbox>;
  };
  chats: { get(id: string): Promise<Chat> };
};

export async function openFactoryAttempt(input: {
  environment: UtsEnvironment;
  sts: ServiceTokens;
  ctx: ServiceTokensExecutionContext;
  attempt: FactoryAttempt;
  createClient: FactoryClient;
  sandboxFetch: typeof fetch;
}) {
  const { attempt, environment } = input;
  const { attemptId, fence, startedAtMs } = attempt;
  if (environment !== 'development' || !fence || !/^[a-zA-Z0-9_-]{1,80}$/.test(attemptId)) {
    throw new Error('Factory dispatch is disabled or invalid');
  }
  const initial = await attempt.read();
  if (!initial || initial.fence !== fence) throw new Error('Inactive Factory attempt');
  const grant = FactoryWorkflowGrantSchema.parse(initial.grant);
  const activation = JSON.stringify(grant);
  const { grantId, organizationId, factory } = grant;
  async function current() {
    const state = await attempt.read();
    // Never retry a lost receipt outside the API's 24-hour replay window.
    const age = Date.now() - startedAtMs;
    if (
      !Number.isFinite(age) ||
      age < 0 ||
      age >= 24 * 60 * 60 * 1000 ||
      !state ||
      state.fence !== fence ||
      attempt.attemptId !== attemptId ||
      JSON.stringify(FactoryWorkflowGrantSchema.parse(state.grant)) !== activation
    ) {
      throw new Error('Inactive Factory attempt');
    }
    return state.receipt;
  }
  let held: { token: string; expiresAt: number } | undefined;
  const client = input.createClient({
    scope,
    organizationId,
    url: 'https://sandbox.invalid',
    async fetch(url, init) {
      // The SDK can retry a keyed write without calling its token callback again.
      await current();
      return input.sandboxFetch(url, init);
    },
    async token(requested) {
      if (requested !== scope) throw new Error('Unexpected Factory scope');
      await current();
      if (held && Date.now() + 5000 < held.expiresAt) return held.token;
      const signal = AbortSignal.timeout(5000);
      const caller = await input.sts.get(STS_UTS_WORKFLOW_TOKEN_MINT, input.ctx, { signal });
      await current();
      const start = Date.now();
      const response = await fetch(
        `${UTS_ENDPOINTS[environment].issuer}${UTS_WORKFLOW_TOKENS_PATH}`,
        {
          method: 'POST',
          redirect: 'error',
          signal,
          headers: { authorization: `Bearer ${caller}`, 'content-type': 'application/json' },
          body: JSON.stringify({ grant_id: grantId, scope }),
        }
      );
      if (response.status !== 200) {
        await response.body?.cancel();
        throw new Error(`Factory mint refused (${response.status})`);
      }
      const bytes = await readCapped(response, 16384, signal);
      let data: unknown;
      try {
        data = JSON.parse(new TextDecoder().decode(bytes));
      } catch {
        throw new Error('Invalid Factory mint');
      }
      const result = WorkflowTokenResponseSchema.safeParse(data);
      if (
        !result.success ||
        result.data.scope !== scope ||
        result.data.audience !== 'cloud-agent-next'
      ) {
        throw new Error('Invalid Factory mint');
      }
      await current();
      const expiresAt = start + result.data.expires_in * 1000;
      if (expiresAt <= Date.now()) throw new Error('Expired Factory mint');
      held = { token: result.data.access_token, expiresAt };
      return held.token;
    },
  });
  const key = (operation: string) =>
    `factory:${factory.activationVersion}:${attemptId}:${operation}`;
  async function save(receipt: Receipt) {
    await current();
    if (!(await attempt.record(fence, grantId, receipt))) throw new Error('Stale Factory receipt');
    return receipt;
  }
  return {
    async launch(prompt: string, model: string) {
      const saved = await current();
      if (saved?.chatId) return saved;
      const sandbox = saved
        ? await client.sandboxes.get(saved.sandboxId)
        : await client.sandboxes.create(
            {
              repositories: [{ platform: 'github', fullName: factory.repository }],
            },
            { idempotencyKey: key('sandbox') }
          );
      if (!sandbox.id || (saved && sandbox.id !== saved.sandboxId))
        throw new Error('Invalid Factory sandbox');
      if (!saved) await save({ sandboxId: sandbox.id });
      const { chat, initialTurn } = await sandbox.chats.create(
        { model, prompt, unattendedMode: 'fail' },
        { idempotencyKey: key('chat') }
      );
      if (!initialTurn.messageId || !chat.id || chat.info.sandboxId !== sandbox.id)
        throw new Error('Unconfirmed Factory chat');
      return save({ sandboxId: sandbox.id, chatId: chat.id, messageId: initialTurn.messageId });
    },
    async followUp(messageKey: string, prompt: string, model: string) {
      const saved = await current();
      if (!saved?.chatId || !/^[a-zA-Z0-9_-]{1,64}$/.test(messageKey))
        throw new Error('Invalid Factory message');
      const chat = await client.chats.get(saved.chatId);
      if (chat.id !== saved.chatId || chat.info.sandboxId !== saved.sandboxId)
        throw new Error('Invalid Factory chat');
      const { messageId } = await chat.send(prompt, {
        model,
        unattendedMode: 'fail',
        idempotencyKey: key(`message:${messageKey}`),
      });
      if (!messageId) throw new Error('Unconfirmed Factory message');
      return save({ sandboxId: saved.sandboxId, chatId: saved.chatId, messageId });
    },
  };
}
