import type { AuthProviderId } from '@kilocode/db/schema-types';

const PLAN_OFFER_KEY = 'kilo:chatgpt-plan-offer';

/** Marks this tab's ChatGPT sign-in so the app can offer the plan once it lands. */
export function markChatGptSignIn(provider: AuthProviderId): void {
  if (provider !== 'openai') return;
  try {
    sessionStorage.setItem(PLAN_OFFER_KEY, '1');
  } catch {
    // Storage can be unavailable (private mode, quota); the offer is optional.
    return;
  }
}

/** Reads and clears the marker, so the offer shows at most once per ChatGPT sign-in. */
export function consumeChatGptSignIn(): boolean {
  try {
    const marked = sessionStorage.getItem(PLAN_OFFER_KEY) === '1';
    sessionStorage.removeItem(PLAN_OFFER_KEY);
    return marked;
  } catch {
    return false;
  }
}
