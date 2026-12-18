import { z } from 'zod';
import type { AgentConversationEvent } from './agent-conversation';

type ToolCallEvent = Extract<AgentConversationEvent, { readonly type: 'tool-call' }>;
type ToolResultEvent = Extract<AgentConversationEvent, { readonly type: 'tool-result' }>;

const viewportScreenshotValueSchema = z.looseObject({
  dataUrl: z.string().startsWith('data:image/'),
  mediaType: z.string(),
});

// The persisted counterpart of a screenshot result: dataUrl stripped, mediaType + note kept.
const persistedScreenshotStubSchema = z
  .looseObject({
    mediaType: z.string(),
    note: z.string(),
  })
  .refine(value => !('dataUrl' in value));

export const isViewportScreenshotValue = (
  value: unknown
): value is { readonly mediaType: string; readonly dataUrl: string } =>
  viewportScreenshotValueSchema.safeParse(value).success;

export const isPersistedScreenshotStub = (
  value: unknown
): value is { readonly mediaType: string; readonly note: string } =>
  persistedScreenshotStubSchema.safeParse(value).success;

const toPersistedToolResult = (event: ToolResultEvent): ToolResultEvent => {
  if (event.ok && isViewportScreenshotValue(event.value)) {
    return {
      ...event,
      value: {
        mediaType: event.value.mediaType,
        note: 'Viewport screenshot omitted from persisted history.',
      },
    };
  }

  return event;
};

const isScreenshotToolCall = (event: ToolCallEvent): boolean =>
  event.name === 'kilo_browser_take_screenshot';

export const toPersistedConversationEvents = (
  events: AgentConversationEvent[]
): AgentConversationEvent[] => {
  let screenshotToolCallIds: Set<string> | undefined = undefined;
  let replacements: Map<number, ToolResultEvent> | undefined = undefined;

  for (let index = 0; index < events.length; index += 1) {
    const event = events[index];
    if (event === undefined) {
      continue;
    }
    if (event.type === 'tool-call') {
      if (isScreenshotToolCall(event)) {
        (screenshotToolCallIds ??= new Set<string>()).add(event.id);
      }
      continue;
    }

    if (
      event.type === 'tool-result' &&
      event.ok &&
      screenshotToolCallIds?.has(event.toolCallId) === true &&
      isViewportScreenshotValue(event.value)
    ) {
      (replacements ??= new Map<number, ToolResultEvent>()).set(
        index,
        toPersistedToolResult(event)
      );
    }
  }

  if (replacements === undefined) {
    return events;
  }

  const pendingReplacements = replacements;
  return events.map((event, index) => pendingReplacements.get(index) ?? event);
};
