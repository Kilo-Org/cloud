import { browser } from '#imports';
import { isTabDebuggerResponse } from '@/src/shared/tab-debugger';
import type { TabDebuggerRequest, TabDebuggerResponse } from '@/src/shared/tab-debugger';

type TabDebuggerSuccess<TRequest extends TabDebuggerRequest> = Extract<
  TabDebuggerResponse,
  { readonly ok: true; readonly type: TRequest['type'] }
>;

const isTabDebuggerSuccessFor = <TRequest extends TabDebuggerRequest>(
  response: TabDebuggerResponse,
  request: TRequest
): response is TabDebuggerSuccess<TRequest> => response.ok && response.type === request.type;

export const sendTabDebuggerMessage = async <TRequest extends TabDebuggerRequest>(
  request: TRequest
): Promise<TabDebuggerSuccess<TRequest>> => {
  const response: unknown = await browser.runtime.sendMessage(request);

  if (!isTabDebuggerResponse(response)) {
    throw new Error('Extension background returned an invalid response.');
  }

  if (!response.ok) {
    throw new Error(response.error);
  }

  if (!isTabDebuggerSuccessFor(response, request)) {
    throw new Error('Extension background returned the wrong response.');
  }

  return response;
};
