import { randomUUID } from 'node:crypto';
import { cloudSessionMessagesPageSchema } from '../../../packages/cloud-agent-sdk/src/cloud-conversation-schemas';
import type { BoundaryMocks } from './mocks';

export type TrpcErrorInfo = {
  status: number;
  code: string;
  message: string;
};

export class WebTrpcError extends Error {
  readonly status: number;
  readonly code: string;

  constructor(info: TrpcErrorInfo) {
    super(info.message);
    this.name = 'WebTrpcError';
    this.status = info.status;
    this.code = info.code;
  }
}

export type TrpcResponse<T> = {
  status: number;
  data: T | null;
  error: TrpcErrorInfo | null;
};

function errorInfo(status: number, body: unknown): TrpcErrorInfo {
  if (body !== null && typeof body === 'object' && 'error' in body) {
    const rawError = (body as { error?: unknown }).error;
    if (rawError !== null && typeof rawError === 'object') {
      const error = rawError as {
        message?: unknown;
        code?: unknown;
        data?: { code?: unknown; httpStatus?: unknown };
        json?: {
          message?: unknown;
          code?: unknown;
          data?: { code?: unknown; httpStatus?: unknown };
        };
      };
      const source = error.json ?? error;
      const code =
        typeof source.data?.code === 'string'
          ? source.data.code
          : typeof source.code === 'string'
            ? source.code
            : typeof source.code === 'number'
              ? String(source.code)
              : 'UNKNOWN';
      const message =
        typeof source.message === 'string' && source.message.length > 0
          ? source.message
          : `HTTP ${status}`;
      return {
        status: typeof source.data?.httpStatus === 'number' ? source.data.httpStatus : status,
        code,
        message,
      };
    }
  }
  return { status, code: String(status), message: `HTTP ${status}` };
}

export type WebProductClient = {
  webOrigin: string;
  cookieHeader: string;
  request(path: string, init?: RequestInit): Promise<Response>;
  mutation<T>(path: string, input: unknown, timeoutMs?: number): Promise<T>;
  rawMutation<T>(path: string, input: unknown, timeoutMs?: number): Promise<TrpcResponse<T>>;
  query<T>(path: string, input?: unknown): Promise<T>;
  getProfile(): Promise<{ user?: { id?: string; email?: string }; [key: string]: unknown }>;
  getBalance(): Promise<{ balance: number; isDepleted: boolean }>;
  getCatalogIds(): Promise<string[]>;
  getCatalogModels(): Promise<CatalogModel[]>;
};

export type CatalogModel = {
  id: string;
  isFree?: boolean;
  pricing?: { prompt?: unknown; completion?: unknown };
};

export function createWebProductClient(input: {
  webOrigin: string;
  cookieHeader: string;
}): WebProductClient {
  const webOrigin = input.webOrigin.replace(/\/$/, '');
  const cookieHeader = input.cookieHeader;

  const request: WebProductClient['request'] = (path, init) =>
    fetch(`${webOrigin}${path}`, {
      ...init,
      signal: init?.signal ?? AbortSignal.timeout(30_000),
      headers: {
        cookie: cookieHeader,
        origin: webOrigin,
        referer: `${webOrigin}/`,
        'sec-fetch-site': 'same-origin',
        ...(init?.headers ?? {}),
      },
    });

  const rawMutation: WebProductClient['rawMutation'] = async <T>(
    path: string,
    inputData: unknown,
    timeoutMs = 120_000
  ): Promise<TrpcResponse<T>> => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await request(`/api/trpc/${path}`, {
        method: 'POST',
        signal: controller.signal,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(inputData),
      });
      const text = await response.text();
      let parsed: unknown = null;
      try {
        parsed = text.length > 0 ? JSON.parse(text) : null;
      } catch {
        parsed = null;
      }
      if (response.ok) {
        const data =
          parsed !== null && typeof parsed === 'object' && 'result' in parsed
            ? ((parsed as { result?: { data?: T } }).result?.data ?? null)
            : null;
        return { status: response.status, data, error: null };
      }
      return { status: response.status, data: null, error: errorInfo(response.status, parsed) };
    } finally {
      clearTimeout(timer);
    }
  };

  const mutation = async <T>(path: string, inputData: unknown, timeoutMs?: number): Promise<T> => {
    const result = await rawMutation<T>(path, inputData, timeoutMs);
    if (result.error !== null || result.data === null) {
      throw new WebTrpcError(
        result.error ?? { status: result.status, code: 'EMPTY', message: 'Empty tRPC response' }
      );
    }
    return result.data;
  };

  const query = async <T>(path: string, inputData?: unknown): Promise<T> => {
    const suffix =
      inputData === undefined ? '' : `?input=${encodeURIComponent(JSON.stringify(inputData))}`;
    const response = await request(`/api/trpc/${path}${suffix}`);
    const text = await response.text();
    let parsed: unknown = null;
    try {
      parsed = text.length > 0 ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!response.ok) {
      throw new WebTrpcError(errorInfo(response.status, parsed));
    }
    const data =
      parsed !== null && typeof parsed === 'object' && 'result' in parsed
        ? (parsed as { result?: { data?: T } }).result?.data
        : undefined;
    if (data === undefined) {
      throw new WebTrpcError({
        status: response.status,
        code: 'EMPTY',
        message: 'Empty tRPC query response',
      });
    }
    return data;
  };

  return {
    webOrigin,
    cookieHeader,
    request,
    mutation,
    rawMutation,
    query,
    async getProfile() {
      const response = await request('/api/profile');
      const body = (await response.json().catch(() => ({}))) as {
        user?: { id?: string; email?: string };
        [key: string]: unknown;
      };
      if (!response.ok) throw new Error(`Profile request failed with ${response.status}`);
      return body;
    },
    async getBalance() {
      const response = await request('/api/profile/balance');
      const body = (await response.json().catch(() => ({}))) as {
        balance?: unknown;
        isDepleted?: unknown;
      };
      if (!response.ok || typeof body.balance !== 'number') {
        throw new Error(`Balance request failed with ${response.status}`);
      }
      return {
        balance: body.balance,
        isDepleted: body.isDepleted === true,
      };
    },
    async getCatalogIds() {
      return (await this.getCatalogModels()).map(model => model.id);
    },
    async getCatalogModels() {
      const response = await request('/api/openrouter/models');
      const body = (await response.json().catch(() => ({}))) as {
        data?: Array<{
          id?: unknown;
          isFree?: unknown;
          pricing?: { prompt?: unknown; completion?: unknown };
        }>;
      };
      if (!response.ok) throw new Error(`Catalog request failed with ${response.status}`);
      return (body.data ?? []).flatMap(model => {
        if (typeof model.id !== 'string') return [];
        return [
          {
            id: model.id,
            ...(typeof model.isFree === 'boolean' ? { isFree: model.isFree } : {}),
            ...(model.pricing !== undefined &&
            typeof model.pricing === 'object' &&
            model.pricing !== null
              ? { pricing: model.pricing }
              : {}),
          },
        ];
      });
    },
  };
}

export type FundingEvidence = {
  amountUsd: number;
  balanceBefore: number;
  balanceAfter: number;
  creditedUsd: number;
  checkoutStatus: number;
  checkoutSessionPrefix: string;
  paymentAmountCents: number;
  webhookEventType: string;
  webhookStatus: number;
};

export async function fundSyntheticAccountThroughStripe(input: {
  client: WebProductClient;
  webOrigin: string;
  mocks: BoundaryMocks;
  userId: string;
  amountUsd?: number;
}): Promise<FundingEvidence> {
  const amountUsd = input.amountUsd ?? 20;
  const before = await input.client.getBalance();
  const response = await input.client.request(
    `/payments/topup?amount=${encodeURIComponent(String(amountUsd))}`,
    {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: '',
    }
  );
  if (response.status !== 303) {
    throw new Error(
      `Top-up checkout did not redirect (${response.status}): ${(await response.text()).slice(0, 300)}`
    );
  }
  const location = response.headers.get('location');
  if (location === null || !location.startsWith(`${input.mocks.origins.stripe}/checkout/`)) {
    throw new Error(`Top-up redirected outside the local Stripe boundary: ${String(location)}`);
  }
  const checkoutSession = input.mocks.stripe.sessions.at(-1) as
    | {
        id: string;
        metadata?: Record<string, string>;
        amount_total?: number;
        payment_intent?: string | null;
      }
    | undefined;
  if (checkoutSession === undefined) {
    throw new Error('Top-up did not create a local Stripe checkout session');
  }
  if (checkoutSession.metadata?.kiloUserId !== input.userId) {
    throw new Error('Top-up checkout session is not bound to the signed-in synthetic user');
  }
  if (checkoutSession.amount_total !== amountUsd * 100) {
    throw new Error(
      `Top-up checkout amount mismatch: expected ${amountUsd * 100}, got ${String(checkoutSession.amount_total)}`
    );
  }
  const completed = input.mocks.stripe.completeCheckoutPayment(checkoutSession.id);
  const event = JSON.parse(completed.payload) as { type?: string };
  const webhook = await fetch(`${input.webOrigin.replace(/\/$/, '')}/api/stripe/webhook`, {
    method: 'POST',
    signal: AbortSignal.timeout(15_000),
    headers: { 'content-type': 'application/json', 'stripe-signature': completed.signature },
    body: completed.payload,
  });
  if (webhook.status !== 200) {
    throw new Error(
      `Stripe webhook failed (${webhook.status}): ${(await webhook.text()).slice(0, 300)}`
    );
  }
  const deadline = Date.now() + 15_000;
  let after = await input.client.getBalance();
  while (after.balance <= before.balance && Date.now() < deadline) {
    await new Promise(resolve => setTimeout(resolve, 250));
    after = await input.client.getBalance();
  }
  if (after.balance <= before.balance) {
    throw new Error(
      `Balance did not increase after webhook: before=${before.balance}, after=${after.balance}`
    );
  }
  return {
    amountUsd,
    balanceBefore: before.balance,
    balanceAfter: after.balance,
    creditedUsd: after.balance - before.balance,
    checkoutStatus: response.status,
    checkoutSessionPrefix: checkoutSession.id.split('_').slice(0, 2).join('_'),
    paymentAmountCents: checkoutSession.amount_total,
    webhookEventType: event.type ?? 'unknown',
    webhookStatus: webhook.status,
  };
}

export type PreparedCloudSession = {
  kiloSessionId: string;
  cloudAgentSessionId: string;
  worktreeId: string;
};

export type SandboxStatus = {
  status: string;
  provider?: string;
  detailCode?: string;
  observedAt?: number;
  runtime?: {
    sandboxType?: string;
    kiloCliVersion: string | null;
    wrapperVersion: string | null;
    startedAt?: string | null;
    stoppedAt?: string | null;
  };
};

export type SessionMessagePart = {
  type?: string;
  text?: string;
  state?: unknown;
  [key: string]: unknown;
};

export type SessionMessageInfo = {
  id?: string;
  role?: string;
  time?: { created?: number; completed?: number };
  error?: { name?: string; message?: string } | string | null;
  finish?: string;
  cost?: number;
  tokens?: unknown;
  modelID?: string;
  providerID?: string;
  [key: string]: unknown;
};

export type SessionMessage = {
  info: SessionMessageInfo;
  parts: SessionMessagePart[];
};

export type SessionMessagePageRow = SessionMessage | { message: unknown; parentID?: string | null };

export type SessionMessagesPage = {
  kind?: string;
  source?: { version?: string; [key: string]: unknown };
  info?: { id?: string; [key: string]: unknown };
  messages?: SessionMessagePageRow[];
  totalCostMicrodollars?: number;
  [key: string]: unknown;
};

function normalizeV1SessionMessage(row: SessionMessagePageRow): SessionMessage | undefined {
  if ('info' in row && row.info !== null && typeof row.info === 'object') {
    return row as SessionMessage;
  }
  return undefined;
}

export function normalizedSessionMessages(
  page: SessionMessagesPage | null | undefined
): SessionMessage[] {
  if (page === null || page === undefined) return [];
  if (page.source?.version === 'v2') {
    const parsed = cloudSessionMessagesPageSchema.parse(page);
    return (parsed?.messages ?? []) as SessionMessage[];
  }
  return (page.messages ?? [])
    .map(normalizeV1SessionMessage)
    .filter((message): message is SessionMessage => message !== undefined);
}

export function createInitialMessageId(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789';
  const suffix = Array.from(
    randomUUID().replace(/-/g, '').slice(0, 14),
    char => alphabet[alphabet.indexOf(char.toLowerCase()) % alphabet.length] ?? 'a'
  ).join('');
  const hex = randomUUID()
    .replace(/-/g, '')
    .slice(0, 12)
    .replace(/[^0-9a-f]/g, '0');
  return `msg_${hex}${suffix}`;
}

export async function prepareCloudAgentSession(
  client: WebProductClient,
  input: {
    prompt: string;
    model: string;
    publicRepoUrl: string;
    initialMessageId?: string;
  }
): Promise<PreparedCloudSession> {
  const data = await client.mutation<PreparedCloudSession>('cloudAgentNext.prepareSession', {
    prompt: input.prompt,
    mode: 'code',
    model: input.model,
    publicRepoUrl: input.publicRepoUrl,
    autoInitiate: true,
    operationKey: randomUUID(),
    ...(input.initialMessageId ? { initialMessageId: input.initialMessageId } : {}),
  });
  if (
    typeof data.cloudAgentSessionId !== 'string' ||
    typeof data.kiloSessionId !== 'string' ||
    typeof data.worktreeId !== 'string'
  ) {
    throw new Error(`prepareSession returned an unexpected shape: ${JSON.stringify(data)}`);
  }
  return data;
}

export function getSandboxStatus(
  client: WebProductClient,
  cloudAgentSessionId: string
): Promise<SandboxStatus> {
  return client.query<SandboxStatus>('cloudAgentNext.getSandboxStatus', { cloudAgentSessionId });
}

export function getSessionMessages(
  client: WebProductClient,
  sessionId: string
): Promise<SessionMessagesPage> {
  return client.query<SessionMessagesPage>('cloudAgentNext.getSessionMessagesPage', {
    sessionId,
    limit: 100,
  });
}

export function interruptCloudAgentSession(
  client: WebProductClient,
  sessionId: string
): Promise<{ success: boolean; message: string; processesFound: boolean }> {
  return client.mutation('cloudAgentNext.interruptSession', { sessionId });
}

export function getLatestAssistantMessage(
  page: SessionMessagesPage | null | undefined
): SessionMessage | undefined {
  const messages = normalizedSessionMessages(page);
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.info.role === 'assistant') return message;
  }
  return undefined;
}

export function messageText(message: SessionMessage | undefined): string {
  if (message === undefined) return '';
  return (message.parts ?? [])
    .filter(part => part.type === 'text' && typeof part.text === 'string')
    .map(part => part.text)
    .join('\n');
}

export function messageError(message: SessionMessage | undefined): string | null {
  if (message === undefined) return null;
  const error = message.info.error;
  if (typeof error === 'string') return error;
  if (error !== null && typeof error === 'object') {
    if (typeof error.message === 'string') return error.message;
    const data = (error as { data?: unknown }).data;
    if (data !== null && typeof data === 'object') {
      const nested = (data as { message?: unknown }).message;
      if (typeof nested === 'string') return nested;
    }
  }
  return null;
}

export type OwnershipCheckEvidence = {
  sessionReadCode: string;
  sessionDeleteCode: string;
  worktreeDeleteCode: string;
};

const OWNERSHIP_REFUSAL_CODES = new Set(['FORBIDDEN', 'NOT_FOUND']);

function ownershipRefusalCode(label: string, code: string, status: number): string {
  if (!OWNERSHIP_REFUSAL_CODES.has(code)) {
    throw new Error(`${label} failed with unexpected code ${code} (HTTP ${status})`);
  }
  return code;
}

export async function verifyTeardownOwnership(
  otherClient: WebProductClient,
  target: { kiloSessionId: string; cloudAgentSessionId: string; worktreeId: string }
): Promise<OwnershipCheckEvidence> {
  let readError: unknown = null;
  try {
    await otherClient.query('cloudAgentNext.getSessionMessagesPage', {
      sessionId: target.cloudAgentSessionId,
      limit: 10,
    });
  } catch (error) {
    readError = error;
  }
  if (readError === null) {
    throw new Error('Another synthetic user could read the session messages');
  }
  if (!(readError instanceof WebTrpcError)) throw readError;
  const sessionReadCode = ownershipRefusalCode(
    'Session message read',
    readError.code,
    readError.status
  );
  const sessionDelete = await otherClient.rawMutation('cliSessionsV2.delete', {
    session_id: target.kiloSessionId,
    operationKey: randomUUID(),
  });
  if (sessionDelete.error === null) {
    throw new Error('Another synthetic user could delete the session');
  }
  const sessionDeleteCode = ownershipRefusalCode(
    'Session delete',
    sessionDelete.error.code,
    sessionDelete.error.status
  );
  const worktreeDelete = await otherClient.rawMutation('cliSessionsV2.deleteWorktree', {
    worktreeId: target.worktreeId,
    organizationId: null,
    onlyIfSoleSessionId: target.kiloSessionId,
  });
  if (worktreeDelete.error === null) {
    throw new Error('Another synthetic user could delete the worktree');
  }
  const worktreeDeleteCode = ownershipRefusalCode(
    'Worktree delete',
    worktreeDelete.error.code,
    worktreeDelete.error.status
  );
  return { sessionReadCode, sessionDeleteCode, worktreeDeleteCode };
}

export type TeardownEvidence = {
  sessionDeleteStatus: number;
  sessionDeleteOutcome: 'deleted' | 'workspace_requires_root_session';
  sessionDeleteReplay: { success: boolean; cleanup: string } | null;
  worktreeDelete: { success: boolean; deletedSessionIds: string[]; cleanup: string };
  worktreeDeleteReplay: { success: boolean; deletedSessionIds: string[]; cleanup: string };
};

export async function teardownCloudAgentSession(
  client: WebProductClient,
  target: { kiloSessionId: string; worktreeId: string }
): Promise<TeardownEvidence> {
  const deleteOperationKey = randomUUID();
  const firstDelete = await client.rawMutation<{
    success: boolean;
    session_id: string;
    cleanup?: string;
  }>('cliSessionsV2.delete', {
    session_id: target.kiloSessionId,
    operationKey: deleteOperationKey,
  });
  let outcome: TeardownEvidence['sessionDeleteOutcome'];
  if (firstDelete.error === null) {
    outcome = 'deleted';
  } else if (firstDelete.error.message === 'workspace_requires_root_session') {
    outcome = 'workspace_requires_root_session';
  } else {
    throw new WebTrpcError(firstDelete.error);
  }

  let sessionDeleteReplay: TeardownEvidence['sessionDeleteReplay'] = null;
  if (outcome === 'deleted') {
    const replayDelete = await client.rawMutation<{
      success: boolean;
      session_id: string;
      cleanup?: string;
    }>('cliSessionsV2.delete', {
      session_id: target.kiloSessionId,
      operationKey: deleteOperationKey,
    });
    if (
      replayDelete.error !== null ||
      replayDelete.data?.success !== true ||
      replayDelete.data.session_id !== target.kiloSessionId
    ) {
      throw new Error(
        `Session delete replay was not idempotent: ${JSON.stringify(replayDelete.error ?? replayDelete.data)}`
      );
    }
    sessionDeleteReplay = {
      success: replayDelete.data.success,
      cleanup: replayDelete.data.cleanup ?? 'complete',
    };
  }

  const deleteInput =
    outcome === 'workspace_requires_root_session'
      ? {
          worktreeId: target.worktreeId,
          organizationId: null,
          onlyIfSoleSessionId: target.kiloSessionId,
        }
      : { worktreeId: target.worktreeId, organizationId: null };
  const worktreeDelete = await client.mutation<{
    success: boolean;
    deletedSessionIds: string[];
    cleanup?: string;
  }>('cliSessionsV2.deleteWorktree', deleteInput);
  const worktreeDeleteReplay = await client.mutation<{
    success: boolean;
    deletedSessionIds: string[];
    cleanup?: string;
  }>('cliSessionsV2.deleteWorktree', deleteInput);
  if (
    worktreeDelete.success !== true ||
    (outcome === 'workspace_requires_root_session' &&
      !worktreeDelete.deletedSessionIds.includes(target.kiloSessionId))
  ) {
    throw new Error(
      `Worktree delete did not remove the session: ${JSON.stringify(worktreeDelete)}`
    );
  }
  const firstDeletedIds = [...worktreeDelete.deletedSessionIds].sort();
  const replayDeletedIds = [...worktreeDeleteReplay.deletedSessionIds].sort();
  if (
    worktreeDeleteReplay.success !== true ||
    firstDeletedIds.length !== replayDeletedIds.length ||
    firstDeletedIds.some((id, index) => id !== replayDeletedIds[index])
  ) {
    throw new Error(
      `Worktree delete replay was not idempotent: ${JSON.stringify(worktreeDeleteReplay)}`
    );
  }
  return {
    sessionDeleteStatus: firstDelete.status,
    sessionDeleteOutcome: outcome,
    sessionDeleteReplay,
    worktreeDelete: {
      success: worktreeDelete.success,
      deletedSessionIds: worktreeDelete.deletedSessionIds,
      cleanup: worktreeDelete.cleanup ?? 'complete',
    },
    worktreeDeleteReplay: {
      success: worktreeDeleteReplay.success,
      deletedSessionIds: worktreeDeleteReplay.deletedSessionIds,
      cleanup: worktreeDeleteReplay.cleanup ?? 'complete',
    },
  };
}

export type WebSignOutEvidence = {
  revokeAllBrowsers: boolean;
  prepareStatus: number;
  prepareResult: string;
  commitStatus: number | null;
  commitResult: string | null;
  ended: boolean;
  setCookieCount: number;
  profileAfterStatus: number;
  userMeAfterCode: string;
};

export async function signOutWebBrowser(
  client: WebProductClient,
  input: { revokeAllBrowsers: boolean; expectedUserId: string }
): Promise<WebSignOutEvidence> {
  const setCookieHeaders: string[] = [];
  const collectCookies = (response: Response) => {
    const headers = response.headers as Headers & { getSetCookie?: () => string[] };
    const cookies = headers.getSetCookie
      ? headers.getSetCookie()
      : [response.headers.get('set-cookie')].filter((value): value is string => value !== null);
    setCookieHeaders.push(...cookies);
  };
  const endRequest = async (
    body: unknown
  ): Promise<{ response: Response; json: Record<string, unknown> }> => {
    const response = await client.request('/api/auth/uts/end', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    collectCookies(response);
    const json = (await response.json().catch(() => ({}))) as Record<string, unknown>;
    return { response, json };
  };
  const prepare = await endRequest({
    action: 'prepare',
    revokeAllBrowsers: input.revokeAllBrowsers,
    expectedUserId: input.expectedUserId,
  });
  if (prepare.response.status !== 200) {
    throw new Error(
      `Web sign-out prepare failed (${prepare.response.status}): ${JSON.stringify(prepare.json)}`
    );
  }
  const prepareResult = String(prepare.json.status ?? 'unknown');
  let commitStatus: number | null = null;
  let commitResult: string | null = null;
  let ended = prepareResult === 'ended';
  if (prepareResult === 'prepared') {
    const receipt = prepare.json.receipt;
    if (typeof receipt !== 'string') {
      throw new Error('Web sign-out prepare did not return a receipt');
    }
    const commit = await endRequest({ action: 'commit', receipt });
    commitStatus = commit.response.status;
    commitResult = String(commit.json.status ?? 'unknown');
    if (commitStatus !== 200 || commitResult !== 'ended') {
      throw new Error(
        `Web sign-out commit failed (${commitStatus}): ${JSON.stringify(commit.json)}`
      );
    }
    ended = true;
  } else if (prepareResult !== 'ended') {
    throw new Error(`Web sign-out prepare returned ${prepareResult}`);
  }
  const profileAfter = await client.request('/api/profile');
  await profileAfter.body?.cancel();
  let userMeAfterCode = 'NONE';
  try {
    await client.query('user.getMe');
  } catch (error) {
    if (!(error instanceof WebTrpcError)) throw error;
    userMeAfterCode = error.code;
  }
  if (profileAfter.status !== 401) {
    throw new Error(`Signed-out browser could still fetch profile (${profileAfter.status})`);
  }
  if (userMeAfterCode !== 'UNAUTHORIZED') {
    throw new Error(
      `Signed-out browser user.getMe returned ${userMeAfterCode}, expected UNAUTHORIZED`
    );
  }
  return {
    revokeAllBrowsers: input.revokeAllBrowsers,
    prepareStatus: prepare.response.status,
    prepareResult,
    commitStatus,
    commitResult,
    ended,
    setCookieCount: setCookieHeaders.length,
    profileAfterStatus: profileAfter.status,
    userMeAfterCode,
  };
}
