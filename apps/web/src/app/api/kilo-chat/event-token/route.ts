import { browserTokenResponse } from '../browser-token';

/** Mint a subscription-only credential from the scoped browser session. */
export function POST(request: Request) {
  return browserTokenResponse(request, 'event');
}
