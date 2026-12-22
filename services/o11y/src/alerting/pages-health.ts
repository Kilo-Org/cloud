import { z } from 'zod';
import type { SecretsExecutionContext } from '@kilocode/secrets-client';
import type { O11ySecretsEnv } from '../secrets';
import { sendAlertNotification, type PagesHealthAlertPayload } from './notify';
import type { AlertSeverity } from './slo-config';

export type PagesHealthTarget = {
  name: string;
  url: string;
  severity: AlertSeverity;
};

export const PAGES_HEALTH_TARGETS: readonly PagesHealthTarget[] = [
  { name: 'pages-dev', url: 'https://pages-dev.kiloapps.io/health', severity: 'ticket' },
];

export const PAGES_HEALTH_TIMEOUT_MS = 10_000;
export const PAGES_HEALTH_CONSECUTIVE_FAILURES_TO_ALERT = 2;
export const PAGES_HEALTH_ALERT_COOLDOWN_MS = 30 * 60 * 1000;

const SAFE_CODE_PATTERN = /^[a-z0-9_.-]{1,64}$/;

const PagesHealthStateSchema = z.object({
  consecutiveFailures: z.number().int().min(0),
  alertOpen: z.boolean(),
  lastAlertedAtMs: z.number().int().nonnegative().nullable(),
  firstFailedAtMs: z.number().int().nonnegative().nullable(),
});

export type PagesHealthState = z.infer<typeof PagesHealthStateSchema>;

const INITIAL_STATE: PagesHealthState = {
  consecutiveFailures: 0,
  alertOpen: false,
  lastAlertedAtMs: null,
  firstFailedAtMs: null,
};

export type PagesHealthProbeResult = {
  ok: boolean;
  status?: number;
  code?: string;
  latencyMs: number;
};

export type PagesHealthEnv = O11ySecretsEnv & {
  O11Y_ALERT_STATE: KVNamespace;
};

export type PagesHealthOptions = {
  targets?: readonly PagesHealthTarget[];
  fetchFn?: typeof fetch;
  notifyFn?: (
    alert: PagesHealthAlertPayload,
    env: PagesHealthEnv,
    ctx?: SecretsExecutionContext
  ) => Promise<void>;
  nowMs?: () => number;
  ctx?: SecretsExecutionContext;
};

export function pagesHealthStateKey(name: string): string {
  return `o11y:pages_health:${name}`;
}

/**
 * Restricts untrusted JSON `code` fields to a safe token before logging or
 * sending to Slack. Anything outside `/^[a-z0-9_.-]{1,64}$/` is dropped.
 */
export function sanitizeHealthCode(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  return SAFE_CODE_PATTERN.test(raw) ? raw : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTimeoutError(error: unknown): boolean {
  if (typeof error !== 'object' || error === null || !('name' in error)) return false;
  return error.name === 'TimeoutError' || error.name === 'AbortError';
}

const PAGES_HEALTH_MAX_BODY_BYTES = 16 * 1024;

async function readBoundedText(response: Response, maxBytes: number): Promise<string | undefined> {
  const contentLength = response.headers.get('content-length');
  if (contentLength !== null) {
    const declared = Number(contentLength);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel();
      return undefined;
    }
  }
  if (!response.body) {
    const text = await response.text();
    return text.length <= maxBytes ? text : undefined;
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const readResult = await reader.read();
      if (readResult.done) break;
      const value: unknown = readResult.value;
      if (!(value instanceof Uint8Array)) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel();
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

export async function probePagesHealthTarget(
  target: PagesHealthTarget,
  fetchFn: typeof fetch = fetch,
  nowMs: () => number = Date.now
): Promise<PagesHealthProbeResult> {
  const startedAt = nowMs();
  try {
    const response = await fetchFn(target.url, {
      method: 'GET',
      redirect: 'manual',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(PAGES_HEALTH_TIMEOUT_MS),
    });

    const rawText = await readBoundedText(response, PAGES_HEALTH_MAX_BODY_BYTES);
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));

    let body: unknown;
    if (rawText !== undefined) {
      try {
        body = JSON.parse(rawText);
      } catch {
        body = undefined;
      }
    }

    const bodyCode = isRecord(body) ? sanitizeHealthCode(body.code) : undefined;

    if (response.status === 200) {
      if (isRecord(body) && body.ok === true) {
        return { ok: true, status: 200, latencyMs };
      }
      return {
        ok: false,
        status: 200,
        code: bodyCode ?? 'invalid_health_body',
        latencyMs,
      };
    }

    return {
      ok: false,
      status: response.status,
      code: bodyCode,
      latencyMs,
    };
  } catch (error) {
    const latencyMs = Math.max(0, Math.round(nowMs() - startedAt));
    return {
      ok: false,
      code: isTimeoutError(error) ? 'timeout' : 'fetch_error',
      latencyMs,
    };
  }
}

async function readPagesHealthState(kv: KVNamespace, name: string): Promise<PagesHealthState> {
  const raw = await kv.get(pagesHealthStateKey(name));
  if (raw === null) return INITIAL_STATE;
  try {
    const parsed = PagesHealthStateSchema.safeParse(JSON.parse(raw));
    return parsed.success ? parsed.data : INITIAL_STATE;
  } catch {
    return INITIAL_STATE;
  }
}

async function writePagesHealthState(
  kv: KVNamespace,
  name: string,
  state: PagesHealthState,
  options?: { expirationTtl?: number }
): Promise<void> {
  await kv.put(pagesHealthStateKey(name), JSON.stringify(state), options);
}

async function clearPagesHealthState(kv: KVNamespace, name: string): Promise<void> {
  await kv.delete(pagesHealthStateKey(name));
}

type AlertAction = 'none' | 'down' | 'suppressed' | 'recovered' | 'error';

function logProbeTick(params: {
  target: PagesHealthTarget;
  result: PagesHealthProbeResult;
  consecutiveFailures: number;
  alertAction: AlertAction;
  now: number;
  error?: string;
}): void {
  const payload = JSON.stringify({
    event: 'pages_health_probe',
    target: params.target.name,
    url: params.target.url,
    ok: params.result.ok,
    status: params.result.status ?? null,
    code: params.result.code ?? null,
    latencyMs: params.result.latencyMs,
    consecutiveFailures: params.consecutiveFailures,
    alertAction: params.alertAction,
    ...(params.error ? { error: params.error } : {}),
    observedAt: new Date(params.now).toISOString(),
  });
  if (params.alertAction === 'error') {
    console.error(payload);
  } else {
    console.log(payload);
  }
}

async function evaluateSingleTarget(
  target: PagesHealthTarget,
  env: PagesHealthEnv,
  fetchFn: typeof fetch,
  notifyFn: (
    alert: PagesHealthAlertPayload,
    env: PagesHealthEnv,
    ctx?: SecretsExecutionContext
  ) => Promise<void>,
  nowMs: () => number,
  ctx?: SecretsExecutionContext
): Promise<void> {
  const result = await probePagesHealthTarget(target, fetchFn, nowMs);
  const now = nowMs();

  let state: PagesHealthState = INITIAL_STATE;
  try {
    state = await readPagesHealthState(env.O11Y_ALERT_STATE, target.name);

    if (result.ok) {
      if (state.alertOpen) {
        const durationSeconds =
          state.firstFailedAtMs !== null
            ? Math.max(0, Math.round((now - state.firstFailedAtMs) / 1000))
            : undefined;
        await notifyFn(
          {
            alertType: 'pages_health',
            state: 'recovered',
            severity: target.severity,
            name: target.name,
            url: target.url,
            status: result.status,
            durationSeconds,
            latencyMs: result.latencyMs,
          },
          env,
          ctx
        );
        await writePagesHealthState(
          env.O11Y_ALERT_STATE,
          target.name,
          {
            consecutiveFailures: 0,
            alertOpen: false,
            lastAlertedAtMs: state.lastAlertedAtMs,
            firstFailedAtMs: null,
          },
          { expirationTtl: Math.ceil(PAGES_HEALTH_ALERT_COOLDOWN_MS / 1000) }
        );
        logProbeTick({ target, result, consecutiveFailures: 0, alertAction: 'recovered', now });
        return;
      }

      if (state.consecutiveFailures > 0) {
        if (state.lastAlertedAtMs !== null) {
          await writePagesHealthState(
            env.O11Y_ALERT_STATE,
            target.name,
            {
              consecutiveFailures: 0,
              alertOpen: false,
              lastAlertedAtMs: state.lastAlertedAtMs,
              firstFailedAtMs: null,
            },
            { expirationTtl: Math.ceil(PAGES_HEALTH_ALERT_COOLDOWN_MS / 1000) }
          );
        } else {
          await clearPagesHealthState(env.O11Y_ALERT_STATE, target.name);
        }
      }
      logProbeTick({ target, result, consecutiveFailures: 0, alertAction: 'none', now });
      return;
    }

    const consecutiveFailures = state.consecutiveFailures + 1;
    const firstFailedAtMs = state.firstFailedAtMs ?? now;
    const thresholdMet = consecutiveFailures >= PAGES_HEALTH_CONSECUTIVE_FAILURES_TO_ALERT;
    const cooldownElapsed =
      state.lastAlertedAtMs === null ||
      now - state.lastAlertedAtMs >= PAGES_HEALTH_ALERT_COOLDOWN_MS;
    const shouldAlert = thresholdMet && cooldownElapsed;

    if (shouldAlert) {
      try {
        await notifyFn(
          {
            alertType: 'pages_health',
            state: 'down',
            severity: target.severity,
            name: target.name,
            url: target.url,
            status: result.status,
            code: result.code,
            consecutiveFailures,
            latencyMs: result.latencyMs,
          },
          env,
          ctx
        );
      } catch (notifyError) {
        try {
          await writePagesHealthState(env.O11Y_ALERT_STATE, target.name, {
            consecutiveFailures,
            alertOpen: state.alertOpen,
            lastAlertedAtMs: state.lastAlertedAtMs,
            firstFailedAtMs,
          });
        } catch {
          // Best-effort counter persistence; surface original notification error.
        }
        throw notifyError;
      }
      await writePagesHealthState(env.O11Y_ALERT_STATE, target.name, {
        consecutiveFailures,
        alertOpen: true,
        lastAlertedAtMs: now,
        firstFailedAtMs,
      });
      logProbeTick({ target, result, consecutiveFailures, alertAction: 'down', now });
      return;
    }

    await writePagesHealthState(env.O11Y_ALERT_STATE, target.name, {
      consecutiveFailures,
      alertOpen: state.alertOpen,
      lastAlertedAtMs: state.lastAlertedAtMs,
      firstFailedAtMs,
    });
    logProbeTick({
      target,
      result,
      consecutiveFailures,
      alertAction: thresholdMet ? 'suppressed' : 'none',
      now,
    });
  } catch (error) {
    logProbeTick({
      target,
      result,
      consecutiveFailures: result.ok ? 0 : state.consecutiveFailures + 1,
      alertAction: 'error',
      now,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export async function evaluatePagesHealth(
  env: PagesHealthEnv,
  options: PagesHealthOptions = {}
): Promise<void> {
  const {
    targets = PAGES_HEALTH_TARGETS,
    fetchFn = fetch,
    notifyFn = sendAlertNotification,
    nowMs = Date.now,
    ctx,
  } = options;

  await Promise.all(
    targets.map(target => evaluateSingleTarget(target, env, fetchFn, notifyFn, nowMs, ctx))
  );
}
