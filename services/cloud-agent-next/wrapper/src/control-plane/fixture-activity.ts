import type { HarnessActivity } from './harness-activity.js';

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Test-only translation of the retired v1 fixture events into harness activity,
 * so the supervision suites can keep driving progress and interactions.
 */
export function fixtureActivity(
  type: string,
  properties: Record<string, unknown>
): HarnessActivity | undefined {
  const info = isObject(properties.info) ? properties.info : {};
  const part = isObject(properties.part) ? properties.part : {};
  const sessionId =
    typeof properties.sessionID === 'string'
      ? properties.sessionID
      : typeof info.sessionID === 'string'
        ? info.sessionID
        : typeof part.sessionID === 'string'
          ? part.sessionID
          : undefined;
  if (sessionId === undefined) return;
  if (type === 'message.updated') {
    if (typeof info.id !== 'string' || (info.role !== 'user' && info.role !== 'assistant')) return;
    const time = isObject(info.time) ? info.time : undefined;
    return {
      type: 'message',
      message: {
        sessionId,
        id: info.id,
        role: info.role,
        ...(time && typeof time.created === 'number'
          ? {
              time: {
                created: time.created,
                ...(typeof time.completed === 'number' ? { completed: time.completed } : {}),
              },
            }
          : {}),
        ...(info.error === undefined ? {} : { error: info.error }),
      },
    };
  }
  if (type === 'message.part.updated') {
    if (typeof part.id !== 'string' || typeof part.messageID !== 'string') return;
    if (part.type === 'text' || part.type === 'reasoning')
      return {
        type: 'part',
        part: {
          sessionId,
          messageId: part.messageID,
          id: part.id,
          kind: part.type,
          text: typeof part.text === 'string' ? part.text : '',
        },
      };
    if (part.type !== 'tool' || typeof part.callID !== 'string' || typeof part.tool !== 'string')
      return;
    const state = isObject(part.state) ? part.state : {};
    const metadata = isObject(state.metadata) ? state.metadata : {};
    if (!['pending', 'running', 'completed', 'error'].includes(String(state.status))) return;
    const output = state.output ?? metadata.output;
    return {
      type: 'part',
      part: {
        sessionId,
        messageId: part.messageID,
        id: part.id,
        kind: 'tool',
        tool: {
          callId: part.callID,
          name: part.tool,
          status: String(state.status) as 'pending' | 'running' | 'completed' | 'error',
          interactive: part.tool === 'question' || part.tool === 'suggest',
          ...(part.tool === 'task' && typeof metadata.sessionId === 'string'
            ? { childSessionId: metadata.sessionId }
            : {}),
          ...(typeof output === 'string' ? { output } : {}),
          ...(typeof state.error === 'string' ? { error: state.error } : {}),
        },
      },
    };
  }
  if (
    type === 'message.part.delta' &&
    typeof properties.messageID === 'string' &&
    typeof properties.partID === 'string' &&
    typeof properties.delta === 'string'
  )
    return {
      type: 'delta',
      sessionId,
      messageId: properties.messageID,
      partId: properties.partID,
      text: properties.delta,
    };
  return undefined;
}
