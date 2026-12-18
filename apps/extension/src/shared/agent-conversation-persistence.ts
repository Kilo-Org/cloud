import type { AgentConversationEvent } from './agent-conversation';

const isLooseObject = (value: unknown): value is Record<string, unknown> =>
  // oxlint-disable-next-line anti-slop/no-runtime-typeof -- guards arbitrary tool-result values at the persistence boundary without allocating a schema parse per streaming update.
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isViewportScreenshotValue = (
  value: unknown
): value is { readonly mediaType: string; readonly dataUrl: string } => {
  if (!isLooseObject(value)) {
    return false;
  }
  const { dataUrl, mediaType } = value;
  return (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural check at the persistence boundary avoids per-update schema parsing allocations.
    typeof mediaType === 'string' &&
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural check at the persistence boundary avoids per-update schema parsing allocations.
    typeof dataUrl === 'string' &&
    dataUrl.startsWith('data:image/')
  );
};

// The persisted counterpart of a screenshot result: dataUrl stripped, mediaType + note kept.
export const isPersistedScreenshotStub = (
  value: unknown
): value is { readonly mediaType: string; readonly note: string } => {
  if (!isLooseObject(value)) {
    return false;
  }
  const { mediaType, note } = value;
  return (
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural check at the persistence boundary avoids per-update schema parsing allocations.
    typeof mediaType === 'string' &&
    // oxlint-disable-next-line anti-slop/no-runtime-typeof -- structural check at the persistence boundary avoids per-update schema parsing allocations.
    typeof note === 'string' &&
    !('dataUrl' in value)
  );
};

export const toPersistedConversationEvents = (
  events: AgentConversationEvent[]
): AgentConversationEvent[] => {
  let result: AgentConversationEvent[] | undefined = undefined;
  let screenshotCallIds: Set<string> | undefined = undefined;

  for (const [index, event] of events.entries()) {
    if (event.type === 'tool-call') {
      if (event.name === 'kilo_browser_take_screenshot') {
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
