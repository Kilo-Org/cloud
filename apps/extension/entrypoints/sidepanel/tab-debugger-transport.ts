import { browser } from '#imports';
import { isTabDebuggerResponse } from '@/src/shared/tab-debugger';
import type { TabDebuggerRequest, TabDebuggerResponse } from '@/src/shared/tab-debugger';

const INVALID_RESPONSE_ERROR = 'Extension background returned an invalid response.';
const WRONG_RESPONSE_ERROR = 'Extension background returned the wrong response.';

export type SidepanelBackgroundMessageType = TabDebuggerRequest['type'];

export type SidepanelBackgroundMessageResult<T extends SidepanelBackgroundMessageType> =
  | {
      readonly ok: true;
      readonly response: Extract<TabDebuggerResponse, { readonly ok: true; readonly type: T }>;
    }
  | { readonly error: string; readonly ok: false };

/**
 * Send one sidepanel request to the background and enforce the shared response
 * envelope: a valid TabDebuggerResponse, an ok result, and the expected type.
 * Transport rejections propagate to the caller unchanged.
 */
export const sendSidepanelBackgroundMessage = async <T extends SidepanelBackgroundMessageType>(
  request: TabDebuggerRequest,
  expectedType: T
): Promise<SidepanelBackgroundMessageResult<T>> => {
  const response: unknown = await browser.runtime.sendMessage(request);

  if (!isTabDebuggerResponse(response)) {
    return { error: INVALID_RESPONSE_ERROR, ok: false };
  }

  if (!response.ok) {
    return { error: response.error, ok: false };
  }

  if (response.type !== expectedType) {
    return { error: WRONG_RESPONSE_ERROR, ok: false };
  }

  return {
    ok: true,
    response: response as Extract<TabDebuggerResponse, { readonly ok: true; readonly type: T }>,
  };
};
