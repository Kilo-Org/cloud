import { getEnvVariable } from '@kilocode/web-shared/lib/dotenvx';
import { readServerSecret } from '@kilocode/web-shared/lib/server-secret';
import type { DeletionHandler } from '@/lib/user/deletion-queue/handlers/common';
import {
  classifyResponse,
  configurationMissing,
  continueIfLowTime,
  deletionFetch,
  requireTargetEmail,
} from '@/lib/user/deletion-queue/handlers/common';

/**
 * Iterable serves separate US and EU projects, so the region base is configured
 * explicitly. Loopback HTTP is accepted for the local deletion-provider mock only.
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

  const loopback = url.hostname === '127.0.0.1' || url.hostname === 'localhost';
  const allowedProtocol =
    url.protocol === 'https:' ||
    (url.protocol === 'http:' && loopback && process.env.NODE_ENV !== 'production');
  if (!allowedProtocol) return null;

  return `${url.protocol}//${url.host}`;
}

export const handleIterable: DeletionHandler = async ({ request, context }) => {
  const stop = continueIfLowTime(context);
  if (stop) return stop;

  const emailOrOutcome = requireTargetEmail(request);
  if (typeof emailOrOutcome !== 'string') return emailOrOutcome;

  const apiKey = (await readServerSecret('ITERABLE_API_KEY').catch(() => '')).trim();
  const apiBase = resolveIterableApiBase(getEnvVariable('ITERABLE_API_BASE'));
  if (!apiKey || !apiBase) return configurationMissing();

  const result = await deletionFetch(context, `${apiBase}/api/users/forget`, {
    method: 'POST',
    redirect: 'manual',
    headers: {
      'Api-Key': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ email: emailOrOutcome }),
  });
  if ('outcome' in result) return result.outcome;

  const { response } = result;
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    return { kind: 'needs_attention', errorCode: 'iterable_redirect_blocked' };
  }
  if (response.ok) {
    return { kind: 'succeeded' };
  }
  return classifyResponse(response);
};
