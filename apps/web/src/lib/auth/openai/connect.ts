/**
 * The connect round-trip for a delegated "Sign in with ChatGPT" connection,
 * shared by every entry point that can start it: the BYOK card, the promo bar,
 * and the organization BYOK page.
 */

/** Where the connect call returns after OpenAI redirects back to the app. */
const BYOK_PATH = '/byok';
const ORGANIZATION_BYOK_PATH = /^\/organizations\/[A-Za-z0-9_-]+\/byok$/;

export function openAiChatGptByokPath(organizationId: string | undefined): string {
  return organizationId ? `/organizations/${organizationId}/byok` : BYOK_PATH;
}

export function isOpenAiChatGptByokReturnPath(value: string): boolean {
  return value === BYOK_PATH || ORGANIZATION_BYOK_PATH.test(value);
}

/** The OAuth error parameter for the personal ChatGPT connection card. */
export const OPENAI_CHATGPT_ERROR_PARAM = 'openai_error';
/** The OAuth error parameter for the shared-services ChatGPT connection card. */
export const OPENAI_CHATGPT_SHARED_SERVICES_ERROR_PARAM = 'openai_shared_services_error';

export type OpenAiChatGptErrorScope = 'personal' | 'shared_services';

/**
 * The query parameter that carries a returned OpenAI authorization error for
 * the given connection card. Unscoped callers keep the legacy personal name.
 */
export function openAiChatGptErrorParam(
  scope: OpenAiChatGptErrorScope | undefined = 'personal'
): string {
  return scope === 'shared_services'
    ? OPENAI_CHATGPT_SHARED_SERVICES_ERROR_PARAM
    : OPENAI_CHATGPT_ERROR_PARAM;
}

export function openAiChatGptConnectErrorUrl(
  returnPath: string,
  error: string,
  scope?: OpenAiChatGptErrorScope
): string {
  const query = new URLSearchParams({ [openAiChatGptErrorParam(scope)]: error });
  return `${returnPath}?${query.toString()}`;
}

/**
 * Removes one query parameter from a path while preserving every other query
 * parameter the page may still need.
 */
export function stripSearchParam(
  pathname: string,
  searchParams: Pick<URLSearchParams, 'toString'>,
  param: string
): string {
  const remaining = new URLSearchParams(searchParams.toString());
  remaining.delete(param);
  const query = remaining.toString();
  return query ? `${pathname}?${query}` : pathname;
}

/**
 * Starts the connect round-trip: the account-linking session call creates the
 * linking session and returns the standalone OpenAI OAuth authorization URL
 * for the delegated token-sharing scopes. The redirect URL must be present and
 * safe before the browser leaves for OpenAI.
 */
export async function startOpenAiChatGptConnect(
  createLinkingSession: () => Promise<unknown>
): Promise<void> {
  const result = await createLinkingSession();
  const redirectUrl =
    typeof result === 'object' && result !== null && 'redirectUrl' in result
      ? result.redirectUrl
      : undefined;
  if (typeof redirectUrl !== 'string' || redirectUrl.length === 0) {
    throw new Error('Invalid ChatGPT connection start response');
  }
  let target: URL;
  try {
    target = new URL(redirectUrl);
  } catch {
    throw new Error('Invalid ChatGPT connection start response');
  }
  const currentHost = window.location.hostname;
  const allowLoopback =
    (currentHost === 'localhost' || currentHost === '127.0.0.1') &&
    (target.hostname === 'localhost' || target.hostname === '127.0.0.1');
  if (target.protocol !== 'https:' && !allowLoopback) {
    throw new Error('Unexpected ChatGPT authorization URL');
  }
  window.location.assign(target.toString());
}
