import { browser } from '#imports';
import { parseTabDebuggerResponse } from '@/src/shared/tab-debugger';
import type { ParsedTabDebuggerResponse, TabDebuggerRequest } from '@/src/shared/tab-debugger';

/**
 * Send a request to the extension background and validate its response against
 * the request's message type. A transport rejection becomes a non-ok result
 * using the caller's existing fallback message, so every side-panel transport
 * shares one validation and error conversion path.
 */
export const sendTabDebuggerMessage = async <Request extends TabDebuggerRequest>(
  request: Request,
  fallbackError: string
): Promise<ParsedTabDebuggerResponse<Request['type']>> => {
  try {
    const response: unknown = await browser.runtime.sendMessage(request);
    return parseTabDebuggerResponse<Request['type']>(response, request.type);
  } catch (error) {
    return {
      error: error instanceof Error ? error.message : fallbackError,
      ok: false,
    };
  }
};
