import { browser } from '#imports';
import { isTabDebuggerResponse } from '@/src/shared/tab-debugger';
import type { TabDebuggerRequest, TabDebuggerResponse } from '@/src/shared/tab-debugger';

type OkTabDebuggerResponse = Extract<TabDebuggerResponse, { readonly ok: true }>;

type TabDebuggerResponseFor<T extends TabDebuggerRequest['type']> = Extract<
  OkTabDebuggerResponse,
  { readonly type: T }
>;

const isResponseForRequest = <T extends TabDebuggerRequest['type']>(
  response: OkTabDebuggerResponse,
  type: T
): response is TabDebuggerResponseFor<T> => response.type === type;

/**
 * Send a tab-debugger request to the background and validate its reply. A
 * malformed, non-ok, or wrong-typed reply rejects with an Error carrying the
 * same user-facing message every side panel transport reports.
 */
export const sendTabDebuggerMessage = async <T extends TabDebuggerRequest>(
  request: T
): Promise<TabDebuggerResponseFor<T['type']>> => {
  const response: unknown = await browser.runtime.sendMessage(request);

  if (!isTabDebuggerResponse(response)) {
    throw new Error('Extension background returned an invalid response.');
  }

  if (!response.ok) {
    throw new Error(response.error);
  }

  if (!isResponseForRequest(response, request.type)) {
    throw new Error('Extension background returned the wrong response.');
  }

  return response;
};
