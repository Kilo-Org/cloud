import { z } from 'zod';

/**
 * The connect round-trip for a delegated "Sign in with ChatGPT" connection,
 * shared by every entry point that can start it: the BYOK card, the promo bar,
 * and the organization BYOK page.
 */

/** Where the connect call returns after OpenAI redirects back to the app. */
const BYOK_PATH = '/byok';
const ORGANIZATION_BYOK_PATH = /^\/organizations\/[A-Za-z0-9_-]+\/byok$/;
const START_PATH = '/api/auth/openai/connect/start';

const startResponseSchema = z.object({
  url: z.string().url(),
});

export function openAiChatGptByokPath(organizationId: string | undefined): string {
  return organizationId ? `/organizations/${organizationId}/byok` : BYOK_PATH;
}

export function isOpenAiChatGptByokReturnPath(value: string): boolean {
  return value === BYOK_PATH || ORGANIZATION_BYOK_PATH.test(value);
}

export function openAiChatGptConnectErrorUrl(returnPath: string, error: string): string {
  const query = new URLSearchParams({ openai_error: error });
  return `${returnPath}?${query.toString()}`;
}

/**
 * Starts the connect round-trip: first an account-linking session for the
 * signed-in person, then the standalone OpenAI OAuth authorization start route
 * with the delegated token-sharing scopes. The linking session must succeed
 * before the browser leaves for OpenAI.
 */
export async function startOpenAiChatGptConnect(
  createLinkingSession: () => Promise<unknown>
): Promise<void> {
  await createLinkingSession();
  const response = await fetch(START_PATH, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { Accept: 'application/json' },
  });
  if (!response.ok) {
    throw new Error('Failed to start ChatGPT connection');
  }
  const parsed = startResponseSchema.safeParse(await response.json().catch(() => null));
  if (!parsed.success) {
    throw new Error('Invalid ChatGPT connection start response');
  }
  const target = new URL(parsed.data.url);
  const currentHost = window.location.hostname;
  const allowLoopback =
    (currentHost === 'localhost' || currentHost === '127.0.0.1') &&
    (target.hostname === 'localhost' || target.hostname === '127.0.0.1');
  if (target.protocol !== 'https:' && !allowLoopback) {
    throw new Error('Unexpected ChatGPT authorization URL');
  }
  window.location.assign(target.toString());
}
