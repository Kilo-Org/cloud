import { browserTokenResponse } from '../browser-token';

/** Mint `kilo-chat:chat.use` from the scoped browser session, never a bearer. */
export function POST(request: Request) {
  return browserTokenResponse(request, 'chat');
}
