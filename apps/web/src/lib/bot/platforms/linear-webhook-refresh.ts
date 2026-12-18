import crypto from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { LinearAdapter, LinearInstallation } from '@chat-adapter/linear';
import { OAUTH_ERROR_CODES } from '@kilocode/uts-contracts';

const LINEAR_REFRESH_STEP = 'token_refresh';
const LINEAR_REFRESH_MESSAGE_PREFIX = 'Failed to refresh Linear OAuth token';
const MAX_ERROR_MESSAGE_CHARS = 16_384;
const MAX_ERROR_BODY_CHARS = 4_096;
const SAFE_OAUTH_ERROR_CODES = new Set<string>(OAUTH_ERROR_CODES);
const REFRESH_EVENT_TYPES = new Set(['Comment', 'AgentSessionEvent', 'Reaction']);

type RefreshObservation = { organizationId: string };
const refreshObservation = new AsyncLocalStorage<RefreshObservation>();
const instrumentedAdapters = new WeakSet<object>();

export type LinearRefreshFailureLog = {
  event: 'linear_webhook_refresh_failed';
  workspaceKey: string;
  step: typeof LINEAR_REFRESH_STEP;
  status: number | null;
  errorCode: string | null;
};

export function linearWorkspaceKey(organizationId: string): string {
  return crypto
    .createHash('sha256')
    .update(`linear-workspace:${organizationId}`)
    .digest('hex')
    .slice(0, 16);
}

export function getLinearWebhookRefreshWorkspaceId(payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  if (
    !('type' in payload) ||
    typeof payload.type !== 'string' ||
    !REFRESH_EVENT_TYPES.has(payload.type)
  ) {
    return null;
  }
  if (
    !('organizationId' in payload) ||
    typeof payload.organizationId !== 'string' ||
    payload.organizationId.length === 0
  ) {
    return null;
  }
  return payload.organizationId;
}

function errorMessageOf(error: unknown): string | null {
  if (error instanceof Error && typeof error.message === 'string') {
    return error.message.length > MAX_ERROR_MESSAGE_CHARS
      ? error.message.slice(0, MAX_ERROR_MESSAGE_CHARS)
      : error.message;
  }
  if (
    error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return error.message.length > MAX_ERROR_MESSAGE_CHARS
      ? error.message.slice(0, MAX_ERROR_MESSAGE_CHARS)
      : error.message;
  }
  return null;
}

function safeOAuthErrorCode(body: string): string | null {
  if (body.length === 0 || body.length > MAX_ERROR_BODY_CHARS) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || !('error' in parsed)) return null;
  const code = parsed.error;
  return typeof code === 'string' && SAFE_OAUTH_ERROR_CODES.has(code) ? code : null;
}

export function parseLinearRefreshFailure(error: unknown): {
  status: number | null;
  errorCode: string | null;
} {
  const message = errorMessageOf(error);
  const prefix = `${LINEAR_REFRESH_MESSAGE_PREFIX}: `;
  if (!message || !message.startsWith(prefix)) {
    return { status: null, errorCode: null };
  }
  const match = /^(\d{3})(?: ([\s\S]*))?$/.exec(message.slice(prefix.length));
  if (!match) return { status: null, errorCode: null };
  const status = Number.parseInt(match[1] ?? '', 10);
  if (!Number.isInteger(status) || status < 100 || status > 599) {
    return { status: null, errorCode: null };
  }
  return { status, errorCode: safeOAuthErrorCode(match[2] ?? '') };
}

function linearRefreshFailureLog(organizationId: string, error: unknown): LinearRefreshFailureLog {
  const { status, errorCode } = parseLinearRefreshFailure(error);
  return {
    event: 'linear_webhook_refresh_failed',
    workspaceKey: linearWorkspaceKey(organizationId),
    step: LINEAR_REFRESH_STEP,
    status,
    errorCode,
  };
}

function logLinearRefreshFailure(organizationId: string, error: unknown): void {
  try {
    console.warn(JSON.stringify(linearRefreshFailureLog(organizationId, error)));
  } catch {
    // Diagnostics must never change the webhook outcome.
  }
}

export function instrumentLinearAdapterRefresh(adapter: LinearAdapter): void {
  if (instrumentedAdapters.has(adapter)) return;
  const original = adapter.refreshInstallation;
  if (typeof original !== 'function') return;
  instrumentedAdapters.add(adapter);

  adapter.refreshInstallation = async function (
    this: LinearAdapter,
    installation: LinearInstallation
  ) {
    try {
      return await original.call(this, installation);
    } catch (error) {
      const observation = refreshObservation.getStore();
      if (observation) logLinearRefreshFailure(observation.organizationId, error);
      throw error;
    }
  };
}

export function withLinearWebhookRefreshObservation<T>(
  organizationId: string,
  work: () => Promise<T>
): Promise<T> {
  return refreshObservation.run({ organizationId }, work);
}
