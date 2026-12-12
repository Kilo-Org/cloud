import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import { stsSecretReadFailureReason } from '@kilocode/web-shared/lib/sts-secret-read-failure';
import { logExceptInTest } from '@kilocode/web-shared/lib/utils.server';
import { USER_DELETION_DEFAULT_ITERABLE_API_BASE } from '@kilocode/web-shared/lib/user/deletion-queue/deletion-constants';
import type { DeletionHandler } from '@/lib/user/deletion-queue/handlers/common';
import {
  classifyResponse,
  configurationMissing,
  continueIfLowTime,
  deletionFetch,
  requireTargetEmail,
} from '@/lib/user/deletion-queue/handlers/common';
import type { DeletionHandlerOutcome } from '@/lib/user/deletion-queue/deletion-types';

const ITERABLE_FAILURE_EVENT = 'user_deletion.iterable_failure';

/** The only production origins: the US and EU Iterable projects. */
const ITERABLE_API_HOSTS: ReadonlySet<string> = new Set([
  'api.iterable.com',
  'api.eu.iterable.com',
]);

/**
 * Secret read failures that can clear without a configuration change. Every other
 * reason describes a missing or unusable configuration and stays a fail-closed stop.
 */
const TRANSIENT_SECRET_READ_REASONS: ReadonlySet<string> = new Set([
  'unavailable',
  'transport',
  'load',
]);

/**
 * Iterable serves separate US and EU projects. The US project is the default;
 * ITERABLE_API_BASE overrides it for the EU project or the local mock. Only the
 * two project origins are accepted, on the default HTTPS port. Loopback HTTP is
 * accepted for the local deletion-provider mock only.
 */
export function resolveIterableApiBase(input: string): string | null {
  const trimmed = input.trim().replace(/\/+$/, '');
  if (!trimmed) return null;

  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return null;
  }
  if (url.username || url.password || url.search || url.hash) return null;
  if (url.pathname !== '/' && url.pathname !== '') return null;

  if (url.protocol === 'https:') {
    if (!ITERABLE_API_HOSTS.has(url.hostname) || url.port !== '') return null;
    return `${url.protocol}//${url.host}`;
  }

  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  if (url.protocol !== 'http:' || !loopback || process.env.NODE_ENV === 'production') return null;
  return `${url.protocol}//${url.host}`;
}

/** The configured override, or the US project origin when it is unset or blank. */
function iterableApiBase(): string {
  const configured = getEnvVariable('ITERABLE_API_BASE').trim();
  return configured || USER_DELETION_DEFAULT_ITERABLE_API_BASE;
}

/** The stable code a failed Iterable step records, if the outcome is a failure. */
export function iterableFailureCode(outcome: DeletionHandlerOutcome): string | null {
  switch (outcome.kind) {
    case 'rate_limited':
      return 'rate_limited';
    case 'retry':
    case 'needs_attention':
    case 'manual_action_required':
      return outcome.errorCode;
    case 'not_applicable':
      return outcome.errorCode ?? null;
    default:
      return null;
  }
}

async function readIterableApiKey(): Promise<string | DeletionHandlerOutcome> {
  try {
    return (await readServerSecret('ITERABLE_API_KEY')).trim();
  } catch (error) {
    if (TRANSIENT_SECRET_READ_REASONS.has(stsSecretReadFailureReason(error))) {
      return { kind: 'retry', errorCode: 'secret_read_failed', httpStatusClass: 'error' };
    }
    return configurationMissing();
  }
}

/**
 * Writes one JSON line per failed step, so Axiom can count failures by code.
 * The line carries the fixed code only: no address, key or response body.
 */
function reportIterableFailure(outcome: DeletionHandlerOutcome): DeletionHandlerOutcome {
  const code = iterableFailureCode(outcome);
  if (code !== null) {
    logExceptInTest(JSON.stringify({ event: ITERABLE_FAILURE_EVENT, code }));
  }
  return outcome;
}

export const handleIterable: DeletionHandler = async ({ request, context }) => {
  const stop = continueIfLowTime(context);
  if (stop) return stop;

  const emailOrOutcome = requireTargetEmail(request);
  if (typeof emailOrOutcome !== 'string') return reportIterableFailure(emailOrOutcome);

  const apiKeyOrOutcome = await readIterableApiKey();
  if (typeof apiKeyOrOutcome !== 'string') return reportIterableFailure(apiKeyOrOutcome);

  const apiBase = resolveIterableApiBase(iterableApiBase());
  if (!apiKeyOrOutcome || !apiBase) return reportIterableFailure(configurationMissing());

  const result = await deletionFetch(context, `${apiBase}/api/users/forget`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Api-Key': apiKeyOrOutcome,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email: emailOrOutcome }),
  });
  if ('outcome' in result) return reportIterableFailure(result.outcome);

  const { response } = result;
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    return reportIterableFailure({
      kind: 'needs_attention',
      errorCode: 'iterable_redirect_blocked',
    });
  }
  if (response.ok) {
    return { kind: 'succeeded' };
  }
  return reportIterableFailure(classifyResponse(response));
};
