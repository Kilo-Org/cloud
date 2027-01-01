import type { AgentConversationEvent } from './agent-conversation';
import { SCREENSHOT_TOOL_NAME, isViewportScreenshotValue } from './agent-tool-output';

export { isPersistedScreenshotStub, isViewportScreenshotValue } from './agent-tool-output';

export const toPersistedConversationEvents = (
  events: AgentConversationEvent[]
): AgentConversationEvent[] => {
  let result: AgentConversationEvent[] | undefined = undefined;
  let screenshotCallIds: Set<string> | undefined = undefined;

  for (const [index, event] of events.entries()) {
    if (event.type === 'tool-call') {
      if (event.name === SCREENSHOT_TOOL_NAME) {
        screenshotCallIds ??= new Set();
        screenshotCallIds.add(event.id);
      } else {
        screenshotCallIds?.delete(event.id);
      }
    } else if (
      event.type === 'tool-result' &&
      event.ok &&
      screenshotCallIds?.has(event.toolCallId) === true
    ) {
      const { value } = event;
      if (isViewportScreenshotValue(value)) {
        result ??= [...events];
        result[index] = {
          ...event,
          value: {
            mediaType: value.mediaType,
            note: 'Viewport screenshot omitted from persisted history.',
          },
        };
      }
    }
  }

  return result ?? events;
};
